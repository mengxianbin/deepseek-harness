/**
 * Compile and bundle package projects without repeating aggregate test and script typechecks.
 * Source-only Typert generation precedes compilation; contract steps omit runtime bundles.
 *
 * Batched CLI execution (lib-shard-1209): the command-line entry no longer runs
 * every step inside one long-lived process. It plans a serial list of quanta
 * (Typert pass / reference-compile groups / workspace bundle batches), then runs
 * each quantum in a **child process that takes the machine lock itself**, so the
 * single 93-minute `build:lib` hold becomes short holds with a visible pid
 * handover in `history.log`. The exported step builders are unchanged, so
 * `scripts/build.ts` keeps driving its own gate graph from them.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import ts from 'typescript'
import { memorySnapshot, recordDie } from './die-log.ts'
import { enterHeavyIoGate } from './heavy-io-gate.ts'
import { pnpmCommand } from './release/process.ts'
import { groupReferences } from './typecheck-split.ts'
import { planWorkspaceBatches } from './workspace-batches.ts'

type CompilationMode = 'checked' | 'benchmark-emit'

/** Identifier of one package-library build step. */
export type LibraryStepId = 'host-src' | 'host-bundle' | 'host-typert' | 'desktop-bundle' | 'client-src' | 'client-bundle'

/** One package-library build step as a shell-free child-process invocation. */
export interface LibraryStep {
  readonly id: LibraryStepId
  /** Name used in progress and failure reports. */
  readonly label: string
  /** Short command shown in failure reports; reference lists are summarized. */
  readonly displayCommand: string
  readonly command: string
  readonly args: readonly string[]
  /** Steps that must succeed first; together they repeat the serial library order. */
  readonly needs: readonly LibraryStepId[]
}

/**
 * Run one package-manager command serially with the inherited build environment.
 * @param root - Repository root supplying the command's working directory.
 * @param args - Package-manager arguments, without shell quoting.
 * @throws If the command cannot start or exits unsuccessfully.
 */
export function runPnpmCommand(root: string, args: readonly string[]): void {
  const [command, ...prefix] = pnpmCommand()
  const result = spawnSync(command, [...prefix, ...args], { cwd: root, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`compile-referenced-projects: pnpm ${args.join(' ')} exited with ${String(result.status ?? result.signal)}`)
  }
}

/**
 * Resolve the Node arguments that compile one aggregate's project references with the serial TypeScript builder.
 * @param root - Repository root containing the aggregate tsconfig.
 * @param face - Independent compiler face whose package projects are emitted.
 * @param mode - Check package types by default; benchmark emission defers diagnostics to required full builds.
 * @returns Arguments for `process.execPath`, including a 4 GiB old-space heap limit for the Host face.
 * @throws If the aggregate configuration is invalid, has no references, or can emit files.
 */
export function referencedProjectsCompilerArgs(
  root: string,
  face: 'host' | 'client',
  mode: CompilationMode = 'checked',
): string[] {
  const configPath = resolve(root, `tsconfig.${face}.json`)
  const config = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
    },
  })
  if (config === undefined) throw new Error(`compile-referenced-projects: cannot read ${configPath}`)
  const references = config.projectReferences
  if (references === undefined || references.length === 0) {
    throw new Error(`compile-referenced-projects: ${configPath} requires non-empty project references`)
  }
  if (config.errors.length > 0) {
    throw new Error(config.errors
      .map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
      .join('\n'))
  }
  if (config.options.noEmit !== true) {
    throw new Error(`compile-referenced-projects: ${configPath} requires noEmit: true to exclude its aggregate program`)
  }
  return [
    ...hostHeapArgs(face),
    fileURLToPath(import.meta.resolve('typescript/bin/tsc')),
    '-b',
    ...mode === 'benchmark-emit' ? ['--noCheck'] : [],
    // Relative arguments keep the complete workspace graph below Windows' command-line limit.
    ...references.map(reference => relative(root, reference.path)),
  ]
}

/**
 * Resolve the Node arguments that type-check one aggregate's own test and script program in project mode.
 * Project mode reads the declarations that its references already emitted and never compiles a reference,
 * so missing package outputs surface as compiler diagnostics.
 * @param face - Compiler face whose aggregate program is checked.
 * @returns Arguments for `process.execPath`, run from the repository root.
 */
export function aggregateCheckArgs(face: 'host' | 'client'): string[] {
  return ['--max-old-space-size=6144', fileURLToPath(import.meta.resolve('typescript/bin/tsc')), '-p', `tsconfig.${face}.json`]
}

/**
 * Resolve the Node arguments that type-check one aggregate's own test and script program in build mode.
 * Build mode skips the program when its tsbuildinfo is current; callers run it only after the
 * aggregate's references are compiled, so it finds every reference up to date and compiles none.
 * @param face - Compiler face whose aggregate program is checked.
 * @returns Arguments for `process.execPath`, run from the repository root.
 */
export function aggregateBuildArgs(face: 'host' | 'client'): string[] {
  return ['--max-old-space-size=6144', fileURLToPath(import.meta.resolve('typescript/bin/tsc')), '-b', `tsconfig.${face}.json`]
}

function hostHeapArgs(face: 'host' | 'client'): string[] {
  return face === 'host' ? ['--max-old-space-size=4096'] : []
}

/**
 * Compile one aggregate's project references with the serial TypeScript builder.
 * @param root - Repository root containing the aggregate tsconfig.
 * @param face - Independent compiler face whose package projects are emitted.
 * @param mode - Check package types by default; benchmark emission defers diagnostics to required full builds.
 * @throws If the aggregate emits files, its configuration is invalid, or package compilation fails.
 */
export function compileReferencedProjects(
  root: string,
  face: 'host' | 'client',
  mode: CompilationMode = 'checked',
): void {
  runStep(root, compilerStep(root, face, mode, []))
}

function compilerStep(
  root: string,
  face: 'host' | 'client',
  mode: CompilationMode,
  needs: readonly LibraryStepId[],
): LibraryStep {
  return {
    id: face === 'host' ? 'host-src' : 'client-src',
    label: `${face} compiler`,
    displayCommand: `tsc -b${mode === 'benchmark-emit' ? ' --noCheck' : ''} <tsconfig.${face}.json references>`,
    command: process.execPath,
    args: referencedProjectsCompilerArgs(root, face, mode),
    needs,
  }
}

// Typert reads workspace packages only from source (generate-typert.ts
// rejects build outputs), so it needs no compiled package. It runs under
// Node's native type transformation rather than tsx's ESM hook: the tsx
// preflight frame was the measured full-run peak in the 2026-12-24 lease
// retest (1077–1122 MB top), and the swap removes that overhead without
// changing what runs (batch2, treepeak-web-tsc-1222 q1 推荐序).
function typertStep(): LibraryStep {
  return {
    id: 'host-typert',
    label: 'Host Typert',
    displayCommand: 'node --experimental-transform-types scripts/generate-typert.ts',
    command: process.execPath,
    args: ['--experimental-transform-types', fileURLToPath(new URL('generate-typert.ts', import.meta.url))],
    needs: [],
  }
}

function pnpmStep(id: LibraryStepId, label: string, args: readonly string[], needs: readonly LibraryStepId[]): LibraryStep {
  const [command, ...prefix] = pnpmCommand()
  return { id, label, displayCommand: `pnpm ${args.join(' ')}`, command, args: [...prefix, ...args], needs }
}

/**
 * List the package-library build steps in Host, Desktop, then Client dependency order.
 * Source-only Typert generation supplies declarations before any package compilation.
 * Client compilation waits for Host and Desktop bundling because split compiler faces
 * rewrite shared lib/types files consumed by those bundles.
 * @param root - Repository root containing the compiler and bundle configurations.
 * @param faces - `host` lists Typert generation, Host compilation, and bundling; `all` adds Desktop and Client.
 * @param mode - Check package types by default; benchmark emission defers diagnostics to required full builds.
 * @returns Steps with explicit compiler and bundle dependencies.
 * @throws If an aggregate configuration is invalid.
 */
export function libraryBuildSteps(root: string, faces: 'host' | 'all', mode: CompilationMode = 'checked'): LibraryStep[] {
  const host: LibraryStep[] = [
    typertStep(),
    compilerStep(root, 'host', mode, ['host-typert']),
    pnpmStep('host-bundle', 'Host bundle', ['exec', 'tsdown', '--config-loader', 'native', '--env.DSH_BUILD_FACE', 'host'], ['host-src']),
  ]
  if (faces === 'host') return host
  return [
    ...host,
    pnpmStep('desktop-bundle', 'Desktop bundle', ['--filter', '@deepseek-ai/dsh-desktop', 'run', 'bundle'], ['host-bundle']),
    compilerStep(root, 'client', mode, ['desktop-bundle']),
    pnpmStep('client-bundle', 'Client bundle', ['exec', 'tsdown', '--config-loader', 'native', '--env.DSH_BUILD_FACE', 'client'], ['client-src']),
  ]
}

/**
 * List bundle-free metadata generation and package compilation steps.
 * Source-only Typert generation supplies declarations before Host compilation; Client
 * compilation follows the Host declarations. No step writes runtime bundles.
 * @param root - Repository root containing the compiler configurations.
 * @param faces - `host` lists the Typert pass and Host compilation; `all` adds Client compilation.
 * @returns The steps in report order.
 * @throws If an aggregate configuration is invalid.
 */
export function contractSteps(root: string, faces: 'host' | 'all'): LibraryStep[] {
  const host = [typertStep(), compilerStep(root, 'host', 'checked', ['host-typert'])]
  if (faces === 'host') return host
  return [...host, compilerStep(root, 'client', 'checked', ['host-src'])]
}

function runStep(root: string, step: LibraryStep): void {
  const result = spawnSync(step.command, step.args, { cwd: root, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw stepFailure(step, result.status ?? result.signal)
}

function runStepAsync(root: string, step: LibraryStep): Promise<void> {
  return new Promise((settle, fail) => {
    const child = spawn(step.command, step.args, { cwd: root, stdio: 'inherit' })
    child.once('error', fail)
    child.once('close', (code, signal) => {
      if (code === 0) settle()
      else fail(stepFailure(step, code ?? signal))
    })
  })
}

function stepFailure(step: LibraryStep, exit: number | NodeJS.Signals | null): Error {
  return new Error(`compile-referenced-projects: ${step.label} exited with ${String(exit)}`)
}

/**
 * Emit package libraries serially in Host, Desktop, then Client dependency order.
 * @param root - Repository root containing the compiler and bundle configurations.
 * @param hostOnly - Stop after Typert generation, Host compilation, and bundling.
 * @param mode - Check package types by default; benchmark emission defers diagnostics to required full builds.
 * @throws If any compiler or bundler fails.
 */
export function buildLibraryArtifacts(root: string, hostOnly: boolean, mode: CompilationMode = 'checked'): void {
  for (const step of libraryBuildSteps(root, hostOnly ? 'host' : 'all', mode)) runStep(root, step)
}

/**
 * Generate Typert declarations from source, then compile Host package projects.
 * @param root - Repository root containing the compiler configuration and source contributors.
 * @returns a promise that settles after generation and compilation exit.
 * @throws the first failed step's error; dependent compilation does not start after generation fails.
 */
export async function buildHostContracts(root: string): Promise<void> {
  for (const step of contractSteps(root, 'host')) await runStepAsync(root, step)
}

// ─── Batched CLI execution (lib-shard-1209) ────────────────────────────────
//
// 拆分方式单源 = `scripts/heavy-io-jobs.md` §A「lib 构建」行（本单回填）。粒度
// 规则四单源照抄、不重新发明：
//   · 可拆/不可拆 = §A/§C（聚合 `tsc -b` 全图 / `pnpm install` / electron 单目标
//     不可拆；本文件管的引用编译与 workspace 打包 = 可拆）；
//   · 批循环样板 = `scripts/build.ts:122-146` + `scripts/workspace-batches.ts:26-95`
//     （1 重件独占——client 面重件按 config unit 拆二 + `STRIDED_BATCHES=8` 条纹）；
//   · 分组器单源 = `scripts/typecheck-split.ts` `groupReferences`（mainline-split-1130
//     成品，只读复用）；
//   · 杀窗/峰值判据 = `scripts/typecheck-split.ts:14-30` 冷峰模型与 1228.8MB 红线。
//
// 每量子 = 独立子进程 + 独立闸持 + 独立 die-log `exit` 行；批间 `release → acquire`
// 出不同 pid 交接行即闸内串行证据（`heavy-io-jobs.md` §三.1）。外层已持锁
// （`DSH_HEAVY_IO_HELD=1`，如 `heavy:build:lib` / `pnpm run lint`）时子闸按既有语义
// 透传 = 单次持锁，行为与改造前一致。

/** The four command-line modes this script has always accepted. */
type CliMode = 'host' | 'client' | 'host-contracts' | 'host-libraries'

const CLI_MODES: readonly CliMode[] = ['host', 'client', 'host-contracts', 'host-libraries']

/**
 * `owner.json` command written for every quantum (family pinning).
 * The watchdog classifies the hold from `owner.json`, never from the logged
 * `cmd=`: a quantum command carries `tsc -b …` and would fall into the hot
 * `typecheck` tier (`tHard=258s`) and be reaped mid-build, and a
 * `… && npm run lint:…` composite falls into `lint` (`tHard=168s`) — the
 * kill-audit rows behind ops 表行10. `build` tier = `tOp=906s / tHard=1812s`,
 * the tier `pnpm run build:lib` already runs under. Same pinning rationale as
 * `scripts/typecheck-split.ts:26-30`.
 */
const OWNER_COMMAND = 'pnpm run build:lib'

/** One serial quantum: one lock hold, one child process, one die-log `exit` line. */
interface BuildQuantum {
  /** Stable identifier used in progress lines and spec file names. */
  readonly id: string
  /** Failure-report label, mirroring `LibraryStep.label` phrasing. */
  readonly label: string
  /** History/log description; carries the batch number for lock-handover evidence. */
  readonly display: string
  readonly command: string
  readonly args: readonly string[]
  /** Planning evidence only: set when a reference quantum was planned as a cold chunk. */
  readonly cold?: boolean
}

/** Spec file handed to one quantum child (the child re-plans nothing). */
interface QuantumSpec extends BuildQuantum {
  readonly mode: CliMode
  readonly index: number
  readonly total: number
}

/** Peak reading of one quantum (opt-in, `DSH_CRP_PEAK=1`). */
interface PeakReading {
  /** Largest single node process of the quantum tree (KB, `resourceUsage().maxRSS`). */
  readonly maxKb: number
  /** Sum of the per-process peaks: a conservative upper bound of the tree peak. */
  readonly sumKb: number
  /** How many node processes reported a reading. */
  readonly processes: number
}

/** Result row written by a quantum child and read back by the driver. */
interface QuantumResult {
  readonly id: string
  readonly exitCode: number
  readonly seconds: number
  readonly peak?: PeakReading
}

/**
 * Narrow an argv value to a supported CLI mode.
 * @param value - Raw positional argument.
 * @returns Whether the value names a mode this script runs.
 */
function isCliMode(value: string | undefined): value is CliMode {
  return value !== undefined && (CLI_MODES as readonly string[]).includes(value)
}

/**
 * Steps one CLI mode runs, in serial order (single source: the existing builders).
 * @param root - Repository root containing the compiler and bundle configurations.
 * @param mode - Selected CLI mode.
 * @returns The steps of that mode.
 * @throws If an aggregate configuration is invalid.
 */
function stepsForMode(root: string, mode: CliMode): LibraryStep[] {
  switch (mode) {
    case 'host':
      return [compilerStep(root, 'host', 'checked', [])]
    case 'client':
      return [compilerStep(root, 'client', 'checked', [])]
    case 'host-contracts':
      return contractSteps(root, 'host')
    case 'host-libraries':
      return libraryBuildSteps(root, 'host')
  }
}

/**
 * References one **cold** reference quantum may carry (冷热分档的冷档粒度).
 *
 * 定标读数（2026-12-09 新树冷跑，`DSH_CRP_PEAK=1`，host-libraries 六组 90/86/90/64/16/1
 * refs）= 823.1 / 1172.0 / 1119.6 / **1964.7** / 1192.3 / 653.8 MB：峰值与 refs 数**非线性**
 * （16 refs 反而 1192MB），唯一越过 `typecheck-split.ts:14-30` 1228.8MB 红线的正是 64 refs 的
 * 1964.7MB；最坏密度 = `host-src-g5` (1192.3 − 653.8) / 15 ≈ 35.9MB/ref → 8 refs ≈
 * 653.8 + 7 × 35.9 ≈ 905MB ≤ 1024MB，而单 ref 组 653.8MB = 可达下界。暖树不切
 * （`referenceIsWarm`），避免暖跑量子数 6 → 46 带来的固定开销（子进程模块加载实测 0.9–1.1s/量子）。
 */
const COLD_REFS_PER_QUANTUM = 8

/**
 * Every `.tsbuildinfo` of this tree as normalised absolute paths.
 *
 * Two globs: TypeScript writes `<config>.tsbuildinfo` or, for a project that declares
 * `tsBuildInfoFile`, a dot file (`lib/.tsbuildinfo`) that `*.tsbuildinfo` does not
 * match — 2026-12-10 实测漏掉这两枚点文件会把 `native/system/packages/entry`、
 * `packages/subagent/subagent-claude-code` 误判为冷。
 * @param root - Repository root containing the projects.
 * @returns Absolute build-info paths.
 */
function buildInfoPaths(root: string): string[] {
  // 一次数组 pattern 调用（`workspace-batches.ts` 同形）；node_modules 手工滤掉——
  // `globSync` 的过滤项是 `exclude` 函数而非 `ignore`，传错键 = 静默全树扫。
  const files = globSync(['**/*.tsbuildinfo', '**/.tsbuildinfo'], { cwd: root })
  return files
    .map(file => resolve(root, file).split(sep).join('/'))
    .filter(file => !file.includes('/node_modules/'))
}

/**
 * Whether one reference project already carries a build info, so its group compiles
 * incrementally instead of rebuilding the whole closure cold.
 * @param root - Repository root containing the projects.
 * @param ref - One reference entry: `<dir>` or `<dir>/tsconfig.json`.
 * @param infos - Build-info paths from `buildInfoPaths` (empty forces the cold answer).
 * @returns Whether a build info lives under the reference project directory.
 */
function referenceIsWarm(root: string, ref: string, infos: readonly string[]): boolean {
  const config = ref.endsWith('.json') ? resolve(root, ref) : resolve(root, ref, 'tsconfig.json')
  const directory = `${dirname(config).split(sep).join('/')}/`
  return infos.some(info => info.startsWith(directory))
}

/**
 * Split one reference group into cold quanta of at most `COLD_REFS_PER_QUANTUM`
 * references, preserving the ascending packing order of `groupReferences`.
 * @param group - References of one group.
 * @returns Non-empty chunk list; an already small group yields exactly one chunk.
 */
function chunkColdGroup(group: readonly string[]): string[][] {
  if (group.length <= COLD_REFS_PER_QUANTUM) return [group.slice()]
  const chunks: string[][] = []
  for (let position = 0; position < group.length; position += COLD_REFS_PER_QUANTUM) {
    chunks.push(group.slice(position, position + COLD_REFS_PER_QUANTUM))
  }
  return chunks
}

/**
 * Expand the steps of one mode into serial quanta.
 *
 * Reference compilation is split with `groupReferences` (same grouping the
 * typecheck split uses: single-ref closure ascending packing with incremental
 * file/project caps), so every group stays a plain `tsc -b <group refs>` that
 * builds its own dependency closure. Each group is then gated **冷热分档**: a
 * group whose projects all carry a `.tsbuildinfo` runs as one quantum (warm =
 * incremental, no regression), a group missing any build info is chunked into
 * `COLD_REFS_PER_QUANTUM`-sized quanta so a cold rebuild never exceeds the 1 GB
 * class reading (定标读数见 `COLD_REFS_PER_QUANTUM`). Bundle steps are split with
 * `planWorkspaceBatches` (heavy member alone, per config unit where split,
 * + eight strided slices), the exact
 * plan `scripts/build.ts` feeds to its per-batch gates, so gate count and the
 * bundler's `--env.DSH_TSDOWN_BATCH` slice always agree. The Typert pass stays
 * one quantum: it is atomic (44 artifacts from one source scan).
 * @param root - Repository root containing the compiler and bundle configurations.
 * @param mode - Selected CLI mode.
 * @param forceCold - Plan every reference group at the cold granularity regardless of
 *   its build infos (read-only `--list-quanta --cold` probe and force-fine runs).
 * @returns Quanta in execution order; never empty.
 * @throws If a compiler step carries no `-b` segment to split, or an aggregate
 *   configuration is invalid.
 */
function quantaForMode(root: string, mode: CliMode, forceCold = false): BuildQuantum[] {
  const quanta: BuildQuantum[] = []
  let infos: string[] | undefined
  const buildInfos = (): string[] => (infos ??= forceCold ? [] : buildInfoPaths(root))
  for (const step of stepsForMode(root, mode)) {
    if (step.id === 'host-src' || step.id === 'client-src') {
      const face = step.id === 'host-src' ? 'host' : 'client'
      const dashB = step.args.indexOf('-b')
      if (dashB < 0) throw new Error(`compile-referenced-projects: ${step.id} args carry no -b segment to split`)
      const prefix = step.args.slice(0, dashB + 1)
      const references = step.args.slice(dashB + 1)
      const groups = groupReferences(root, face, references)
      groups.forEach((group, position) => {
        const groupName = `${String(position + 1)}/${String(groups.length)}`
        // 冷热分档：组内任一引用项目缺 build info = 该组要冷建闭包 → 细切；全暖 = 单量子（不回归）。
        const cold = forceCold || group.some(ref => !referenceIsWarm(root, ref, buildInfos()))
        const chunks = cold ? chunkColdGroup(group) : [group]
        chunks.forEach((chunk, chunkPosition) => {
          const chunkName = chunks.length === 1 ? '' : ` chunk ${String(chunkPosition + 1)}/${String(chunks.length)}`
          const label = `${step.label} refs group ${groupName}${chunkName}`
          quanta.push({
            id: chunks.length === 1
              ? `${step.id}-g${String(position + 1)}`
              : `${step.id}-g${String(position + 1)}c${String(chunkPosition + 1)}`,
            label,
            display: `tsc -b <${face} refs group ${groupName}${chunkName}>`,
            command: step.command,
            args: [...prefix, ...chunk],
            cold,
          })
        })
      })
      continue
    }
    if (step.id === 'host-bundle' || step.id === 'client-bundle') {
      const face = step.id === 'host-bundle' ? 'host' : 'client'
      const plan = planWorkspaceBatches(face, root)
      plan.forEach((batch, position) => {
        const batchLabel = `${String(position + 1)}/${String(plan.length)}`
        const unit = batch.unit
        quanta.push({
          id: `${step.id}-b${String(position + 1)}`,
          label: `${step.label} batch ${batchLabel}`,
          display: `${step.displayCommand} --env.DSH_TSDOWN_BATCH ${batchLabel}${unit === undefined ? '' : ` --env.DSH_TSDOWN_UNIT ${unit}`}`,
          command: step.command,
          args: [...step.args, '--env.DSH_TSDOWN_BATCH', batchLabel, ...(unit === undefined ? [] : ['--env.DSH_TSDOWN_UNIT', unit])],
        })
      })
      continue
    }
    quanta.push({
      id: step.id,
      label: step.label,
      display: step.displayCommand,
      command: step.command,
      args: [...step.args],
    })
  }
  if (quanta.length === 0) throw new Error(`compile-referenced-projects: mode ${mode} produced no quanta`)
  return quanta
}

/** Read-only self-check: print the quantum plan without entering the gate or running anything. */
function printQuanta(root: string, mode: CliMode, forceCold: boolean): void {
  const quanta = quantaForMode(root, mode, forceCold)
  console.log(`[build:lib] ${mode}: ${String(quanta.length)} quanta${forceCold ? ' (cold 粒度强制)' : ''}`)
  for (const [position, quantum] of quanta.entries()) {
    const grade = quantum.cold === undefined ? '-' : quantum.cold ? 'cold' : 'warm'
    const head = `${String(position + 1)}/${String(quanta.length)} | ${quantum.id} | ${quantum.display}`
    console.log(`${head} | args=${String(quantum.args.length)} | ${grade}`)
  }
}

/**
 * Create this run's quantum scratch directory and keep it **non-empty** for the whole
 * build (sweep-quanta-race-1211).
 *
 * The `.tmp` sweeper (m-note `scripts/dsh/duty-inventory.py` `sweep_tmp_root`, one tick
 * ≈20min) rmdirs **any** empty directory it meets: no age exemption, no owner check. A
 * quantum leaves `crp-quanta/<pid>` empty for its entire duration — the spec file is
 * unlinked at quantum start (`runQuantum`) and `result-N.json` only lands at quantum end
 * — so a sweep tick used to delete the directory out from under a running build and the
 * result write died with ENOENT (measured 2026-12-10 23:13:43 / 23:33:58 CST: journal
 * `[sweep] 删除空目录 …crp-quanta\{8256,13936}` ↔ `build:lib` rc=1).
 *
 * A permanent `keep` file makes `os.rmdir` fail for the whole build (non-empty = alive —
 * the same mechanism the discovering session's per-second sentinel used, now owned by the
 * builder instead of by a session, so it cannot outlive its inventor). It leaves together
 * with `runDir` in `runBatched`'s `finally`; a crashed build's leftover is reclaimed by
 * the sweeper once the file ages past its 30d file threshold. The mkdir→keep window is
 * closed by a bounded retry so even that microsecond race cannot strand the build.
 * @param runDir - Absolute path of the `.tmp/crp-quanta/<pid>` directory to create.
 */
function createRunDir(runDir: string): void {
  for (let attempt = 0; ; attempt++) {
    mkdirSync(runDir, { recursive: true })
    try {
      writeFileSync(resolve(runDir, 'keep'), '', 'utf8')
      return
    } catch (error) {
      if (attempt >= 2 || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

/**
 * Run one mode as a serial chain of quantum children.
 *
 * The driver itself never takes the lock: every child queues on its own, so
 * `history.log` records `release pid=A` followed by `acquire pid=B` between
 * quanta (锁易主证据, `heavy-io-jobs.md` §三.1). The first failing quantum stops
 * the chain with the same error shape the single-process run threw.
 * @param root - Repository root containing the compiler and bundle configurations.
 * @param mode - Selected CLI mode.
 * @param forceCold - Plan every reference group at the cold granularity (see `quantaForMode`).
 * @throws The first failed quantum's error; later quanta do not start.
 */
function runBatched(root: string, mode: CliMode, forceCold: boolean): void {
  const quanta = quantaForMode(root, mode, forceCold)
  const runDir = resolve(root, '.tmp', 'crp-quanta', String(process.pid))
  createRunDir(runDir)
  const command = `tsx scripts/compile-referenced-projects.ts ${mode}`
  console.log(`[build:lib] ${mode}: ${String(quanta.length)} quanta (lib-shard-1209 分批)`)
  const startedAt = Date.now()
  const results: QuantumResult[] = []
  let failure: Error | undefined
  try {
    for (const [position, quantum] of quanta.entries()) {
      const index = position + 1
      const specFile = resolve(runDir, `spec-${String(index)}.json`)
      const resultFile = resolve(runDir, `result-${String(index)}.json`)
      writeFileSync(specFile, JSON.stringify({ mode, index, total: quanta.length, ...quantum } satisfies QuantumSpec), 'utf8')
      const quantumStartedAt = Date.now()
      console.log(`[build:lib] quantum ${String(index)}/${String(quanta.length)} ${quantum.id} START ${new Date().toISOString()} :: ${quantum.display}`)
      const child = spawnSync(process.execPath, [
        '--import', import.meta.resolve('tsx/esm'),
        fileURLToPath(import.meta.url), mode, '--spec', specFile,
      ], { cwd: root, stdio: 'inherit', env: process.env })
      const seconds = Number(((Date.now() - quantumStartedAt) / 1000).toFixed(1))
      const status = child.status ?? (child.signal === null ? 1 : 128)
      const result = readResult(resultFile)
      rmSync(specFile, { force: true })
      rmSync(resultFile, { force: true })
      const peak = result?.peak
      results.push({
        id: quantum.id,
        exitCode: status,
        seconds: result?.seconds ?? seconds,
        ...(peak === undefined ? {} : { peak }),
      })
      console.log(`[build:lib] quantum ${String(index)}/${String(quanta.length)} ${quantum.id} END exit=${String(status)} ${String(result?.seconds ?? seconds)}s${formatPeak(result?.peak)}`)
      if (status !== 0) {
        const { freeMb, floorMb } = memorySnapshot(process.env)
        recordDie(process.env, 'exit', command, { path: child.signal === null ? 'normal' : 'killed', exitCode: status, freeMb, floorMb, quantum: quantum.id })
        failure = new Error(`compile-referenced-projects: ${quantum.label} exited with ${String(status)}`)
        break
      }
    }
    if (failure === undefined) {
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', command, { path: 'normal', exitCode: 0, freeMb, floorMb, quanta: quanta.length })
    }
  } finally {
    rmSync(runDir, { recursive: true, force: true })
  }
  printResultTable(mode, results, startedAt)
  if (failure !== undefined) throw failure
}

/**
 * Run exactly one quantum: queue for the machine lock, execute, leave a
 * die-log `exit` line with a memory snapshot, release.
 * @param root - Repository root containing the compiler and bundle configurations.
 * @param specFile - Path of the spec file the driver wrote for this quantum.
 * @throws If the spec is missing/invalid, the quantum index is out of range, or
 *   the step exits non-zero.
 */
async function runQuantum(root: string, specFile: string): Promise<void> {
  if (!existsSync(specFile)) throw new Error(`compile-referenced-projects: quantum spec not found: ${specFile}`)
  const spec = JSON.parse(readFileSync(specFile, 'utf8')) as QuantumSpec
  rmSync(specFile, { force: true })
  const command = `${spec.display} [build:lib ${spec.mode} ${String(spec.index)}/${String(spec.total)}]`
  const lease = await enterHeavyIoGate(command, process.env, { ownerCommand: OWNER_COMMAND })
  const onSignal = (signal: NodeJS.Signals): void => {
    const { freeMb, floorMb } = memorySnapshot(process.env)
    recordDie(process.env, 'exit', command, { path: 'killed', signal, freeMb, floorMb, quantum: spec.id })
    void (lease?.release('被杀') ?? Promise.resolve()).finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : 143)
    })
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    const startedAt = Date.now()
    const peakDir = process.env.DSH_CRP_PEAK === '1' ? preparePeakDir(root) : undefined
    const stepEnv = peakDir === undefined ? process.env : peakEnv(process.env, root, peakDir)
    const child = spawnSync(spec.command, spec.args, { cwd: root, stdio: 'inherit', env: stepEnv })
    const peak = peakDir === undefined ? undefined : collectPeak(peakDir, process.resourceUsage().maxRSS)
    if (peakDir !== undefined) rmSync(peakDir, { recursive: true, force: true })
    const status = child.status ?? (child.signal === null ? 1 : 128)
    const seconds = Number(((Date.now() - startedAt) / 1000).toFixed(1))
    const { freeMb, floorMb } = memorySnapshot(process.env)
    recordDie(process.env, 'exit', command, {
      path: child.error !== undefined ? 'spawn-error' : child.signal === null ? 'normal' : 'killed',
      exitCode: status,
      freeMb,
      floorMb,
      quantum: spec.id,
      ...(peak === undefined ? {} : { peakKb: peak.maxKb }),
    })
    if (child.error !== undefined) throw child.error
    if (status !== 0) throw new Error(`compile-referenced-projects: ${spec.label} exited with ${String(status)}`)
    writeFileSync(resolve(dirname(specFile), `result-${String(spec.index)}.json`), JSON.stringify({
      id: spec.id, exitCode: status, seconds, ...(peak === undefined ? {} : { peak }),
    } satisfies QuantumResult), 'utf8')
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await lease?.release('正常收口')
  }
}

/** Directory holding one quantum's peak probe files (one quantum = one process = one pid). */
function preparePeakDir(root: string): string {
  const directory = resolve(root, '.tmp', 'crp-peak', String(process.pid))
  mkdirSync(directory, { recursive: true })
  writeFileSync(resolve(root, '.tmp', 'crp-peak', 'preload.cjs'), PEAK_PRELOAD, 'utf8')
  return directory
}

/**
 * Environment for a peak-measured step: every node process the step starts
 * (including `pnpm exec` grandchildren) preloads a reporter that writes its own
 * `maxRSS` on exit, so the reading covers the whole quantum tree without a
 * poller. Validated approach = `mainline-split-1130` `.tmp/peak-verify.ps1`
 * (preload `maxRSS` vs PowerShell `PeakWorkingSet64` 同值 455.8MB).
 * @param base - Parent environment.
 * @param root - Repository root holding `.tmp/crp-peak/preload.cjs`.
 * @param directory - This quantum's peak output directory.
 * @returns A copy of the environment with `NODE_OPTIONS --require` and the output dir set.
 */
function peakEnv(base: NodeJS.ProcessEnv, root: string, directory: string): NodeJS.ProcessEnv {
  const preload = resolve(root, '.tmp', 'crp-peak', 'preload.cjs').replaceAll('\\', '/')
  const flag = `--require ${preload.includes(' ') ? `"${preload}"` : preload}`
  const existing = base.NODE_OPTIONS
  return { ...base, NODE_OPTIONS: existing === undefined || existing.trim() === '' ? flag : `${existing} ${flag}`, DSH_CRP_PEAK_DIR: directory }
}

/**
 * Collect the peak readings a quantum's node processes left behind.
 * The lock-holding quantum process itself joins the reading (`selfKb`): it is
 * part of the quantum even though only the step's tree is preloaded, so
 * `sumKb` stays a conservative bound of the whole quantum.
 * @param directory - The quantum's peak output directory.
 * @param selfKb - `maxRSS` of this (holder) process in KB.
 * @returns The reading, or `undefined` when nothing reported.
 */
function collectPeak(directory: string, selfKb: number): PeakReading | undefined {
  const files = existsSync(directory) ? readdirSync(directory).filter(name => name.startsWith('peak-') && name.endsWith('.json')) : []
  if (files.length === 0 && selfKb <= 0) return undefined
  let maxKb = selfKb
  let sumKb = selfKb
  for (const name of files) {
    try {
      const reading = JSON.parse(readFileSync(resolve(directory, name), 'utf8')) as { kb?: number }
      const kb = typeof reading.kb === 'number' ? reading.kb : 0
      maxKb = Math.max(maxKb, kb)
      sumKb += kb
    } catch {
      // A truncated report from a killed process must not hide the other readings.
    }
  }
  return { maxKb, sumKb, processes: files.length + 1 }
}

/** Preloaded by `NODE_OPTIONS` in every node process of a peak-measured quantum. */
const PEAK_PRELOAD = `const fs = require('node:fs')
const path = require('node:path')
process.on('exit', () => {
  try {
    const dir = process.env.DSH_CRP_PEAK_DIR
    if (!dir) return
    fs.writeFileSync(path.join(dir, 'peak-' + process.pid + '.json'), JSON.stringify({ pid: process.pid, kb: process.resourceUsage().maxRSS }))
  } catch {}
})
`

/** Read a quantum result file written by its child; missing file = `undefined`. */
function readResult(resultFile: string): QuantumResult | undefined {
  try {
    return JSON.parse(readFileSync(resultFile, 'utf8')) as QuantumResult
  } catch {
    return undefined
  }
}

/** ` peak=…MB` suffix for a progress line. */
function formatPeak(peak: PeakReading | undefined): string {
  return peak === undefined ? '' : ` peak=${formatMb(peak.maxKb * 1024)}(sum ${formatMb(peak.sumKb * 1024)}, n=${String(peak.processes)})`
}

/** Bytes → `1234.5MB`. */
function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

/** Final per-quantum table: the acceptance reading for 单量子峰值 (lib-shard-1209 机检②). */
function printResultTable(mode: CliMode, results: readonly QuantumResult[], startedAt: number): void {
  const seconds = Math.round((Date.now() - startedAt) / 1000)
  console.log(`[build:lib] table ${mode} (measured ${new Date().toISOString()}, wall ${String(seconds)}s)`)
  console.log('[build:lib] | # | quantum | exit | seconds | peakMax | peakSum | procs |')
  for (const [position, result] of results.entries()) {
    console.log(
      `[build:lib] | ${String(position + 1)} | ${result.id} | ${String(result.exitCode)} | ${String(result.seconds)}`
      + ` | ${result.peak === undefined ? '-' : formatMb(result.peak.maxKb * 1024)}`
      + ` | ${result.peak === undefined ? '-' : formatMb(result.peak.sumKb * 1024)}`
      + ` | ${result.peak === undefined ? '-' : String(result.peak.processes)} |`,
    )
  }
}

if (import.meta.main) {
  const usage = 'compile-referenced-projects: expected exactly one mode: host, client, host-contracts, or host-libraries'
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      cold: { type: 'boolean', default: false },
      'list-quanta': { type: 'boolean', default: false },
      spec: { type: 'string' },
    },
  })
  const [mode] = positionals
  if (positionals.length !== 1 || !isCliMode(mode)) throw new Error(usage)
  const root = resolve(import.meta.dirname, '..')
  if (values['list-quanta']) {
    printQuanta(root, mode, values.cold)
  } else if (values.spec !== undefined) {
    await runQuantum(root, values.spec)
  } else {
    runBatched(root, mode, values.cold)
  }
}

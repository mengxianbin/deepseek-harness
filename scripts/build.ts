/**
 * Build repository artifacts, type-check the aggregate test and script programs, or both.
 *
 * `--scope artifacts` emits every artifact and binds the client outputs to their public environment;
 * `--scope check` type-checks only the Host and Client aggregate programs against the package
 * declarations already on disk; the default runs both step sets as one dependency graph, so the
 * aggregate checks overlap the remaining artifact steps. `--scope typecheck` (`pnpm run typecheck`)
 * generates Typert declarations before package compilation, then type-checks every package project
 * and both aggregate programs without bundling. `--scope check-split` (`pnpm run build:check-split`)
 * runs the 32-quantum split driver of `typecheck:split` under this process's own gate lease —
 * the auto-build check face (auto-build-check-split-1201): one lock quantum per slice, `yieldStage`
 * between quanta, peak table on stdout, so no single hold reaches the floor-tier kill window.
 */

import { existsSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  CLIENT_BUILD_RECORD_PATH,
  CLIENT_BUILD_PROFILE_SELECTOR,
  clientBuildProcessEnvironment,
  repositoryClientBuildEnvironment,
  resolveClientBuildEnvironment,
  writeClientBuildRecord,
} from './client-build-environment.ts'
import { aggregateBuildArgs, aggregateCheckArgs, contractSteps, libraryBuildSteps } from './compile-referenced-projects.ts'
import { memorySnapshot, recordDie } from './die-log.ts'
import { enterHeavyIoGate } from './heavy-io-gate.ts'
import type { LibraryStep } from './compile-referenced-projects.ts'
import { beginBuild, endBuild, STAMP_ACTIVE_ENV } from './restart-signal/build-stamp.ts'
import { currentToolchain, readStartStamp, writeFailedStamp } from './restart-signal/manifest.ts'
import { formatVersionLabel } from '../packages/client/ui-settings-general/src/restart.ts'
import { pnpmCommand } from './release/process.ts'
import { defaultParallelism, describeDefaultParallelism } from './parallelism.ts'
import { runAggregate } from './run-gates.ts'
import type { AggregateHooks, Gate } from './run-gates.ts'
import { runSplitQuanta } from './typecheck-split.ts'
import { planWorkspaceBatches } from './workspace-batches.ts'

/**
 * Steps one build invocation runs: every artifact and check, only artifacts, only aggregate checks,
 * every type check with the generated Typert declarations it needs, or the 32-quantum split check.
 * `shard` (artifacts-shard-run-1222) = the artifacts gate graph under the分片 form: the package
 * key `build:artifacts:shard` runs it, it declares stage-split so every gate boundary re-queues
 * the machine lock, and `--batch <i/n>` narrows one invocation to a single workspace batch.
 */
export type BuildScope = 'complete' | 'artifacts' | 'shard' | 'check' | 'typecheck' | 'check-split'

/** Parsed command-line selection of one build invocation. */
export interface BuildArguments {
  readonly scope: BuildScope
  /** Client build profile requested by `--profile`; `complete` and `artifacts` scopes only. */
  readonly profile: string | undefined
  /** Run build steps without overlap, including when a concurrency override is set. */
  readonly serial: boolean
  /** `--batch <i/n>` narrows an artifacts-family run to one planned workspace batch (外批入口). */
  readonly batch: string | undefined
}

/** Scopes whose gate graph carries planned workspace batches (`--batch` applies). */
const BATCH_SCOPES: ReadonlySet<BuildScope> = new Set(['complete', 'artifacts', 'shard'])

/**
 * Parse the build command line.
 * @param args - Arguments after the script path.
 * @returns The selected scope, requested client build profile, and optional batch selection.
 * @throws If an option is unknown, the scope is not `artifacts`, `shard`, `check`, `check-split`, or
 *   `typecheck`, `--profile` accompanies a check-style scope, or `--batch` accompanies a scope
 *   without workspace batches.
 */
export function parseBuildArguments(args: readonly string[]): BuildArguments {
  const { values } = parseArgs({
    args: [...args],
    options: {
      profile: { type: 'string' },
      scope: { type: 'string' },
      serial: { type: 'boolean', default: false },
      batch: { type: 'string' },
    },
    allowPositionals: false,
  })
  if (values.scope !== undefined && values.scope !== 'artifacts' && values.scope !== 'shard' && values.scope !== 'check' && values.scope !== 'typecheck' && values.scope !== 'check-split') {
    throw new Error(`build: --scope must be artifacts, shard, check, check-split, or typecheck, got ${JSON.stringify(values.scope)}; omit it for the complete build`)
  }
  const scope: BuildScope = values.scope ?? 'complete'
  if ((scope === 'check' || scope === 'typecheck' || scope === 'check-split') && values.profile !== undefined) {
    throw new Error(`build: --profile selects artifact values and does not apply to --scope ${scope}`)
  }
  if (values.batch !== undefined && !BATCH_SCOPES.has(scope)) {
    throw new Error(`build: --batch selects a workspace batch and only applies to the artifacts-family scopes, got --scope ${scope}`)
  }
  return { scope, profile: values.profile, serial: values.serial, batch: values.batch }
}

/**
 * Construct the build steps of one scope as a gate dependency graph.
 * Artifact steps generate Typert from source before Host compilation, then bundle Host,
 * Desktop, and Client artifacts before Web. Native output also precedes Host compilation.
 * The typecheck scope generates Typert before compiling Host and Client packages; it writes no
 * bundle. In complete scope each aggregate check waits only for its own face's package
 * compilation; alone, the checks have no predecessors and read whatever declarations already
 * exist. Every scope serializes its two aggregate checks (`client-check` waits for `host-check`):
 * both run `tsc` with a heap cap, and overlapping them inside one machine-gate hold broke a
 * 16 GB machine — twice (2026-11-13 typecheck scope with 8 GiB heaps; 2026-11-16 complete scope
 * with the same overlap, user-directed fix extending the serial edge to all scopes — source
 * compiles stay chained as before). The typecheck scope checks aggregates in build mode, which
 * skips a program whose tsbuildinfo is current; the other scopes use project mode, which compiles
 * no reference.
 * @param root - Repository root containing the compiler and bundle configurations.
 * @param scope - Steps to include.
 * @param environment - Environment overlay applied to every step; the parent value of a key mapped to `undefined` is removed.
 * @param serial - Whether each step must wait for the preceding step in report order.
 * @param batchFilter - `--batch <i/n>`: keep only the workspace-batch gate with that
 *   `--env.DSH_TSDOWN_BATCH` label and drop its `needs` (外批入口, artifacts-shard-run-1222 —
 *   single-batch invocation for readings/复测; prerequisite outputs are expected on disk).
 * @returns The gate graph in report order.
 * @throws If an aggregate configuration is invalid, or `--batch` matches no planned batch.
 */
export function buildGates(
  root: string,
  scope: BuildScope,
  environment: Readonly<Record<string, string | undefined>> = {},
  serial = false,
  batchFilter?: string,
): Gate[] {
  const env = { ...environment }
  const gates: Gate[] = []
  if (scope === 'complete' || scope === 'artifacts' || scope === 'shard') {
    // Serialise the native addon behind Typert (treepeak-web-tsc-1222 ①,
    // ask q-batch3-lever 按推荐 2026-12-24): the two were chain heads that
    // overlapped, and their transition ticks were the measured full-run peak
    // floor (195↔363 MB tree RSS). Typert-first keeps the frame tick at the
    // chain-only floor; host-src already needs both.
    gates.push(pnpmGate('native', 'native addon', ['run', 'build:native-system'], ['host-typert'], env))
    let hostBundleLast = 'host-src'
    let clientBundleLast = 'client-src'
    for (const step of libraryBuildSteps(root, 'all')) {
      if (step.id === 'host-bundle' || step.id === 'client-bundle') {
        // One gate per planned workspace batch, chained serially: the batches
        // of one face never overlap, so the leg's tree never stacks two
        // tsdown processes, and the next step waits for the last batch. The
        // shared plan puts each heavy member alone in its own batch, so no
        // single gate inherits that member's full in-process cost
        // (artifacts-tsdown-split-1202).
        const plan = planWorkspaceBatches(step.id === 'host-bundle' ? 'host' : 'client', root)
        let previous = step.id === 'host-bundle' ? 'host-src' : 'client-src'
        for (let index = 1; index <= plan.length; index++) {
          const batch = plan[index - 1]
          if (batch === undefined) throw new Error(`tsdown: batch ${String(index)} missing from ${step.id} plan`)
          const batchId = `${step.id}-${String(index)}`
          const batchLabel = `${String(index)}/${String(plan.length)}`
          const unit = batch?.unit
          const unitFlag = unit === undefined ? '' : ` --env.DSH_TSDOWN_UNIT ${unit}`
          gates.push({
            id: batchId,
            label: `${step.label} ${batchLabel}`,
            displayCommand: `${step.displayCommand} --env.DSH_TSDOWN_BATCH ${batchLabel}${unitFlag}`,
            command: step.command,
            args: [...step.args, '--env.DSH_TSDOWN_BATCH', batchLabel, ...(unit === undefined ? [] : ['--env.DSH_TSDOWN_UNIT', unit])],
            needs: [previous],
            env,
          })
          previous = batchId
        }
        if (step.id === 'host-bundle') hostBundleLast = previous
        else clientBundleLast = previous
      } else if (step.id === 'desktop-bundle') {
        gates.push(libraryGate(step, step.needs.map(id => (id === 'host-bundle' ? hostBundleLast : id)), env))
      } else {
        gates.push(libraryGate(step, step.id === 'host-src' ? ['native', ...step.needs] : step.needs, env))
      }
    }
    gates.push(viteWebGate(root, [clientBundleLast], env))
  }
  if (scope === 'typecheck') {
    for (const step of contractSteps(root, 'all')) gates.push(libraryGate(step, step.needs, env))
  }
  // shard mirrors the artifacts leg exactly: no aggregate checks (they belong
  // to the check / check-split legs). Only check-family scopes carry them.
  if (scope !== 'artifacts' && scope !== 'shard') {
    for (const face of ['host', 'client'] as const) {
      gates.push({
        id: `${face}-check`,
        label: `${face} aggregate check`,
        displayCommand: `tsc ${scope === 'typecheck' ? '-b' : '-p'} tsconfig.${face}.json`,
        command: process.execPath,
        args: scope === 'typecheck' ? aggregateBuildArgs(face) : aggregateCheckArgs(face),
        needs: scope === 'check'
          ? (face === 'client' ? ['host-check'] : [])
          : face === 'client' ? [`${face}-src`, 'host-check'] : [`${face}-src`],
        env,
      })
    }
  }
  if (batchFilter !== undefined) {
    const selected = gates.filter((gate) => {
      const at = gate.args.indexOf('--env.DSH_TSDOWN_BATCH')
      return at !== -1 && gate.args[at + 1] === batchFilter
    })
    if (selected.length === 0) {
      throw new Error(`build: --batch ${batchFilter} matched no workspace batch (expected a label like 3/10)`)
    }
    return selected.map(gate => ({ ...gate, needs: [] }))
  }
  if (serial) {
    return gates.map((gate, index) => {
      const previous = gates[index - 1]
      return previous === undefined ? gate : { ...gate, needs: [...new Set([...(gate.needs ?? []), previous.id])] }
    })
  }
  return gates
}

function libraryGate(step: LibraryStep, needs: readonly string[], env: Record<string, string | undefined>): Gate {
  return {
    id: step.id,
    label: step.label,
    displayCommand: step.displayCommand,
    command: step.command,
    args: [...step.args],
    needs: [...needs],
    env,
  }
}

function pnpmGate(
  id: string,
  label: string,
  args: readonly string[],
  needs: readonly string[],
  env: Record<string, string | undefined>,
): Gate {
  const [command, ...prefix] = pnpmCommand()
  return { id, label, displayCommand: `pnpm ${args.join(' ')}`, command, args: [...prefix, ...args], needs: [...needs], env }
}

/**
 * Web build gate (treepeak-web-tsc-1222): spawn vite itself instead of the
 * legacy `pnpm run build:web` → inner gate → `pnpm --filter` → build-stamp
 * chain. Under the artifacts scope build-stamp is a pure passthrough
 * (`STAMP_ACTIVE=1`; its begin/end bookkeeping belongs to this process), so
 * that chain only stacked pnpm / tsx loader memory on the miss path — the four
 * wrappers measured 494.8 MB of the 1836.1 MB web peak in the 2026-12-20
 * profile. vite resolves its config from the positional root, and nothing it
 * reads is pnpm-injected (`npm_*` entries or the `.bin` PATH): the DSH_CLIENT_*
 * defines ride this gate's environment exactly as they rode the pnpm chain.
 * @param root - Repository root containing `apps/web`.
 * @param needs - Gate ids that must settle before the web build starts.
 * @param env - Environment overlay applied to this step; a parent value mapped to `undefined` is removed.
 * @returns The web gate running vite under this process's Node.
 * @throws If no installed vite bin exists in the workspace.
 */
function viteWebGate(
  root: string,
  needs: readonly string[],
  env: Record<string, string | undefined>,
): Gate {
  const bin = [
    resolve(root, 'apps/web/node_modules/vite/bin/vite.js'),
    resolve(root, 'node_modules/vite/bin/vite.js'),
  ].find(candidate => existsSync(candidate))
  if (bin === undefined) throw new Error('web gate: vite bin missing (apps/web/node_modules/vite or node_modules/vite); run pnpm install')
  return {
    id: 'web',
    label: 'Web build',
    displayCommand: 'vite build apps/web',
    command: process.execPath,
    args: [bin, 'build', resolve(root, 'apps/web')],
    needs: [...needs],
    env,
  }
}

/**
 * Express a complete child environment as an overlay on the parent environment.
 * @param parent - Environment the gate executor merges the overlay into.
 * @param child - Complete environment every step must observe.
 * @returns `child` plus an `undefined` entry for each parent key it omits.
 */
function environmentOverlay(parent: NodeJS.ProcessEnv, child: NodeJS.ProcessEnv): Record<string, string | undefined> {
  return { ...Object.fromEntries(Object.keys(parent).map(name => [name, undefined])), ...child }
}

async function main(): Promise<number> {
  // tsdown.config.ts loads only through Node type stripping (`--config-loader native`); this names the cause before tsdown fails.
  if (!process.features.typescript) {
    throw new Error('build: Node.js TypeScript type stripping is unavailable in this Node.js process; remove --no-experimental-strip-types from NODE_OPTIONS or use a Node.js build with TypeScript support')
  }
  const { scope, profile, serial, batch } = parseBuildArguments(process.argv.slice(2))
  const root = resolve(import.meta.dirname, '..')
  // 分片形按片让位（artifacts-shard-run-1222）：scope `shard` 在未显式设置时把时间片
  // 预算钉 0 = 每个门边界必走 yieldStage 的「release → 回队尾 → 重拿」——probe 行按
  // 持闸段分行（本形键攒轻相/单批读数），整跑树峰行归各门 display 键（treepeak 面）。
  // 显式 DSH_HEAVY_IO_TIMESLICE_BUDGET_MS 照旧尊重（覆盖通道不变）。
  if (scope === 'shard' && process.env.DSH_HEAVY_IO_TIMESLICE_BUDGET_MS === undefined) {
    process.env.DSH_HEAVY_IO_TIMESLICE_BUDGET_MS = '0'
  }
  // 纯排队 sink（2026-11-12 定稿）：build 全 scope 在真实入口进机器级锁——包
  // package.json 拦不住裸 `tsx scripts/build.ts --scope typecheck`（18:47 打穿
  // 的洞），sink 才是入口级封堵。CI / DSH_HEAVY_IO=0 / 嵌套持锁照旧透传。
  // 阶段化（heavy-io-stage-split-1129）：typecheck/check 两 scope 的门图本为
  // 链式，声明为阶段链（门间 yieldStage = 释放→回队列→再取），其余 scope 保持
  // 整段（并行门图不可让出）；裸 complete 形未声明 → 入闸 nudge 指路 package
  // key 的拆分形。显式 DSH_GATE_CONCURRENCY>1 时退回整段现状。
  const command = `scripts/build.ts${process.argv.slice(2).map(arg => ` ${arg}`).join('')}`
  const stageCapable = scope === 'typecheck' || scope === 'check' || scope === 'check-split' || scope === 'shard'
  const concurrencyOverride = process.env.DSH_GATE_CONCURRENCY
  const parallelOverride = concurrencyOverride !== undefined && concurrencyOverride !== ''
    && Number(concurrencyOverride) > 1
  const stageSplitRequested = stageCapable && !parallelOverride
  const lease = await enterHeavyIoGate(command, process.env, {
    declared: scope !== 'complete',
    staged: stageSplitRequested,
    // Family stability (design §六): every yieldStage re-acquire rewrites
    // owner.json, so pin the ORIGINAL aggregate command — watchdog tiers off it
    // (`--scope typecheck` = full-typecheck tHard=12952s vs a stage's
    // `tsc -b …` = typecheck tHard=258s; drifting would push cold stages into
    // the hot tier kill, the exact regression the design forbids).
    ownerCommand: command,
  })
  // Death record for the aggregate holder itself (heavyio-silentdeath-1128 ·
  // 腿①): a signal reaching this process means the build/typecheck aggregate is
  // going down mid-run — write the exit line first (the process may never come
  // back), then release the lock with reason=被杀 so the queue sees a named
  // release instead of a stale owner.
  const onSignal = (signal: NodeJS.Signals): void => {
    const { freeMb, floorMb } = memorySnapshot(process.env)
    recordDie(process.env, 'exit', command, { path: 'killed', signal, freeMb, floorMb })
    void (lease?.release('被杀') ?? Promise.resolve()).finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : 143)
    })
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    return await executeBuild(scope, profile, serial, batch, root, lease, stageSplitRequested)
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await lease?.release()
  }
}

async function executeBuild(
  scope: BuildScope,
  profile: string | undefined,
  serial: boolean,
  batch: string | undefined,
  root: string,
  lease: Awaited<ReturnType<typeof enterHeavyIoGate>>,
  stageSplitRequested: boolean,
): Promise<number> {
  const name = scope === 'complete' ? 'build' : scope === 'typecheck' ? 'typecheck' : `build:${scope}`
  const budget = defaultParallelism()
  const workers = (gates: readonly Gate[]) => ({
    workers: serial ? 1 : Math.min(gates.length, budget),
    source: serial ? '--serial' : describeDefaultParallelism(),
  })
  // Split check face (auto-build-check-split-1201): this process holds the gate
  // lease itself, so the 32 quanta can yieldStage between slices — one lock
  // quantum each, never one long aggregate hold. The aggregate gates below stay
  // untouched for the classic `check` / `typecheck` scopes.
  if (scope === 'check-split') {
    return await runSplitQuanta(lease)
  }
  if (scope === 'check' || scope === 'typecheck') {
    const gates = buildGates(root, scope, {}, serial)
    // Stage-split (heavy-io-stage-split-1129): one machine-lock quantum per
    // gate — release → fair queue → re-acquire between gates. Only legal with
    // a single worker (a quiescent boundary) and a live lease; CI / held
    // passthroughs and an explicit parallel override keep today's behavior.
    const stageSplit = stageSplitRequested && lease !== undefined
    const plan = stageSplit
      ? { workers: 1, source: 'stage-split (heavy-io-stage-split-1129)' }
      : workers(gates)
    let firstGate = true
    const heldLease = lease
    const hooks: AggregateHooks | undefined = stageSplit && heldLease !== undefined
      ? {
        beforeGate: async (gate: Gate): Promise<void> => {
          if (firstGate) {
            firstGate = false
            return
          }
          await heldLease.yieldStage(gate.displayCommand)
        },
      }
      : undefined
    return runAggregate(name, gates, plan, hooks)
  }

  const repositoryEnvironment = repositoryClientBuildEnvironment(root, process.env)
  const clientEnvironment = resolveClientBuildEnvironment(repositoryEnvironment, profile ?? process.env[CLIENT_BUILD_PROFILE_SELECTOR])
  // Restart-signal stamp: this process owns the artifact build's opening and
  // closing steps, and the marker turns every stamped script a gate spawns
  // (build:web, the desktop bundle) into a passthrough of this owner.
  const marker = process.env[STAMP_ACTIVE_ENV]
  const ownsStamp = marker === undefined || marker === '' || marker === '0'
  const stampedLabel = ownsStamp ? beginBuild(root, ['host', 'client']) : undefined
  // E案生效版本: the opening step's frozen label rides this build's own child
  // environment — the exact key the bundlers inline as
  // `process.env.DSH_CLIENT_VERSION_LABEL` (the page's `page …` seat). A
  // nested owner passes the OUTER capture through instead of losing it to
  // clientBuildProcessEnvironment's DSH_CLIENT_* strip.
  const effectiveVersion = stampedLabel === undefined
    ? process.env.DSH_CLIENT_VERSION_LABEL
    : formatVersionLabel(stampedLabel)
  const childEnvironment = {
    ...clientBuildProcessEnvironment(process.env, clientEnvironment),
    [STAMP_ACTIVE_ENV]: '1',
    ...(effectiveVersion === undefined || effectiveVersion === '' ? {} : { DSH_CLIENT_VERSION_LABEL: effectiveVersion }),
  }
  const environment = environmentOverlay(process.env, childEnvironment)
  rmSync(resolve(root, CLIENT_BUILD_RECORD_PATH), { force: true })
  const gates = buildGates(root, scope, environment, serial, batch)
  // 分片形阶段链（artifacts-shard-run-1222）：scope `shard` 声明 staged → 单 worker +
  // 每门前 yieldStage（首门前不放；时间片预算已钉 0 → 每个边界 release → 回队 → 重拿）。
  // probe 行按持闸段分行 = 本形键攒轻相/单批读数、整跑树峰归各门 display 键；钩子形与
  // check/typecheck 的 heavy-io-stage-split-1129 同款。`--batch` 单批直调不走阶段链。
  const shardStaged = scope === 'shard' && stageSplitRequested && lease !== undefined && batch === undefined
  const heldLease = lease
  const plan = shardStaged
    ? { workers: 1, source: 'stage-split (artifacts-shard-run-1222)' }
    : workers(gates)
  let firstGate = true
  const hooks: AggregateHooks | undefined = shardStaged && heldLease !== undefined
    ? {
      beforeGate: async (gate: Gate): Promise<void> => {
        if (firstGate) {
          firstGate = false
          return
        }
        await heldLease.yieldStage(gate.displayCommand)
      },
    }
    : undefined
  const exitCode = await runAggregate(name, gates, plan, hooks)
  if (exitCode !== 0) {
    // Restart-signal failure record: the closing step never runs on a failed
    // aggregate, so this owner records the failure over the start capture.
    if (ownsStamp) {
      const start = readStartStamp(root)
      if (start !== undefined) {
        writeFailedStamp(root, {
          version: 1,
          kind: 'harness-failed',
          time: new Date().toISOString(),
          faces: start.faces,
          sStart: start.sStart,
          exitCode,
          toolchain: currentToolchain(),
        })
      }
    }
    return exitCode
  }
  if (ownsStamp) endBuild(root)
  const record = writeClientBuildRecord(root, clientEnvironment)
  console.log(
    `build: recorded ${String(record.artifacts.fileCount)} client artifact(s) with ${String(Object.keys(record.environment).length)} public value(s)`,
  )
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = await main()
  } catch (error) {
    // Crash path (heavyio-silentdeath-1128): a config/parse error before any
    // aggregate line exists would exit with a stack and no machine-checkable
    // death line. Record cause + memory snapshot, then rethrow so the visible
    // stack and non-zero exit behave exactly as before.
    const { freeMb, floorMb } = memorySnapshot(process.env)
    recordDie(process.env, 'exit', `scripts/build.ts${process.argv.slice(2).map(arg => ` ${arg}`).join('')}`, {
      path: 'normal',
      exitCode: 1,
      error: (error as Error).message,
      freeMb,
      floorMb,
    })
    throw error
  }
}

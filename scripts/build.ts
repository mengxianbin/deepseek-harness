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

import { rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
// buildband-0101 处置①（2027-01-01）：`--scope check-split` 父进程只走 runSplitQuanta，
// 门图 / 客户端构建 / 聚合跑器的依赖一律改按需动态 import（build-gates.ts 与 executeBuild
// 各分支）——顶层静态链曾把 compile-referenced-projects（顶层 `import ts` = 编译器模块
// 40-70MB 常驻）与 run-gates 传递图拉进 check-split 父进程，父进程半边正是 daily-band
// 探针树峰求和的一半。die-log 与 heavy-io-gate 保持顶层：信号/崩溃记录与闸租约是全
// scope 在场路径（且皆 node 内置 + 本地轻模块）。
import { memorySnapshot, recordDie } from './die-log.ts'
import { enterHeavyIoGate } from './heavy-io-gate.ts'
import type { AggregateHooks, Gate } from './run-gates.ts'
import { defaultParallelism, describeDefaultParallelism } from './parallelism.ts'
import { runSplitQuanta } from './typecheck-split.ts'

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
  // buildband-0101 处置①：check-split 已提前 return，门图模块到此刻才装载——
  // 顶层静态 import 会把 compile-referenced-projects（`import ts` = 编译器常驻）
  // 与 run-gates 传递图拉进 check-split 父进程。
  const { buildGates } = await import('./build-gates.ts')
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
    const { runAggregate } = await import('./run-gates.ts')
    return runAggregate(name, gates, plan, hooks)
  }

  // buildband-0101 处置①：客户端构建族依赖（build-stamp / manifest / 版本标签 /
  // client-build-environment）与聚合跑器同样改按需装载——本块只在 artifacts /
  // complete / shard 路径到达，check-split 与 check/typecheck 均不触达。
  const {
    CLIENT_BUILD_RECORD_PATH,
    CLIENT_BUILD_PROFILE_SELECTOR,
    clientBuildProcessEnvironment,
    repositoryClientBuildEnvironment,
    resolveClientBuildEnvironment,
    writeClientBuildRecord,
  } = await import('./client-build-environment.ts')
  const { beginBuild, endBuild, STAMP_ACTIVE_ENV } = await import('./restart-signal/build-stamp.ts')
  const { currentToolchain, readStartStamp, writeFailedStamp } = await import('./restart-signal/manifest.ts')
  const { formatVersionLabel } = await import('../packages/client/ui-settings-general/src/restart.ts')
  const { runAggregate } = await import('./run-gates.ts')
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

/**
 * Auto-build executor — the single-instance build executor of build-dispatch
 * ①⑤ (design: m-note `content/tech/ai/dsh/build-dispatch-exec-1113.md`).
 *
 * What this suite pins, in the task's own words:
 *
 * - **单实例（①）**: a second acquire on the same tree finds the kernel handle
 *   busy and the run exits directly WITHOUT re-judging (cold-start double-spawn
 *   cannot construct a second build); a KILLED holder releases the handle
 *   because the kernel owns it — no stale heuristic, no grace window.
 * - **重判（②④）**: the kick carries nothing — the executor re-reads the state
 *   machine's own collected judgment; a stale/absent state file is answered
 *   LOUD (`judge-unavailable`, exit 2), never with a guess.
 * - **stability window / NEED_BUILD[init] defenses / BUILD_FAILED cooldown**
 *   moved here verbatim from the old dispatcher (their old host suite lives on
 *   as the decision cases below).
 * - **failout**: fd capture (files, not pipes), tail folding onto ONE journal
 *   line, success silence for `build-failed` (plus the deliberate `build-done`
 *   audit line), captures removed either way.
 * - **gate defer (auto-build-exit2-defer-1217)**: exit 2 PLUS the heavy-io
 *   gate's `deferred to the nightly window` marker is a benign queueing — it
 *   lands `build-defer`, never `build-failed`/`build-done`, and the run still
 *   exits 0; exit 2 without the marker and every other non-zero exit keep the
 *   verbatim `build-failed` line (不吞真失败).
 * - **heartbeat (⑤③)**: while the execution period is held, `heartbeat` lines
 *   keep landing — a silent window is then an observed silence.
 * - **linked leg account (① linked 腿随迁; fire-preclaim-1207 根修)**: the
 *   in-flight pre-claim books `outcome=building` BEFORE the run, the terminal
 *   failure books `failed` + `failures+1` + `failedAt` after the journal line,
 *   cooldown / stall suppression, the four lamp-readable journal texts
 *   verbatim (`linked-build repo=` / `-failed` / `-done` / `-stall`), and the
 *   cohort-failure loud path.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn as realSpawn } from 'node:child_process'
import type { SpawnOptions } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { defaultAutoBuildJournalLine } from '../packages/client/ui-settings-general/src/auto-build-journal.ts'
import {
  acquireSingleInstance,
  instanceNameFor,
  nightAwareStreamTicket,
  runAutoBuildExec,
  STDERR_CAPTURE_FILE,
  STDOUT_CAPTURE_FILE,
  type CapturedRun,
  type CohortEntry,
  type ExecChild,
} from './auto-build-exec.ts'
import type { RestartSignalFacts, RestartSignalAxisJudgment, RestartSignalJudgment } from '../packages/client/ui-settings-general/src/restart-signal.ts'
import type { RestartSignalReason, RestartSignalState } from '../packages/client/ui-settings-general/src/restart.ts'

function facts(host: string, config = 'cfg', ownFaceMoved?: boolean): RestartSignalFacts {
  return { currentHostFace: host, configStamp: config, ...(ownFaceMoved === undefined ? {} : { ownFaceMoved }) }
}

/** One axis seat of a fixture judgment (five-state-per-axis wire shape,
 * prod-version-mgmt-1211 P1): state + its reason list + the detail every
 * judgment carries. */
function axis(state: RestartSignalState, reasons?: readonly RestartSignalReason[]): RestartSignalAxisJudgment {
  return { state, detail: 'fixture', ...(reasons === undefined ? {} : { reasons }) }
}

/** A judgment parking BOTH axes on the same state — the shape of the old
 * global states (BUILDING / BUILD_FAILED / OK) and of a source gap on either
 * face. `face` rides the facts seat the dispatcher reads. */
function judgment(state: RestartSignalState, face?: string): RestartSignalJudgment {
  const reasons = state === 'NEED_BUILD' ? ['source'] as const : undefined
  return {
    host: axis(state, reasons),
    client: axis(state, reasons),
    detail: 'fixture',
    ...(face === undefined ? {} : { facts: facts(face) }),
  }
}

/** The client-only gap (the old `CLIENT_UPDATED`, now NEED_BUILD['source'] on
 * the client axis alone): host agrees, the client face owes a build. */
function clientGap(face: string): RestartSignalJudgment {
  return {
    host: axis('OK'),
    client: axis('NEED_BUILD', ['source']),
    detail: 'fixture',
    facts: facts(face),
  }
}

/** A baseline-less tree (the old `INIT`, now NEED_BUILD['init'] on both axes). */
function baselineMissing(): RestartSignalJudgment {
  return {
    host: axis('NEED_BUILD', ['init']),
    client: axis('NEED_BUILD', ['init']),
    detail: 'fixture',
  }
}

/** A linked-only NEED_BUILD: this tree's own face agrees (`ownFaceMoved=false`),
 * so no build of this tree can clear it — the per-tree leg owns the rest. */
function linkedOnlyJudgment(): RestartSignalJudgment {
  return {
    host: axis('NEED_BUILD', ['source']),
    client: axis('OK'),
    detail: 'fixture',
    facts: facts('x', 'cfg', false),
  }
}

/** A stub child that replays the two events the executor awaits. */
function stubChild(): ExecChild & { emitError(error: Error): void; emitClose(code: number | null): void } {
  const errorListeners: Array<(error: Error) => void> = []
  const closeListeners: Array<(code: number | null) => void> = []
  return {
    on: (event: 'error' | 'close', listener: never): void => {
      if (event === 'error') errorListeners.push(listener)
      else closeListeners.push(listener)
    },
    emitError: (error: Error): void => { for (const listener of errorListeners) listener(error) },
    emitClose: (code: number | null): void => { for (const listener of closeListeners) listener(code) },
  }
}

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  return root
}

async function waitFor(probe: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!probe()) {
    if (Date.now() > deadline) throw new Error('waitFor: probe never became true')
    await new Promise<void>((done) => { setTimeout(done, 20) })
  }
}

const LINKED_BASE_TIME = '2026-11-01T00:00:00.000Z'
const LINKED_NEXT_TIME = '2026-11-13T00:00:00.000Z'
const OWN_REPO = 'D:/trees/harness'
const DRIFTED_REPO = 'D:/trees/dsh-web'
const BASE = '3'.repeat(64)
const CURR = '4'.repeat(64)

/** One executor over an observable journal, stub launcher and scriptable seams. */
function harness(overrides: Partial<Parameters<typeof runAutoBuildExec>[0]> = {}) {
  const root = overrides.repositoryRoot ?? tempRoot('auto-build-exec-')
  const lines: string[] = []
  const journal = vi.fn<(line: string) => void>((line) => { lines.push(line) })
  const say = vi.fn<(line: string) => void>()
  const warn = vi.fn<(line: string) => void>()
  const children: ReturnType<typeof stubChild>[] = []
  const launch = vi.fn((_command: string, _options: unknown) => {
    const child = stubChild()
    children.push(child)
    return child
  })
  const collect = vi.fn(async (): Promise<RestartSignalJudgment> => judgment('NEED_BUILD', 'h1'))
  const listCohort = vi.fn(async (): Promise<readonly CohortEntry[]> => [])
  // Alignment-gate seam: fixture trees are not git repos, so the suite hands the
  // gate a constant HEAD; the alignment cases below override it per scenario.
  const readGitHead = vi.fn((_repository: string): string => 'fixture-head-0')
  const run = (extra: Partial<Parameters<typeof runAutoBuildExec>[0]> = {}): Promise<number> =>
    runAutoBuildExec({
      repositoryRoot: root,
      stampDirectory: join(root, '.dsh-build'),
      journal,
      say,
      warn,
      launch,
      collect,
      listCohort,
      readGitHead,
      stableMs: 0,
      heartbeatMs: 60_000,
      buildingMarker: () => false,
      ownBaseline: () => false,
      failedMarkerAgeMs: () => undefined,
      ...overrides,
      ...extra,
    })
  return { root, lines, journal, say, warn, children, launch, collect, listCohort, readGitHead, run }
}

/** The linked cohort fixture: own tree + a manifest-less tree + a matched tree
 * + the drifted one — mirrors `signal-cli --list-cohort` shape. */
function cohortFixture(): readonly CohortEntry[] {
  return [
    { repository: OWN_REPO, manifest: { sEnd: { host: BASE }, time: LINKED_BASE_TIME }, current: { host: BASE } },
    { repository: 'D:/trees/no-manifest', manifest: null, current: null },
    { repository: 'D:/trees/in-sync', manifest: { sEnd: { host: BASE }, time: LINKED_BASE_TIME }, current: { host: BASE } },
    { repository: DRIFTED_REPO, manifest: { sEnd: { host: BASE }, time: LINKED_BASE_TIME }, current: { host: CURR } },
  ]
}

/** Write a linked tree's manifest (the stall readings read the real file). */
function writeLinkedManifest(tree: string, time: string): void {
  mkdirSync(join(tree, '.dsh-build'), { recursive: true })
  writeFileSync(join(tree, '.dsh-build', 'restart-stamp.json'), JSON.stringify({
    version: 1, kind: 'dsh-web', time, midBuildDirty: false,
    sStart: { repo: 'r', host: BASE }, sEnd: { repo: 'r', host: BASE },
  }), 'utf8')
}

/** The linked tree the cohort names (created inside the throwaway root). */
function linkedTree(root: string): string {
  const tree = join(root, 'dsh-web')
  writeLinkedManifest(tree, LINKED_BASE_TIME)
  return tree
}

/** Cohort whose drifted row points at `tree` (the fixture tree under root). */
function cohortFor(root: string): readonly CohortEntry[] {
  const tree = linkedTree(root)
  return [
    { repository: root, manifest: { sEnd: { host: BASE }, time: LINKED_BASE_TIME }, current: { host: BASE } },
    { repository: tree, manifest: { sEnd: { host: BASE }, time: LINKED_BASE_TIME }, current: { host: CURR } },
  ]
}

interface FixtureSeat {
  outcome?: string
  failures?: number
  failedAt?: string | null
  stall?: unknown
  lastAttemptAt?: string
  lastFailedHead?: string | null
  align?: string | null
  giveUp?: boolean
}

function accountOf(root: string): Record<string, FixtureSeat> {
  const path = join(root, '.dsh-build', 'linked-build-state.json')
  if (!existsSync(path)) return {}
  return (JSON.parse(readFileSync(path, 'utf8')) as { repos?: Record<string, FixtureSeat> }).repos ?? {}
}

/** The linked-leg harness (module scope so every describe shares ONE copy —
 * sonarjs no-identical-functions): runCaptured books the pre-claim account as
 * seen DURING the run and moves the manifest on success. */
function linkedHarness(
  root: string,
  runCode = 0,
  options: { readonly moveManifest?: boolean; readonly stdout?: string; readonly stderr?: string } = {},
) {
  const moves = { moveManifest: options.moveManifest ?? true }
  const captured: Array<{ command: string; cwd?: string; accountDuringRun?: unknown }> = []
  const runCaptured = vi.fn(async (command: string, runOptions: SpawnOptions): Promise<CapturedRun> => {
    const cwd = runOptions.cwd
    const tree = typeof cwd === 'string' ? cwd : ''
    captured.push({ command, cwd: tree, accountDuringRun: accountOf(root)[tree] })
    if (runCode === 0 && moves.moveManifest) writeLinkedManifest(tree, LINKED_NEXT_TIME)
    return runCode === 0
      ? { code: 0, stdout: 'linked ok\n', stderr: '' }
      : { code: runCode, stdout: options.stdout ?? '', stderr: options.stderr ?? 'fake linked build failed on purpose\n' }
  })
  return { captured, runCaptured }
}

// P1 计量隔离（heavy-io-timeslice-1220 判据②）：exec 的 finally 会写
// timeslice 三件套，测试期一律指到临时目录——⛔ 不把合成执行期时长喂进
// 真实 ≥7 天分布（机检③ 的原料）。
let timesliceRoot = ''

beforeEach(() => {
  timesliceRoot = mkdtempSync(join(tmpdir(), 'timeslice-exec-spec-'))
  process.env.DSH_TIMESLICE_METRICS = join(timesliceRoot, 'timeslice.jsonl')
  process.env.DSH_TIMESLICE_TASKS = join(timesliceRoot, 'timeslice-tasks.json')
  process.env.DSH_ALERT_INBOX = join(timesliceRoot, 'alert-inbox.jsonl')
})

afterEach(() => {
  delete process.env.DSH_TIMESLICE_METRICS
  delete process.env.DSH_TIMESLICE_TASKS
  delete process.env.DSH_ALERT_INBOX
  rmSync(timesliceRoot, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/* ── ① single instance: the kernel handle ────────────────────────────────── */

describe('auto-build exec: single instance (① kernel handle)', () => {
  it('a second acquire on the same tree finds it busy; release hands it back', async () => {
    const root = tempRoot('auto-build-instance-')
    const lease = await acquireSingleInstance(root)
    expect(lease).toBeDefined()
    expect(await acquireSingleInstance(root)).toBeUndefined()
    await lease?.release()
    const reacquired = await acquireSingleInstance(root)
    expect(reacquired).toBeDefined()
    await reacquired?.release()
    expect(instanceNameFor(root)).toMatch(/^dsh-auto-build-exec-[0-9a-f]{12}$/)
    // Different trees never contend (per-tree naming).
    const other = tempRoot('auto-build-instance-')
    const otherLease = await acquireSingleInstance(other)
    expect(otherLease).toBeDefined()
    await otherLease?.release()
  })

  it('a KILLED holder releases the handle — the kernel owns it, no stale heuristic', async () => {
    const root = tempRoot('auto-build-instance-')
    const name = instanceNameFor(root)
    const path = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`)
    const holder = realSpawn(process.execPath, [
      '-e',
      'const net = require("node:net");'
      + 'const p = process.argv[1];'
      + 'const s = net.createServer(c => c.end());'
      + 's.on("error", e => { console.error("ERR " + String(e.code)); process.exit(3); });'
      + 's.listen(p, () => console.log("HOLDING"));'
      + 'setTimeout(() => process.exit(0), 60000);',
      path,
    ], { stdio: ['ignore', 'pipe', 'ignore'] })
    let held = ''
    holder.stdout?.on('data', (chunk: Buffer) => { held += chunk.toString('utf8') })
    onTestFinished(() => { try { holder.kill() } catch { /* already gone */ } })
    await waitFor(() => held.includes('HOLDING'))
    // While the holder lives, the executor backs off directly.
    expect(await acquireSingleInstance(root)).toBeUndefined()
    holder.kill()
    const deadline = Date.now() + 5_000
    let lease: Awaited<ReturnType<typeof acquireSingleInstance>>
    for (;;) {
      lease = await acquireSingleInstance(root)
      if (lease !== undefined) break
      if (Date.now() > deadline) throw new Error('kernel handle never came back after the holder died')
      await new Promise<void>((done) => { setTimeout(done, 50) })
    }
    expect(lease).toBeDefined()
    await lease.release()
  }, 20_000)

  it('a busy run exits directly: one journal line, ZERO re-judgment (机检③ 读数)', async () => {
    const h = harness({ acquireInstance: async () => undefined })
    await expect(h.run()).resolves.toBe(0)
    expect(h.collect).not.toHaveBeenCalled() // 直接退 — no second instance ever judges or builds.
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.lines.filter(line => line.startsWith('single-instance busy'))).toHaveLength(1)
    expect(h.lines[0]).toContain('another executor holds the execution period')
    expect(h.say.mock.calls[0]?.[0]).toContain('single-instance busy')
  })
})

/* ── auto-build-leg-rejudge-1216: busy-rejected rejudge account ──────────── */

describe('auto-build exec: rejected-rejudge account (auto-build-leg-rejudge-1216)', () => {
  it('a busy run still exits WITHOUT re-judging (语义零改) and leaves the pending marker (留痕)', async () => {
    const h = harness({ acquireInstance: async () => undefined })
    await expect(h.run()).resolves.toBe(0)
    expect(h.collect).not.toHaveBeenCalled()
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.lines.filter(line => line.startsWith('single-instance busy'))).toHaveLength(1)
    expect(h.lines.some(line => line.startsWith('rejudge-pending'))).toBe(false) // rejection path books no honor yet
    const marker = JSON.parse(readFileSync(join(h.root, '.dsh-build', 'auto-build.rejected.json'), 'utf8'))
    expect(marker.name).toBe(instanceNameFor(h.root))
    expect(marker.count).toBe(1)
    expect(marker.lastPid).toBe(process.pid)
    expect(Date.parse(marker.firstAt)).toBeLessThanOrEqual(Date.now())
    expect(Date.parse(marker.lastAt)).toBeGreaterThanOrEqual(Date.parse(marker.firstAt))
  })

  it('repeated rejections aggregate into ONE episode: firstAt pinned, count grows', async () => {
    const h = harness({ acquireInstance: async () => undefined })
    await h.run()
    const first = JSON.parse(readFileSync(join(h.root, '.dsh-build', 'auto-build.rejected.json'), 'utf8'))
    await h.run()
    await h.run()
    const third = JSON.parse(readFileSync(join(h.root, '.dsh-build', 'auto-build.rejected.json'), 'utf8'))
    expect(third.count).toBe(3)
    expect(third.firstAt).toBe(first.firstAt) // the pending age anchor never resets mid-episode
    expect(Date.parse(third.lastAt)).toBeGreaterThanOrEqual(Date.parse(first.lastAt))
    expect(h.collect).not.toHaveBeenCalled() // still zero re-judgment on every rejection
  })

  it('the first acquiring run honors the pending request: dated line + marker consumed, then re-judge dispatches the owed build (补判→补建)', async () => {
    const h = harness() // default judgment: NEED_BUILD with own face moved → build
    mkdirSync(join(h.root, '.dsh-build'), { recursive: true })
    const plantedAt = new Date(Date.now() - 90_000)
    writeFileSync(join(h.root, '.dsh-build', 'auto-build.rejected.json'), JSON.stringify({
      firstAt: plantedAt.toISOString(), lastAt: plantedAt.toISOString(), count: 4, lastPid: 4242, name: instanceNameFor(h.root),
    }), 'utf8')
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1) // the owed build really dispatched after release
    h.children[0]?.emitClose(0)
    await expect(run).resolves.toBe(0)
    const honored = h.lines.find(line => line.startsWith('rejudge-pending honored waitSec='))
    expect(honored).toBeDefined()
    expect(Number(honored?.split('waitSec=')[1]?.split(' ')[0])).toBeGreaterThanOrEqual(90)
    expect(honored).toContain('(rejected request re-judged after period release)')
    expect(h.lines[0]).toBe(honored) // honored lands first — before dispatch/build-done
    expect(h.lines[1]).toContain('dispatch reason=need-build')
    expect(existsSync(join(h.root, '.dsh-build', 'auto-build.rejected.json'))).toBe(false) // consumed exactly once
    expect(h.collect).toHaveBeenCalledTimes(1) // the re-judgment after release really ran
  })

  it('an ordinary run without a pending marker books no honor line (零日志膨胀)', async () => {
    const h = harness({ collect: async () => ({ ...judgment('NEED_BUILD', 'h1'), facts: facts('h1', 'cfg', false) }) })
    await expect(h.run()).resolves.toBe(0)
    expect(h.lines.some(line => line.startsWith('rejudge-pending'))).toBe(false)
  })
})

/* ── ② re-judge: loud instead of guessing ────────────────────────────────── */

describe('auto-build exec: re-judgment (② ④)', () => {
  it('answers a stale/absent state file LOUD: judge-unavailable + exit 2', async () => {
    const h = harness({
      collect: async (): Promise<RestartSignalJudgment> => {
        throw new Error('restart-signal state file stale (age 612s > 90000ms) and no previous judgment')
      },
    })
    await expect(h.run()).resolves.toBe(2)
    expect(h.lines[0]).toContain('judge-unavailable error=')
    expect(h.say.mock.calls.at(-1)?.[0]).toContain('judge unavailable')
    expect(h.launch).not.toHaveBeenCalled()
  })
})

/* ── decisions that moved from the dispatcher (stability / NEED_BUILD[init] / cooldown) ── */

describe('auto-build exec: dispatch decisions (moved from the dispatcher)', () => {
  it('NEED_BUILD with the own face moved dispatches one gated build', async () => {
    const h = harness({ collect: async () => judgment('NEED_BUILD', 'h1') })
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    expect(h.launch.mock.calls[0]?.[0]).toBe('pnpm run build:artifacts:shard && pnpm run build:check-split')
    h.children[0]?.emitClose(0)
    await expect(run).resolves.toBe(0)
    expect(h.lines).toHaveLength(2)
    expect(h.lines[0]).toBe('dispatch reason=need-build cmd=pnpm run build:artifacts:shard && pnpm run build:check-split')
    expect(h.lines[1]).toContain('build-done exit=0 cmd=pnpm run build:artifacts:shard && pnpm run build:check-split')
  })

  it('linked-only NEED_BUILD skips the own build and enters the per-tree leg', async () => {
    const h = harness({
      collect: async () => ({ ...judgment('NEED_BUILD', 'h1'), facts: facts('h1', 'cfg', false) }),
    })
    await expect(h.run()).resolves.toBe(0)
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.listCohort).toHaveBeenCalledTimes(1) // the leg ran (and found nothing owed here)
  })

  it('a client-face gap dispatches one gated build (client-only-build-gap-1114)', async () => {
    const h = harness({ collect: async () => clientGap('h1') })
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    expect(h.launch.mock.calls[0]?.[0]).toBe('pnpm run build:artifacts:shard && pnpm run build:check-split')
    h.children[0]?.emitClose(0)
    await expect(run).resolves.toBe(0)
    expect(h.lines[0]).toBe('dispatch reason=client-moved cmd=pnpm run build:artifacts:shard && pnpm run build:check-split')
  })

  it('BUILDING defers: build in flight, nothing dispatched', async () => {
    const h = harness({ collect: async () => judgment('BUILDING') })
    await expect(h.run()).resolves.toBe(0)
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.lines[0]).toContain('defer state=BUILDING (build in flight)')
  })

  it.each([
    ['fresh failure marker', 60_000],
    ['failure marker just past cooldown', 600_001],
  ] as const)('BUILD_FAILED %s decides defer-then-retry correctly', async (_label, ageMs) => {
    const h = harness({
      collect: async () => judgment('BUILD_FAILED'),
      failedMarkerAgeMs: () => ageMs,
    })
    const run = h.run()
    if (ageMs < 600_000) {
      await expect(run).resolves.toBe(0)
      expect(h.launch).not.toHaveBeenCalled()
      expect(h.lines[0]).toMatch(/^defer state=BUILD_FAILED \(failure marker age \d+s < cooldown\)/)
      return
    }
    await waitFor(() => h.launch.mock.calls.length === 1)
    expect(h.launch.mock.calls[0]?.[0]).toBe('pnpm run build:artifacts:shard && pnpm run build:check-split')
    h.children[0]?.emitClose(1)
    await expect(run).resolves.toBe(1)
    expect(h.lines[0]).toContain('dispatch reason=failed-retry')
  })

  it('NEED_BUILD[init] bootstraps one build when the tree is quiet and baseline-less', async () => {
    const h = harness({ collect: async () => baselineMissing() })
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    h.children[0]?.emitClose(0)
    await expect(run).resolves.toBe(0)
    expect(h.lines[0]).toContain('dispatch reason=init-bootstrap')
  })

  it('NEED_BUILD[init] with a foreign build marker in flight defers (defense moved intact)', async () => {
    const h = harness({ collect: async () => baselineMissing(), buildingMarker: () => true })
    await expect(h.run()).resolves.toBe(0)
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.lines[0]).toContain('defer state=INIT (build marker in flight)')
  })

  it('NEED_BUILD[init] whose own manifest is present defers as linked-only (storm fix defense intact)', async () => {
    const h = harness({ collect: async () => baselineMissing(), ownBaseline: () => true })
    await expect(h.run()).resolves.toBe(0)
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.lines[0]).toContain('defer init-linked-baseline')
  })

  it('stability window: a source still moving inside the window defers, never builds a half-edited tree', async () => {
    let reads = 0
    const h = harness({
      stableMs: 60,
      // First read: NEED_BUILD h1; the re-read (60ms later): h2 — still editing.
      collect: async (): Promise<RestartSignalJudgment> => {
        reads += 1
        return reads === 1 ? judgment('NEED_BUILD', 'h1') : judgment('NEED_BUILD', 'h2')
      },
    })
    await expect(h.run()).resolves.toBe(0)
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.lines[0]).toContain('defer unstable from=NEED_BUILD/NEED_BUILD to=NEED_BUILD/NEED_BUILD')
    expect(reads).toBe(2)
  })

  it('stability window: quiet facts across the window dispatches once', async () => {
    let reads = 0
    const h = harness({
      stableMs: 40,
      collect: async (): Promise<RestartSignalJudgment> => { reads += 1; return judgment('NEED_BUILD', 'h1') },
    })
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1, 4_000)
    h.children[0]?.emitClose(0)
    await expect(run).resolves.toBe(0)
    expect(reads).toBe(2)
    expect(h.lines[0]).toContain('dispatch reason=need-build')
  })
})

describe('auto-build exec: dirty refusal gate (P2 拒建, prod-version-mgmt-1211)', () => {
  it('refuses to bake a dirty tree: defer line + refusal marker, zero dispatch', async () => {
    const h = harness({ collect: async () => judgment('NEED_BUILD', 'h1'), worktreeDirty: () => true })
    await expect(h.run()).resolves.toBe(0)
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.lines.some(line => line.includes('defer reason=dirty-refused'))).toBe(true)
    expect(h.lines.some(line => line.includes('dispatch'))).toBe(false)
    const marker = JSON.parse(readFileSync(join(h.root, '.dsh-build', 'auto-build.refused'), 'utf8')) as Record<string, unknown>
    expect(marker.reason).toBe('dirty')
    expect(Number.isFinite(Date.parse(String(marker.at)))).toBe(true)
  })

  it('the gate holds for every own-build reason — a client-face gap refuses alike', async () => {
    const h = harness({ collect: async () => clientGap('h1'), worktreeDirty: () => true })
    await expect(h.run()).resolves.toBe(0)
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.lines.some(line => line.includes('dirty-refused'))).toBe(true)
  })

  it('a clean tree dispatches and clears a stale refusal marker', async () => {
    const h = harness({ collect: async () => judgment('NEED_BUILD', 'h1'), worktreeDirty: () => false })
    mkdirSync(join(h.root, '.dsh-build'), { recursive: true })
    writeFileSync(join(h.root, '.dsh-build', 'auto-build.refused'), JSON.stringify({ at: '2026-12-13T00:00:00.000Z', reason: 'dirty' }))
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    expect(existsSync(join(h.root, '.dsh-build', 'auto-build.refused'))).toBe(false)
    h.children[0]?.emitClose(0)
    await expect(run).resolves.toBe(0)
    expect(h.lines[0]).toContain('dispatch reason=need-build')
  })

  it('the linked leg is never gated — only own builds consult the working tree', async () => {
    const h = harness({
      collect: async () => ({ ...judgment('NEED_BUILD', 'h1'), facts: facts('h1', 'cfg', false) }),
      worktreeDirty: () => true,
    })
    await expect(h.run()).resolves.toBe(0)
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.listCohort).toHaveBeenCalledTimes(1)
    expect(h.lines.some(line => line.includes('dirty-refused'))).toBe(false)
  })
})

/* ── build-fail-version-anchor-1209: the failed branch reads the version anchor ── */

/** The failure record's `sStart` fixture (FaceHashes = repo/host/client). */
const ANCHOR_START = { repo: 'a'.repeat(64), host: 'b'.repeat(64), client: 'c'.repeat(64) }

/** Write a failure record the anchor can read (schema = manifest.ts FailedStamp). */
function writeFailureRecord(root: string, overrides: Record<string, unknown> = {}): void {
  mkdirSync(join(root, '.dsh-build'), { recursive: true })
  writeFileSync(join(root, '.dsh-build', 'restart-stamp.failed.json'), `${JSON.stringify({
    version: 1,
    kind: 'harness-failed',
    time: '2026-12-09T00:00:00.000Z',
    faces: ['host', 'client'],
    sStart: ANCHOR_START,
    exitCode: 1,
    toolchain: process.version,
    ...overrides,
  }, undefined, 2)}\n`, 'utf8')
}

describe('auto-build exec: BUILD_FAILED version anchor (build-fail-version-anchor-1209)', () => {
  it('unchanged content skips every rebuild and journals the skip — 3 passes, 0 dispatch (机检②)', async () => {
    const h = harness({
      collect: async () => judgment('BUILD_FAILED'),
      failedMarkerAgeMs: () => 600_001,
      currentFaceHashes: () => ANCHOR_START, // identical to the recorded failure start
    })
    writeFailureRecord(h.root)
    for (let pass = 1; pass <= 3; pass += 1) {
      const run = h.run()
      await waitFor(() => h.lines.length >= pass)
      // Baseline red: the line is a dispatch, not the skip — the anchor is missing.
      expect(h.lines[pass - 1]).toContain('defer state=BUILD_FAILED content-unchanged')
      await expect(run).resolves.toBe(0)
    }
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.lines.filter(line => line.includes('dispatch reason=failed-retry'))).toHaveLength(0)
  })

  it('moved content still dispatches failed-retry (机检③)', async () => {
    const h = harness({
      collect: async () => judgment('BUILD_FAILED'),
      failedMarkerAgeMs: () => 600_001,
      currentFaceHashes: () => ({ ...ANCHOR_START, host: 'd'.repeat(64) }),
    })
    writeFailureRecord(h.root)
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    expect(h.launch.mock.calls[0]?.[0]).toBe('pnpm run build:artifacts:shard && pnpm run build:check-split')
    h.children[0]?.emitClose(1)
    await expect(run).resolves.toBe(1)
    expect(h.lines[0]).toContain('dispatch reason=failed-retry')
    expect(h.lines.join('\n')).not.toContain('content-unchanged')
  })

  it('a killed/oom failure form is exempt: cooldown first, then dispatch — never skipped (机检④)', async () => {
    let ageCalls = 0
    const h = harness({
      collect: async () => judgment('BUILD_FAILED'),
      failedMarkerAgeMs: () => { ageCalls += 1; return ageCalls === 1 ? 60_000 : 600_001 },
      // Content IDENTICAL to the failure start: only the exemption may force the retry.
      currentFaceHashes: () => ANCHOR_START,
    })
    writeFailureRecord(h.root, { exitCode: 137 }) // SIGKILL-form abnormal exit, not a plain build failure
    await expect(h.run()).resolves.toBe(0) // pass 1: inside cooldown → the cooldown defer, unchanged
    expect(h.lines[0]).toMatch(/^defer state=BUILD_FAILED \(failure marker age \d+s < cooldown\)/)
    const run = h.run() // pass 2: past cooldown → must dispatch, the skip must not fire
    await waitFor(() => h.launch.mock.calls.length === 1)
    h.children[0]?.emitClose(1)
    await expect(run).resolves.toBe(1)
    expect(h.lines[1]).toContain('dispatch reason=failed-retry')
    expect(h.lines.join('\n')).not.toContain('content-unchanged')
  })

  it('the manual force-rebuild exit bypasses the skip exactly once (反例护栏)', async () => {
    const h = harness({
      collect: async () => judgment('BUILD_FAILED'),
      failedMarkerAgeMs: () => 600_001,
      currentFaceHashes: () => ANCHOR_START,
    })
    writeFailureRecord(h.root)
    const force = join(h.root, '.dsh-build', 'rebuild.force')
    writeFileSync(force, 'manual force rebuild\n', 'utf8')
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    expect(h.lines.join('\n')).toContain('force-consumed')
    expect(existsSync(force)).toBe(false) // one-shot: consumed on use
    h.children[0]?.emitClose(1)
    await expect(run).resolves.toBe(1)
    expect(h.lines.some(line => line.includes('dispatch reason=failed-retry'))).toBe(true)
  })

  it('an absent failure record fails open to the rebuild without consulting the hashes (fail-open)', async () => {
    const currentFaceHashes = vi.fn(() => ANCHOR_START)
    const h = harness({
      collect: async () => judgment('BUILD_FAILED'),
      failedMarkerAgeMs: () => 600_001,
      currentFaceHashes,
    })
    // No restart-stamp.failed.json on disk: state missing = fall back to today's behaviour.
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    h.children[0]?.emitClose(1)
    await expect(run).resolves.toBe(1)
    expect(h.lines[0]).toContain('dispatch reason=failed-retry')
    expect(currentFaceHashes).not.toHaveBeenCalled()
  })
})

/* ── ⑤③ heartbeat + failout (dispatch-era coverage, transplanted) ────────── */

describe('auto-build exec: failout + heartbeat (⑤ ③ failout 2026-11-03)', () => {
  function failoutHarness() {
    const root = tempRoot('auto-build-failout-')
    const stampDirectory = join(root, '.dsh-build')
    const realJournal = defaultAutoBuildJournalLine(root, { writer: 'exec' })
    const lines: string[] = []
    const say = vi.fn<(line: string) => void>()
    const children: ReturnType<typeof stubChild>[] = []
    const launch = vi.fn((_command: string, _options: unknown) => {
      const child = stubChild()
      children.push(child)
      return child
    })
    const run = (heartbeatMs = 60_000): Promise<number> =>
      runAutoBuildExec({
        repositoryRoot: root,
        stampDirectory,
        journal: Object.assign((line: string): void => { lines.push(line); realJournal(line) }, {
          flush: (): Promise<void> => realJournal.flush(),
        }),
        say,
        warn: vi.fn(),
        launch,
        collect: async (): Promise<RestartSignalJudgment> => judgment('NEED_BUILD', 'h1'),
        listCohort: async (): Promise<readonly CohortEntry[]> => [],
        stableMs: 0,
        heartbeatMs,
        buildingMarker: () => false,
        ownBaseline: () => false,
        failedMarkerAgeMs: () => undefined,
      })
    return {
      root,
      stampDirectory,
      run,
      launch,
      say,
      children,
      lines,
      stdoutPath: join(stampDirectory, STDOUT_CAPTURE_FILE),
      stderrPath: join(stampDirectory, STDERR_CAPTURE_FILE),
      journalLines: (): string[] => readFileSync(join(stampDirectory, 'auto-build.log'), 'utf8').trim().split('\n'),
    }
  }

  it('captures the spawn stdio as fd redirection (files, not pipes)', async () => {
    const h = failoutHarness()
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    const options = h.launch.mock.calls[0]?.[1] as { stdio?: unknown }
    expect(options.stdio).toEqual(['ignore', expect.any(Number), expect.any(Number)])
    expect(existsSync(h.stdoutPath)).toBe(true)
    expect(existsSync(h.stderrPath)).toBe(true)
    h.children[0]?.emitClose(0)
    await expect(run).resolves.toBe(0)
  })

  it('folds a failed build’s stdout/stderr tails + exit code into ONE journal line', async () => {
    const h = failoutHarness()
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    writeFileSync(h.stdoutPath, 'OUT-HEAD build starting\nOUT-TAIL done\n')
    writeFileSync(h.stderrPath, `STDERR-HEAD-MARKER ${'x'.repeat(5000)} line1\nline2\nSTDERR-TAIL-MARKER\n`)
    h.children[0]?.emitClose(7)
    await expect(run).resolves.toBe(1)
    const failed = h.journalLines().find(line => line.includes('build-failed'))
    expect(failed).toBeDefined()
    const failPattern = '^\\d{4}-\\d{2}-\\d{2}T\\S+Z \\[exec\\] build-failed exit=7 cmd='
      + 'pnpm run build:artifacts:shard && pnpm run build:check-split .+ seq=\\d+$'
    expect(failed).toMatch(new RegExp(failPattern))
    expect(failed).toContain('stdout-tail=OUT-HEAD build starting OUT-TAIL done')
    expect(failed).toContain('STDERR-TAIL-MARKER')
    expect(failed).not.toContain('STDERR-HEAD-MARKER')
    expect(existsSync(h.stdoutPath)).toBe(false)
    expect(existsSync(h.stderrPath)).toBe(false)
  })

  it('adds no build-failed noise on success — captures dropped, build-done audit line lands', async () => {
    const h = failoutHarness()
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    writeFileSync(h.stdoutPath, 'chatty\n')
    h.children[0]?.emitClose(0)
    await expect(run).resolves.toBe(0)
    const lines = h.journalLines()
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('dispatch reason=need-build')
    expect(lines[1]).toContain('build-done exit=0')
    expect(lines.some(line => line.includes('build-failed'))).toBe(false)
    expect(existsSync(h.stdoutPath)).toBe(false)
    expect(existsSync(h.stderrPath)).toBe(false)
  })

  it('heartbeats land for the whole execution period, then the terminal line closes the window (⑤③)', async () => {
    const h = failoutHarness()
    const run = h.run(50)
    await waitFor(() => h.launch.mock.calls.length === 1)
    await waitFor(() => h.lines.filter(line => line.includes('heartbeat elapsedSec=')).length >= 2, 4_000)
    h.children[0]?.emitClose(0)
    await expect(run).resolves.toBe(0)
    const heartbeats = h.lines.filter(line => line.includes('heartbeat elapsedSec='))
    expect(heartbeats.length).toBeGreaterThanOrEqual(2)
    // On-disk shape: tagged + seq'd like every other line of the period.
    const fileLine = h.journalLines().find(line => line.includes('heartbeat elapsedSec='))
    expect(fileLine).toMatch(/^\d{4}-\d{2}-\d{2}T\S+Z \[exec\] heartbeat elapsedSec=\d+ execution=period seq=\d+$/)
    expect(h.lines.at(-1)).toContain('build-done exit=0')
  })

  /* ── auto-build-exit2-defer-1217: exit 2 改标 build-defer（两路径夹具）───── */

  // The gate's real defer text, verbatim as it lands in stderr (production
  // reading: auto-build.log.old 2026-12-16T20:29:05Z–20:48:01Z, 20 行同形).
  const GATE_DEFER_STDERR = [
    '$ tsx scripts/heavy-io-gate.ts "tsx scripts/build.ts --scope artifacts"',
    'heavy-io-gate: full-scan command deferred to the nightly window (S2): tsx scripts/build.ts --scope artifacts',
    "  peak band violated for 'script:scripts/build.ts:artifacts': n=50 p95=2365",
    '  queued append-only (no cancel op): C:\\Users\\mengx\\.dsh\\heavyio-nightly-queue.jsonl',
  ].join('\n')

  it('判据① gate defer (exit 2 + marker) → build-defer 行、无 build-failed、无 build-done、run=0', async () => {
    const h = failoutHarness()
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    // The build never ran: stdout only carries pnpm's own exit-code echo.
    writeFileSync(h.stdoutPath, '[ELIFECYCLE] Command failed with exit code 2.\n')
    writeFileSync(h.stderrPath, `${GATE_DEFER_STDERR}\n`)
    h.children[0]?.emitClose(2)
    await expect(run).resolves.toBe(0)
    const lines = h.journalLines()
    const deferred = lines.find(line => line.includes('build-defer'))
    expect(deferred).toBeDefined()
    expect(deferred).toMatch(
      /^\d{4}-\d{2}-\d{2}T\S+Z \[exec\] build-defer exit=2 cmd=pnpm run build:artifacts:shard && pnpm run build:check-split .+ seq=\d+$/,
    )
    expect(deferred).toContain('deferred to the nightly window (S2)')
    expect(deferred).toContain('stdout-tail=[ELIFECYCLE] Command failed with exit code 2.')
    expect(deferred).toContain('stderr-tail=')
    expect(lines.some(line => line.includes('build-failed'))).toBe(false)
    // Nothing was built — the `build-done` audit line must stay silent too.
    expect(lines.some(line => line.includes('build-done'))).toBe(false)
    expect(h.say).toHaveBeenCalledWith('auto-build-exec: build deferred exit=2')
    expect(existsSync(h.stdoutPath)).toBe(false)
    expect(existsSync(h.stderrPath)).toBe(false)
  })

  it('判据②a exit 2 WITHOUT the defer marker → 照旧 build-failed（exit 2 不一律豁免）', async () => {
    const h = failoutHarness()
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    writeFileSync(h.stdoutPath, 'tsc boom\n')
    writeFileSync(h.stderrPath, 'error TS6059: file missing, a REAL exit-2 failure\n')
    h.children[0]?.emitClose(2)
    await expect(run).resolves.toBe(1)
    const lines = h.journalLines()
    expect(lines.some(line => line.includes('build-defer'))).toBe(false)
    const failed = lines.find(line => line.includes('build-failed'))
    expect(failed).toBeDefined()
    expect(failed).toContain('build-failed exit=2 ')
    expect(failed).toContain('tsc boom')
    expect(failed).toContain('error TS6059')
  })

  it('判据②b 其他非零退出（1）→ 照旧 build-failed、不吞真失败', async () => {
    const h = failoutHarness()
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    writeFileSync(h.stdoutPath, 'tier1-hold, build never started\n')
    writeFileSync(h.stderrPath, '')
    h.children[0]?.emitClose(1)
    await expect(run).resolves.toBe(1)
    const lines = h.journalLines()
    expect(lines.some(line => line.includes('build-defer'))).toBe(false)
    const failed = lines.find(line => line.includes('build-failed'))
    expect(failed).toBeDefined()
    expect(failed).toContain('build-failed exit=1 ')
    expect(failed).toContain('tier1-hold')
    // exit 7 对照 = 既有用例「folds a failed build's … ONE journal line」在场。
  })
})

/* ── ④ linked leg: the per-tree account moved with execution authority ───── */

describe('auto-build exec: linked leg account (① linked 腿随迁)', () => {
  it('in-flight pre-claims `building` BEFORE the run, then records done + account ok (lamp texts verbatim)', async () => {
    const root = tempRoot('auto-build-linked-')
    const tree = linkedTree(root)
    const { captured, runCaptured } = linkedHarness(root, 0)
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured,
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(h.run()).resolves.toBe(0)
    expect(runCaptured).toHaveBeenCalledTimes(1)
    expect(captured[0]?.command).toContain('heavy-io-gate.ts')
    // 甲案 default (autobuild-linked-leg-daily-1224): the dsh-web stage split —
    // the whole-run `pnpm build` key was S3-deferred on every daytime attempt.
    expect(captured[0]?.command).toContain('"pnpm -r --workspace-concurrency=2 --filter=!@linxin666/dsh-web-all build && pnpm run build:stage-aggregate"')
    expect(captured[0]?.cwd).toBe(tree)
    // In-flight pre-claim visible DURING the run: the intermediate `building`
    // state, no failure booked yet (fire-preclaim-1207 — the watchdog hook
    // must not see `failed` before the build has actually failed).
    expect(captured[0]?.accountDuringRun).toMatchObject({ outcome: 'building', failedAt: null })
    expect((captured[0]?.accountDuringRun as FixtureSeat | undefined)?.failures ?? 0).toBe(0)
    const texts = h.lines.join('\n')
    expect(texts).toContain(`linked-build repo=${tree} reason=linked-drift`)
    expect(texts).toContain(`linked-build-done repo=${tree} manifestTime=${LINKED_NEXT_TIME}`)
    const account = accountOf(root)[tree]
    expect(account).toMatchObject({ outcome: 'ok', failures: 0, stall: null, failedAt: null })
  })

  it('run succeeded but manifest time unmoved → stall recorded + alarmed, next run stays quiet (防无限重建)', async () => {
    const root = tempRoot('auto-build-linked-')
    const tree = linkedTree(root)
    const { runCaptured } = linkedHarness(root, 0, { moveManifest: false })
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured,
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(h.run()).resolves.toBe(0)
    expect(h.lines.some(line => line.includes(`linked-build-stall repo=${tree} manifestTime=${LINKED_BASE_TIME}`))).toBe(true)
    expect(accountOf(root)[tree]).toMatchObject({ outcome: 'ok', failures: 0, stall: { manifestTime: LINKED_BASE_TIME } })
    // Second run: the stall suppresses dispatch entirely.
    const second = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured: async () => { throw new Error('stalled tree must not dispatch') },
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(second.run()).resolves.toBe(0)
    expect(second.lines.some(line => line.includes('linked-build repo='))).toBe(false)
  })

  it('a failed linked run journals the lamp failure text + returns 1 (terminal books failed/failedAt)', async () => {
    const root = tempRoot('auto-build-linked-')
    const tree = linkedTree(root)
    const { runCaptured } = linkedHarness(root, 3)
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured,
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(h.run()).resolves.toBe(1)
    expect(h.lines.some(line => line.includes(`linked-build-failed repo=${tree} exit=3 output-tail=fake linked build failed on purpose`))).toBe(true)
    const account = accountOf(root)[tree]
    expect(account).toMatchObject({ outcome: 'failed', failures: 1 })
    // The dedup token binds the TERMINAL moment, not the attempt start.
    expect(account?.failedAt).toEqual(expect.any(String))
    expect(Date.parse(account?.failedAt ?? '')).toBeGreaterThan(0)
  })

  /* ── linked-defer-fail-1219: linked 腿 defer 豁免（两路径夹具，与自树腿同款）── */

  // The gate's real S3 defer text, verbatim as it lands in stderr (production
  // reading: auto-build.log.old:3177, 2026-12-18T20:09:59Z — the misbooked row
  // that started this task).
  const LINKED_GATE_DEFER_STDERR = [
    '$ tsx scripts/heavy-io-gate.ts "pnpm build"',
    "heavy-io-gate: full-scan command deferred to the nightly window (S3): pnpm build full-scan family 'build' outside the [05:00,06:00) nightly window and without a fullcheck ticket queued append-only (no cancel op): C:\\Users\\mengx\\.dsh\\heavyio-nightly-queue.jsonl",
  ].join('\n')

  it('判据① gate defer (exit 2 + marker) → linked-build-defer 行、failures 不 +1、不落 failed、run=0', async () => {
    const root = tempRoot('auto-build-linked-')
    const tree = linkedTree(root)
    const { runCaptured } = linkedHarness(root, 2, { stderr: `${LINKED_GATE_DEFER_STDERR}\n` })
    // Seed the production misbooked count: a defer must NOT move it (不 +1、不清零).
    mkdirSync(join(root, '.dsh-build'), { recursive: true })
    writeFileSync(join(root, '.dsh-build', 'linked-build-state.json'), JSON.stringify({
      version: 1,
      repos: { [tree]: { failures: 2, outcome: null, failedAt: null, stall: null } },
    }), 'utf8')
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured,
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(h.run()).resolves.toBe(0) // benign: leg exitCode untouched (deferred)
    const texts = h.lines.join('\n')
    const deferred = h.lines.find(line => line.includes(`linked-build-defer repo=${tree} `))
    expect(deferred).toBeDefined()
    // h.lines carries the RAW journal arg on the linked leg (sibling style:
    // linked-build-failed asserted raw above) — the exec-layer decoration
    // (timestamp / [exec] / seq) belongs to the own-leg journal path only.
    expect(deferred).toMatch(/^linked-build-defer repo=.+ exit=2 output-tail=.+/)
    expect(deferred).toContain('deferred to the nightly window (S3)')
    // No failure account of any kind: failure line, stall (never ran → no stamp
    // check) — and the failure branch below stays verbatim for real failures.
    expect(texts).not.toContain(`linked-build-failed repo=${tree} `)
    expect(texts).not.toContain(`linked-build-stall repo=${tree} `)
    const account = accountOf(root)[tree]
    expect(account?.failures).toBe(2) // unchanged — the whole point
    expect(account?.outcome).toBeNull() // no seat: lamp falls back to plain owed-build
    expect(account?.failedAt).toBeNull()
    expect(account?.giveUp).not.toBe(true) // giveUp never fired
    expect(typeof account?.lastFailedHead).toBe('string') // kept: content-change dispatch + no duplicate queue entry
  })

  it('判据②a linked exit 2 WITHOUT the defer marker → 照旧 linked-build-failed + failures+1（不吞真失败）', async () => {
    const root = tempRoot('auto-build-linked-')
    const tree = linkedTree(root)
    const { runCaptured } = linkedHarness(root, 2, {
      stderr: 'tsc boom\nerror TS6059: file missing, a REAL exit-2 failure\n',
    })
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured,
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(h.run()).resolves.toBe(1)
    const texts = h.lines.join('\n')
    expect(texts).not.toContain(`linked-build-defer repo=${tree} `)
    const failed = h.lines.find(line => line.includes(`linked-build-failed repo=${tree} exit=2 `))
    expect(failed).toBeDefined()
    expect(failed).toContain('tsc boom')
    expect(failed).toContain('error TS6059')
    const account = accountOf(root)[tree]
    expect(account).toMatchObject({ outcome: 'failed', failures: 1 })
    expect(account?.failedAt).toEqual(expect.any(String))
  })

  it('a building pre-claim (killed/leftover attempt) lands in cooldown — no immediate re-dispatch', async () => {
    const root = tempRoot('auto-build-linked-')
    const tree = linkedTree(root)
    mkdirSync(join(root, '.dsh-build'), { recursive: true })
    writeFileSync(join(root, '.dsh-build', 'linked-build-state.json'), JSON.stringify({
      version: 1,
      repos: { [tree]: { failures: 0, outcome: 'building', lastAttemptAt: new Date().toISOString(), failedAt: null, stall: null } },
    }), 'utf8')
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured: async () => { throw new Error('in cooldown: no dispatch') },
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(h.run()).resolves.toBe(0)
    expect(h.lines.some(line => line.includes('linked-build repo='))).toBe(false)
  })

  it('success zeroing clears a planted failedAt (invariant: outcome=failed ⇔ failedAt set)', async () => {
    const root = tempRoot('auto-build-linked-')
    const tree = linkedTree(root)
    const { runCaptured } = linkedHarness(root, 0)
    mkdirSync(join(root, '.dsh-build'), { recursive: true })
    writeFileSync(join(root, '.dsh-build', 'linked-build-state.json'), JSON.stringify({
      version: 1,
      repos: { [tree]: { failures: 4, outcome: 'failed', failedAt: '2026-11-01T00:00:00.000Z', lastAttemptAt: '2026-11-01T00:00:00.000Z', lastFailedHead: 'H-STALE', stall: null } },
    }), 'utf8')
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured,
      readGitHead: () => 'H-NEW',
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(h.run()).resolves.toBe(0)
    expect(accountOf(root)[tree]).toMatchObject({ outcome: 'ok', failures: 0, failedAt: null, lastFailedHead: null })
  })

  it('fold keeps BOTH faces in the window: stdout build error survives stderr queue noise (tail-window-1207 缺陷②)', async () => {
    const root = tempRoot('auto-build-linked-')
    const tree = linkedTree(root)
    // The stderr noise alone exceeds the old 1500-char tail, so the old fold
    // (`stdout + '\n' + stderr` → last 1500) evicted the real stdout error —
    // exactly the 12-05 14:24 evidence shape (tail = pure queue noise).
    const noise = Array.from({ length: 70 }, (_, i) => `floor red ${i} holding the queue`).join(' ')
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured: async (): Promise<CapturedRun> => ({
        code: 1,
        stdout: "src/index.ts(1,1): error TS2345: argument of type 'x' is not assignable\n",
        stderr: `${noise}\n`,
      }),
      collect: async () => linkedOnlyJudgment(),
    })
    expect(noise.length).toBeGreaterThan(1500) // premise: noise alone blows the old window
    await expect(h.run()).resolves.toBe(1)
    const failed = h.lines.find(line => line.includes(`linked-build-failed repo=${tree} `))
    expect(failed).toBeDefined()
    const tail = failed?.split('output-tail=')[1] ?? ''
    expect(tail).toContain('error TS2345') // stdout real error kept
    expect(tail).toContain('holding the queue') // stderr face kept too
  })

  it('failure cooldown suppresses the next dispatch until it expires (护栏①)', async () => {
    const root = tempRoot('auto-build-linked-')
    const tree = linkedTree(root)
    mkdirSync(join(root, '.dsh-build'), { recursive: true })
    writeFileSync(join(root, '.dsh-build', 'linked-build-state.json'), JSON.stringify({
      version: 1,
      repos: { [tree]: { failures: 1, outcome: 'failed', lastAttemptAt: new Date().toISOString(), stall: null } },
    }), 'utf8')
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured: async () => { throw new Error('inside cooldown: no dispatch') },
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(h.run()).resolves.toBe(0)
    expect(h.lines.some(line => line.includes('linked-build repo='))).toBe(false)
  })

  it('own tree / manifest-less rows are skipped — only the drifted linked tree dispatches', async () => {
    const root = tempRoot('auto-build-linked-')
    const tree = linkedTree(root)
    const { captured, runCaptured } = linkedHarness(root, 0)
    const h = harness({
      repositoryRoot: root,
      // The production-shaped fixture names DRIFTED_REPO; point that row at the
      // real throwaway tree so the manifest readings work. The OWN_REPO row is
      // in-sync here — the own-path skip itself is exercised by `cohortFor`.
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFixture().map(entry =>
        entry.repository === DRIFTED_REPO ? { repository: tree, manifest: entry.manifest, current: entry.current } : entry),
      runCaptured,
      collect: async () => judgment('OK', 'h1'),
    })
    await expect(h.run()).resolves.toBe(0)
    expect(runCaptured).toHaveBeenCalledTimes(1)
    expect(captured[0]?.cwd).toBe(tree)
  })

  it('a cohort failure is loud: linked-cohort-failed + exit 2', async () => {
    const root = tempRoot('auto-build-linked-')
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => {
        throw new Error('signal-cli --list-cohort exited with 1 stderr=boom')
      },
      collect: async () => judgment('OK', 'h1'),
    })
    await expect(h.run()).resolves.toBe(2)
    expect(h.lines[0]).toContain('linked-cohort-failed error=signal-cli --list-cohort exited with 1 stderr=boom')
  })

  it('success-shaped judgments route straight to the linked leg (no own dispatch)', async () => {
    const root = tempRoot('auto-build-linked-')
    const listCohort = vi.fn(async (): Promise<readonly CohortEntry[]> => [])
    const h = harness({
      repositoryRoot: root,
      listCohort,
      collect: async () => judgment('OK', 'h1'),
    })
    await expect(h.run()).resolves.toBe(0)
    expect(h.launch).not.toHaveBeenCalled()
    expect(listCohort).toHaveBeenCalledTimes(1)
  })
})

/* ── 对齐门 (linked-build-retry-align-1201): build condition = source changed ─ */

describe('auto-build exec: linked alignment gate (linked-build-retry-align-1201)', () => {
  /** Two hours ago — past the 60min-capped cooldown for any failure count, so
   * the ONLY gate that can stop these fixtures is the new alignment gate. */
  const hoursAgo = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString()

  /** Plant a failed linked seat for the drifted fixture tree under `root`. */
  function writeSeat(root: string, tree: string, seat: FixtureSeat): void {
    mkdirSync(join(root, '.dsh-build'), { recursive: true })
    writeFileSync(join(root, '.dsh-build', 'linked-build-state.json'), JSON.stringify({
      version: 1, repos: { [tree]: seat },
    }), 'utf8')
  }

  /** A linked-only NEED_BUILD judgment (routes straight to the per-tree leg). */
  const linkedOnly = async (): Promise<RestartSignalJudgment> => linkedOnlyJudgment()

  it('判据① HEAD unchanged + last failed → NO spawn; journal linked-skip source-unchanged; lastAttemptAt does not advance', async () => {
    const root = tempRoot('auto-build-align-')
    const tree = linkedTree(root)
    const lastAttemptAt = hoursAgo(2)
    writeSeat(root, tree, { failures: 5, outcome: 'failed', lastAttemptAt, stall: null, lastFailedHead: 'fixture-head-0' })
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured: async () => { throw new Error('source unchanged: no dispatch allowed') },
      collect: linkedOnly,
    })
    await expect(h.run()).resolves.toBe(0)
    expect(h.lines.some(line => line.includes('linked-skip source-unchanged'))).toBe(true)
    expect(h.lines.some(line => line.includes('linked-build repo='))).toBe(false)
    const seat = accountOf(root)[tree]!
    expect(seat.lastAttemptAt).toBe(lastAttemptAt)
    expect(seat.failures).toBe(5)
    expect(seat.outcome).toBe('failed')
  })

  it('判据② HEAD changed → dispatches as before; success zeroing clears the alignment seats', async () => {
    const root = tempRoot('auto-build-align-')
    const tree = linkedTree(root)
    writeSeat(root, tree, { failures: 5, outcome: 'failed', lastAttemptAt: hoursAgo(2), stall: null, lastFailedHead: 'H-STALE' })
    const runCaptured = vi.fn(async (_command: string, runOptions: SpawnOptions): Promise<CapturedRun> => {
      writeLinkedManifest(String(runOptions.cwd), LINKED_NEXT_TIME)
      return { code: 0, stdout: 'linked ok\n', stderr: '' }
    })
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured,
      readGitHead: () => 'H-NEW',
      collect: linkedOnly,
    })
    await expect(h.run()).resolves.toBe(0)
    expect(runCaptured).toHaveBeenCalledTimes(1)
    expect(h.lines.some(line => line.includes(`linked-build repo=${tree} reason=linked-drift`))).toBe(true)
    expect(h.lines.some(line => line.includes(`linked-build-done repo=${tree}`))).toBe(true)
    const seat = accountOf(root)[tree]!
    expect(seat.failures).toBe(0)
    expect(seat.lastFailedHead).toBeNull()
    expect(seat.align).toBeNull()
    expect(seat.giveUp).toBe(false)
  })

  it('判据③ git unreadable → PARKED: no spawn, journal linked-align-unknown, seat align=unknown (fail-closed at the gate, resumable — never a permanent stop)', async () => {
    const root = tempRoot('auto-build-align-')
    const tree = linkedTree(root)
    const lastAttemptAt = hoursAgo(2)
    writeSeat(root, tree, { failures: 2, outcome: 'failed', lastAttemptAt, stall: null, lastFailedHead: 'fixture-head-0' })
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured: async () => { throw new Error('git unreadable: must not dispatch') },
      readGitHead: () => { throw new Error('git rev-parse HEAD exit=128 stderr=fatal: not a git repository') },
      collect: linkedOnly,
    })
    await expect(h.run()).resolves.toBe(0)
    expect(h.lines.some(line => line.includes('linked-align-unknown'))).toBe(true)
    expect(h.lines.some(line => line.includes('linked-build repo='))).toBe(false)
    const seat = accountOf(root)[tree]!
    expect(seat.align).toBe('unknown')
    expect(seat.lastAttemptAt).toBe(lastAttemptAt)
    expect(seat.failures).toBe(2)
  })

  it('判据④ failures over the give-up threshold (0) with the source unchanged → 连败待人工 seat booked, no spawn', async () => {
    const root = tempRoot('auto-build-align-')
    const tree = linkedTree(root)
    writeSeat(root, tree, { failures: 1, outcome: 'failed', lastAttemptAt: hoursAgo(2), stall: null, lastFailedHead: 'fixture-head-0' })
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured: async () => { throw new Error('give-up seat: no dispatch allowed') },
      collect: linkedOnly,
    })
    await expect(h.run()).resolves.toBe(0)
    expect(h.lines.some(line => line.includes('linked-give-up'))).toBe(true)
    expect(h.lines.some(line => line.includes('linked-build repo='))).toBe(false)
    const seat = accountOf(root)[tree]!
    expect(seat.giveUp).toBe(true)
    expect(seat.failures).toBe(1)
  })

  it('判据⑤ own-tree build path never touches the alignment gate (readGitHead not called)', async () => {
    const h = harness({ collect: async () => judgment('NEED_BUILD', 'h1') })
    const run = h.run()
    await waitFor(() => h.launch.mock.calls.length === 1)
    expect(h.launch.mock.calls[0]?.[0]).toBe('pnpm run build:artifacts:shard && pnpm run build:check-split')
    h.children[0]?.emitClose(0)
    await expect(run).resolves.toBe(0)
    expect(h.readGitHead).not.toHaveBeenCalled()
  })
})

/* ── autobuild-linked-leg-daily-1224 乙案: defer-retry unlock ─────────────── */

describe('auto-build exec: defer-retry unlock (autobuild-linked-leg-daily-1224 乙案)', () => {
  /** The command the current default dispatches — kept verbatim beside the
   * default-command assertion above (one string, two faces). */
  const LINKED_DEFAULT = 'pnpm -r --workspace-concurrency=2 --filter=!@linxin666/dsh-web-all build && pnpm run build:stage-aggregate'
  const hoursAgo = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString()

  /** The production defer signature: linked-defer-fail-1219 keeps `outcome=null`
   * AND the pre-claim's `lastFailedHead` (clearing the anchor = duplicate queue
   * entry). This is the exact shape the live account carried on 2026-12-23. */
  function writeDeferSeat(root: string, tree: string, failures = 0): string {
    const lastAttemptAt = hoursAgo(2)
    mkdirSync(join(root, '.dsh-build'), { recursive: true })
    writeFileSync(join(root, '.dsh-build', 'linked-build-state.json'), JSON.stringify({
      version: 1,
      repos: {
        [tree]: { failures, outcome: null, failedAt: null, stall: null, lastAttemptAt, lastFailedHead: 'fixture-head-0' },
      },
    }), 'utf8')
    return lastAttemptAt
  }

  /** Point the queue reader at a ledger holding exactly these rows (the gate's
   * DSH_FULLSCAN_QUEUE seam — real reader, fixture seat). */
  function writeQueue(root: string, rows: readonly { command: string; cwd: string }[]): string {
    const path = join(root, 'nightly-queue.jsonl')
    const body = rows.map(row => `${JSON.stringify({ ts: '2026-12-23T03:42:53.591Z', signal: 'S3', ...row })}\n`).join('')
    writeFileSync(path, body, 'utf8')
    return path
  }

  it('stale queue entry of an OLDER command never blocks the current one → re-dispatches (the 2026-12-23 wedge, live shape)', async () => {
    const root = tempRoot('auto-build-deferretry-')
    const tree = linkedTree(root)
    const lastAttemptAt = writeDeferSeat(root, tree, 2) // failures>0: defer ≠ 连败 — no give-up
    const queuePath = writeQueue(root, [{ command: 'pnpm build', cwd: tree }])
    onTestFinished(() => { delete process.env.DSH_FULLSCAN_QUEUE })
    process.env.DSH_FULLSCAN_QUEUE = queuePath
    const { runCaptured } = linkedHarness(root, 0)
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured,
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(h.run()).resolves.toBe(0)
    // The wedge is gone: dispatch reached the gate with the current command.
    expect(runCaptured).toHaveBeenCalledTimes(1)
    const texts = h.lines.join('\n')
    expect(texts).toContain(`linked-build repo=${tree} reason=linked-drift`)
    expect(texts).toContain(`linked-build-done repo=${tree}`)
    expect(texts).not.toContain('linked-skip deferred-pending')
    expect(texts).not.toContain('linked-skip source-unchanged')
    expect(texts).not.toContain('linked-give-up') // a defer seat never books 连败
    expect(accountOf(root)[tree]).toMatchObject({ outcome: 'ok', failures: 0, lastFailedHead: null, giveUp: false })
    expect(lastAttemptAt).toEqual(expect.any(String))
  })

  it('the CURRENT command still queued → deferred-pending skip, NO spawn (never a duplicate queue append)', async () => {
    const root = tempRoot('auto-build-deferretry-')
    const tree = linkedTree(root)
    const lastAttemptAt = writeDeferSeat(root, tree)
    const queuePath = writeQueue(root, [{ command: LINKED_DEFAULT, cwd: tree }])
    onTestFinished(() => { delete process.env.DSH_FULLSCAN_QUEUE })
    process.env.DSH_FULLSCAN_QUEUE = queuePath
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured: async () => { throw new Error('still queued: no dispatch allowed') },
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(h.run()).resolves.toBe(0)
    const texts = h.lines.join('\n')
    expect(texts).toContain('linked-skip deferred-pending')
    expect(texts).not.toContain('linked-build repo=')
    expect(accountOf(root)[tree]?.lastAttemptAt).toBe(lastAttemptAt) // zero tolerance kept
  })

  it('nightly window open → dispatches even while the entry is queued (the gate admits instead of appending)', async () => {
    const root = tempRoot('auto-build-deferretry-')
    const tree = linkedTree(root)
    writeDeferSeat(root, tree)
    const queuePath = writeQueue(root, [{ command: LINKED_DEFAULT, cwd: tree }])
    onTestFinished(() => { delete process.env.DSH_FULLSCAN_QUEUE; delete process.env.DSH_FULLSCAN_NOW_MS })
    process.env.DSH_FULLSCAN_QUEUE = queuePath
    // 05:30 LOCAL = 21:30Z (CST): inNightlyWindow judges LOCAL hours, single
    // source = heavy-io-gate's own clock seam.
    process.env.DSH_FULLSCAN_NOW_MS = String(Date.parse('2026-12-23T21:30:00.000Z'))
    const { runCaptured } = linkedHarness(root, 0)
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured,
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(h.run()).resolves.toBe(0)
    expect(runCaptured).toHaveBeenCalledTimes(1)
    expect(h.lines.some(line => line.includes(`linked-build-done repo=${tree}`))).toBe(true)
    expect(h.lines.some(line => line.includes('linked-skip deferred-pending'))).toBe(false)
  })

  it('an unreadable queue ledger counts as STILL queued (fail-closed against a duplicate append; self-heals at the window)', async () => {
    const root = tempRoot('auto-build-deferretry-')
    const tree = linkedTree(root)
    writeDeferSeat(root, tree)
    onTestFinished(() => { delete process.env.DSH_FULLSCAN_QUEUE })
    process.env.DSH_FULLSCAN_QUEUE = join(root, 'no-such-queue.jsonl')
    const h = harness({
      repositoryRoot: root,
      listCohort: async (): Promise<readonly CohortEntry[]> => cohortFor(root),
      runCaptured: async () => { throw new Error('ledger unreadable: treated as queued, no dispatch') },
      collect: async () => linkedOnlyJudgment(),
    })
    await expect(h.run()).resolves.toBe(0)
    expect(h.lines.some(line => line.includes('linked-skip deferred-pending'))).toBe(true)
    expect(h.lines.some(line => line.includes('linked-build repo='))).toBe(false)
  })
})

describe('auto-build exec: 夜窗身份票让位（件1 · nightqueue-lockchain-0101）', () => {
  const night = String(new Date(2026, 11, 15, 5, 30).getTime()) // 本地 05:30 ∈ 夜窗
  const dawnEdge = String(new Date(2026, 11, 15, 4, 59).getTime()) // 本地 04:59 窗外
  const day = String(new Date(2026, 11, 15, 12, 0).getTime()) // 本地 12:00 窗外

  it('夜窗内注入空票（空 = 无票 → 公平轮转），白日照旧带票（欠建腿优先零改）', () => {
    expect(nightAwareStreamTicket({ DSH_FULLSCAN_NOW_MS: night })).toBe('')
    expect(nightAwareStreamTicket({ DSH_FULLSCAN_NOW_MS: day })).toBe('auto-build-exec')
    expect(nightAwareStreamTicket({ DSH_FULLSCAN_NOW_MS: dawnEdge })).toBe('auto-build-exec')
  })

  it('只改「注入什么」：票值常量本身不动，选举谓词不参与本函数', () => {
    // 白日返回的必须仍是 heavyio-priority-ticket-1223 的原票值（认票不认字面那张票）。
    expect(nightAwareStreamTicket({ DSH_FULLSCAN_NOW_MS: day })).toBe('auto-build-exec')
    // 夜窗空串在闸侧 = 未设（resolveTicket 返回 undefined / resolveStreamId 跳过）→ 无票。
    expect(nightAwareStreamTicket({ DSH_FULLSCAN_NOW_MS: night })).toBe('')
  })
})

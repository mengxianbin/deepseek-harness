/**
 * Off-host collector (`signal-collect`): the gather chain moved out of the
 * host wholesale — runtime-capture read (loud on absent/malformed: the
 * NEED_ACTIVATE branch depends on the HOST's R, never a collector-start
 * capture), fresh manifest read, marker liveness with orphan recovery, the
 * single allowed signal-cli spawn (counting seam + one real end-to-end), the
 * pure two-axis judgment with machine facts attached — plus the atomic state
 * write the host consumes (round-tripped through `collectRestartSignal`) and
 * the loud journal/registration faces.
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  RESTART_SIGNAL_RUNTIME_FILE,
  RESTART_SIGNAL_RUNTIME_SCHEMA,
  RESTART_SIGNAL_STATE_FILE,
  RESTART_SIGNAL_STATE_SCHEMA,
  STATE_FRESH_MS,
  collectRestartSignal,
  combineHostFace,
  onRestartSignalStateRefresh,
  resetRestartSignalForTest,
} from '../../packages/client/ui-settings-general/src/restart-signal.ts'
import { computeConfigParts, computeConfigStamp, readRestartStamp, resetRestartStampForTest } from '../../packages/client/ui-settings-general/src/restart-stamp.ts'
import { formatVersionLabel } from '../../packages/client/ui-settings-general/src/restart.ts'
import { beginBuild, endBuild } from './build-stamp.ts'
import { readHarnessManifest, writeHarnessManifest } from './manifest.ts'
import {
  COLLECT_TASK_MINUTES,
  COLLECT_TASK_NAME,
  acquireCollectLock,
  computeJudgment,
  isMainlineEventBranch,
  readLinkedBuild,
  readRuntimeCapture,
  writeRunJournal,
  writeStateFile,
  type CollectedState,
} from './signal-collect.ts'
import { stampRepository, type CurrentStamp } from './signal-cli.ts'
import { combineVersionHash } from './version-label.ts'

const HOST_HASH = 'a'.repeat(64)
const CLIENT_HASH = 'b'.repeat(64)

const temporary: string[] = []

/** Throwaway tree pair plus a valid host runtime capture in its DSH home. */
function fixtureTree(runtime: { readonly sCfg?: string; readonly hostFaceHash?: string; readonly state?: 'INIT' | 'BASELINE'; readonly versionLabel?: unknown } = {}): {
  readonly repositoryRoot: string
  readonly dshHome: string
} {
  const repositoryRoot = mkdtempSync(join(tmpdir(), 'signal-collect-repo-'))
  temporary.push(repositoryRoot)
  const dshHome = mkdtempSync(join(tmpdir(), 'signal-collect-home-'))
  temporary.push(dshHome)
  mkdirSync(join(dshHome, 'profiles'), { recursive: true })
  writeRuntimeCapture(dshHome, runtime, repositoryRoot)
  return { repositoryRoot, dshHome }
}

/** Write a host-shaped runtime capture (R) into the fixture home. The default
 * sCfg is the capture the fixture's own `registryQuery: () => ''` fresh read
 * will recompute — the config branch needs an exact match to stay out of the
 * way, exactly as the process-cached restartStamp did pre-move. When a tree is
 * named, hostFaceHash is combined the way `restartStamp()` combines it (the
 * host captures the per-repository combination, never a raw manifest field),
 * with this capture's component set — the linked tree enters fresh later and
 * that difference is precisely what NEED_ACTIVATE `built` keys on. */
function writeRuntimeCapture(
  dshHome: string,
  runtime: { readonly sCfg?: string; readonly hostFaceHash?: string; readonly state?: 'INIT' | 'BASELINE'; readonly versionLabel?: unknown } = {},
  repositoryRoot?: string,
): void {
  const raw = runtime.hostFaceHash ?? HOST_HASH
  const combined = repositoryRoot === undefined
    ? raw
    : combineHostFace([[repositoryRoot.replace(/\\/g, '/'), raw]])
  writeFileSync(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE), JSON.stringify({
    schema: RESTART_SIGNAL_RUNTIME_SCHEMA,
    state: runtime.state ?? 'BASELINE',
    reasons: [],
    notices: [],
    hostFaceHash: combined,
    sCfg: runtime.sCfg ?? computeConfigStamp(dshHome, ''),
    capturedAt: '2026-11-07T00:00:00.000Z',
    components: [{
      repository: (repositoryRoot ?? dshHome).replace(/\\/g, '/'), kind: 'harness', time: '2026-11-07T00:00:00.000Z',
      builtFaces: ['host', 'client'], midBuildDirty: false, hostFaceHash: null, clientFaceHash: null,
      // E案生效版本: an explicit (possibly malformed) block enters R verbatim
      // so the parse's fail-soft leg can be pinned from the file side.
      ...(runtime.versionLabel === undefined ? {} : { versionLabel: runtime.versionLabel }),
    }],
  }))
}

/** Write a clean single-build baseline whose face hashes are the given hexes. */
function writeBaseline(repositoryRoot: string, faces: { host: string; client: string | null }): void {
  const shared = { repo: 'r', host: faces.host, client: faces.client ?? CLIENT_HASH }
  writeHarnessManifest(repositoryRoot, {
    version: 1,
    kind: 'harness',
    time: '2026-11-07T00:00:00.000Z',
    sStartTime: '2026-11-07T00:00:00.000Z',
    builtFaces: faces.client === null ? ['host'] : ['host', 'client'],
    midBuildDirty: false,
    hostFaceHash: faces.host,
    clientFaceHash: faces.client,
    sStart: shared,
    sEnd: shared,
  })
}

/** A stamp-capable linked repository behind the fixture profile's link; no manifest yet. */
function linkStampCapableRepository(dshHome: string, repository: string): void {
  mkdirSync(join(repository, '.git'))
  mkdirSync(join(repository, 'scripts', 'restart-signal'), { recursive: true })
  writeFileSync(join(repository, 'scripts', 'restart-signal', 'build-stamp.ts'), '')
  mkdirSync(join(dshHome, 'profiles', 'web'), { recursive: true })
  writeFileSync(
    join(dshHome, 'profiles', 'web', 'package.json'),
    JSON.stringify({ name: 'fixture-profile', dependencies: { 'fixture-plugin': `link:${repository}` } }),
  )
}

/** Persist R the way the host does at route registration — the REAL
 * `readRestartStamp` snapshot, so the collector judges exactly what a
 * restarted process would have frozen (E案生效版本 invariant legs). */
function persistRealRuntime(dshHome: string, repositoryRoot: string): void {
  const stamp = readRestartStamp({ repositoryRoot, dshHome, registryQuery: () => '' })
  writeFileSync(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE), JSON.stringify({ schema: RESTART_SIGNAL_RUNTIME_SCHEMA, ...stamp }))
}

/** A real git tree the build stamp can open and freeze a version label from
 * (git init + sources + tsconfig graphs + one commit, the production-CLI
 * leg's shape). */
function gitBuildTree(repositoryRoot: string): void {
  writeFileSync(join(repositoryRoot, 'pnpm-workspace.yaml'), 'packages: []\n')
  writeFileSync(join(repositoryRoot, '.gitignore'), '.dsh-build/\n')
  writeFileSync(join(repositoryRoot, 'tsconfig.host.json'), '{"include":["src/host/**/*.ts"]}\n')
  writeFileSync(join(repositoryRoot, 'tsconfig.client.json'), '{"include":["src/client/**/*.ts"]}\n')
  mkdirSync(join(repositoryRoot, 'src', 'host'), { recursive: true })
  mkdirSync(join(repositoryRoot, 'src', 'client'), { recursive: true })
  writeFileSync(join(repositoryRoot, 'src', 'host', 'a.ts'), 'export const a = 1\n')
  writeFileSync(join(repositoryRoot, 'src', 'client', 'b.ts'), 'export const b = 2\n')
  execFileSync('git', ['-C', repositoryRoot, 'init'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repositoryRoot, 'add', '.'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repositoryRoot, '-c', 'user.name=stamp-fixture', '-c', 'user.email=stamp@fixture.invalid', 'commit', '-m', 'fixture'], { stdio: 'ignore' })
}

/** A throwaway linked repository directory, tracked for cleanup. */
function linkedTree(): string {
  const repository = mkdtempSync(join(tmpdir(), 'signal-collect-linked-'))
  temporary.push(repository)
  return repository
}

/** A bare harness-tree stand-in holding only `.dsh-build` (account/journal fixtures). */
function stampTree(): string {
  const repository = mkdtempSync(join(tmpdir(), 'signal-collect-stamp-'))
  temporary.push(repository)
  mkdirSync(join(repository, '.dsh-build'), { recursive: true })
  return repository
}

/** Write the watchdog's per-tree account (any body, including malformed ones). */
function writeLinkedAccount(repositoryRoot: string, body: unknown): void {
  mkdirSync(join(repositoryRoot, '.dsh-build'), { recursive: true })
  writeFileSync(join(repositoryRoot, '.dsh-build', 'linked-build-state.json'), typeof body === 'string' ? body : JSON.stringify(body))
}

/** Append watchdog journal lines exactly as `write_journal` formats them. */
function writeLinkedJournal(repositoryRoot: string, lines: readonly string[]): void {
  mkdirSync(join(repositoryRoot, '.dsh-build'), { recursive: true })
  appendFileSync(join(repositoryRoot, '.dsh-build', 'auto-build.log'), `${lines.join('\n')}\n`)
}

/** E案生效版本: the label capture's linked scan home — legs that open a real
 * build point it at their fixture home (see `labelDataHome` in build-stamp);
 * everyone else runs against the pinned default, so the restore matters. */
const originalStampHome = process.env.DSH_BUILD_STAMP_DSH_HOME

afterEach(() => {
  resetRestartSignalForTest()
  resetRestartStampForTest()
  vi.restoreAllMocks()
  if (originalStampHome === undefined) Reflect.deleteProperty(process.env, 'DSH_BUILD_STAMP_DSH_HOME')
  else process.env.DSH_BUILD_STAMP_DSH_HOME = originalStampHome
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('readRuntimeCapture', () => {
  it('reads the host-persisted R: state, face, and configured-source snapshot', () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'signal-collect-runtime-'))
    temporary.push(dshHome)
    writeRuntimeCapture(dshHome, { hostFaceHash: 'd'.repeat(64), sCfg: 'cfg-9' })
    const runtime = readRuntimeCapture(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE))
    expect(runtime.state).toBe('BASELINE')
    expect(runtime.hostFaceHash).toBe('d'.repeat(64))
    expect(runtime.sCfg).toBe('cfg-9')
    expect(runtime.capturedAt).toBe('2026-11-07T00:00:00.000Z')
  })

  it('fails loud and names the restart when the host never persisted R', () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'signal-collect-runtime-missing-'))
    temporary.push(dshHome)
    expect(() => readRuntimeCapture(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE)))
      .toThrow('runtime capture absent')
    expect(() => readRuntimeCapture(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE)))
      .toThrow('restart dsh web to activate off-host collection')
  })

  it('rejects a schema mismatch loudly instead of judging from a foreign shape', () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'signal-collect-runtime-bad-'))
    temporary.push(dshHome)
    writeFileSync(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE), JSON.stringify({ schema: 'something-else' }))
    expect(() => readRuntimeCapture(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE))).toThrow('schema mismatch')
  })
})

describe('readLinkedBuild (per-tree account + journal witness, fail-open)', () => {
  const repo = 'D:\\tech\\dsh-web'
  const account = (failures: unknown, outcome: unknown = 'failed'): unknown => ({
    version: 1,
    repos: { [repo]: { failures, lastAttemptAt: '2026-11-11T05:31:04.785Z', outcome, stall: null, driftLogged: null } },
  })
  const dispatch = `2026-11-11T05:31:04.785Z [watchdog] linked-build repo=${repo} reason=linked-drift`
  const terminalFailed = `2026-11-11T05:32:55.740Z [watchdog] linked-build-failed repo=${repo} exit=1 output-tail=tsc boom`
  const terminalDone = `2026-11-11T04:00:00.000Z [watchdog] linked-build-done repo=${repo} manifestTime=2026-11-11T04:00:00.000Z`

  it('fails open to no seat when the account file is missing or unreadable', () => {
    const bare = stampTree()
    expect(readLinkedBuild(bare, repo)).toBeUndefined()
    writeLinkedAccount(bare, '{ not json')
    expect(readLinkedBuild(bare, repo)).toBeUndefined()
    writeLinkedAccount(bare, JSON.stringify({ version: 1, repos: [] }))
    expect(readLinkedBuild(bare, repo)).toBeUndefined()
    writeLinkedAccount(bare, JSON.stringify({ version: 1, repos: { [repo]: 'corrupt' } }))
    expect(readLinkedBuild(bare, repo)).toBeUndefined()
  })

  it('stays silent unless the account records a failed or in-flight attempt for that exact tree', () => {
    const tree = stampTree()
    writeLinkedAccount(tree, account(3, 'ok'))
    expect(readLinkedBuild(tree, repo)).toBeUndefined()
    writeLinkedAccount(tree, account(3, null))
    expect(readLinkedBuild(tree, repo)).toBeUndefined()
    writeLinkedAccount(tree, account(3, 'failed'))
    // Another tree's account never speaks for the tree the lamp names.
    expect(readLinkedBuild(tree, 'D:\\tech\\other')).toBeUndefined()
    // No journal witness: the account alone stands as the failed reading.
    expect(readLinkedBuild(tree, repo)).toEqual({ linkedBuild: 'failed', linkedBuildFailures: 3 })
    // The in-flight intermediate state speaks too (fire-preclaim-1207) —
    // no journal witness needed, the account alone stands as building.
    writeLinkedAccount(tree, account(3, 'building'))
    expect(readLinkedBuild(tree, repo)).toEqual({ linkedBuild: 'building' })
  })

  it('upgrades a pre-fix pre-claimed account to building only while the journal shows the attempt open', () => {
    const tree = stampTree()
    writeLinkedAccount(tree, account(4))
    writeLinkedJournal(tree, [dispatch])
    expect(readLinkedBuild(tree, repo)).toEqual({ linkedBuild: 'building' })
    // The terminal failure line closes the attempt: failed, count from the account.
    writeLinkedJournal(tree, [terminalFailed])
    expect(readLinkedBuild(tree, repo)).toEqual({ linkedBuild: 'failed', linkedBuildFailures: 4 })
    // A done terminal contradicts a stale failed account — fail open, no seat.
    writeLinkedJournal(tree, [terminalDone])
    expect(readLinkedBuild(tree, repo)).toBeUndefined()
  })

  it('reads the in-flight `building` account directly; journal terminal lines adjudicate (fire-preclaim-1207)', () => {
    const tree = stampTree()
    writeLinkedAccount(tree, account(4, 'building'))
    // No journal witness: the account alone stands as in-flight.
    expect(readLinkedBuild(tree, repo)).toEqual({ linkedBuild: 'building' })
    writeLinkedJournal(tree, [dispatch])
    expect(readLinkedBuild(tree, repo)).toEqual({ linkedBuild: 'building' })
    // The terminal failure line closes the attempt: journal evidence wins,
    // count from the account.
    writeLinkedJournal(tree, [terminalFailed])
    expect(readLinkedBuild(tree, repo)).toEqual({ linkedBuild: 'failed', linkedBuildFailures: 4 })
    // A done terminal contradicts a stale in-flight account — fail open, no seat.
    writeLinkedAccount(tree, account(4, 'building'))
    writeLinkedJournal(tree, [terminalDone])
    expect(readLinkedBuild(tree, repo)).toBeUndefined()
  })

  it('matches the account key and journal repo separator-insensitively', () => {
    const tree = stampTree()
    writeLinkedAccount(tree, { version: 1, repos: { 'd:/tech/dsh-web': { failures: 2, outcome: 'failed' } } })
    writeLinkedJournal(tree, ['2026-11-11T05:31:04.785Z [watchdog] linked-build repo=D:/tech/dsh-web reason=linked-drift'])
    expect(readLinkedBuild(tree, repo)).toEqual({ linkedBuild: 'building' })
  })

  it('never reads a longer tree path as this tree (prefix safety)', () => {
    const tree = stampTree()
    writeLinkedAccount(tree, account(1))
    // Only a dispatch for the LONGER path exists; a substring match would
    // wrongly call this tree building — the account's failed reading stands.
    writeLinkedJournal(tree, [`2026-11-11T05:31:04.785Z [watchdog] linked-build repo=${repo}-worktrees\\auto-route-1024 reason=linked-drift`])
    expect(readLinkedBuild(tree, repo)).toEqual({ linkedBuild: 'failed', linkedBuildFailures: 1 })
    expect(readLinkedBuild(tree, `${repo}-worktrees\\auto-route-1024`)).toBeUndefined()
  })

  it('drops the failed seat when the count itself is unusable, but keeps building', () => {
    const tree = stampTree()
    writeLinkedAccount(tree, account('nine'))
    expect(readLinkedBuild(tree, repo)).toBeUndefined()
    writeLinkedJournal(tree, [dispatch])
    expect(readLinkedBuild(tree, repo)).toEqual({ linkedBuild: 'building' })
    // An in-flight seat never needs the count (fire-preclaim-1207): unusable
    // failures + building + NO journal witness still reads as building.
    const fresh = stampTree()
    writeLinkedAccount(fresh, account('nine', 'building'))
    expect(readLinkedBuild(fresh, repo)).toEqual({ linkedBuild: 'building' })
  })

  it('keeps recognizing events behind a future journal prefix (format drift fails open, not loud)', () => {
    const tree = stampTree()
    writeLinkedAccount(tree, account(2))
    writeLinkedJournal(tree, ['42 2026-11-11T05:31:04.785Z [executor] linked-build repo=' + repo + ' reason=linked-drift'])
    expect(readLinkedBuild(tree, repo)).toEqual({ linkedBuild: 'building' })
    // A journal whose lines this reader cannot parse at all: no events for the
    // tree — the account stands as the failed reading rather than crashing.
    const alien = stampTree()
    writeLinkedAccount(alien, account(2))
    writeLinkedJournal(alien, ['42 2026-11-11T05:31:04.785Z [executor] a format this reader cannot parse'])
    expect(readLinkedBuild(alien, repo)).toEqual({ linkedBuild: 'failed', linkedBuildFailures: 2 })
  })

  it('reads the gate-defer signature as DEFERRED — queued ≠ failed (autobuild-linked-leg-daily-1224 丙案)', () => {
    const bare = stampTree()
    const dispatch = '[2026-12-23T03:42:51.707Z] linked-build repo=repo reason=linked-drift'
    // The defer seat: outcome=null WITH the kept alignment anchor (the exact
    // pair linked-defer-fail-1219 preserves); `failures` may be nonzero from
    // earlier REAL failures — the lamp must still say queued, never failed.
    writeLinkedAccount(bare, {
      version: 1,
      repos: { [repo]: { failures: 3, outcome: null, lastAttemptAt: '2026-12-23T03:42:52.336Z', lastFailedHead: '861915598da90fad87e3f240b523f8ff5e44453c', stall: null } },
    })
    expect(readLinkedBuild(bare, repo)).toEqual({ linkedBuild: 'deferred' })
    // 双向断言①: deferred never degrades into failed even with a count in hand.
    expect(readLinkedBuild(bare, repo)).not.toEqual({ linkedBuild: 'failed', linkedBuildFailures: 3 })
    // The journal witness (linked-build lines) dispatches the OTHER seats but
    // must never promote deferred back to building — queued is the whole claim.
    writeLinkedJournal(bare, [dispatch])
    expect(readLinkedBuild(bare, repo)).toEqual({ linkedBuild: 'deferred' })
    // 双向断言②: the FAILED seat still reads failed — never deferred.
    writeLinkedAccount(bare, account(3, 'failed'))
    expect(readLinkedBuild(bare, repo)).toEqual({ linkedBuild: 'failed', linkedBuildFailures: 3 })
    expect(readLinkedBuild(bare, repo)).not.toEqual({ linkedBuild: 'deferred' })
    // A null outcome WITHOUT the anchor = never dispatched → no seat (as before).
    writeLinkedAccount(bare, account(3, null))
    expect(readLinkedBuild(bare, repo)).toBeUndefined()
  })
})

describe('computeJudgment (the gather chain, off the host)', () => {
  it('answers a missing own manifest as NEED_BUILD[init] on both axes, facts attached, without spawning the CLI', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    const runStampCli = vi.fn()
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    expect(state.judgment.host.state).toBe('NEED_BUILD')
    expect(state.judgment.host.reasons).toEqual(['init'])
    expect(state.judgment.client.state).toBe('NEED_BUILD')
    expect(state.judgment.client.reasons).toEqual(['init'])
    expect(state.collectedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(state.repositoryRoot).toBe(repositoryRoot)
    expect(typeof state.judgment.facts?.configStamp).toBe('string')
    expect(runStampCli).not.toHaveBeenCalled()
  })

  it('answers OK on both axes when current stamps equal the baseline, through the runtime combination mirror', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: CLIENT_HASH })
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
    ])
    // The persisted runtime stamp and the fresh read share one capture here;
    // the combination mirror is pinned by the OK outcome: a format drift
    // between combineHostFace and the runtime stamp's own hash would surface
    // as NEED_BUILD instead.
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    expect(state.judgment.host.state).toBe('OK')
    expect(state.judgment.client.state).toBe('OK')
    // facts carry the COMBINED current face (what the R/B comparison consumed).
    expect(state.judgment.facts?.currentHostFace).toBe(combineHostFace([[repositoryRoot.replace(/\\/g, '/'), HOST_HASH]]))
    expect(state.judgment.facts?.ownFaceMoved).toBe(false)
  })

  it('reports NEED_ACTIVATE[config] on the host axis when the configuration moved past the captured R', async () => {
    const { repositoryRoot, dshHome } = fixtureTree({ sCfg: 'old-home' })
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: null })
    // R was captured against the old value; the fresh enumeration (this run's
    // only registry read — the collector never calls restartStamp) sees the new one.
    const registryQuery = (): string => '\n    HKEY_CURRENT_USER\\Environment\n        DSH_HOME    REG_SZ    new-home\n'
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
    ])
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery, runStampCli })
    expect(state.judgment.host.state).toBe('NEED_ACTIVATE')
    expect(state.judgment.host.reasons).toEqual(['config'])
  })

  it('appends refused when the executor refusal marker sits in the stamp directory (P2 拒建)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: null })
    writeFileSync(join(repositoryRoot, '.dsh-build', 'auto-build.refused'), JSON.stringify({
      at: '2026-12-13T00:00:00.000Z', reason: 'dirty',
    }))
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      { repository: repositoryRoot, kind: 'harness', host: 'z'.repeat(64), client: CLIENT_HASH },
    ])
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    expect(state.judgment.host.state).toBe('NEED_BUILD')
    expect(state.judgment.host.reasons).toEqual(['source', 'refused'])
  })

  it('appends missed when a journal debt went unanswered past the grace window (P2 失职)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: null })
    const stale = new Date(Date.now() - 20 * 60 * 1000).toISOString()
    writeFileSync(join(repositoryRoot, '.dsh-build', 'auto-build.log'), `${stale} [watchdog] need-build reason=source seq=1\n`)
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      { repository: repositoryRoot, kind: 'harness', host: 'z'.repeat(64), client: CLIENT_HASH },
    ])
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    expect(state.judgment.host.state).toBe('NEED_BUILD')
    expect(state.judgment.host.reasons).toEqual(['source', 'missed'])
  })

  it('probes a moved config file: config becomes config-invalid and the failed receipt names it (P3 加载失败)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: null })
    const profileDir = join(dshHome, 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'cordis.yml'), '[plugin]\n')
    // R froze the GOOD bytes (parts ride the capture since P2)…
    const raw = JSON.parse(readFileSync(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE), 'utf8')) as Record<string, unknown>
    raw.sCfg = 'old-config'
    raw.sCfgParts = computeConfigParts(dshHome, '')
    writeFileSync(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE), JSON.stringify(raw))
    // …then the file breaks: the fresh read sees the broken bytes, the probe
    // names the file, and the restart suggestion stays 压住.
    writeFileSync(join(profileDir, 'cordis.yml'), '[plugin\n')
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
    ])
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    expect(state.judgment.host.state).toBe('NEED_ACTIVATE')
    expect(state.judgment.host.reasons).toEqual(['config-invalid'])
    expect(state.judgment.host.configAction).toBeUndefined()
    expect(state.judgment.configLoad?.status).toBe('failed')
    expect(state.judgment.configLoad?.file).toContain('cordis.yml')
    expect(state.judgment.configLoad?.reason).toBeTruthy()
  })

  it('classifies a watch-face patch move as refresh: configAction + pending-refresh receipt (P2 刷新粗分)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: null })
    const profileDir = join(dshHome, 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    // The hot fixture is the profile patch — a file hmr watches and reconciles
    // (残余①: `settings.yaml` is off that face and no longer feeds this word).
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n')
    const raw = JSON.parse(readFileSync(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE), 'utf8')) as Record<string, unknown>
    raw.sCfg = 'old-config'
    raw.sCfgParts = computeConfigParts(dshHome, '')
    writeFileSync(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE), JSON.stringify(raw))
    // The applied write moved exactly one patch file (and it parses cleanly).
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '- id: web\n')
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
    ])
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    expect(state.judgment.host.state).toBe('NEED_ACTIVATE')
    expect(state.judgment.host.reasons).toEqual(['config'])
    expect(state.judgment.host.configAction).toBe('refresh')
    expect(state.judgment.configLoad).toEqual({ status: 'pending-refresh' })
  })

  it('a settings.yaml move never feeds pending-refresh: it classifies restart (残余① 词面处置)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: null })
    const profileDir = join(dshHome, 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    // A hot-looking ui-* section move: nothing re-reads settings.yaml (hmr does
    // not watch it), so promising "刷新页面" would be the 空转 word this task removed.
    writeFileSync(join(profileDir, 'settings.yaml'), 'ui-settings:\n  theme: dark\n')
    const raw = JSON.parse(readFileSync(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE), 'utf8')) as Record<string, unknown>
    raw.sCfg = 'old-config'
    raw.sCfgParts = computeConfigParts(dshHome, '')
    writeFileSync(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE), JSON.stringify(raw))
    writeFileSync(join(profileDir, 'settings.yaml'), 'ui-settings:\n  theme: light\n')
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
    ])
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    expect(state.judgment.host.state).toBe('NEED_ACTIVATE')
    expect(state.judgment.host.reasons).toEqual(['config'])
    expect(state.judgment.host.configAction).toBe('restart')
    expect(state.judgment.configLoad).toEqual({ status: 'pending-restart' })
  })

  it('reports an applied receipt with R restamp instant when the comparison agrees (P3 回执)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: null })
    const raw = JSON.parse(readFileSync(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE), 'utf8')) as Record<string, unknown>
    raw.sCfgAppliedAt = '2026-12-13T09:00:00.000Z'
    writeFileSync(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE), JSON.stringify(raw))
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
    ])
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    expect(state.judgment.host.state).toBe('OK')
    expect(state.judgment.configLoad).toEqual({ status: 'applied', at: '2026-12-13T09:00:00.000Z' })
  })

  it('carries the manifest write time on the release seat (builtAt, display only)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    writeHarnessManifest(repositoryRoot, {
      version: 1,
      kind: 'harness',
      time: '2026-12-13T08:30:00.000Z',
      sStartTime: '2026-12-13T08:30:00.000Z',
      builtFaces: ['host', 'client'],
      midBuildDirty: false,
      hostFaceHash: HOST_HASH,
      clientFaceHash: CLIENT_HASH,
      commit: 'abc1234',
      dirty: false,
      sStart: { repo: 'r', host: HOST_HASH, client: CLIENT_HASH },
      sEnd: { repo: 'r', host: HOST_HASH, client: CLIENT_HASH },
    })
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
    ])
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    expect(state.judgment.release?.commit).toBe('abc1234')
    expect(state.judgment.release?.builtAt).toBe('2026-12-13T08:30:00.000Z')
  })

  it('degrades to NEED_BUILD[unavailable] with one stderr line when the stamp CLI fails', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: null })
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const state = await computeJudgment({
      repositoryRoot,
      dshHome,
      registryQuery: () => '',
      runStampCli: vi.fn(async () => { throw new Error('git exploded') }),
    })
    expect(state.judgment.host.state).toBe('NEED_BUILD')
    expect(state.judgment.host.reasons).toEqual(['unavailable'])
    expect(state.judgment.detail).toContain('unavailable')
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('git exploded'))
  })

  it('stamps a real tree through the production CLI and lands OK against a matching baseline', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    // A real git tree whose manifest is written from its own computed stamps:
    // git init + sources + tsconfig graphs, then stamp, then baseline.
    writeFileSync(join(repositoryRoot, 'pnpm-workspace.yaml'), 'packages: []\n')
    writeFileSync(join(repositoryRoot, '.gitignore'), '.dsh-build/\n')
    writeFileSync(join(repositoryRoot, 'tsconfig.host.json'), '{"include":["src/host/**/*.ts"]}\n')
    writeFileSync(join(repositoryRoot, 'tsconfig.client.json'), '{"include":["src/client/**/*.ts"]}\n')
    mkdirSync(join(repositoryRoot, 'src', 'host'), { recursive: true })
    mkdirSync(join(repositoryRoot, 'src', 'client'), { recursive: true })
    writeFileSync(join(repositoryRoot, 'src', 'host', 'a.ts'), 'export const a = 1\n')
    writeFileSync(join(repositoryRoot, 'src', 'client', 'b.ts'), 'export const b = 2\n')
    execFileSync('git', ['-C', repositoryRoot, 'init'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repositoryRoot, 'add', '.'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repositoryRoot, '-c', 'user.name=stamp-fixture', '-c', 'user.email=stamp@fixture.invalid', 'commit', '-m', 'fixture'], { stdio: 'ignore' })
    const stamped = stampRepository({ repository: repositoryRoot, kind: 'harness' })
    expect(stamped.host).toMatch(/^[0-9a-f]{64}$/)
    writeBaseline(repositoryRoot, { host: stamped.host, client: stamped.client })
    // The production gatherer spawns the real signal-cli (the collector's one
    // allowed spawn site) from this module's own harness tree.
    writeRuntimeCapture(dshHome, { hostFaceHash: stamped.host }, repositoryRoot)
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '' })
    expect(state.judgment.host.state).toBe('OK')
    expect(state.judgment.client.state).toBe('OK')
    // Explicit budget: this is the suite's only real-git, real-CLI leg and its
    // cost is the integration itself (measured 2026-12-12: git init/add/commit
    // ~1.1s, stampRepository ~2.3s, the production CLI spawn ~3.3s), which sits
    // over vitest's default 5s on a loaded Windows box. The assertions above
    // still carry the judgment; only the clock was generous.
  }, 60_000)

  it('answers with a linked-manifest notice, then NEED_ACTIVATE[built] once the linked tree stamps (R/B keeps linked)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    const linked = linkedTree()
    linkStampCapableRepository(dshHome, linked)
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: null })
    writeRuntimeCapture(dshHome, { hostFaceHash: HOST_HASH }, repositoryRoot)
    // R captured with linked absent: the fresh read records the absence as a
    // notice while the host lamp stays OK (linked-split: INIT is own-manifest-only).
    const first = await computeJudgment({
      repositoryRoot, dshHome, registryQuery: () => '',
      runStampCli: vi.fn(async (): Promise<readonly CurrentStamp[]> => [
        { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
      ]),
    })
    expect(first.judgment.host.state).toBe('OK')
    expect(first.judgment.detail).toContain('linked manifest missing')
    // The linked tree gets stamped: its component enters the fresh
    // combination, the persisted R no longer matches, and the R/B comparison
    // — which keeps linked in full — raises NEED_ACTIVATE built. The collector
    // keeps no cache: the next run simply re-reads.
    writeBaseline(linked, { host: 'b'.repeat(64), client: null })
    const second = await computeJudgment({
      repositoryRoot, dshHome, registryQuery: () => '',
      runStampCli: vi.fn(async (): Promise<readonly CurrentStamp[]> => [
        { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
        { repository: linked, kind: 'harness', host: 'b'.repeat(64), client: CLIENT_HASH },
      ]),
    })
    expect(second.judgment.host.state).toBe('NEED_ACTIVATE')
    expect(second.judgment.host.reasons).toEqual(['built'])
  })

  it('pins linked-only source drift on ownFaceMoved=false while the lamp stays NEED_BUILD', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    const linked = linkedTree()
    linkStampCapableRepository(dshHome, linked)
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: null })
    writeBaseline(linked, { host: 'b'.repeat(64), client: null })
    const state = await computeJudgment({
      repositoryRoot, dshHome, registryQuery: () => '',
      runStampCli: vi.fn(async (): Promise<readonly CurrentStamp[]> => [
        // Own face matches its baseline; only the linked face drifted.
        { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
        { repository: linked, kind: 'harness', host: 'c'.repeat(64), client: CLIENT_HASH },
      ]),
    })
    expect(state.judgment.host.state).toBe('NEED_BUILD')
    expect(state.judgment.host.reasons).toEqual(['source'])
    expect(state.judgment.facts?.ownFaceMoved).toBe(false)
    expect(state.judgment.detail).toContain('linked repository source moved')
    expect(state.judgment.host.linkedRepo).toBe(linked)
    expect(state.judgment.detail).toContain(`drifted: ${linked}`)
  })

  it('attaches the confirmed linked build state post-judge, staying bare when unconfirmed (linked-lamp-twostate-1111)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    const linked = linkedTree()
    linkStampCapableRepository(dshHome, linked)
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: null })
    writeBaseline(linked, { host: 'b'.repeat(64), client: null })
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
      { repository: linked, kind: 'harness', host: 'c'.repeat(64), client: CLIENT_HASH },
    ])
    const options = { repositoryRoot, dshHome, registryQuery: () => '', runStampCli }

    // No account at all: the judgment carries no guessed seat (plain linked copy).
    const bare = await computeJudgment(options)
    expect(bare.judgment.host.state).toBe('NEED_BUILD')
    expect(bare.judgment.host.linkedBuild).toBeUndefined()
    expect(bare.judgment.host.linkedBuildFailures).toBeUndefined()

    // Pre-fix shape: the old pre-claim wrote `outcome=failed` before the run;
    // the open dispatch line proves it in flight (transitional accounts kept
    // readable — fire-preclaim-1207).
    writeLinkedAccount(repositoryRoot, { version: 1, repos: { [linked]: { failures: 1, outcome: 'failed' } } })
    writeLinkedJournal(repositoryRoot, [`2026-11-11T05:31:04.785Z [watchdog] linked-build repo=${linked} reason=linked-drift`])
    const building = await computeJudgment(options)
    expect(building.judgment.host.linkedBuild).toBe('building')
    expect(building.judgment.host.linkedBuildFailures).toBeUndefined()

    // The terminal failure line closes the attempt: failed with the account count.
    writeLinkedJournal(repositoryRoot, [`2026-11-11T05:32:55.740Z [watchdog] linked-build-failed repo=${linked} exit=1 output-tail=tsc boom`])
    const failed = await computeJudgment(options)
    expect(failed.judgment.host.linkedBuild).toBe('failed')
    expect(failed.judgment.host.linkedBuildFailures).toBe(1)
  })

  it('recovers from a killed build process in the very next run — no permanent BUILDING (O-1103)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: CLIENT_HASH })
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
    ])
    const options = { repositoryRoot, dshHome, registryQuery: () => '', runStampCli }
    // A stand-in build process under real control: the marker records its pid
    // (what beginBuild writes), then it is really killed — the observed 300s
    // foreground-timeout death, reproduced deterministically.
    const buildProcess = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true })
    await new Promise<void>((resolve, reject) => {
      buildProcess.once('spawn', () => { resolve() })
      buildProcess.once('error', reject)
    })
    const pid = buildProcess.pid
    if (pid === undefined) throw new Error('stand-in build process exposed no pid')
    const capturePath = join(repositoryRoot, '.dsh-build', 'restart-stamp.start.json')
    mkdirSync(join(repositoryRoot, '.dsh-build'), { recursive: true })
    writeFileSync(capturePath, JSON.stringify({
      version: 1,
      kind: 'harness-start',
      time: new Date().toISOString(),
      pid,
      faces: ['host', 'client'],
      sStart: { repo: 'r', host: HOST_HASH, client: CLIENT_HASH },
    }))

    // While the named process lives, the judgment is BUILDING: a live build is
    // never misjudged by the probe (the anti-blind-clearing half).
    expect((await computeJudgment(options)).judgment.host.state).toBe('BUILDING')

    buildProcess.kill('SIGKILL')
    await new Promise<void>((resolve) => { buildProcess.once('exit', () => { resolve() }) })

    // One run after the kill: the orphan marker is gone, its recovery line is
    // in the journal, and the judgment has recovered.
    const after = await computeJudgment(options)
    expect(after.judgment.host.state).toBe('OK')
    expect(after.judgment.client.state).toBe('OK')
    expect(existsSync(capturePath)).toBe(false)
    const journal = readFileSync(join(repositoryRoot, '.dsh-build', 'auto-build.log'), 'utf8')
    expect(journal).toContain('orphan-start-marker-cleared')
    expect(journal).toContain(`pid=${String(pid)}`)
  })

  it('answers BUILDING from a live build-start capture even while the baseline manifest is missing (restart-lamp-building-init-1129)', async () => {
    // The repro gate: baseline missing used to short-circuit to INIT before
    // the marker was consulted, masking a running build as INIT (the
    // watchdog judged BUILDING for the same moment). The marker's liveness
    // probe runs first (dead pid / >90min → orphan clear), so a LIVE pid
    // here must win the judgment.
    const { repositoryRoot, dshHome } = fixtureTree()
    const capturePath = join(repositoryRoot, '.dsh-build', 'restart-stamp.start.json')
    mkdirSync(join(repositoryRoot, '.dsh-build'), { recursive: true })
    writeFileSync(capturePath, JSON.stringify({
      version: 1,
      kind: 'harness-start',
      time: new Date().toISOString(),
      pid: process.pid,
      faces: ['host', 'client'],
      sStart: { repo: 'r', host: HOST_HASH, client: CLIENT_HASH },
    }))
    const runStampCli = vi.fn()
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    expect(state.judgment.host.state).toBe('BUILDING')
    expect(state.judgment.client.state).toBe('BUILDING')
    expect(state.judgment.host.startedAt).toBeTruthy()
    // A build in flight answers before any source gather: no CLI spawn.
    expect(runStampCli).not.toHaveBeenCalled()
    // The live marker stays — the anti-blind-clearing half.
    expect(existsSync(capturePath)).toBe(true)
  })

  it('answers NEED_BUILD[init] and clears an orphan start marker while the baseline manifest is missing (restart-lamp-building-init-1129)', async () => {
    // The other half of the order swap: with no live build behind the
    // marker, the liveness probe clears it (journal line) and the judgment
    // falls back to INIT — never a stuck BUILDING over a dead pid.
    const { repositoryRoot, dshHome } = fixtureTree()
    const capturePath = join(repositoryRoot, '.dsh-build', 'restart-stamp.start.json')
    mkdirSync(join(repositoryRoot, '.dsh-build'), { recursive: true })
    writeFileSync(capturePath, JSON.stringify({
      version: 1,
      kind: 'harness-start',
      time: new Date().toISOString(),
      pid: 2_147_480_000,
      faces: ['host', 'client'],
      sStart: { repo: 'r', host: HOST_HASH, client: CLIENT_HASH },
    }))
    const state = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli: vi.fn() })
    expect(state.judgment.host.state).toBe('NEED_BUILD')
    expect(state.judgment.host.reasons).toEqual(['init'])
    expect(existsSync(capturePath)).toBe(false)
    const journal = readFileSync(join(repositoryRoot, '.dsh-build', 'auto-build.log'), 'utf8')
    expect(journal).toContain('orphan-start-marker-cleared')
    expect(journal).toContain('pid=2147480000')
  })

  it('folds ONE frozen label into the page bake and the host seat — page==host ⟺ 同一构建, 生效==源码 when static (E案生效版本 不变量①/③)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    process.env.DSH_BUILD_STAMP_DSH_HOME = dshHome
    gitBuildTree(repositoryRoot)
    // The opening step freezes the label — the exact value the runner hands
    // the bundlers as DSH_CLIENT_VERSION_LABEL (the page's `page …` seat).
    const pageParts = beginBuild(repositoryRoot, ['host', 'client'])
    expect(pageParts).toBeDefined()
    const pageLabel = formatVersionLabel(pageParts!)
    endBuild(repositoryRoot)
    // The closing step carries it into the manifest — the block R freezes.
    expect(readHarnessManifest(repositoryRoot)?.versionLabel).toEqual(pageParts)
    persistRealRuntime(dshHome, repositoryRoot)
    const state = await computeJudgment({
      repositoryRoot, dshHome, registryQuery: () => '',
      runStampCli: vi.fn(async (): Promise<readonly CurrentStamp[]> => [
        stampRepository({ repository: repositoryRoot, kind: 'harness' }),
      ]),
    })
    // 不变量① (static): host re-folds R's own component faces through the
    // same combineVersionHash over the same frozen git seats → identical string.
    expect(state.judgment.effectiveVersion).toBe(pageLabel)
    expect(state.judgment.effectiveVersion).toMatch(/^\S+-\d{6}\.\d{6}-[0-9a-f]{8}$/)
    // 不变量③: source unmoved since the build → 生效号 == 源码号 → the
    // conditional `Code` row stays hidden (the two seats fold the same facts).
    expect(state.judgment.version).toBeDefined()
    expect(formatVersionLabel(state.judgment.version!)).toBe(pageLabel)
    expect(state.judgment.host.state).toBe('OK')
    expect(state.judgment.client.state).toBe('OK')
  }, 60_000)

  it('forks the host hash when a linked tree rebuilt after the bake — correct split, never a false equality (E案生效版本 不变量②)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    process.env.DSH_BUILD_STAMP_DSH_HOME = dshHome
    // The linked cohort member: a real git tree (the label capture reads its
    // git seats) carrying the stamp-script capability marker, linked from the
    // fixture profile — then its manifest v1 (face b) exists at bake time.
    const linked = linkedTree()
    mkdirSync(join(linked, 'scripts', 'restart-signal'), { recursive: true })
    writeFileSync(join(linked, 'scripts', 'restart-signal', 'build-stamp.ts'), '')
    gitBuildTree(linked)
    mkdirSync(join(dshHome, 'profiles', 'web'), { recursive: true })
    writeFileSync(
      join(dshHome, 'profiles', 'web', 'package.json'),
      JSON.stringify({ name: 'fixture-profile', dependencies: { 'fixture-plugin': `link:${linked}` } }),
    )
    writeBaseline(linked, { host: 'b'.repeat(64), client: null })
    gitBuildTree(repositoryRoot)
    const pageParts = beginBuild(repositoryRoot, ['host', 'client'])
    expect(pageParts).toBeDefined()
    const pageLabel = formatVersionLabel(pageParts!)
    endBuild(repositoryRoot)
    // The linked tree rebuilds (its manifest advances to face c) BEFORE the
    // host restarts: R will freeze the NEW linked component.
    writeBaseline(linked, { host: 'c'.repeat(64), client: null })
    persistRealRuntime(dshHome, repositoryRoot)
    const state = await computeJudgment({
      repositoryRoot, dshHome, registryQuery: () => '',
      runStampCli: vi.fn(async (): Promise<readonly CurrentStamp[]> => [
        stampRepository({ repository: repositoryRoot, kind: 'harness' }),
        { repository: linked, kind: 'harness', host: 'c'.repeat(64), client: CLIENT_HASH },
      ]),
    })
    const hostLabel = state.judgment.effectiveVersion
    expect(hostLabel).toBeDefined()
    // The git seats stay the SAME frozen block; only the hash forks — to the
    // component set R actually holds (linked face c), never the baked one.
    const ownManifest = readHarnessManifest(repositoryRoot)
    const expectedHash = combineVersionHash([
      { repository: repositoryRoot, hostFaceHash: ownManifest?.sStart.host ?? null, clientFaceHash: ownManifest?.sStart.client ?? null },
      { repository: linked, hostFaceHash: 'c'.repeat(64), clientFaceHash: null },
    ])
    expect(expectedHash).toBeDefined()
    expect(hostLabel).toBe(formatVersionLabel({ ...pageParts!, hash: expectedHash! }))
    // 分叉 → 拆行；两号不同 = 不会假相等 (the⟺'s no-false-equality direction).
    expect(hostLabel).not.toBe(pageLabel)
    expect(pageParts!.hash).not.toBe(expectedHash)
  }, 60_000)

  it('hides the effective seat when R carries no build-frozen block (pre-E manifest)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: CLIENT_HASH })
    const state = await computeJudgment({
      repositoryRoot, dshHome, registryQuery: () => '',
      // The stamp seats ride explicitly: the source label folds them through
      // collectVersion, and the contrast needs that seat PRESENT while the
      // build-frozen one hides (one absent seat never hides the other).
      runStampCli: vi.fn(async (): Promise<readonly CurrentStamp[]> => [
        { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH, branch: 'main', commitTime: 1_700_000_000 },
      ]),
    })
    expect(state.judgment.effectiveVersion).toBeUndefined()
    // 对照: the source seat rides its own leg — one absent seat never hides the other.
    expect(state.judgment.version).toBeDefined()
  })

  it('drops a malformed frozen block from R without failing the collect (fail-soft, 不撒谎)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree({ versionLabel: { branch: '', time: 'nope', hash: 'zz', dirty: 'x' } })
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: CLIENT_HASH })
    const state = await computeJudgment({
      repositoryRoot, dshHome, registryQuery: () => '',
      runStampCli: vi.fn(async (): Promise<readonly CurrentStamp[]> => [
        { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH, branch: 'main', commitTime: 1_700_000_000 },
      ]),
    })
    expect(state.judgment.effectiveVersion).toBeUndefined()
    // The collect itself stands: a display seat never takes the judgment down.
    expect(state.judgment.host.state).toBe('OK')
    expect(state.judgment.version).toBeDefined()
  })

  it('reads the build seat off the FRESH manifest — a build finished after the host start forks it from the host seat (三号直显 分期4)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    process.env.DSH_BUILD_STAMP_DSH_HOME = dshHome
    gitBuildTree(repositoryRoot)
    // The build R freezes: the label the page bake also carries.
    const loadedParts = beginBuild(repositoryRoot, ['host', 'client'])
    expect(loadedParts).toBeDefined()
    const loadedLabel = formatVersionLabel(loadedParts!)
    endBuild(repositoryRoot)
    persistRealRuntime(dshHome, repositoryRoot)
    // A NEWER build lands on disk afterwards — its own frozen block — while the
    // host process keeps running the build it started with (no restart).
    const newestParts = {
      ...loadedParts!,
      time: new Date(Date.parse(loadedParts!.time) + 3_600_000).toISOString(),
      hash: 'deadbeef',
    }
    const manifest = readHarnessManifest(repositoryRoot)
    expect(manifest?.versionLabel).toEqual(loadedParts)
    writeHarnessManifest(repositoryRoot, { ...manifest!, versionLabel: newestParts })
    const state = await computeJudgment({
      repositoryRoot, dshHome, registryQuery: () => '',
      runStampCli: vi.fn(async (): Promise<readonly CurrentStamp[]> => [
        stampRepository({ repository: repositoryRoot, kind: 'harness' }),
      ]),
    })
    // The host seat names the build R loaded — the newer build never moved it.
    expect(state.judgment.effectiveVersion).toBe(loadedLabel)
    // The build seat names the newest build on disk: the SAME formatter over a
    // DIFFERENT source (fresh manifest block, verbatim — never R's faces), so
    // the two numbers fork. That fork is the third row's whole reason to exist.
    expect(state.judgment.buildVersion).toBe(formatVersionLabel(newestParts))
    expect(state.judgment.buildVersion).not.toBe(state.judgment.effectiveVersion)
    expect(state.judgment.host.state).toBe('OK')
    expect(state.judgment.client.state).toBe('OK')
  }, 60_000)

  it('hides the build seat when the fresh manifest carries no usable block, keeping the host seat (fail-soft 互不牵连)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    process.env.DSH_BUILD_STAMP_DSH_HOME = dshHome
    gitBuildTree(repositoryRoot)
    const loadedParts = beginBuild(repositoryRoot, ['host', 'client'])
    expect(loadedParts).toBeDefined()
    const loadedLabel = formatVersionLabel(loadedParts!)
    endBuild(repositoryRoot)
    persistRealRuntime(dshHome, repositoryRoot)
    const manifest = readHarnessManifest(repositoryRoot)
    expect(manifest?.versionLabel).toEqual(loadedParts)
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      stampRepository({ repository: repositoryRoot, kind: 'harness' }),
    ])
    // ① pre-E manifest: the block is gone from disk (R still holds its copy).
    const { versionLabel: dropped, ...preE } = manifest!
    expect(dropped).toBeDefined()
    writeHarnessManifest(repositoryRoot, preE)
    const withoutBlock = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    expect(withoutBlock.judgment.buildVersion).toBeUndefined()
    expect(withoutBlock.judgment.effectiveVersion).toBe(loadedLabel)
    // ② malformed block: written as RAW JSON on purpose — the manifest's own
    // type would refuse it, and an on-disk block is untrusted input anyway.
    // The read drops it the way the wire validator would (resolveVersion,
    // 不撒谎) — the seat hides, the collect stands.
    writeFileSync(
      join(repositoryRoot, '.dsh-build', 'restart-stamp.json'),
      JSON.stringify({ ...preE, versionLabel: { branch: '', time: 'nope', hash: 'zz', dirty: 'x' } }),
    )
    const malformed = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    expect(malformed.judgment.buildVersion).toBeUndefined()
    expect(malformed.judgment.effectiveVersion).toBe(loadedLabel)
    expect(malformed.judgment.host.state).toBe('OK')
  }, 60_000)
})

describe('state write the host consumes', () => {
  it('writes an atomic file the host reads back verbatim (producer/consumer round trip)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    writeBaseline(repositoryRoot, { host: HOST_HASH, client: CLIENT_HASH })
    const runStampCli = vi.fn(async (): Promise<readonly CurrentStamp[]> => [
      { repository: repositoryRoot, kind: 'harness', host: HOST_HASH, client: CLIENT_HASH },
    ])
    const collected = await computeJudgment({ repositoryRoot, dshHome, registryQuery: () => '', runStampCli })
    const path = join(dshHome, RESTART_SIGNAL_STATE_FILE)
    writeStateFile(path, collected)
    // No half-written temp file survives the rename.
    expect(existsSync(`${path}.tmp-${String(process.pid)}`)).toBe(false)
    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    expect(onDisk.schema).toBe(RESTART_SIGNAL_STATE_SCHEMA)
    expect(onDisk.collectedAt).toBe(collected.collectedAt)
    expect(Number.isFinite(Date.parse(String(onDisk.collectedAt)))).toBe(true)
    // The host's own reader answers the very judgment the collector judged.
    const served = await collectRestartSignal({ dshHome })
    expect(served.host.state).toBe(collected.judgment.host.state)
    expect(served.client.state).toBe(collected.judgment.client.state)
    expect(served.detail).toBe(collected.judgment.detail)
    expect(served.facts?.configStamp).toBe(collected.judgment.facts?.configStamp)
    resetRestartSignalForTest()
  })

  it('carries the linked build pair through the round trip, dropping a malformed pair instead of failing the read (linked-lamp-twostate-1111)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    const path = join(dshHome, RESTART_SIGNAL_STATE_FILE)
    writeStateFile(path, {
      collectedAt: new Date().toISOString(),
      repositoryRoot,
      judgment: {
        host: { state: 'NEED_BUILD', reasons: ['source'], linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'failed', linkedBuildFailures: 9, detail: 'linked drift' },
        client: { state: 'OK', detail: 'client agrees' },
        detail: 'linked drift',
      },
    })
    const served = await collectRestartSignal({ dshHome })
    expect(served.host.linkedBuild).toBe('failed')
    expect(served.host.linkedBuildFailures).toBe(9)
    resetRestartSignalForTest()

    // Malformed pair (failed without a count): the seat drops fail-open, the
    // judgment itself still serves — one bad copy seat never 500s the route.
    writeStateFile(path, {
      collectedAt: new Date().toISOString(),
      repositoryRoot,
      judgment: {
        host: { state: 'NEED_BUILD', reasons: ['source'], linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'failed', detail: 'linked drift' },
        client: { state: 'OK', detail: 'client agrees' },
        detail: 'linked drift',
      },
    })
    const degraded = await collectRestartSignal({ dshHome })
    expect(degraded.host.state).toBe('NEED_BUILD')
    expect(degraded.host.linkedBuild).toBeUndefined()
    expect(degraded.host.linkedBuildFailures).toBeUndefined()
    resetRestartSignalForTest()
  })

  it('round-trips the effective seat through the state file, dropping an unusable one (E案生效版本)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    const path = join(dshHome, RESTART_SIGNAL_STATE_FILE)
    writeStateFile(path, {
      collectedAt: new Date().toISOString(),
      repositoryRoot,
      judgment: {
        host: { state: 'OK', detail: 'fixture' },
        client: { state: 'OK', detail: 'fixture' },
        detail: 'fixture',
        effectiveVersion: 'm261212.111902-36f0aff2',
        buildVersion: 'm261212.143005-aabbccdd',
      },
    })
    const served = await collectRestartSignal({ dshHome })
    expect(served.effectiveVersion).toBe('m261212.111902-36f0aff2')
    expect(served.buildVersion).toBe('m261212.143005-aabbccdd')
    resetRestartSignalForTest()
    // Fail-soft round trip: an empty seat parses to absent, the judgment stands.
    writeStateFile(path, {
      collectedAt: new Date().toISOString(),
      repositoryRoot,
      judgment: {
        host: { state: 'OK', detail: 'fixture' },
        client: { state: 'OK', detail: 'fixture' },
        detail: 'fixture',
        effectiveVersion: '',
        buildVersion: '',
      },
    })
    const degraded = await collectRestartSignal({ dshHome })
    expect(degraded.effectiveVersion).toBeUndefined()
    expect(degraded.buildVersion).toBeUndefined()
    expect(degraded.host.state).toBe('OK')
    resetRestartSignalForTest()
  })

  it('rings the refresh listeners when only the linked build seat moves (the push bell keys on it)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    const path = join(dshHome, RESTART_SIGNAL_STATE_FILE)
    const seen: string[] = []
    const off = onRestartSignalStateRefresh((judgment) => { seen.push(judgment.host.linkedBuild ?? 'none') })
    writeStateFile(path, {
      collectedAt: new Date().toISOString(),
      repositoryRoot,
      judgment: {
        host: { state: 'NEED_BUILD', reasons: ['source'], linkedRepo: 'D:/tech/dsh-web', detail: 'linked drift' },
        client: { state: 'OK', detail: 'client agrees' },
        detail: 'linked drift',
      },
    })
    await collectRestartSignal({ dshHome })
    writeStateFile(path, {
      collectedAt: new Date().toISOString(),
      repositoryRoot,
      judgment: {
        host: { state: 'NEED_BUILD', reasons: ['source'], linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'building', detail: 'linked drift' },
        client: { state: 'OK', detail: 'client agrees' },
        detail: 'linked drift',
      },
    })
    await collectRestartSignal({ dshHome })
    off()
    expect(seen).toEqual(['none', 'building'])
    resetRestartSignalForTest()
  })

  it('keeps a stale collector file from ever being served (the host freshness bound reads this mtime)', async () => {
    const { repositoryRoot, dshHome } = fixtureTree()
    const collected: CollectedState = {
      collectedAt: new Date(Date.now() - STATE_FRESH_MS - 60_000).toISOString(),
      repositoryRoot,
      judgment: { host: { state: 'OK', detail: 'ancient' }, client: { state: 'OK', detail: 'ancient' }, detail: 'ancient' },
    }
    const path = join(dshHome, RESTART_SIGNAL_STATE_FILE)
    writeStateFile(path, collected)
    // The freshness bound keys on mtime (the host never trusts wall-clock
    // claims inside the body): backdate it the way an old collection ages.
    const backdated = new Date(Date.now() - STATE_FRESH_MS - 60_000)
    utimesSync(path, backdated, backdated)
    await expect(collectRestartSignal({ dshHome })).rejects.toThrow('state file stale')
    resetRestartSignalForTest()
  })

  it('journals one loud line per run (the failure channel a scheduler console cannot carry)', () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'signal-collect-journal-'))
    temporary.push(dshHome)
    writeRunJournal(dshHome, 'FAIL runtime capture absent: test')
    const journal = readFileSync(join(dshHome, 'restart-signal-collect.log'), 'utf8')
    expect(journal).toContain('FAIL runtime capture absent: test')
  })

  it('pins the registration contract the live readout verifies against', () => {
    expect(COLLECT_TASK_NAME).toBe('DSH-Restart-Signal-Collect')
    expect(COLLECT_TASK_MINUTES).toBe(1)
  })
})

describe('event trigger gate + collect lock (signal-event-trigger-1213)', () => {
  it('counts only mainline branches as code-update events', () => {
    for (const branch of ['master', 'main', 'dev']) expect(isMainlineEventBranch(branch), branch).toBe(true)
    for (const branch of ['wt/prod-version-mgmt-1211', 'feature/x', 'HEAD']) expect(isMainlineEventBranch(branch), branch).toBe(false)
  })

  it('serializes concurrent collectors: a live holder times out, release re-opens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signal-collect-lock-'))
    try {
      const first = await acquireCollectLock(dir, { waitMs: 500 })
      expect(first).not.toBeNull()
      // Second runner against a live holder: bounded wait, then give up loud.
      const second = await acquireCollectLock(dir, { waitMs: 120, pollMs: 20 })
      expect(second).toBeNull()
      first?.release()
      const third = await acquireCollectLock(dir, { waitMs: 500 })
      expect(third).not.toBeNull()
      // Release is idempotent: a second call after the file is gone must not throw.
      third?.release()
      third?.release()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('steals a dead-owner lock and a past-stale lock, never a fresh unreadable one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signal-collect-lock-'))
    const path = join(dir, 'restart-signal-collect.lock')
    try {
      // Dead owner: pid past the Windows max cannot exist → non-EPERM throw = dead.
      writeFileSync(path, JSON.stringify({ pid: 4_194_304, startedAt: new Date().toISOString() }))
      const afterDead = await acquireCollectLock(dir, { waitMs: 200, pollMs: 20 })
      expect(afterDead).not.toBeNull()
      afterDead?.release()
      // Live pid wedged past staleMs → steal.
      writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - 6 * 60_000).toISOString() }))
      const afterWedged = await acquireCollectLock(dir, { waitMs: 200, pollMs: 20 })
      expect(afterWedged).not.toBeNull()
      afterWedged?.release()
      // Fresh unreadable content (a half-written lock) → never stolen in-window.
      writeFileSync(path, '')
      const onPartial = await acquireCollectLock(dir, { waitMs: 120, pollMs: 20 })
      expect(onPartial).toBeNull()
      rmSync(path, { force: true })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

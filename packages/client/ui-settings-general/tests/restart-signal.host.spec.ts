/**
 * Restart-signal state machine: the pure five-state-per-axis judgment
 * (prod-version-mgmt-1211 P1, 7→5 breaking — precedence, the NEED_ACTIVATE
 * reason lists, the folded INIT, the per-face BUILDING, and the conservative
 * degradation when stamps are unavailable) plus the off-host state-file read
 * that feeds the host (offhost-1110): fresh file served directly, mtime change
 * re-reads and publishes, stale file falls back to the last fresh judgment,
 * absent/stale-with-none rejects unavailable — the host never spawns anything.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  RESTART_SIGNAL_STATE_FILE,
  RESTART_SIGNAL_STATE_SCHEMA,
  RestartSignalStateUnavailableError,
  STATE_FRESH_MS,
  collectRestartSignal,
  combineHostFace,
  invalidateRestartSignalCache,
  judgeRestartSignal,
  lastRestartSignalJudgment,
  onRestartSignalJudgment,
  onRestartSignalStateRefresh,
  readBuildStartCaptureTime,
  resetRestartSignalForTest,
  type RestartSignalInputs,
  type RestartSignalJudgment,
} from '../src/restart-signal.ts'
import { resetRestartStampForTest } from '../src/restart-stamp.ts'
import type { RestartSignalAxisView } from '../src/restart.ts'

/** One axis seat of a state-file fixture: the wire view plus the per-axis
 * `detail` the /2 collector writes verbatim — the reader validates it and
 * re-attaches it (`parseStateAxisJudgment`), so a fixture axis without one is
 * a malformed file. Optional here; the writer below fills the default the way
 * `judgeRestartSignal` always does. */
type AxisFixture = RestartSignalAxisView & { readonly detail?: string }

const HOST_HASH = 'a'.repeat(64)
const CLIENT_HASH = 'b'.repeat(64)

/** The combined client baseline the default component set produces — the client
 * axis always compares COMBINED combinations (跨仓补齐), so the default current
 * face has to be the same combination or every default case would sit on a
 * phantom client gap. */
const CLIENT_BASELINE = combineHostFace([['C:\\repo', CLIENT_HASH]])

/** One judgment's full input with sane baseline defaults; overrides name the case. */
function inputs(overrides: Partial<RestartSignalInputs> = {}): RestartSignalInputs {
  const runtimeStamp = {
    state: 'BASELINE' as const, reasons: [], notices: [], hostFaceHash: HOST_HASH, sCfg: 'cfg-1',
    capturedAt: '2026-10-25T00:00:00.000Z',
    components: [{
      repository: 'C:\\repo', kind: 'harness' as const, time: 't', builtFaces: ['host', 'client'],
      midBuildDirty: false, hostFaceHash: HOST_HASH, clientFaceHash: CLIENT_HASH,
    }],
  }
  return {
    runtime: runtimeStamp,
    fresh: runtimeStamp,
    configStamp: 'cfg-1',
    buildingFaces: undefined,
    failed: false,
    currentHostFace: HOST_HASH,
    currentClientFace: CLIENT_BASELINE,
    ...overrides,
  }
}

describe('judgeRestartSignal', () => {
  it('folds a missing baseline into NEED_BUILD with reason init on BOTH axes', () => {
    const judgment = judgeRestartSignal(inputs({
      fresh: { ...inputs().fresh, state: 'INIT', reasons: ['harness manifest missing: x'], hostFaceHash: undefined },
      currentHostFace: undefined,
    }))
    expect(judgment.host.state).toBe('NEED_BUILD')
    expect(judgment.host.reasons).toEqual(['init'])
    expect(judgment.client.state).toBe('NEED_BUILD')
    expect(judgment.client.reasons).toEqual(['init'])
    expect(judgment.detail).toContain('harness manifest missing')
  })

  it('reports BUILDING on both axes while the build-start capture exists, before any source judgment', () => {
    const judgment = judgeRestartSignal(inputs({ buildingFaces: ['host', 'client'], currentHostFace: 'other' }))
    expect(judgment.host.state).toBe('BUILDING')
    expect(judgment.client.state).toBe('BUILDING')
  })

  it('reports BUILDING over a missing baseline while a build is in flight (restart-lamp-building-init-1129)', () => {
    // A live build outranks INIT: baseline missing is a source fact, and the
    // build in flight is exactly what re-establishes it — the lamp must show
    // the running build (the watchdog's BUILDING-first order), not INIT.
    const judgment = judgeRestartSignal(inputs({
      fresh: { ...inputs().fresh, state: 'INIT', reasons: ['harness manifest missing: x'], hostFaceHash: undefined },
      buildingFaces: ['host', 'client'],
      currentHostFace: undefined,
    }))
    expect(judgment.host.state).toBe('BUILDING')
    expect(judgment.client.state).toBe('BUILDING')
    expect(judgment.detail).toContain('build-start capture present')
  })

  it('still reports NEED_BUILD[init] when the baseline is missing and no build is in flight', () => {
    const judgment = judgeRestartSignal(inputs({
      fresh: { ...inputs().fresh, state: 'INIT', reasons: ['harness manifest missing: x'], hostFaceHash: undefined },
      buildingFaces: undefined,
      currentHostFace: undefined,
    }))
    expect(judgment.host.state).toBe('NEED_BUILD')
    expect(judgment.host.reasons).toEqual(['init'])
  })

  it('carries the build-start time on a BUILDING judgment, and none without one (build-timer-tooltip-1101)', () => {
    const startedAt = '2026-11-01T13:36:21.476Z'
    expect(judgeRestartSignal(inputs({ buildingFaces: ['host', 'client'], buildingStartedAt: startedAt })).host.startedAt).toBe(startedAt)
    expect(judgeRestartSignal(inputs({ buildingFaces: ['host', 'client'] })).host.startedAt).toBeUndefined()
  })

  it('judges each face on its own: buildingFaces [client] leaves the host axis judging source', () => {
    // BUILDING 按面拆 (prod-version-mgmt-1211 P1): only the covered face shows
    // the build lamp; an uncovered face keeps judging its own source truth.
    const judgment = judgeRestartSignal(inputs({ buildingFaces: ['client'], currentHostFace: 'c'.repeat(64) }))
    expect(judgment.host.state).toBe('NEED_BUILD')
    expect(judgment.host.reasons).toEqual(['source'])
    expect(judgment.client.state).toBe('BUILDING')
  })

  it('reports BUILD_FAILED on both axes while the failure record exists', () => {
    const judgment = judgeRestartSignal(inputs({ failed: true }))
    expect(judgment.host.state).toBe('BUILD_FAILED')
    expect(judgment.client.state).toBe('BUILD_FAILED')
  })

  it('prefers BUILDING over BUILD_FAILED while both markers linger', () => {
    const judgment = judgeRestartSignal(inputs({ buildingFaces: ['host', 'client'], failed: true }))
    expect(judgment.host.state).toBe('BUILDING')
    expect(judgment.client.state).toBe('BUILDING')
  })

  it('reports NEED_BUILD[source] when host-face source moved past the baseline', () => {
    const judgment = judgeRestartSignal(inputs({ currentHostFace: 'c'.repeat(64) }))
    expect(judgment.host.state).toBe('NEED_BUILD')
    expect(judgment.host.reasons).toEqual(['source'])
  })

  it('keeps the NEED_BUILD lamp for linked-only drift but names the linked cause (build trigger scope: own face)', () => {
    // The lamp stays NEED_BUILD — linked source really is unbuilt — while
    // ownFaceMoved=false tells the dispatcher no build of this tree can clear it.
    const judgment = judgeRestartSignal(inputs({
      currentHostFace: 'c'.repeat(64),
      ownFaceMoved: false,
      linkedRepos: ['D:\\linked-repo'],
    }))
    expect(judgment.host.state).toBe('NEED_BUILD')
    expect(judgment.host.reasons).toEqual(['source'])
    expect(judgment.host.linkedRepo).toBe('D:\\linked-repo')
    expect(judgment.host.detail).toContain('linked repository source moved')
    expect(judgment.host.detail).toContain('build trigger scope: this tree only')
    expect(judgment.host.detail).toContain('drifted: D:\\linked-repo')
  })

  it('lets linked-manifest notices ride the judgment detail without changing the state', () => {
    const judgment = judgeRestartSignal(inputs({
      fresh: { ...inputs().fresh, notices: ['linked manifest missing: D:/linked-repo'] },
    }))
    expect(judgment.host.state).toBe('OK')
    expect(judgment.client.state).toBe('OK')
    expect(judgment.detail).toContain('linked manifest missing: D:/linked-repo')
  })

  it('degrades conservatively to NEED_BUILD[unavailable] when current stamps are unavailable', () => {
    const judgment = judgeRestartSignal(inputs({ currentHostFace: undefined }))
    expect(judgment.host.state).toBe('NEED_BUILD')
    expect(judgment.host.reasons).toEqual(['unavailable'])
    expect(judgment.host.detail).toContain('unavailable')
  })

  it('puts NEED_BUILD before every activation branch so a dirty tree never guides a white restart', () => {
    const judgment = judgeRestartSignal(inputs({
      currentHostFace: 'c'.repeat(64),
      configStamp: 'cfg-2',
      runtime: { ...inputs().runtime, hostFaceHash: 'd'.repeat(64) },
    }))
    expect(judgment.host.state).toBe('NEED_BUILD')
  })

  it('reports NEED_ACTIVATE with reason config on the host axis when S_cfg moved since process start', () => {
    const judgment = judgeRestartSignal(inputs({ configStamp: 'cfg-2' }))
    expect(judgment.host.state).toBe('NEED_ACTIVATE')
    expect(judgment.host.reasons).toEqual(['config'])
  })

  it('reports NEED_ACTIVATE with reason built on the host axis when the baseline moved past the runtime stamp', () => {
    const judgment = judgeRestartSignal(inputs({ runtime: { ...inputs().runtime, hostFaceHash: 'd'.repeat(64) } }))
    expect(judgment.host.state).toBe('NEED_ACTIVATE')
    expect(judgment.host.reasons).toEqual(['built'])
  })

  it('reports NEED_ACTIVATE with reason built when the process started before any baseline', () => {
    const judgment = judgeRestartSignal(inputs({
      runtime: { ...inputs().runtime, state: 'INIT', hostFaceHash: undefined },
    }))
    expect(judgment.host.state).toBe('NEED_ACTIVATE')
    expect(judgment.host.reasons).toEqual(['built'])
    expect(judgment.host.detail).toContain('before any baseline')
  })

  it('lists BOTH causes on the host axis when a configuration change and a newer build land together (双因都列)', () => {
    // config keeps its documented priority over built, but neither is dropped:
    // one lamp, two seats, config first.
    const judgment = judgeRestartSignal(inputs({
      configStamp: 'cfg-2',
      runtime: { ...inputs().runtime, hostFaceHash: 'd'.repeat(64) },
    }))
    expect(judgment.host.state).toBe('NEED_ACTIVATE')
    expect(judgment.host.reasons).toEqual(['config', 'built'])
    expect(judgment.host.detail).toContain('configured sources changed')
    expect(judgment.host.detail).toContain('build baseline moved past')
    // The client axis stays on its own judgment (activation never rides here).
    expect(judgment.client.state).toBe('OK')
  })

  it('reports NEED_BUILD[source] on the client axis when only the client face moved', () => {
    const judgment = judgeRestartSignal(inputs({ currentClientFace: 'e'.repeat(64) }))
    expect(judgment.host.state).toBe('OK')
    expect(judgment.client.state).toBe('NEED_BUILD')
    expect(judgment.client.reasons).toEqual(['source'])
  })

  it('judges the client axis over the COMBINED face of every in-scope component (跨仓补齐)', () => {
    // The combined baseline folds every component's client baseline together,
    // and the current face mirrors that combination — a component with a null
    // baseline contributes `ABSENT` on BOTH sides, so dsh-web's constant
    // `client: 'n/a'` stamp can never enter the combination raw and raise a
    // phantom gap.
    const own = { repository: 'C:\\repo', kind: 'harness' as const, time: 't', builtFaces: ['host', 'client'], midBuildDirty: false, hostFaceHash: HOST_HASH, clientFaceHash: CLIENT_HASH }
    const linked = { repository: 'D:\\linked', kind: 'dsh-web' as const, time: 't', builtFaces: ['host'], midBuildDirty: false, hostFaceHash: HOST_HASH, clientFaceHash: null }
    const components = [own, linked]
    const combined = (rows: readonly (readonly [string, string])[]): string => combineHostFace(rows)
    const inSync = combined([['C:\\repo', CLIENT_HASH], ['D:\\linked', 'ABSENT']])
    const moved = combined([['C:\\repo', CLIENT_HASH], ['D:\\linked', 'f'.repeat(64)]])

    expect(judgeRestartSignal(inputs({
      fresh: { ...inputs().fresh, components },
      currentClientFace: inSync,
    })).client.state).toBe('OK')

    const gap = judgeRestartSignal(inputs({
      fresh: { ...inputs().fresh, components },
      currentClientFace: moved,
    }))
    expect(gap.client.state).toBe('NEED_BUILD')
    expect(gap.client.reasons).toEqual(['source'])
    expect(gap.host.state).toBe('OK')
  })

  it('reports NEED_BUILD[init] on the client axis when no in-scope manifest ever built a client face', () => {
    const components = [{ repository: 'C:\\repo', kind: 'harness' as const, time: 't', builtFaces: ['client'], midBuildDirty: false, hostFaceHash: HOST_HASH, clientFaceHash: null }]
    const judgment = judgeRestartSignal(inputs({
      runtime: { ...inputs().runtime, components },
      fresh: { ...inputs().fresh, components },
    }))
    expect(judgment.host.state).toBe('OK')
    expect(judgment.client.state).toBe('NEED_BUILD')
    expect(judgment.client.reasons).toEqual(['init'])
    expect(judgment.client.detail).toContain('never been built')
  })

  it('reports OK on both axes when every fact agrees', () => {
    const judgment = judgeRestartSignal(inputs())
    expect(judgment.host.state).toBe('OK')
    expect(judgment.client.state).toBe('OK')
    expect(judgment.detail).toContain('agree')
  })

  it('appends refused after source when the executor refused the dirty tree (P2 拒建分流)', () => {
    const judgment = judgeRestartSignal(inputs({ currentHostFace: 'z'.repeat(64), buildRefused: true }))
    expect(judgment.host.state).toBe('NEED_BUILD')
    expect(judgment.host.reasons).toEqual(['source', 'refused'])
  })

  it('appends missed after source when the journal debt went unanswered (P2 失职分流)', () => {
    const judgment = judgeRestartSignal(inputs({ currentHostFace: 'z'.repeat(64), buildMissed: true }))
    expect(judgment.host.reasons).toEqual(['source', 'missed'])
  })

  it('prefers refused over missed — a refusal IS the executor answering', () => {
    const judgment = judgeRestartSignal(inputs({
      currentHostFace: 'z'.repeat(64), buildRefused: true, buildMissed: true,
    }))
    expect(judgment.host.reasons).toEqual(['source', 'refused'])
  })

  it('rides the分流 on the INIT branch too (a bootstrap build can be refused)', () => {
    const judgment = judgeRestartSignal(inputs({
      fresh: { ...inputs().fresh, state: 'INIT', reasons: ['harness manifest missing'], hostFaceHash: undefined },
      buildRefused: true,
    }))
    expect(judgment.host.reasons).toEqual(['init', 'refused'])
  })

  it('swaps config for config-invalid when the changed file fails its parse probe (P3 压住重启建议)', () => {
    const judgment = judgeRestartSignal(inputs({
      configStamp: 'cfg-2',
      configLoadFailed: { file: 'C:/home/cordis.yml', reason: 'bad yaml' },
    }))
    expect(judgment.host.state).toBe('NEED_ACTIVATE')
    expect(judgment.host.reasons).toEqual(['config-invalid'])
    expect(judgment.host.detail).toContain('C:/home/cordis.yml')
    expect(judgment.host.detail).toContain('bad yaml')
    expect(judgment.host.configAction).toBeUndefined()
  })

  it('keeps built beside config-invalid (双因都列) but still no configAction seat', () => {
    const judgment = judgeRestartSignal(inputs({
      configStamp: 'cfg-2',
      configLoadFailed: { file: 'f.yml', reason: 'r' },
      runtime: { ...inputs().runtime, hostFaceHash: 'd'.repeat(64) },
    }))
    expect(judgment.host.reasons).toEqual(['config-invalid', 'built'])
    expect(judgment.host.configAction).toBeUndefined()
  })

  it('carries the classified configAction beside a plain config reason (P2 刷新粗分)', () => {
    const refresh = judgeRestartSignal(inputs({ configStamp: 'cfg-2', configAction: 'refresh' }))
    expect(refresh.host.reasons).toEqual(['config'])
    expect(refresh.host.configAction).toBe('refresh')
    const restart = judgeRestartSignal(inputs({ configStamp: 'cfg-2', configAction: 'restart' }))
    expect(restart.host.configAction).toBe('restart')
    const unclassified = judgeRestartSignal(inputs({ configStamp: 'cfg-2' }))
    expect(unclassified.host.configAction).toBeUndefined()
  })

  it('never lights configAction on a built-only activation', () => {
    const judgment = judgeRestartSignal(inputs({ runtime: { ...inputs().runtime, hostFaceHash: 'd'.repeat(64) }, configAction: 'refresh' }))
    expect(judgment.host.reasons).toEqual(['built'])
    expect(judgment.host.configAction).toBeUndefined()
  })
})

describe('combineHostFace', () => {
  it('normalizes separators before hashing', () => {
    expect(combineHostFace([['C:\\repo', 'x']])).toBe(combineHostFace([['C:/repo', 'x']]))
  })
})

/** Throwaway DSH home for one state-read test. */
const temporary: string[] = []

function fixtureHome(): string {
  const dshHome = mkdtempSync(join(tmpdir(), 'restart-state-home-'))
  temporary.push(dshHome)
  return dshHome
}

/** One collector-shaped state body; `ageMs` backdates the mtime to make it
 * stale, `mtime` pins it (same-key tricks), `totalSize` space-pads the JSON to
 * an exact byte count (trailing whitespace is valid JSON). The judgment rides
 * the two-axis wire shape (prod-version-mgmt-1211 P1) — there is no flat
 * `state` seat left to write — and every axis carries the per-axis `detail`
 * the collector writes and the reader re-attaches (collector-shaped, not
 * wire-shaped). */
function writeState(
  dshHome: string,
  judgment: Omit<Partial<RestartSignalJudgment>, 'host' | 'client'> & {
    readonly host: AxisFixture
    readonly client: AxisFixture
  },
  options: {
    readonly ageMs?: number
    readonly mtime?: Date
    readonly totalSize?: number
    readonly collectedAt?: string
    readonly raw?: string
  } = {},
): string {
  const path = join(dshHome, RESTART_SIGNAL_STATE_FILE)
  let body = options.raw ?? JSON.stringify({
    schema: RESTART_SIGNAL_STATE_SCHEMA,
    collectedAt: options.collectedAt ?? new Date().toISOString(),
    repositoryRoot: 'C:\\repo',
    judgment: {
      detail: 'fixture',
      ...judgment,
      // Collector-shaped axes: the /2 writer always lands a per-axis `detail`
      // and the reader validates + re-attaches it, so fill the log seat the
      // way `judgeRestartSignal` does (an explicit fixture axis detail wins).
      host: { detail: 'fixture', ...judgment.host },
      client: { detail: 'fixture', ...judgment.client },
    },
  })
  if (options.totalSize !== undefined) body = body.padEnd(options.totalSize, ' ')
  writeFileSync(path, body)
  if (options.ageMs !== undefined) {
    const backdated = new Date(Date.now() - options.ageMs)
    utimesSync(path, backdated, backdated)
  } else if (options.mtime !== undefined) {
    utimesSync(path, options.mtime, options.mtime)
  }
  return path
}

afterEach(() => {
  resetRestartSignalForTest()
  resetRestartStampForTest()
  vi.restoreAllMocks()
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('collectRestartSignal over the collector state file', () => {
  it('answers a fresh state file directly, seats included (新鲜即读)', async () => {
    const dshHome = fixtureHome()
    writeState(dshHome, {
      host: { state: 'BUILDING', startedAt: '2026-11-01T13:36:21.476Z' },
      client: { state: 'BUILDING' },
      detail: 'build-start capture present',
      facts: { currentHostFace: HOST_HASH, configStamp: 'cfg-1', ownFaceMoved: false },
    })
    const judgment = await collectRestartSignal({ dshHome })
    expect(judgment.host.state).toBe('BUILDING')
    expect(judgment.host.startedAt).toBe('2026-11-01T13:36:21.476Z')
    expect(judgment.facts?.configStamp).toBe('cfg-1')
    expect(lastRestartSignalJudgment()?.host.state).toBe('BUILDING')
  })

  it('carries the P2/P3 seats through the state-file reader (configLoad, configAction, new reasons)', async () => {
    const dshHome = fixtureHome()
    writeState(dshHome, {
      host: { state: 'NEED_ACTIVATE', reasons: ['config'], configAction: 'refresh' },
      client: { state: 'OK' },
      detail: 'config moved',
      configLoad: { status: 'pending-refresh' },
      facts: { currentHostFace: HOST_HASH, configStamp: 'cfg-2', ownFaceMoved: false },
    })
    const judgment = await collectRestartSignal({ dshHome })
    expect(judgment.host.configAction).toBe('refresh')
    expect(judgment.configLoad).toEqual({ status: 'pending-refresh' })

    // The `failed` receipt rides with its file/reason trio…
    const failedHome = fixtureHome()
    writeState(failedHome, {
      host: { state: 'NEED_ACTIVATE', reasons: ['config-invalid'], detail: 'probe failed' },
      client: { state: 'OK' },
      configLoad: { status: 'failed', file: 'C:/home/cordis.yml', reason: 'bad yaml' },
      facts: { currentHostFace: HOST_HASH, configStamp: 'cfg-2', ownFaceMoved: false },
    })
    const failed = await collectRestartSignal({ dshHome: failedHome })
    expect(failed.host.reasons).toEqual(['config-invalid'])
    expect(failed.configLoad).toEqual({ status: 'failed', file: 'C:/home/cordis.yml', reason: 'bad yaml' })

    // …while a present-but-bogus configAction fails the file loud (the badge
    // keeps its previous state — never a half-classified lamp).
    const brokenHome = fixtureHome()
    writeState(brokenHome, { host: { state: 'OK' }, client: { state: 'OK' } }, {
      raw: JSON.stringify({
        schema: RESTART_SIGNAL_STATE_SCHEMA,
        collectedAt: new Date().toISOString(),
        repositoryRoot: 'C:\\repo',
        judgment: {
          detail: 'bogus action',
          host: { state: 'NEED_ACTIVATE', reasons: ['config'], configAction: 'sideways', detail: 'x' },
          client: { state: 'OK', detail: 'x' },
        },
      }),
    })
    await expect(collectRestartSignal({ dshHome: brokenHome })).rejects.toThrow('malformed judgment')
  })

  it('coalesces concurrent collects into one state read', async () => {
    const dshHome = fixtureHome()
    writeState(dshHome, { host: { state: 'OK' }, client: { state: 'OK' } })
    const first = collectRestartSignal({ dshHome })
    const second = collectRestartSignal({ dshHome })
    expect(second).toBe(first)
    expect((await first).host.state).toBe('OK')
  })

  it('re-reads when the collector wrote a new file and serves the new judgment', async () => {
    const dshHome = fixtureHome()
    writeState(dshHome, { host: { state: 'OK' }, client: { state: 'OK' } })
    expect((await collectRestartSignal({ dshHome })).host.state).toBe('OK')
    writeState(dshHome, {
      host: { state: 'NEED_BUILD', reasons: ['source'] },
      client: { state: 'OK' },
      detail: 'host-face source moved past the last build baseline',
    })
    expect((await collectRestartSignal({ dshHome })).host.state).toBe('NEED_BUILD')
  })

  it('serves the last fresh judgment once the file goes stale — never the stale body (过期回上次值)', async () => {
    const dshHome = fixtureHome()
    writeState(dshHome, {
      host: { state: 'NEED_ACTIVATE', reasons: ['config'] },
      client: { state: 'OK' },
      detail: 'configured sources moved',
    })
    expect((await collectRestartSignal({ dshHome })).host.state).toBe('NEED_ACTIVATE')
    // A new file lands with a backdated mtime: parsed (the key moved), but
    // stale — so it never adopts and never replaces the served judgment.
    writeState(dshHome, {
      host: { state: 'OK' }, client: { state: 'OK' }, detail: 'a stale claim',
    }, { ageMs: STATE_FRESH_MS + 60_000 })
    expect((await collectRestartSignal({ dshHome })).host.state).toBe('NEED_ACTIVATE')
    expect(lastRestartSignalJudgment()?.host.state).toBe('NEED_ACTIVATE')
  })

  it('rejects unavailable when the state file is absent', async () => {
    const dshHome = fixtureHome()
    await expect(collectRestartSignal({ dshHome })).rejects.toBeInstanceOf(RestartSignalStateUnavailableError)
  })

  it('rejects unavailable when the only file was stale (no previous judgment)', async () => {
    const dshHome = fixtureHome()
    writeState(dshHome, { host: { state: 'OK' }, client: { state: 'OK' }, detail: 'old truth' }, { ageMs: STATE_FRESH_MS + 60_000 })
    await expect(collectRestartSignal({ dshHome })).rejects.toBeInstanceOf(RestartSignalStateUnavailableError)
    expect(lastRestartSignalJudgment()).toBeUndefined()
  })

  it('rejects a malformed body with a plain error — the route maps that to 500, not the unavailable 504', async () => {
    const dshHome = fixtureHome()
    writeState(dshHome, { host: { state: 'OK' }, client: { state: 'OK' } }, { raw: '{not json' })
    const attempt = collectRestartSignal({ dshHome })
    await expect(attempt).rejects.toThrow('not JSON')
    await expect(attempt).rejects.not.toBeInstanceOf(RestartSignalStateUnavailableError)
  })

  it('refuses a pre-v3 state file loudly (schema mismatch, never a silently wrong judgment)', async () => {
    // `/3` = the P2/P3 seats on the five-state wire (refused/missed/
    // config-invalid reasons, configAction, configLoad): an older file's
    // vocabulary cannot answer for the new one, so both readers fail closed
    // on the id alone.
    const dshHome = fixtureHome()
    expect(RESTART_SIGNAL_STATE_SCHEMA).toBe('restart-signal-state/3')
    writeState(dshHome, { host: { state: 'OK' }, client: { state: 'OK' } }, {
      raw: JSON.stringify({
        schema: 'restart-signal-state/1',
        collectedAt: new Date().toISOString(),
        repositoryRoot: 'C:\\repo',
        judgment: { state: 'OK', detail: 'a pre-v3 flat judgment' },
      }),
    })
    await expect(collectRestartSignal({ dshHome })).rejects.toThrow('schema mismatch')
    expect(lastRestartSignalJudgment()).toBeUndefined()
  })

  it('drops the mtime key on invalidate so the next collect re-reads (语义随迁 ①)', async () => {
    const dshHome = fixtureHome()
    // Identical byte count and identical mtime: without invalidation the key
    // matches and the stored read serves; after invalidation the file is read anew.
    const pinned = new Date(Date.now() - 5_000)
    writeState(dshHome, { host: { state: 'OK' }, client: { state: 'OK' }, detail: 'aaaa'.padEnd(64, 'a') }, { totalSize: 512, mtime: pinned })
    expect((await collectRestartSignal({ dshHome })).host.state).toBe('OK')
    writeState(dshHome, {
      host: { state: 'NEED_BUILD', reasons: ['init'] },
      client: { state: 'NEED_BUILD', reasons: ['init'] },
      detail: 'bbbb'.padEnd(64, 'b'),
    }, { totalSize: 512, mtime: pinned })
    expect((await collectRestartSignal({ dshHome })).host.state).toBe('OK')
    invalidateRestartSignalCache()
    expect((await collectRestartSignal({ dshHome })).host.state).toBe('NEED_BUILD')
  })

  it('publishes once per moved judgment and stays quiet on an identical rewrite (语义随迁 ②)', async () => {
    const dshHome = fixtureHome()
    const seen: RestartSignalJudgment[] = []
    const refreshes: RestartSignalJudgment[] = []
    const off = onRestartSignalJudgment((judgment) => { seen.push(judgment) })
    const offRefresh = onRestartSignalStateRefresh((judgment) => { refreshes.push(judgment) })
    writeState(dshHome, { host: { state: 'OK' }, client: { state: 'OK' }, detail: 'same body' })
    await collectRestartSignal({ dshHome })
    expect(seen).toHaveLength(1)
    expect(refreshes).toHaveLength(1)
    // A rewrite with a new mtime but the identical judgment: re-read, no churn.
    writeState(dshHome, { host: { state: 'OK' }, client: { state: 'OK' }, detail: 'same body' })
    await collectRestartSignal({ dshHome })
    expect(seen).toHaveLength(1)
    expect(refreshes).toHaveLength(1)
    writeState(dshHome, { host: { state: 'BUILDING' }, client: { state: 'OK' }, detail: 'build-start capture present' })
    await collectRestartSignal({ dshHome })
    expect(seen).toHaveLength(2)
    expect(refreshes).toHaveLength(2)
    off()
    offRefresh()
  })

  it('never publishes a stale body', async () => {
    const dshHome = fixtureHome()
    writeState(dshHome, { host: { state: 'OK' }, client: { state: 'OK' }, detail: 'fresh first' })
    await collectRestartSignal({ dshHome })
    const seen: RestartSignalJudgment[] = []
    const off = onRestartSignalJudgment((judgment) => { seen.push(judgment) })
    writeState(dshHome, {
      host: { state: 'NEED_BUILD', reasons: ['source'] },
      client: { state: 'OK' },
      detail: 'stale claim',
    }, { ageMs: STATE_FRESH_MS + 60_000 })
    await collectRestartSignal({ dshHome })
    expect(seen).toHaveLength(0)
    off()
  })

  it('drops the roster through the test reset', async () => {
    const dshHome = fixtureHome()
    const seen: RestartSignalJudgment[] = []
    onRestartSignalJudgment((judgment) => { seen.push(judgment) })
    resetRestartSignalForTest()
    writeState(dshHome, { host: { state: 'OK' }, client: { state: 'OK' } })
    await collectRestartSignal({ dshHome })
    expect(seen).toEqual([])
  })

  it('stops firing after unsubscribe', async () => {
    const dshHome = fixtureHome()
    const seen: RestartSignalJudgment[] = []
    const off = onRestartSignalJudgment((judgment) => { seen.push(judgment) })
    off()
    writeState(dshHome, { host: { state: 'OK' }, client: { state: 'OK' } })
    await collectRestartSignal({ dshHome })
    expect(seen).toEqual([])
  })
})

describe('readBuildStartCaptureTime', () => {
  const tree = mkdtempSync(join(tmpdir(), 'dsh-build-start-'))
  const capturePath = join(tree, '.dsh-build', 'restart-stamp.start.json')
  afterEach(() => { rmSync(tree, { recursive: true, force: true }) })
  const writeCapture = (body: string): void => {
    mkdirSync(join(tree, '.dsh-build'), { recursive: true })
    writeFileSync(capturePath, body)
  }

  it('reads the capture time behind the BUILDING lamp', () => {
    writeCapture(JSON.stringify({
      version: 1,
      kind: 'harness-start',
      time: '2026-11-01T13:36:21.476Z',
      faces: ['host'],
      sStart: { repo: 'r', host: 'h', client: 'c' },
    }))
    expect(readBuildStartCaptureTime(tree)).toBe('2026-11-01T13:36:21.476Z')
  })

  it.each([
    ['a missing capture', undefined],
    ['malformed JSON', '{'],
    ['a foreign kind', JSON.stringify({ version: 1, kind: 'other', time: '2026-11-01T00:00:00.000Z' })],
    ['an unreadable time', JSON.stringify({ version: 1, kind: 'harness-start', time: 'yesterday' })],
  ])('degrades to undefined on %s (build-timer-tooltip-1101)', (_label, body) => {
    if (body === undefined) rmSync(capturePath, { force: true })
    else writeCapture(body)
    expect(readBuildStartCaptureTime(tree)).toBeUndefined()
  })
})

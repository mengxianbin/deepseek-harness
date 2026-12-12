/**
 * State route: `POST /api/restart-signal/state` rides Connection's
 * authenticated exact-fetch fence like the restart dispatch — the externally
 * collected judgment answers as its two-axis JSON body (host + client), a
 * malformed
 * state file answers 500 with one stderr line, an absent/unfresh state
 * answers 504 with one stderr line, a read past the deadline answers the last
 * fresh judgment (504 with none) instead of hanging (the 1107 cache/timeout
 * fix's semantics, kept through the off-host move), and other methods stay
 * natural 404s.
 */
import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerRestartSignal } from '../src/restart-signal-host.ts'
import { latestClientAttestation, resetDispositionStateForTest } from '../src/restart-disposition.ts'
import {
  RESTART_SIGNAL_STATE_FILE,
  RESTART_SIGNAL_STATE_SCHEMA,
  RestartSignalStateUnavailableError,
  collectRestartSignal,
  resetRestartSignalForTest,
  type RestartSignalJudgment,
} from '../src/restart-signal.ts'
import { RESTART_SIGNAL_STATE_PATH, type RestartSignalAxisView } from '../src/restart.ts'

/** Throwaway DSH homes this spec wrote state files into. */
const temporary: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  resetDispositionStateForTest()
  resetRestartSignalForTest()
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

/** Fresh context, real Connection fetch registry, and request helpers over `/api/restart-signal/state`. */
function fixture() {
  const ctx = new Context()
  const connection = new HostConnectionService(ctx, [])
  const handler = connection.createSharedFetchHandler('/api')
  const post = (body?: string) => handler.fetch(new Request(`http://localhost${RESTART_SIGNAL_STATE_PATH}`, {
    method: 'POST',
    ...(body === undefined ? {} : { body, headers: { 'content-type': 'application/json' } }),
  }), connection.browserPeer)
  const get = () => handler.fetch(new Request(`http://localhost${RESTART_SIGNAL_STATE_PATH}`, { method: 'GET' }),
    connection.browserPeer)
  return { ctx, post, get }
}

/** A fixture judgment: the two axis seats plus the detail every judgment
 * carries — the per-axis `detail` is log surface this route never serializes,
 * so the helper fills it instead of spelling it in every case. */
function judgment(host: RestartSignalAxisView, client: RestartSignalAxisView): RestartSignalJudgment {
  return { host: { detail: 'fixture', ...host }, client: { detail: 'fixture', ...client }, detail: 'fixture' }
}

describe('restart-signal recheck route', () => {
  it('answers the fresh judgment as JSON', async () => {
    const { ctx, post } = fixture()
    registerRestartSignal(ctx, { collect: async () => judgment({ state: 'NEED_ACTIVATE', reasons: ['config'] }, { state: 'OK' }) })
    const response = await post()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ host: { state: 'NEED_ACTIVATE', reasons: ['config'] }, client: { state: 'OK' } })
  })

  it('omits the reason seat on branchless states', async () => {
    const { ctx, post } = fixture()
    registerRestartSignal(ctx, { collect: async () => judgment({ state: 'OK' }, { state: 'OK' }) })
    expect(await (await post()).json()).toEqual({ host: { state: 'OK' }, client: { state: 'OK' } })
  })

  it('carries the host effective version on the wire body (E案生效版本)', async () => {
    const { ctx, post } = fixture()
    registerRestartSignal(ctx, {
      collect: async () => ({
        ...judgment({ state: 'OK' }, { state: 'OK' }),
        effectiveVersion: 'm261212.111902-36f0aff2',
      }),
    })
    expect(await (await post()).json())
      .toEqual({ host: { state: 'OK' }, client: { state: 'OK' }, effectiveVersion: 'm261212.111902-36f0aff2' })
  })

  it('carries the build version on the wire body (三号直显 分期4)', async () => {
    const { ctx, post } = fixture()
    registerRestartSignal(ctx, {
      collect: async () => ({
        ...judgment({ state: 'OK' }, { state: 'OK' }),
        buildVersion: 'm261212.143005-aabbccdd',
      }),
    })
    expect(await (await post()).json())
      .toEqual({ host: { state: 'OK' }, client: { state: 'OK' }, buildVersion: 'm261212.143005-aabbccdd' })
  })

  it('carries the build-start time with a BUILDING judgment (build-timer-tooltip-1101)', async () => {
    const { ctx, post } = fixture()
    registerRestartSignal(ctx, {
      collect: async () => judgment({ state: 'BUILDING', startedAt: '2026-11-01T13:36:21.476Z' }, { state: 'BUILDING' }),
    })
    expect(await (await post()).json())
      .toEqual({ host: { state: 'BUILDING', startedAt: '2026-11-01T13:36:21.476Z' }, client: { state: 'BUILDING' } })
  })

  it('omits the start time on a BUILDING judgment without one', async () => {
    const { ctx, post } = fixture()
    registerRestartSignal(ctx, { collect: async () => judgment({ state: 'BUILDING' }, { state: 'BUILDING' }) })
    expect(await (await post()).json()).toEqual({ host: { state: 'BUILDING' }, client: { state: 'BUILDING' } })
  })

  it('answers 500 with one stderr line when the gather rejects', async () => {
    const { ctx, post } = fixture()
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    registerRestartSignal(ctx, { collect: async () => { throw new Error('git exploded') } })
    const response = await post()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'restart-signal state read failed' })
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('git exploded'))
  })

  it('answers the last computed judgment when the gather hangs past the deadline', async () => {
    const { ctx, post } = fixture()
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const hung: RestartSignalJudgment = {
      host: { state: 'BUILDING', startedAt: '2026-11-06T19:30:17.345Z', detail: 'previous computation' },
      client: { state: 'BUILDING', detail: 'previous computation' },
      detail: 'previous computation',
    }
    registerRestartSignal(ctx, {
      collect: () => new Promise<RestartSignalJudgment>(() => {}),
      timeoutMs: 5,
      lastJudgment: () => hung,
    })
    const started = Date.now()
    const response = await post()
    // The answer lands on the deadline, not on the (never-settling) gather:
    // bounded wait, no throw, no 70s hang.
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(response.status).toBe(200)
    expect(await response.json())
      .toEqual({ host: { state: 'BUILDING', startedAt: '2026-11-06T19:30:17.345Z' }, client: { state: 'BUILDING' } })
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('timed out after 5ms'))
  })

  it('answers 504 at the deadline when no judgment exists yet', async () => {
    const { ctx, post } = fixture()
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    registerRestartSignal(ctx, {
      collect: () => new Promise<RestartSignalJudgment>(() => {}),
      timeoutMs: 5,
      lastJudgment: () => undefined,
    })
    const response = await post()
    expect(response.status).toBe(504)
    expect(await response.json()).toEqual({ error: 'restart-signal state read timed out' })
    // Without a last judgment the line names the bare timeout (no "answering with").
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('timed out after 5ms'))
  })

  it('answers 504 with one stderr line when no servable state exists (absent / stale with none)', async () => {
    const { ctx, post } = fixture()
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    registerRestartSignal(ctx, {
      collect: async () => { throw new RestartSignalStateUnavailableError('restart-signal state file absent: C:\\nope') },
    })
    const response = await post()
    expect(response.status).toBe(504)
    expect(await response.json()).toEqual({ error: 'restart-signal state unavailable' })
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('restart-signal state unavailable:'))
  })

  it('emits restart-signal/changed when a real collect lands a refreshed judgment (语义随迁 ②)', async () => {
    const { ctx, post } = fixture()
    const pushed: unknown[] = []
    ctx.on('restart-signal/changed', () => { pushed.push('push') })
    const dshHome = mkdtempSync(join(tmpdir(), 'route-push-home-'))
    temporary.push(dshHome)
    writeFileSync(join(dshHome, RESTART_SIGNAL_STATE_FILE), JSON.stringify({
      schema: RESTART_SIGNAL_STATE_SCHEMA,
      collectedAt: new Date().toISOString(),
      repositoryRoot: 'C:\\repo',
      judgment: {
        host: { state: 'NEED_BUILD', reasons: ['source'], detail: 'host-face source moved past the last build baseline' },
        client: { state: 'OK', detail: 'client face agrees with the combined build baseline' },
        detail: 'refreshed by a new state file',
      },
    }))
    registerRestartSignal(ctx, { collect: () => collectRestartSignal({ dshHome }) })
    const response = await post()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ host: { state: 'NEED_BUILD', reasons: ['source'] }, client: { state: 'OK' } })
    await vi.waitFor(() => { expect(pushed).toHaveLength(1) })
  })

  it('keeps other methods on the natural 404 path', async () => {
    const { ctx, get } = fixture()
    registerRestartSignal(ctx, { collect: async () => judgment({ state: 'OK' }, { state: 'OK' }) })
    expect((await get()).status).toBe(404)
  })

  it('registers unconditionally, without the restart configuration gate', async () => {
    vi.stubEnv('DSH_WEB_RESTART_COMMAND', undefined)
    const { ctx, post } = fixture()
    registerRestartSignal(ctx, { collect: async () => judgment({ state: 'NEED_BUILD', reasons: ['init'] }, { state: 'NEED_BUILD', reasons: ['init'] }) })
    expect((await post()).status).toBe(200)
  })

  it('records the client running-count attestation from the recheck body (P3)', async () => {
    const { ctx, post } = fixture()
    registerRestartSignal(ctx, { collect: async () => judgment({ state: 'OK' }, { state: 'OK' }) })
    const response = await post(JSON.stringify({ runningCount: 4 }))
    expect(response.status).toBe(200)
    await vi.waitFor(() => {
      expect(latestClientAttestation()?.count).toBe(4)
      expect(typeof latestClientAttestation()?.at).toBe('number')
    })
  })

  it('keeps the previous attestation on a malformed body and still answers the judgment', async () => {
    const { ctx, post } = fixture()
    registerRestartSignal(ctx, { collect: async () => judgment({ state: 'OK' }, { state: 'OK' }) })
    await post(JSON.stringify({ runningCount: 0 }))
    await vi.waitFor(() => { expect(latestClientAttestation()?.count).toBe(0) })
    const response = await post('{not json')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ host: { state: 'OK' }, client: { state: 'OK' } })
    expect(latestClientAttestation()?.count).toBe(0)
  })

  it('ignores a body whose runningCount is not a clean count', async () => {
    const { ctx, post } = fixture()
    registerRestartSignal(ctx, { collect: async () => judgment({ state: 'OK' }, { state: 'OK' }) })
    await post(JSON.stringify({ runningCount: -2 }))
    await post(JSON.stringify({ runningCount: 1.5 }))
    await post(JSON.stringify({ runningCount: '7' }))
    expect(latestClientAttestation()).toBeUndefined()
  })
})

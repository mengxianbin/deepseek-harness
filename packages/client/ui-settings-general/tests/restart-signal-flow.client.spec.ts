// @vitest-environment jsdom
/** Recheck flow: boot publish, visibility recheck, failure keeps the badge (including a fetch
 * past its deadline), listener lifetime, the P3 attestation (running-count body +
 * activation refresh cadence), and the browser-half merge that completes the
 * client axis against the page's baked build identity (mergeClientRelease). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startRestartSignalFlow } from '../src/client/restart-signal-flow.ts'
import { mergeClientRelease, type RestartSignalView } from '../src/restart.ts'

/** A fetch stand-in answering one canned body per call. */
function fetchStub(body: unknown, ok = true, status = 200) {
  return vi.fn(async () => ({ ok, status, json: async () => body }))
}

/** A visibility target whose listener the test fires directly. */
function visibilityStub(initial: string) {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    target: {
      get visibilityState() { return state },
      addEventListener: (_type: 'visibilitychange', listener: () => void) => { listeners.add(listener) },
      removeEventListener: (_type: 'visibilitychange', listener: () => void) => { listeners.delete(listener) },
    },
    show() { state = 'visible'; for (const listener of [...listeners]) listener() },
    hide() { state = 'hidden'; for (const listener of [...listeners]) listener() },
    listenerCount: () => listeners.size,
  }
}

/** Flush the fire-and-forget recheck chain. */
function tick(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, 0) })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('restart-signal recheck flow', () => {
  it('publishes the boot judgment and rechecks on return to visibility', async () => {
    const served: RestartSignalView = { host: { state: 'NEED_BUILD' }, client: { state: 'OK' } }
    const fetchImpl = fetchStub(served)
    const publish = vi.fn<(view: RestartSignalView) => void>()
    const visibility = visibilityStub('hidden')
    const flow = startRestartSignalFlow(publish, { fetch: fetchImpl, visibility: visibility.target, warn: vi.fn() })
    await tick()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenCalledWith(served)

    // A visibilitychange toward hidden must not recheck; toward visible must.
    visibility.hide()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    visibility.show()
    await tick()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    flow.dispose()
    expect(visibility.listenerCount()).toBe(0)
    await tick()
    visibility.show()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('keeps the previous badge and warns on a malformed body, a refused status, and a transport failure', async () => {
    const warn = vi.fn()
    const publish = vi.fn<(view: RestartSignalView) => void>()
    const bad = startRestartSignalFlow(publish, { fetch: fetchStub({ nope: true }), warn })
    await tick()
    expect(publish).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    bad.dispose()
    const refused = startRestartSignalFlow(publish, { fetch: fetchStub({}, false, 503), warn })
    await tick()
    expect(warn).toHaveBeenCalledTimes(2)
    refused.dispose()
    const broken = startRestartSignalFlow(publish, {
      fetch: vi.fn(async () => { throw new Error('offline') }),
      warn,
    })
    await tick()
    expect(warn).toHaveBeenCalledTimes(3)
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('offline'))
    broken.dispose()
  })

  it('rechecks on demand for the reconnect leg and tolerates a missing fetch surface', async () => {
    const served: RestartSignalView = { host: { state: 'OK' }, client: { state: 'OK' } }
    const fetchImpl = fetchStub(served)
    const publish = vi.fn<(view: RestartSignalView) => void>()
    const flow = startRestartSignalFlow(publish, { fetch: fetchImpl, warn: vi.fn() })
    await tick()
    flow.recheck()
    await tick()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(publish).toHaveBeenLastCalledWith(served)
    flow.dispose()
    const silent = startRestartSignalFlow(publish, { warn: vi.fn() })
    silent.dispose()
  })
})

describe('mergeClientRelease — the client axis activation half (prod-version-mgmt-1211 P1, 待核①)', () => {
  /** A stamp-clean server answer; the release seat is the only variable. */
  function view(release?: { readonly commit: string; readonly dirty: boolean }): RestartSignalView {
    return { host: { state: 'OK' }, client: { state: 'OK' }, ...(release === undefined ? {} : { release }) }
  }

  it('reports NEED_ACTIVATE[built] when the page bundle differs from the served build', () => {
    const release = { commit: 'cafe1234', dirty: false }
    expect(mergeClientRelease(view(release), { commit: 'deadbeef', dirty: false })).toEqual({
      host: { state: 'OK' }, client: { state: 'NEED_ACTIVATE', reasons: ['built'] }, release,
    })
    // A dirty-tree disagreement counts as a different build too (hash comparison only).
    expect(mergeClientRelease(view({ commit: 'deadbeef', dirty: false }), { commit: 'deadbeef', dirty: true }).client)
      .toEqual({ state: 'NEED_ACTIVATE', reasons: ['built'] })
  })

  it('leaves the server judgment alone when the halves match or a half is missing', () => {
    const matching = view({ commit: 'deadbeef', dirty: false })
    // Matching identity: the page already runs the served build.
    expect(mergeClientRelease(matching, { commit: 'deadbeef', dirty: false })).toBe(matching)
    // No release seat (a manifest predating the field)…
    const noRelease = view()
    expect(mergeClientRelease(noRelease, { commit: 'deadbeef', dirty: false })).toBe(noRelease)
    // …no baked commit (a partial/dev build): never a guessed lamp (不撒谎).
    expect(mergeClientRelease(matching, { commit: undefined, dirty: false })).toBe(matching)
    expect(mergeClientRelease(matching, { commit: '', dirty: false })).toBe(matching)
  })

  it('stands a server-side client build state verbatim — never overridden', () => {
    const gap: RestartSignalView = {
      host: { state: 'OK' }, client: { state: 'NEED_BUILD', reasons: ['source'] },
      release: { commit: 'cafe1234', dirty: false },
    }
    expect(mergeClientRelease(gap, { commit: 'deadbeef', dirty: true })).toBe(gap)
  })

  it('the recheck flow applies the page-baked identity to the served release', async () => {
    vi.stubEnv('DSH_CLIENT_COMMIT_HASH', 'deadbeef')
    vi.stubEnv('DSH_CLIENT_GIT_DIRTY', 'false')
    const publish = vi.fn<(view: RestartSignalView) => void>()
    const flow = startRestartSignalFlow(publish, {
      fetch: fetchStub({ host: { state: 'OK' }, client: { state: 'OK' }, release: { commit: 'cafe1234', dirty: false } }),
      warn: vi.fn(),
    })
    await tick()
    expect(publish).toHaveBeenCalledWith({
      host: { state: 'OK' }, client: { state: 'NEED_ACTIVATE', reasons: ['built'] },
      release: { commit: 'cafe1234', dirty: false },
    })
    flow.dispose()
  })
})

describe('restart-signal recheck attestation (P3)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** Flush the fire-and-forget recheck chain on the fake clock. */
  const flush = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0) }

  it('rides the page running-count on every recheck', async () => {
    const fetchImpl = fetchStub({ host: { state: 'OK' }, client: { state: 'OK' } })
    const flow = startRestartSignalFlow(vi.fn(), { fetch: fetchImpl, warn: vi.fn(), runningCount: () => 4 })
    await flush()
    expect(fetchImpl).toHaveBeenCalledWith('/api/restart-signal/state', {
      method: 'POST',
      body: JSON.stringify({ runningCount: 4 }),
      headers: { 'content-type': 'application/json' },
    })
    flow.dispose()
  })

  it('omits the body when no counter is supplied (pre-P3 request shape)', async () => {
    const fetchImpl = fetchStub({ host: { state: 'OK' }, client: { state: 'OK' } })
    const flow = startRestartSignalFlow(vi.fn(), { fetch: fetchImpl, warn: vi.fn() })
    await flush()
    expect(fetchImpl).toHaveBeenCalledWith('/api/restart-signal/state', { method: 'POST' })
    flow.dispose()
  })

  it('keeps the attestation fresh while NEED_ACTIVATE shows and stops once the state moves on', async () => {
    let body: unknown = { host: { state: 'NEED_ACTIVATE', reasons: ['built'] }, client: { state: 'OK' } }
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => body }))
    const flow = startRestartSignalFlow(vi.fn(), { fetch: fetchImpl, warn: vi.fn(), refreshMs: 30_000 })
    await flush()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    // The state moves on: that tick stops the cadence.
    body = { host: { state: 'OK' }, client: { state: 'OK' } }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    flow.dispose()
  })

  it('keeps the BUILDING timer tooltip fresh on the same cadence, then stops (build-timer-tooltip-1101)', async () => {
    let body: unknown = { host: { state: 'BUILDING', startedAt: '2026-11-01T13:36:21.476Z' }, client: { state: 'OK' } }
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => body }))
    const flow = startRestartSignalFlow(vi.fn(), { fetch: fetchImpl, warn: vi.fn(), refreshMs: 30_000 })
    await flush()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    // The build finishes: that tick stops the cadence like any other state.
    body = { host: { state: 'OK' }, client: { state: 'OK' } }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    flow.dispose()
  })

  it('polls NEED_BUILD on the same cadence so a starting build shows up within one tick (restart-badge-blindspot-1103)', async () => {
    let body: unknown = { host: { state: 'NEED_BUILD' }, client: { state: 'OK' } }
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => body }))
    const flow = startRestartSignalFlow(vi.fn(), { fetch: fetchImpl, warn: vi.fn(), refreshMs: 30_000 })
    await flush()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    // Without this leg the badge froze for the whole build window: NEED_BUILD
    // started no timer, so BUILDING never surfaced until a visibilitychange.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    // The build starts between polls: the next tick delivers BUILDING.
    body = { host: { state: 'BUILDING', startedAt: '2026-11-03T04:00:00.000Z' }, client: { state: 'OK' } }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    // BUILDING keeps the cadence (it is in the condition too), so the run
    // drains only when the state moves somewhere quiet.
    body = { host: { state: 'OK' }, client: { state: 'OK' } }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    flow.dispose()
  })

  it('dispose cancels the refresh cadence', async () => {
    const fetchImpl = fetchStub({ host: { state: 'NEED_ACTIVATE', reasons: ['built'] }, client: { state: 'OK' } })
    const flow = startRestartSignalFlow(vi.fn(), { fetch: fetchImpl, warn: vi.fn(), refreshMs: 30_000 })
    await flush()
    flow.dispose()
    await vi.advanceTimersByTimeAsync(90_000)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('a zero refresh window disables the cadence entirely', async () => {
    const fetchImpl = fetchStub({ host: { state: 'NEED_ACTIVATE', reasons: ['built'] }, client: { state: 'OK' } })
    const flow = startRestartSignalFlow(vi.fn(), { fetch: fetchImpl, warn: vi.fn(), refreshMs: 0 })
    await flush()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    flow.dispose()
  })

  it('drops a fetch past its deadline into the failure path — previous badge kept (the 1107 cache/timeout fix)', async () => {
    const warn = vi.fn()
    const publish = vi.fn<(view: RestartSignalView) => void>()
    const hanging = vi.fn(() => new Promise<never>(() => {}))
    const flow = startRestartSignalFlow(publish, { fetch: hanging, warn, timeoutMs: 1_000 })
    await flush()
    // Before the deadline: nothing published, nothing warned — the attempt is still open.
    expect(hanging).toHaveBeenCalledTimes(1)
    expect(publish).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    // At the deadline the existing failure path takes over: one warn, no publish,
    // so the previously published badge stays on screen — no hang, no new machinery.
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('timed out after 1000ms'))
    expect(publish).not.toHaveBeenCalled()
    flow.dispose()
  })
})

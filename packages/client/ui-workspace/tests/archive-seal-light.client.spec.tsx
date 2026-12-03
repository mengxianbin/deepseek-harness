// @vitest-environment jsdom
/**
 * FORK archive-seal-light-1101: the archive-seal data layer — the C1 fetch
 * policy (visible mounted ids only, id-change / running-flip triggers,
 * ≥2s throttle, single flight, no resident polling), the fail-visible +
 * console-warn backoff over the REAL `requestSealCheck` (单1 在途 = 404 常态:
 * a failed check stamps UNKNOWN — the amber `unreadable` ring, never the
 * fail-dark silence — seal-light-host-state-1109 ④), and the Host overlay
 * (`mergeHostSeals`: status-carried verdicts over the pull snapshot).
 * The row lamp component itself retired (row background classes replace it),
 * so its render / tone / locale-copy tests went with it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ArchivableSeal, ArchivableSnapshot } from '../src/client/contract/slots.ts'
import { createArchivableStore, mergeHostSeals } from '../src/client/session-actions/seal-light.ts'

const sid = (id: string) => id as SessionId

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** Advance the fake clock, then drain the microtasks a dispatch leaves behind. */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  await Promise.resolve()
}

/** Run the timers due right now (the store arms its first check at delay 0). */
async function tick(): Promise<void> {
  await advance(0)
}

/** The id set a fake C1 answers for: every asked id, green for `greenId`. */
function answerFor(greenId: SessionId) {
  return async (ids: readonly SessionId[]): Promise<Map<SessionId, ArchivableSeal>> => {
    const seals = new Map<SessionId, ArchivableSeal>()
    for (const id of ids) seals.set(id, { verdict: id === greenId ? 'DONE' : 'NEUTRAL' })
    return seals
  }
}

describe('createArchivableStore (the C1 fetch policy)', () => {
  it('asks once for every mounted lamp row and paints what comes back', async () => {
    vi.useFakeTimers()
    const request = vi.fn(answerFor(sid('a')))
    const store = createArchivableStore(request)
    store.sealRows.watch(sid('a'))
    store.sealRows.watch(sid('b'))
    await tick()
    // Both mounts ride one dispatch: the arm is a macrotask, so every row
    // that mounts in the same commit is in the same batch.
    expect(request).toHaveBeenCalledExactlyOnceWith([sid('a'), sid('b')])
    expect(store.observable.getSnapshot().get(sid('a'))).toEqual({ verdict: 'DONE' })
    expect(store.observable.getSnapshot().get(sid('b'))).toEqual({ verdict: 'NEUTRAL' })
  })

  it('refetches on an id-set change, throttled to ≥2s between checks', async () => {
    vi.useFakeTimers()
    const request = vi.fn(answerFor(sid('a')))
    const store = createArchivableStore(request)
    store.sealRows.watch(sid('a'))
    await tick()
    expect(request).toHaveBeenCalledTimes(1)

    const release = store.sealRows.watch(sid('b'))
    await advance(1_999)
    expect(request).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(request).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenLastCalledWith([sid('a'), sid('b')])

    // A row leaving the list is an id-set change too, and obeys the same gap.
    release()
    await advance(1_999)
    expect(request).toHaveBeenCalledTimes(2)
    await advance(1)
    expect(request).toHaveBeenCalledTimes(3)
    expect(request).toHaveBeenLastCalledWith([sid('a')])
  })

  it('raises a check on BOTH running flips, painting the verdict each flip proved (false→true since 2026-11-06)', async () => {
    // Rewrite of the old 「never on false→true」 case: its premise ("while work
    // runs no save can be DONE") was disproved by a fake sentinel answering
    // DONE for a whole run (活样本 session-c879796c, 2026-11-06), so false→true
    // now re-checks — the stale reading must not hold the lamp through the run
    // (seal-light-running-dark-1106, conflict reported per AGENTS 必检 #12).
    vi.useFakeTimers()
    const answers: ArchivableSeal[] = [
      { verdict: 'DONE' }, // the previous turn's reading, already on screen
      { verdict: 'UNSEALED', detail: 'sentinel-stale', followUpCount: 1 }, // the truth while running
      { verdict: 'DONE' }, // sealed again after the stop
    ]
    const request = vi.fn(async (ids: readonly SessionId[]) => {
      const seals = new Map<SessionId, ArchivableSeal>()
      const answer = answers.shift()
      if (answer !== undefined) for (const id of ids) seals.set(id, answer)
      return seals
    })
    const store = createArchivableStore(request)
    store.sealRows.watch(sid('a'))
    await tick()
    expect(request).toHaveBeenCalledTimes(1)
    expect(store.observable.getSnapshot().get(sid('a'))).toEqual({ verdict: 'DONE' })

    // false→true: 开跑即复查 — the flip raises a check under the throttle.
    store.sealRows.reportRunning(sid('a'), true)
    await advance(5_000)
    expect(request).toHaveBeenCalledTimes(2)
    expect(store.observable.getSnapshot().get(sid('a')))
      .toEqual({ verdict: 'UNSEALED', detail: 'sentinel-stale', followUpCount: 1 })

    // true→false: turn 结束真值回灯 — the original trigger, unchanged.
    store.sealRows.reportRunning(sid('a'), false)
    await advance(2_000)
    expect(request).toHaveBeenCalledTimes(3)
    expect(request).toHaveBeenLastCalledWith([sid('a')])
    expect(store.observable.getSnapshot().get(sid('a'))).toEqual({ verdict: 'DONE' })
  })

  it('never runs two checks at once: a trigger mid-flight waits its turn', async () => {
    vi.useFakeTimers()
    let answer: ((seals: Map<SessionId, ArchivableSeal> | null) => void) | undefined
    const request = vi.fn(() => new Promise<Map<SessionId, ArchivableSeal> | null>((resolve) => { answer = resolve }))
    const store = createArchivableStore(request)
    store.sealRows.watch(sid('a'))
    await tick()
    expect(request).toHaveBeenCalledTimes(1)

    store.sealRows.watch(sid('b'))
    await advance(5_000)
    expect(request).toHaveBeenCalledTimes(1)

    answer?.(new Map())
    await advance(2_000)
    expect(request).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenLastCalledWith([sid('a'), sid('b')])
  })

  it('settles into silence without a resident poll', async () => {
    vi.useFakeTimers()
    const request = vi.fn(answerFor(sid('a')))
    const store = createArchivableStore(request)
    store.sealRows.watch(sid('a'))
    await tick()
    expect(request).toHaveBeenCalledTimes(1)
    await advance(120_000)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('asks nothing when no lamp is mounted', async () => {
    vi.useFakeTimers()
    const request = vi.fn(answerFor(sid('a')))
    const store = createArchivableStore(request)
    const release = store.sealRows.watch(sid('a'))
    release()
    await tick()
    expect(request).not.toHaveBeenCalled()
    expect(store.observable.getSnapshot().size).toBe(0)
  })

  it('answers dark for a row the service says nothing about (行无数据 → 暗)', async () => {
    vi.useFakeTimers()
    const answers = [answerFor(sid('a')), () => new Map<SessionId, ArchivableSeal>()]
    const request = vi.fn((ids: readonly SessionId[]) => {
      const answer = answers.shift()
      /* v8 ignore next -- both calls above are prepared by this test. */
      return answer === undefined ? Promise.resolve(null) : Promise.resolve(answer(ids))
    })
    const store = createArchivableStore(request)
    store.sealRows.watch(sid('a'))
    await tick()
    expect(store.observable.getSnapshot().get(sid('a'))).toEqual({ verdict: 'DONE' })

    store.sealRows.watch(sid('b'))
    await advance(2_000)
    expect(request).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenLastCalledWith([sid('a'), sid('b')])
    expect(store.observable.getSnapshot().size).toBe(0)
  })
})

describe('fail-visible + warning backoff (real requestSealCheck, 单1 endpoint absent)', () => {
  it('stamps every asked row UNKNOWN on a failed check — visible degradation, never fail-dark — and warns once per backoff window', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ results: [{ id: 'one', verdict: 'DONE' }] }),
      })
      .mockResolvedValue({ ok: false, status: 404, json: async () => ({}) })
    vi.stubGlobal('fetch', fetchMock)
    const store = createArchivableStore()

    store.sealRows.watch(sid('one'))
    await tick()
    expect(store.observable.getSnapshot().get(sid('one'))).toEqual({ verdict: 'DONE' })
    expect(warn).not.toHaveBeenCalled()

    // The flip is the stated trigger; the answer is the expected 404常态.
    store.sealRows.reportRunning(sid('one'), true)
    store.sealRows.reportRunning(sid('one'), false)
    await advance(2_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // Fail-visible (seal-light-host-state-1109 ④): the previously lit row goes
    // UNKNOWN — the lamp renders the amber dashed unreadable ring, so 查失败
    // never impersonates 未收口's dark — instead of the map clearing to empty.
    expect(store.observable.getSnapshot().get(sid('one'))).toEqual({ verdict: 'UNKNOWN' })

    // Ten more flip waves inside the cooldown: the failure state still costs
    // exactly one warning — seal.ts warns per attempt, so the store simply
    // stops attempting (翻转不再 warn).
    for (let wave = 0; wave < 10; wave++) {
      store.sealRows.reportRunning(sid('one'), true)
      store.sealRows.reportRunning(sid('one'), false)
      await advance(1_000)
    }
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(store.observable.getSnapshot().get(sid('one'))).toEqual({ verdict: 'UNKNOWN' })

    // The backoff window elapses: one retry, one more warning — not ten.
    await advance(30_000)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(store.observable.getSnapshot().get(sid('one'))).toEqual({ verdict: 'UNKNOWN' })
  })
})

describe('mergeHostSeals (status-carried verdicts overlay the pull snapshot)', () => {
  it('lets the host verdict win over the pull value and carries its detail fields', () => {
    const store: ArchivableSnapshot = new Map([[sid('one'), { verdict: 'UNSEALED' }]])
    const statuses = new Map([[sid('one'), { seal: { verdict: 'DONE', detail: 'sentinel-ok', followUpCount: 3 } }]])
    const merged = mergeHostSeals(store, statuses)
    expect(merged.get(sid('one'))).toEqual({ verdict: 'DONE', detail: 'sentinel-ok', followUpCount: 3 })
    // The pull snapshot itself is untouched: merge is a read-side overlay.
    expect(store.get(sid('one'))).toEqual({ verdict: 'UNSEALED' })
  })

  it('keeps the pull value for a row the host holds no verdict for (拉取链 fallback)', () => {
    const store: ArchivableSnapshot = new Map([[sid('one'), { verdict: 'DONE' }]])
    const statuses = new Map([
      [sid('one'), {}],
      [sid('two'), {}],
    ])
    expect(mergeHostSeals(store, statuses)).toBe(store)
  })

  it('returns the store identity when every host verdict already matches — no spurious republish', () => {
    const store: ArchivableSnapshot = new Map([[sid('one'), { verdict: 'DONE' }]])
    const statuses = new Map([[sid('one'), { seal: { verdict: 'DONE' } }]])
    expect(mergeHostSeals(store, statuses)).toBe(store)
    expect(mergeHostSeals(store, new Map())).toBe(store)
  })

  it('reads a host verdict token this build does not know as UNKNOWN (fail-visible, never silent)', () => {
    const store: ArchivableSnapshot = new Map()
    const statuses = new Map([[sid('one'), { seal: { verdict: 'SOMETHING_NEW' } }]])
    expect(mergeHostSeals(store, statuses).get(sid('one'))).toEqual({ verdict: 'UNKNOWN' })
  })

  it('fills a row only the host knows about', () => {
    const statuses = new Map([[sid('host-only'), { seal: { verdict: 'NEUTRAL' } }]])
    expect(mergeHostSeals(new Map(), statuses).get(sid('host-only'))).toEqual({ verdict: 'NEUTRAL' })
  })

  it('keeps the pull DONE when the host record is UNKNOWN — an unreadable record never presses a fresh C1 green (seal-lamp-consistency-1114)', () => {
    // Given a C1 pull snapshot that just proved DONE and a Host record that
    // could not be read (decode-fail), When the overlay folds them, Then the
    // lamp data stays the pull's green, the store is untouched, and the
    // snapshot identity holds — no spurious republish for a row that was
    // already painted right.
    const store: ArchivableSnapshot = new Map([[sid('one'), { verdict: 'DONE' }]])
    const statuses = new Map([[sid('one'), { seal: { verdict: 'UNKNOWN', detail: 'decode-fail' } }]])
    const merged = mergeHostSeals(store, statuses)
    expect(merged.get(sid('one'))).toEqual({ verdict: 'DONE' })
    expect(store.get(sid('one'))).toEqual({ verdict: 'DONE' })
    expect(merged).toBe(store)
  })

  it('keeps the host UNKNOWN pressing every other pull reading — only DONE yields (narrow scope, fail-visible intact)', () => {
    // Given pull readings that are real but not green (UNSEALED / N_A) and a
    // row the pull holds nothing for, When an unreadable Host record meets
    // them, Then the Host stamp still presses on all three — the exception
    // is DONE-only, so 查失败 keeps reading visibly on every non-green path.
    const store: ArchivableSnapshot = new Map([
      [sid('unsealed'), { verdict: 'UNSEALED' }],
      [sid('na'), { verdict: 'N_A' }],
    ])
    const statuses = new Map([
      [sid('unsealed'), { seal: { verdict: 'UNKNOWN', detail: 'decode-fail' } }],
      [sid('na'), { seal: { verdict: 'UNKNOWN' } }],
      [sid('nopull'), { seal: { verdict: 'UNKNOWN', detail: 'decode-fail' } }],
    ])
    const merged = mergeHostSeals(store, statuses)
    expect(merged.get(sid('unsealed'))).toEqual({ verdict: 'UNKNOWN', detail: 'decode-fail' })
    expect(merged.get(sid('na'))).toEqual({ verdict: 'UNKNOWN' })
    expect(merged.get(sid('nopull'))).toEqual({ verdict: 'UNKNOWN', detail: 'decode-fail' })
  })
})

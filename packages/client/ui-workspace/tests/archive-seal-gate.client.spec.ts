/**
 * FORK archive-seal-gate-ui-1028: the seal gate's client contract over a
 * stubbed global fetch — the C1 check (request shape, row parsing, the
 * fail-open answers) and the C4 write-back (transport outcomes and payload
 * shapes). The assembled three-tier flow is apply.client.spec's subject.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  archiveOverrideRequest, isGreenSeal, isStaleSeal, postArchiveOverride, requestSealCheck,
  sealLedgerToken, STALE_SEAL, type SealCriterion, type SealReadings,
} from '../src/client/session-actions/seal.ts'

const sid = (id: string) => id as SessionId

/** One rule-tool table a canned C1 row carries (archive-seal-criteria-1205). Ids are opaque server tokens pending the new gate contract. */
const criteriaFixture: readonly SealCriterion[] = [
  { id: 'dim-1', name: '① 转录可解', expected: '会话转录可 zstd 解码且事件数 > 0', actual: '解码成功 · 1 284 事件', state: 'pass' },
  { id: 'dim-2', name: '③ 背书行形态与复算（一票否决）', expected: '背书行七格齐全且每个 hash 可达', actual: 'hash 5e9ab13 不在任一关联仓', state: 'fail' },
  { id: 'dim-3', name: '⑤ 纪元档', expected: '末次写入 ≥ 哨兵纪元', actual: '豁免不适用', state: 'na' },
]

/** One four-tuple readings table a canned C1 row carries (archive-dialog-detail-1230). */
const readingsFixture: SealReadings = {
  contract: { state: 'pass', source: 'GET /api/session.query?ids=', note: 'alive-binding' },
  e8: { state: 'fail', source: 'board row (taskRef)', note: 'task-not-done' },
  pushed: { state: 'unreadable', source: 'scripts/git/save-status.py (repos= cell)', note: 'no-save-line' },
  debt: { state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'count-0' },
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** One minimal ok response carrying a JSON payload. */
const okResponse = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload })

/** A silent console.warn spy, asserted by the caller. */
const warnSpy = () => vi.spyOn(console, 'warn').mockImplementation(() => {})

describe('seal tier helpers', () => {
  it('keeps the four green groups quiet and the red tiers out of green', () => {
    for (const verdict of ['DONE', 'N_A', 'NEUTRAL', 'LEGACY'] as const) {
      expect(isGreenSeal({ verdict })).toBe(true)
    }
    expect(isGreenSeal({ verdict: 'UNSEALED' })).toBe(false)
    expect(isGreenSeal({ verdict: 'UNKNOWN' })).toBe(false)
  })

  it('marks exactly the sentinel-stale detail as the stale tier', () => {
    expect(isStaleSeal(STALE_SEAL)).toBe(true)
    expect(isStaleSeal({ verdict: 'UNSEALED', detail: 'sentinel-pending' })).toBe(false)
    expect(isStaleSeal({ verdict: 'UNKNOWN' })).toBe(false)
  })

  it('names the ledger token by detail when present, by verdict otherwise', () => {
    expect(sealLedgerToken({ verdict: 'UNSEALED', detail: 'save-tail-no-sentinel' })).toBe('save-tail-no-sentinel')
    expect(sealLedgerToken({ verdict: 'UNKNOWN' })).toBe('UNKNOWN')
  })
})

describe('requestSealCheck (contract C1)', () => {
  it('POSTs {ids} to the plugin route and parses verdict rows into a map', async () => {
    const fetchMock = vi.fn(async () => okResponse({ results: [
      { id: 'one', verdict: 'UNSEALED', detail: 'sentinel-stale', followUpCount: 3 },
      { id: 'two', verdict: 'DONE' },
    ] }))
    vi.stubGlobal('fetch', fetchMock)
    const seals = await requestSealCheck([sid('one'), sid('two')])
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      '/api/dsh-session-archive/seal-check',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ ids: ['one', 'two'] }) }),
    )
    expect(seals).not.toBeNull()
    expect(seals!.get(sid('one'))).toEqual({ verdict: 'UNSEALED', detail: 'sentinel-stale', followUpCount: 3 })
    expect(seals!.get(sid('two'))).toEqual({ verdict: 'DONE' })
  })

  it('marks the click-time ask with recheck so the server re-probes the git red (archive-seal-falsered-1116 段2)', async () => {
    const fetchMock = vi.fn(async () => okResponse({ results: [{ id: 'one', verdict: 'DONE' }] }))
    vi.stubGlobal('fetch', fetchMock)
    const seals = await requestSealCheck([sid('one')], { recheck: true })
    // The recheck flag rides the body; the default ask (the lamp pull) stays { ids } verbatim.
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      '/api/dsh-session-archive/seal-check',
      expect.objectContaining({ body: JSON.stringify({ ids: ['one'], recheck: true }) }),
    )
    expect(seals).not.toBeNull()
    expect(seals!.get(sid('one'))).toEqual({ verdict: 'DONE' })
  })

  it('drops malformed rows instead of guessing, keeping what is still well-formed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse({ results: [
      { id: 'one', verdict: 'TELEPORTED' },
      { id: 'two', verdict: 'UNSEALED', detail: 'mystery-detail' },
      'not-an-object',
      { verdict: 'DONE' },
      { id: 'three', verdict: 'NEUTRAL' },
    ] })))
    const seals = await requestSealCheck([sid('one'), sid('two'), sid('three')])
    expect(seals).not.toBeNull()
    // Unknown verdict: the row dies (the caller reads absence as fail-open).
    expect(seals!.has(sid('one'))).toBe(false)
    // Unknown detail: the verdict survives, the detail is dropped.
    expect(seals!.get(sid('two'))).toEqual({ verdict: 'UNSEALED' })
    expect(seals!.get(sid('three'))).toEqual({ verdict: 'NEUTRAL' })
  })

  it('a valid criteria table parses into the row it belongs to (archive-seal-criteria-1205)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse({ results: [
      { id: 'one', verdict: 'UNSEALED', detail: 'no-endorsement', criteria: criteriaFixture },
      { id: 'two', verdict: 'DONE', criteria: [criteriaFixture[0]] },
    ] })))
    const seals = await requestSealCheck([sid('one'), sid('two')])
    expect(seals).not.toBeNull()
    expect(seals!.get(sid('one'))).toEqual({
      verdict: 'UNSEALED', detail: 'no-endorsement', criteria: criteriaFixture,
    })
    expect(seals!.get(sid('two'))).toEqual({ verdict: 'DONE', criteria: [criteriaFixture[0]] })
  })

  it('drops a malformed criteria table but never the row (fail-open)', async () => {
    const good = { id: 'dim-1', name: '① 转录可解', expected: '解码', actual: '成功', state: 'pass' }
    vi.stubGlobal('fetch', vi.fn(async () => okResponse({ results: [
      { id: 'bad-state', verdict: 'UNSEALED', criteria: [{ ...good, state: 'maybe' }] },
      { id: 'bad-item', verdict: 'DONE', criteria: [good, null] },
      { id: 'not-an-array', verdict: 'NEUTRAL', criteria: { id: 'dim-1' } },
      { id: 'empty', verdict: 'LEGACY', criteria: [] },
      { id: 'no-text', verdict: 'UNKNOWN', criteria: [{ id: 'dim-1', name: 'n', state: 'pass' }] },
      { id: 'no-id', verdict: 'DONE', criteria: [{ name: 'n', expected: 'e', actual: 'a', state: 'pass' }] },
      { id: 'blank-id', verdict: 'DONE', criteria: [{ id: '', name: 'n', expected: 'e', actual: 'a', state: 'pass' }] },
      { id: 'bad-layer', verdict: 'DONE', criteria: [{ ...good, layer: 'tree' }] },
      { id: 'blank-line-ref', verdict: 'DONE', criteria: [{ ...good, layer: 'line', lineRef: '' }] },
      { id: 'bad-line-ref', verdict: 'DONE', criteria: [{ ...good, lineRef: 7 }] },
      { id: 'blank-question', verdict: 'DONE', criteria: [{ ...good, question: '' }] },
      { id: 'bad-question', verdict: 'DONE', criteria: [{ ...good, question: 42 }] },
      { id: 'bad-sources', verdict: 'DONE', criteria: [{ ...good, sources: 'bindings' }] },
      { id: 'bad-sources-item', verdict: 'DONE', criteria: [{ ...good, sources: ['bindings', ''] }] },
      { id: 'bad-sources-entry', verdict: 'DONE', criteria: [{ ...good, sources: [1] }] },
    ] })))
    const ids = [
      'bad-state', 'bad-item', 'not-an-array', 'empty', 'no-text', 'no-id', 'blank-id',
      'bad-layer', 'blank-line-ref', 'bad-line-ref', 'blank-question', 'bad-question',
      'bad-sources', 'bad-sources-item', 'bad-sources-entry',
    ]
    const seals = await requestSealCheck(ids.map(sid))
    expect(seals).not.toBeNull()
    expect(seals!.size).toBe(ids.length)
    for (const id of ids) expect(seals!.get(sid(id))?.criteria, id).toBeUndefined()
    // The verdict and every other whitelisted field survive the dropped table.
    expect(seals!.get(sid('bad-state'))).toEqual({ verdict: 'UNSEALED' })
    expect(seals!.get(sid('empty'))).toEqual({ verdict: 'LEGACY' })
    expect(seals!.get(sid('no-id'))).toEqual({ verdict: 'DONE' })
    expect(seals!.get(sid('bad-layer'))).toEqual({ verdict: 'DONE' })
  })

  // archive-dialog-detail-1230: the four-tuple fold's detail and readings
  // survive the wire — until this ticket the detail whitelist dropped them,
  // which is the 27-sample attribution break (the ledger token fell back to
  // the bare verdict and the dialog lost the condition name).
  it('keeps the 4t-* fold detail and the four-tuple readings (archive-dialog-detail-1230)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse({ results: [
      { id: 'one', verdict: 'UNSEALED', detail: '4t-red-e8', readings: readingsFixture },
      { id: 'two', verdict: 'UNKNOWN', detail: '4t-unreadable-pushed', readings: readingsFixture },
    ] })))
    const seals = await requestSealCheck([sid('one'), sid('two')])
    expect(seals).not.toBeNull()
    expect(seals!.get(sid('one'))).toEqual({
      verdict: 'UNSEALED', detail: '4t-red-e8', readings: readingsFixture,
    })
    expect(seals!.get(sid('two'))?.detail).toBe('4t-unreadable-pushed')
    expect(seals!.get(sid('two'))?.readings?.pushed.state).toBe('unreadable')
  })

  it('drops a dirty 4t-* detail and a malformed readings table, never the row (whitelist + fail-open)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse({ results: [
      { id: 'dirty-detail', verdict: 'UNSEALED', detail: '4t-red-mystery' },
      { id: 'bad-readings', verdict: 'UNSEALED', detail: '4t-red-debt', readings: { contract: readingsFixture.contract, e8: readingsFixture.e8, pushed: readingsFixture.pushed } },
      { id: 'bad-state', verdict: 'UNKNOWN', readings: { ...readingsFixture, debt: { ...readingsFixture.debt, state: 'maybe' } } },
    ] })))
    const seals = await requestSealCheck([sid('dirty-detail'), sid('bad-readings'), sid('bad-state')])
    expect(seals).not.toBeNull()
    expect(seals!.get(sid('dirty-detail'))).toEqual({ verdict: 'UNSEALED' })
    expect(seals!.get(sid('bad-readings'))).toEqual({ verdict: 'UNSEALED', detail: '4t-red-debt' })
    expect(seals!.get(sid('bad-state'))).toEqual({ verdict: 'UNKNOWN' })
  })

  // handoff-standard-twolevel-1205 §五: the reader's layer/lineRef ride along
  // when well formed, and its fail-closed `unreadable` is a legal state.
  it('keeps the handoff reader incremental fields and its unreadable state', async () => {
    const readings = [
      { id: 's4', layer: 'session', name: 'S4 转录可读', expected: '转录存在且多帧可解码', actual: '读不出：decode --check 退出码 65', state: 'unreadable' },
      { id: 'q1', layer: 'line', lineRef: 'content/tech/ai/dsh/tasks.md#demo-1206', name: 'Q1 落点在场', expected: '行随注最新 hash 在场', actual: '读不出：板行 ENOENT', state: 'unreadable' },
    ]
    vi.stubGlobal('fetch', vi.fn(async () => okResponse({ results: [
      { id: 'one', verdict: 'UNKNOWN', criteria: readings, bogus: 'ignored' },
    ] })))
    const seals = await requestSealCheck([sid('one')])
    expect(seals!.get(sid('one'))).toEqual({ verdict: 'UNKNOWN', criteria: readings })
    expect(Object.keys(seals!.get(sid('one'))!)).toEqual(['verdict', 'criteria'])
  })

  // archive-handoff-gate-brief-1205 §⑦: the question token and the source list
  // ride the readings — an empty source list is well formed (it is the visible
  // "under-counted" case) and the four-member tuple appears only as a source.
  it('keeps the question token and the source list, an empty one included', async () => {
    const readings = [
      {
        id: 'q2', layer: 'line', lineRef: 'content/tech/ai/dsh/tasks.md#demo-1206', question: 'q2',
        name: 'Q2 做到哪', expected: 'state=done 且 history 含 E8', actual: 'state=done · repos=1/1',
        state: 'pass', sources: ['e8', 'pushed'],
      },
      {
        id: 'q3', layer: 'line', lineRef: 'content/tech/ai/dsh/tasks.md#demo-1206', question: 'q3',
        name: 'Q3 为什么', expected: '判据源段在场', actual: '在场（行随注命中）',
        state: 'pass', sources: [],
      },
    ]
    vi.stubGlobal('fetch', vi.fn(async () => okResponse({ results: [
      { id: 'one', verdict: 'UNSEALED', criteria: readings },
    ] })))
    const seals = await requestSealCheck([sid('one')])
    expect(seals!.get(sid('one'))).toEqual({ verdict: 'UNSEALED', criteria: readings })
    expect(seals!.get(sid('one'))!.criteria![1]?.sources).toEqual([])
  })

  it('parses a table beside unknown extra fields without swallowing them into the row', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse({ results: [
      {
        id: 'one', verdict: 'UNSEALED', detail: 'sentinel-pending', followUpCount: 0,
        criteria: criteriaFixture, bogus: 'ignored', extra: { nested: ['x'] },
      },
    ] })))
    const seals = await requestSealCheck([sid('one')])
    const seal = seals!.get(sid('one'))
    expect(seal).toEqual({
      verdict: 'UNSEALED', detail: 'sentinel-pending', followUpCount: 0, criteria: criteriaFixture,
    })
    // Whitelist only: the unknown fields never reach the parsed row.
    expect(Object.keys(seal!)).toEqual(['verdict', 'detail', 'followUpCount', 'criteria'])
  })

  it('answers null with a warning on a non-ok status (fail-open, e.g. plugin absent → 404)', async () => {
    const spy = warnSpy()
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })))
    expect(await requestSealCheck([sid('one')])).toBeNull()
    expect(spy).toHaveBeenCalledWith('seal check rejected: HTTP 404')
  })

  it('answers null with a warning when the transport throws (fail-open)', async () => {
    const spy = warnSpy()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connection refused') }))
    expect(await requestSealCheck([sid('one')])).toBeNull()
    expect(spy).toHaveBeenCalledWith('seal check rejected:', expect.any(Error))
  })

  it('answers null with a warning when the payload has no results array', async () => {
    const spy = warnSpy()
    vi.stubGlobal('fetch', vi.fn(async () => okResponse({ nope: true })))
    expect(await requestSealCheck([sid('one')])).toBeNull()
    expect(spy).toHaveBeenCalledWith('seal check answered without a results array')
  })

  it('never hits the network for an empty id batch', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    expect(await requestSealCheck([])).toEqual(new Map())
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('drops rows that are null, id-less, or carry unusable extras', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse({ results: [
      null,
      { id: '', verdict: 'DONE' },
      { id: 'num', verdict: 7 },
      { id: 'extras', verdict: 'DONE', detail: 9, followUpCount: 'three' },
      { id: 'nan', verdict: 'DONE', followUpCount: Number.NaN },
      { id: 'ok', verdict: 'LEGACY' },
    ] })))
    const seals = await requestSealCheck([sid('ok')])
    expect(seals).not.toBeNull()
    // Null / id-less / non-string-verdict rows die; rows with unusable extras
    // survive with just those extras dropped.
    expect(seals!.size).toBe(3)
    expect(seals!.has(sid('num'))).toBe(false)
    expect(seals!.get(sid('extras'))).toEqual({ verdict: 'DONE' })
    expect(seals!.get(sid('nan'))).toEqual({ verdict: 'DONE' })
    expect(seals!.get(sid('ok'))).toEqual({ verdict: 'LEGACY' })
  })

  it('aborts a stalled seal check at the request ceiling and answers gate-timeout rows (archive-timeout-confirm-1224)', async () => {
    vi.useFakeTimers()
    try {
      const spy = warnSpy()
      vi.stubGlobal('fetch', vi.fn((_input: unknown, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => { reject(new Error('aborted by the ceiling')) })
        })))
      const pending = requestSealCheck([sid('one'), sid('two')])
      let settled = false
      void pending.then(() => { settled = true })
      // The old 5s budget is retired (archive-stall-fix-1209): past it the
      // request must still be alive — the server needs 11.35–12.57s (2026-12-09).
      await vi.advanceTimersByTimeAsync(5_000)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(10_000)
      // Ruling 2026-12-24 (「确认框 给出 超时提示…盲区问题就解决了」): the
      // ceiling ANSWERS — one synthetic UNKNOWN/gate-timeout row per asked id,
      // which the click chain turns into the confirmation instead of a quiet
      // archive; non-timeout failures keep returning null (fail-open).
      const seals = await pending
      expect(seals).not.toBeNull()
      expect(seals!.get(sid('one'))).toEqual({ verdict: 'UNKNOWN', detail: 'gate-timeout' })
      expect(seals!.get(sid('two'))).toEqual({ verdict: 'UNKNOWN', detail: 'gate-timeout' })
      expect(spy).toHaveBeenCalledWith('seal check timed out after 15000ms')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('postArchiveOverride (contract C4)', () => {
  it('POSTs the body to the plugin route and answers true', async () => {
    const fetchMock = vi.fn(async () => okResponse({}))
    vi.stubGlobal('fetch', fetchMock)
    const body = { ids: [sid('one')], mode: 'note' as const, seal: 'stale' }
    expect(await postArchiveOverride(body)).toBe(true)
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      '/api/dsh-session-archive/archive-override',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(body) }),
    )
  })

  it('answers false with a warning on a rejected status and never throws', async () => {
    const spy = warnSpy()
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })))
    expect(await postArchiveOverride({ ids: [sid('one')], mode: 'force', seal: 'UNKNOWN' })).toBe(false)
    expect(spy).toHaveBeenCalledWith('archive override write-back rejected: HTTP 500')
  })

  it('answers false with a warning when the transport throws', async () => {
    const spy = warnSpy()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    expect(await postArchiveOverride({ ids: [sid('one')], mode: 'force', seal: 'sentinel-pending' })).toBe(false)
    expect(spy).toHaveBeenCalledWith('archive override write-back rejected:', expect.any(Error))
  })

  it('aborts a stalled write-back at the request ceiling and answers false', async () => {
    vi.useFakeTimers()
    try {
      const spy = warnSpy()
      vi.stubGlobal('fetch', vi.fn((_input: unknown, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => { reject(new Error('aborted by the ceiling')) })
        })))
      const pending = postArchiveOverride({ ids: [sid('one')], mode: 'note', seal: 'stale' })
      let settled = false
      void pending.then(() => { settled = true })
      // Same shared ceiling as the seal check (archive-stall-fix-1209): alive past 5s.
      await vi.advanceTimersByTimeAsync(5_000)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await pending).toBe(false)
      expect(spy).toHaveBeenCalledWith('archive override write-back rejected:', expect.any(Error))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('archiveOverrideRequest (contract C4 payload shapes)', () => {
  it('stale → note with the pinned seal token and no reason', () => {
    expect(archiveOverrideRequest(sid('one'), { verdict: 'UNSEALED', detail: 'sentinel-stale', followUpCount: 7 }, 'ignored'))
      .toEqual({ ids: ['one'], mode: 'note', seal: 'stale' })
  })

  it('red → force with the verdict token and the trimmed reason', () => {
    expect(archiveOverrideRequest(sid('one'), { verdict: 'UNSEALED', detail: 'sentinel-pending' }, '  任务书授权强归  '))
      .toEqual({ ids: ['one'], mode: 'force', seal: 'sentinel-pending', detail: 'sentinel-pending', reason: '任务书授权强归' })
  })

  it('a gate-timeout confirmation forces with the synthetic token, so the ledger audit names the timeout', () => {
    expect(archiveOverrideRequest(sid('one'), { verdict: 'UNKNOWN', detail: 'gate-timeout' }, '  超时人工确认  '))
      .toEqual({ ids: ['one'], mode: 'force', seal: 'gate-timeout', detail: 'gate-timeout', reason: '超时人工确认' })
    expect(sealLedgerToken({ verdict: 'UNKNOWN', detail: 'gate-timeout' })).toBe('gate-timeout')
  })

  it('force carries the gate detail and the four-tuple readings for the ledger audit (archive-dialog-detail-1230)', () => {
    expect(archiveOverrideRequest(sid('one'), { verdict: 'UNSEALED', detail: '4t-red-e8', readings: readingsFixture }, '  板行未收口  '))
      .toEqual({
        ids: ['one'], mode: 'force', seal: '4t-red-e8', detail: '4t-red-e8', readings: readingsFixture, reason: '板行未收口',
      })
    // A row without readings (synthetic timeout) keeps the compact body.
    expect(archiveOverrideRequest(sid('one'), { verdict: 'UNKNOWN', detail: 'gate-timeout' }, '超时'))
      .toEqual({ ids: ['one'], mode: 'force', seal: 'gate-timeout', detail: 'gate-timeout', reason: '超时' })
  })

  it('a blank reason stays absent — the server normalizes it to override:no-reason', () => {
    expect(archiveOverrideRequest(sid('one'), { verdict: 'UNKNOWN' }, '   '))
      .toEqual({ ids: ['one'], mode: 'force', seal: 'UNKNOWN' })
    expect(archiveOverrideRequest(sid('one'), { verdict: 'UNKNOWN' }))
      .toEqual({ ids: ['one'], mode: 'force', seal: 'UNKNOWN' })
  })
})

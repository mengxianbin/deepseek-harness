// @vitest-environment jsdom
/**
 * The human unfreeze entry (freeze-reclaim-1127 §6.2 解冻永可用 + §2.1 副状态
 * 徽标), reading the session list summary projections since
 * freeze-exit-fsm-1203 分期3 (§6.7.1 B2 读面 — the 30s state-route poll
 * retired): the badge store's folding rules and the row badge's one-click wake.
 *
 * 机检面:
 * 1. The summary fold answers sessionId → frozen view from
 *    `projectionValues['frozen']` — unfrozen, absent and shape-drifted rows
 *    never reach a row (no phantom badges), and `taskRef` = session id
 *    (裁定 B, 2026-12-04: the wake route's key, parsed in both forms server-side).
 * 2. Fail-open: never bound, an empty list, or a drifted shape all answer the
 *    pre-badge world — never a throw; binding reads no route at all (轮询退役:
 *    zero fetch, zero timer — only the wake POST talks to the host).
 * 3. The wake trigger follows the frozen reason: 排队位 → quota-free (E4),
 *    前置 → prereq-terminal (E6) — the wake route's own axis (§三 事件集不扩).
 * 4. The badge renders only while frozen, carries the reason in its label,
 *    and its click posts the wake body WITHOUT letting the row's own click
 *    through (stopPropagation) — the wake is human-only, never row-wide.
 * 5. 键② 缺省单源一条规则 (§6.2, ask `birth-gear-default`, 2026-12-04;
 *    row-perm-triaxis-1221 二值化): a missing `freezeControl` (null / key
 *    absent / unreadable) falls back by session class — human·unknown →
 *    `human`, bot → `auto` — with ONE console.warn; the two stored values
 *    (`human` / `auto`) pass through unchanged, and the legacy three-value
 *    spellings (`human-thaw` / `human-freeze`) normalize to `human` with NO
 *    warn — their difference lives in the 现态, carried by 键② `frozen`.
 * 6. The write faces (row-perm-triaxis-1221): wake POSTs
 *    `/api/session-freeze/wake` (the fsm-era `/api/task-fsm/wake` constant
 *    was a dead route) and freeze POSTs `/api/session-freeze/freeze` with the
 *    compound body `{taskRef, reason, actor: 'row-menu'}` — each asks the
 *    source for ONE list refresh (§6.7.1 推送 + 列表刷新), never a re-poll;
 *    since freeze-toast-1230 判据⑥ that ONE refresh runs on EVERY exit path
 *    (success / 409 拒绝 / 超时 abort — finally leg), because a refused or
 *    timed-out write may still land late server-side and the list must not
 *    sit on the stale value until a manual F5.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceBrowserProps } from '../src/client/contract/slots.ts'
import { zh } from '../src/client/locales.ts'
import {
  bindFreezeSummary, freezeSession, frozenSnapshot, resetFrozenStore, subscribeFrozen, tiersSnapshot,
  useFrozenSession, wakeFrozen, wakeTrigger,
} from '../src/client/session-actions/fsm-freeze.ts'
import { SessionStatusDots } from '../src/client/rows/Rows.tsx'

const t = makeTranslate(zh) as WorkspaceBrowserProps['t']

type Statuses = Parameters<typeof SessionStatusDots>[0]['statuses']
const statuses: Statuses = [{ state: 'error', label: '失败' }]

/** post-批4 routes: the fsm-era `/api/task-fsm/*` bag is dead (row-perm-triaxis-1221). */
const WAKE_ROUTE = '/api/session-freeze/wake'
const FREEZE_ROUTE = '/api/session-freeze/freeze'

/** One summary row; projection keys are read structurally (SessionClassLine 先例). */
function summary(id: string, projectionValues?: Record<string, unknown>): SessionSummary {
  return {
    id: id as SessionId,
    displayTitle: id,
    running: false,
    blank: false,
    updatedAt: 0,
    retainedBy: {},
    ...(projectionValues === undefined ? {} : { projectionValues }),
  }
}

function listState(rows: readonly SessionSummary[]): SessionListState {
  return {
    ids: rows.map(row => row.id),
    byId: Object.fromEntries(rows.map(row => [row.id, row])),
    phase: 'ready',
    projectionsBySession: {},
  }
}

/** A minimal session list store: snapshot + subscribe, the face the fold binds. */
class ListSource {
  private readonly listeners = new Set<() => void>()
  private state: SessionListState

  constructor(rows: readonly SessionSummary[] = []) {
    this.state = listState(rows)
  }

  getSnapshot(): SessionListState {
    return this.state
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** The push side: a new list snapshot (host list update → store rebuild). */
  set(rows: readonly SessionSummary[]): void {
    this.state = listState(rows)
    for (const listener of [...this.listeners]) listener()
  }
}

/** The frozen world: one queue-frozen row, one prereq-locked row, plus negatives. */
function frozenRows(): SessionSummary[] {
  return [
    summary('sess-queue', { frozen: { mode: 'frozen', reason: '排队位：等待开工核验' }, sessionClass: 'human' }),
    summary('sess-prereq', { frozen: { mode: 'locked', reason: '前置未终态：content/x.md#dep' }, sessionClass: 'bot-worker' }),
    summary('sess-active', { sessionClass: 'human' }),
    summary('sess-drift', { frozen: 'not-an-object' }),
  ]
}

/** The released list — the post-wake refresh answer. */
function releasedRows(): SessionSummary[] {
  return [summary('sess-queue', { sessionClass: 'human' })]
}

/** Row probe: the real hook feeding the real badge. */
function Probe({ id }: { id: string }) {
  const frozen = useFrozenSession(id)
  return <SessionStatusDots statuses={statuses} frozen={frozen} t={t} />
}

let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  resetFrozenStore()
  fetchSpy = vi.fn()
  vi.stubGlobal('fetch', fetchSpy)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('fsm-freeze store', () => {
  it('folds only frozen/locked summaries; taskRef = the session id (裁定 B)', () => {
    const list = new ListSource(frozenRows())
    const refresh = vi.fn().mockResolvedValue(undefined)
    bindFreezeSummary({ list, refresh })

    const map = frozenSnapshot()
    expect(map.size).toBe(2)
    expect(map.get('sess-queue')).toEqual({
      taskRef: 'sess-queue',
      mode: 'frozen',
      reason: '排队位：等待开工核验',
    })
    expect(map.get('sess-prereq')?.mode).toBe('locked')
    expect(map.has('sess-active')).toBe(false)
    expect(map.has('sess-drift')).toBe(false) // shape drift = not frozen
    // 换源判据：binding reads no route at all — only the wake POST fetches.
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('fails open: never bound or an empty list answer the pre-badge world, never a throw', () => {
    expect(frozenSnapshot().size).toBe(0)
    expect(tiersSnapshot().size).toBe(0)
    expect(() => frozenSnapshot().get('sess-x')).not.toThrow()
    bindFreezeSummary({ list: new ListSource([]) })
    expect(frozenSnapshot().size).toBe(0)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('keeps snapshot identity while the facts do not move; one notification per moved fact', () => {
    const list = new ListSource(frozenRows())
    bindFreezeSummary({ list })
    const frozenBefore = frozenSnapshot()
    const tiersBefore = tiersSnapshot()

    // The same facts pushed again: no publish, same references (uSES 契约).
    list.set(frozenRows())
    expect(frozenSnapshot()).toBe(frozenBefore)
    expect(tiersSnapshot()).toBe(tiersBefore)

    // A fact moving publishes exactly once and swaps both references.
    const listener = vi.fn()
    const off = subscribeFrozen(listener)
    list.set(releasedRows())
    expect(listener).toHaveBeenCalledTimes(1)
    expect(frozenSnapshot()).not.toBe(frozenBefore)
    expect(tiersSnapshot()).not.toBe(tiersBefore)
    list.set(releasedRows())
    expect(listener).toHaveBeenCalledTimes(1)
    off()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('maps the wake trigger off the frozen reason (E4 vs E6, no new event)', () => {
    expect(wakeTrigger('排队位：等待开工核验')).toBe('quota-free')
    expect(wakeTrigger('内存地板：FreeMB 1474 < 地板 1611（mem-floor watcher）')).toBe('quota-free')
    expect(wakeTrigger('前置未终态：content/x.md#dep')).toBe('prereq-terminal')
  })

  it('键② 缺省单源一条规则 (二值): explicit values pass; null/absent fall back by session class, warn once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const list = new ListSource([
      summary('sess-human', { freezeControl: 'human', sessionClass: 'human' }),
      summary('sess-auto', { freezeControl: 'auto', sessionClass: 'bot-worker' }),
      // Null (never set) + human class → human.
      summary('sess-null-human', { freezeControl: null, sessionClass: 'human' }),
      // Key absent + bot class → auto.
      summary('sess-absent-bot', { sessionClass: 'bot-worker' }),
      // Key absent + unknown class → human (宁保守不误冻).
      summary('sess-absent-unknown'),
      // Drifted value treated as missing → class fallback.
      summary('sess-drifted', { freezeControl: 'sideways', sessionClass: 'bot-boss' }),
    ])
    bindFreezeSummary({ list })

    const tiers = tiersSnapshot()
    expect(tiers.get('sess-human')).toBe('human')
    expect(tiers.get('sess-auto')).toBe('auto')
    expect(tiers.get('sess-null-human')).toBe('human')
    expect(tiers.get('sess-absent-bot')).toBe('auto')
    expect(tiers.get('sess-absent-unknown')).toBe('human')
    expect(tiers.get('sess-drifted')).toBe('auto')
    // 响亮报 one-shot: four missing rows, exactly one warn.
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('legacy three-value freezeControl (human-thaw / human-freeze) normalizes to human with NO warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const list = new ListSource([
      summary('sess-thaw', { freezeControl: 'human-thaw', sessionClass: 'human' }),
      // Read-compat: the legacy spelling wins over the class — the 人解/人冻
      // difference now lives in 键② `frozen`, so the tier collapses to `human`.
      summary('sess-freeze', { freezeControl: 'human-freeze', sessionClass: 'bot-boss' }),
    ])
    bindFreezeSummary({ list })

    const tiers = tiersSnapshot()
    expect(tiers.get('sess-thaw')).toBe('human')
    expect(tiers.get('sess-freeze')).toBe('human')
    // Legacy values are known values: no 缺省 warning fires for either row.
    expect(warn).not.toHaveBeenCalled()
  })

  it('posts {taskRef: sessionId, trigger} on wake and refreshes the list once', async () => {
    const list = new ListSource(frozenRows())
    const refresh = vi.fn().mockImplementation(async () => { list.set(releasedRows()) })
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url !== WAKE_ROUTE) throw new Error(`unexpected route ${url}`)
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, woke: true }) } as Response)
    })
    vi.stubGlobal('fetch', fetchMock)
    bindFreezeSummary({ list, refresh })

    const result = await wakeFrozen(frozenSnapshot().get('sess-queue')!)

    expect(result).toEqual({ ok: true })
    expect(refresh).toHaveBeenCalledTimes(1)
    const wakeCall = fetchMock.mock.calls.find(([url]) => url === WAKE_ROUTE) as [string, { body: string }] | undefined
    expect(wakeCall).toBeDefined()
    expect(JSON.parse(wakeCall![1].body)).toEqual({
      taskRef: 'sess-queue', // the wake route's key = session id (裁定 B)
      trigger: 'quota-free',
    })
    // The refresh answered the released list — the badge is gone without a page event.
    await waitFor(() => { expect(frozenSnapshot().has('sess-queue')).toBe(false) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('answers the server error instead of throwing on a refused wake', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined)
    bindFreezeSummary({ list: new ListSource(frozenRows()), refresh })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      { ok: false, status: 409, json: async () => ({ error: 'not frozen (nothing to wake)' }) }))

    const result = await wakeFrozen({ taskRef: 'sess-x', mode: 'frozen', reason: '排队位' })

    expect(result).toEqual({ ok: false, message: 'not frozen (nothing to wake)' })
    // 判据⑥ (freeze-toast-1230): a refused write still converges the list —
    // the answer may describe state the list never saw.
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('posts {taskRef, reason, actor} on freeze — ONE compound write — and refreshes the list once', async () => {
    const list = new ListSource(frozenRows())
    const refresh = vi.fn().mockResolvedValue(undefined)
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url !== FREEZE_ROUTE) throw new Error(`unexpected route ${url}`)
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) } as Response)
    })
    vi.stubGlobal('fetch', fetchMock)
    bindFreezeSummary({ list, refresh })

    const result = await freezeSession('sess-active', '人工冻结（行尾「…」菜单）')

    expect(result).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; headers: Record<string, string>; body: string }]
    expect(url).toBe(FREEZE_ROUTE)
    expect(init.method).toBe('POST')
    expect(init.headers['content-type']).toBe('application/json')
    // 复合写 (Q1 裁定): the whole freeze lands in this one body —
    // freezeControl + frozen are never written half-open.
    expect(JSON.parse(init.body)).toEqual({
      taskRef: 'sess-active',
      reason: '人工冻结（行尾「…」菜单）',
      actor: 'row-menu',
    })
    // Same event-driven re-pull as wake: one refresh, no timer, no re-poll.
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('answers the server error instead of throwing on a refused freeze', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined)
    bindFreezeSummary({ list: new ListSource(frozenRows()), refresh })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      { ok: false, status: 409, json: async () => ({ error: 'already frozen' }) }))

    const result = await freezeSession('sess-x', '重复冻结')

    expect(result).toEqual({ ok: false, message: 'already frozen' })
    // 判据⑥ (freeze-toast-1230): the 409 现场 (04:25/04:27/04:36 重点三次)
    // must still pull the list — the freeze may have landed late server-side.
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('refreshes the list on a timed-out freeze — the write may still land late (判据⑥)', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined)
    bindFreezeSummary({ list: new ListSource(frozenRows()), refresh })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(
      new DOMException('The operation was aborted.', 'AbortError')))

    const result = await freezeSession('sess-active', '超时现场（5000ms abort）')

    expect(result.ok).toBe(false)
    // 现场 04:22:28 超时 → 04:24:33 写入晚落: the finally leg converges it.
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // freeze-toast-1230 盲区: the ceiling used to abort() bare, so the toast
  // surfaced the browser's reasonless "signal is aborted without reason" —
  // an error must always state its cause, a timeout included.
  const ceilingFetch = (): ReturnType<typeof vi.fn> => vi.fn(
    (_input: unknown, init?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
      // Spec behavior: an aborted fetch rejects with the signal's own abort
      // reason — the ceiling's label, never a generic AbortError.
      init?.signal?.addEventListener('abort', () => { reject(init.signal?.reason) })
    }))

  it('names the 5000ms ceiling in a failed freeze message instead of a reasonless abort', async () => {
    vi.useFakeTimers()
    try {
      const refresh = vi.fn().mockResolvedValue(undefined)
      bindFreezeSummary({ list: new ListSource(frozenRows()), refresh })
      vi.stubGlobal('fetch', ceilingFetch())

      const pending = freezeSession('sess-active', '超时现场（5000ms abort）')
      await vi.advanceTimersByTimeAsync(5_000)
      const result = await pending

      expect(result).toEqual({ ok: false, message: 'request timed out after 5000ms' })
      expect(refresh).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('names the 5000ms ceiling in a failed wake message instead of a reasonless abort', async () => {
    vi.useFakeTimers()
    try {
      const refresh = vi.fn().mockResolvedValue(undefined)
      bindFreezeSummary({ list: new ListSource(frozenRows()), refresh })
      vi.stubGlobal('fetch', ceilingFetch())

      const pending = wakeFrozen(frozenSnapshot().get('sess-queue')!)
      await vi.advanceTimersByTimeAsync(5_000)
      const result = await pending

      expect(result).toEqual({ ok: false, message: 'request timed out after 5000ms' })
      expect(refresh).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('row freeze badge', () => {
  it('renders the ❄️ button with the reason only while the row is frozen', async () => {
    const list = new ListSource(frozenRows())
    bindFreezeSummary({ list })

    const { rerender } = render(<Probe id="sess-queue" />)
    const badge = await screen.findByRole('button', { name: /点击解冻/ })
    expect(badge.textContent).toBe('❄️')
    expect(badge.getAttribute('title')).toContain('排队位：等待开工核验')

    // A released session wears no badge (pre-badge world).
    act(() => { list.set(releasedRows()) })
    rerender(<Probe id="sess-queue" />)
    await waitFor(() => { expect(screen.queryByRole('button', { name: /点击解冻/ })).toBeNull() })
  })

  it('locks render 🔒', async () => {
    bindFreezeSummary({ list: new ListSource(frozenRows()) })

    render(<Probe id="sess-prereq" />)
    const badge = await screen.findByRole('button', { name: /点击解冻/ })
    expect(badge.textContent).toBe('🔒')
  })

  it('clicking the badge wakes the record without firing the row click', async () => {
    const list = new ListSource(frozenRows())
    const refresh = vi.fn().mockImplementation(async () => { list.set(releasedRows()) })
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url !== WAKE_ROUTE) throw new Error(`unexpected route ${url}`)
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, woke: true }) } as Response)
    })
    vi.stubGlobal('fetch', fetchMock)
    bindFreezeSummary({ list, refresh })
    const rowClick = vi.fn()

    render(
      <div onClick={rowClick}>
        <Probe id="sess-queue" />
      </div>,
    )
    const badge = await screen.findByRole('button', { name: /点击解冻/ })
    fireEvent.click(badge)

    await waitFor(() => {
      const wakeCall = fetchMock.mock.calls.find(([url]) => url === WAKE_ROUTE) as [string, { body: string }] | undefined
      expect(wakeCall).toBeDefined()
      expect(JSON.parse(wakeCall![1].body)).toEqual({
        taskRef: 'sess-queue',
        trigger: 'quota-free',
      })
    })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(rowClick).not.toHaveBeenCalled()
    await waitFor(() => { expect(screen.queryByRole('button', { name: /点击解冻/ })).toBeNull() })
  })
})

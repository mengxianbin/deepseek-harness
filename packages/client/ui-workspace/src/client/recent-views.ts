/** Recently viewed Sessions that keep their history stream after leaving the main view. */
import {
  TAIL_WINDOW_TURNS,
  type ISessions,
  type SessionListState,
  type SessionReference,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { IWorkspaces, WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * Bytes one warm Session was measured to keep, and the page-heap ceiling the background warm may grow by: the number
 * of Sessions is derived from those two, so the budget is a memory bound instead of a hard-coded count.
 *
 * `WARM_TURN_BYTES` is the per-Turn cost of the hot-session baseline (forced-GC heap delta of one retained Session
 * at small / medium / large transcript scales: 6.69–7.36 KiB per Turn, rounded up), `TAIL_WINDOW_TURNS` the Turns a
 * held Session's tail window keeps, so `WARM_SESSION_BYTES` is what one warm Session costs. `STARTUP_WARM_BUDGET_BYTES`
 * is the ceiling that cost is divided into; the Host's `recentViewLimit` still binds below the result.
 * Source table: `tail-window-memory.client.spec.ts`, measured 2026-12-26.
 */
export const WARM_TURN_BYTES = 7.5 * 1024
export const WARM_SESSION_BYTES = TAIL_WINDOW_TURNS * WARM_TURN_BYTES
export const STARTUP_WARM_BUDGET_BYTES = 64 * 1024 * 1024

/**
 * How many Sessions a warm memory budget holds at one Session's measured cost — never below one, so a runaway
 * reading can never disable the warm entirely.
 * @param memoryBudget - bytes the warm may keep.
 * @param sessionBytes - bytes one warm Session costs.
 * @returns Sessions the budget admits.
 */
export function startupWarmMemoryCap(memoryBudget: number, sessionBytes: number): number {
  return Math.max(1, Math.floor(memoryBudget / Math.max(1, sessionBytes)))
}

/** Sessions the startup warm may hold from memory alone; `recentViewLimit` still binds below it. */
export const STARTUP_WARM_MEMORY_CAP = startupWarmMemoryCap(STARTUP_WARM_BUDGET_BYTES, WARM_SESSION_BYTES)

/**
 * Attention-ordered retention of non-blank Sessions left by the main view.
 *
 * The order otherwise records only what the user did: the order in which Sessions left the main view and the Session it
 * shows now. {@link RecentSessionViews.sync} derives the Sessions to hold from that state and the current Session,
 * Workspace, and status snapshots, then retains the missing ones before releasing the rest. Each held Session has
 * one `recentViews` reference without facets, so its history stays loaded but nothing is derived from it.
 *
 * {@link RecentSessionViews.warmStartup} additionally seeds that order once from the Host's most recent activity,
 * after the main view shows its Session, because a fresh page has left no Session yet and its first clicks would
 * otherwise each pay a cold history open.
 *
 * A Session that is running, awaits the user, or has an unread completion is neither counted nor evicted; beyond
 * the limit, the least recently left unpinned Session is evicted first, then the least recently left pinned one.
 * An evicted, removed, archived, or blank Session also leaves the order, so it returns only when the main view
 * leaves it again.
 */
export class RecentSessionViews {
  /** Sessions the main view left that are still candidates, most recently left first. */
  private order: SessionId[] = []
  private current: SessionId | undefined
  private readonly held = new Map<SessionId, SessionReference>()
  private syncing = false
  /** Incremented by every sync request, so a running pass repeats while requests arrive during it. */
  private requests = 0
  /** Whether the startup warm was asked for; it seeds on the first sync that sees a populated list. */
  private startupWarmRequested = false
  /** Whether the startup warm already seeded; a later list never reseeds, so evicted Sessions stay out. */
  private startupWarmed = false

  /**
   * @param sessions - Session Controller that owns the references.
   * @param workspaces - Workspace Controller whose archived Sessions leave the list and whose pins order eviction.
   * @param status - unified Session UI status deciding which Sessions need attention.
   * @param limit - Host-synced count of Sessions needing no attention kept besides the main-view Session;
   * absent until a value arrives.
   */
  constructor(
    private readonly sessions: Pick<ISessions, 'list' | 'retain' | 'subagentAddress'>,
    private readonly workspaces: Pick<IWorkspaces, 'list'>,
    private readonly status: ObservableSnapshot<SessionStatusSnapshot>,
    private readonly limit: ObservableSnapshot<number | undefined>,
  ) {}

  /**
   * Record the Session the main view shows now and sync; call after retaining its main-view reference and before
   * releasing the previous one, so the previous Session is retained here first.
   * @param sessionId - Session the main view shows, or undefined when it shows none.
   */
  show(sessionId: SessionId | undefined): void {
    const previous = this.current
    if (previous !== undefined && previous !== sessionId) {
      this.order = [previous, ...this.order.filter(id => id !== previous)]
    }
    if (sessionId !== undefined) this.order = this.order.filter(id => id !== sessionId)
    this.current = sessionId
    this.sync()
  }

  /**
   * Sync whenever the Session list, Workspace list, Session UI status, or recent-view limit changes.
   * @returns disposer that stops syncing and releases every held Session.
   */
  start(): () => void {
    const sync = (): void => { this.sync() }
    const stops = [
      this.sessions.list.subscribe(sync),
      this.workspaces.list.subscribe(sync),
      this.status.subscribe(sync),
      this.limit.subscribe(sync),
    ]
    return () => {
      for (const stop of stops) stop()
      this.order = []
      this.current = undefined
      // A restart tears the state down completely, so the next start may warm again.
      this.startupWarmRequested = false
      this.startupWarmed = false
      this.sync()
    }
  }

  /**
   * Ask for the one-time startup warm: once the main view shows a Session and the list has rows, the next sync
   * appends the most recently active Sessions to the order, so a fresh page loads them in the background instead of
   * on the first click. Later list changes never reseed, and a repeat request is a no-op.
   */
  warmStartup(): void {
    if (this.startupWarmRequested) return
    this.startupWarmRequested = true
    this.sync()
  }

  /**
   * Hold exactly the Sessions the current state selects, retaining before releasing. Retaining publishes the
   * Session list synchronously, so a re-entrant call only records its request and the running sync repeats.
   */
  sync(): void {
    this.requests++
    if (this.syncing) return
    this.syncing = true
    try {
      let handled: number
      do {
        handled = this.requests
        this.seedStartupWarm()
        this.order = this.selected()
        const wanted = new Set(this.order)
        for (const sessionId of this.order) {
          if (!this.held.has(sessionId)) this.acquire(sessionId)
        }
        for (const [sessionId, reference] of [...this.held]) {
          if (wanted.has(sessionId)) continue
          this.held.delete(sessionId)
          reference.release()
        }
      } while (this.requests !== handled)
    } finally {
      this.syncing = false
    }
  }

  /**
   * Append the Host's most recently active Sessions once, behind anything the main view already left, so the order
   * stays "most recently left first". Nothing seeds before the main view shows a Session: the restored Session
   * keeps the first open, and the warm follows it. A later list never reseeds, and the budget is
   * `min(recentViewLimit, STARTUP_WARM_MEMORY_CAP)` — the Host's count when it sends one, the memory-derived ceiling
   * when it does not, and never a count this file invented.
   */
  private seedStartupWarm(): void {
    if (!this.startupWarmRequested || this.startupWarmed || this.current === undefined) return
    const { ids, byId } = this.sessions.list.getSnapshot()
    if (ids.length === 0) return
    this.startupWarmed = true
    const workspaces = this.workspaces.list.getSnapshot()
    const budget = Math.min(this.limit.getSnapshot() ?? STARTUP_WARM_MEMORY_CAP, STARTUP_WARM_MEMORY_CAP)
    const warm: { id: SessionId; at: number }[] = []
    for (const id of ids) {
      if (id === this.current) continue
      const row = eligibleRow(id, byId, workspaces)
      // A Session the list still owes cannot be warmed and never displaces one that can.
      if (row === undefined) continue
      warm.push({ id, at: row.updatedAt })
    }
    warm.sort((left, right) => right.at - left.at)
    const warmed = warm.slice(0, budget).map(entry => entry.id)
    const alreadyOrdered = new Set(this.order)
    this.order = [...this.order, ...warmed.filter(id => !alreadyOrdered.has(id))]
  }

  /**
   * The candidates to keep, in order: every eligible Session needing attention plus the first `limit` others.
   * No limit keeps every counted Session, which reaches the same result as the main view alone being loaded before
   * the Host sends one.
   */
  private selected(): SessionId[] {
    const { byId } = this.sessions.list.getSnapshot()
    const workspaces = this.workspaces.list.getSnapshot()
    const status = this.status.getSnapshot()
    const eligible = this.order.filter(id => id !== this.current && eligibleRow(id, byId, workspaces) !== undefined)
    // A Session the main view already retains, but has not shown yet, takes no recent-view slot.
    const counted = eligible.filter(id => !needsAttention(id, byId, status) && (byId[id]?.retainedBy.mainView ?? 0) === 0)
    const countedIds = new Set(counted)
    const pinned = new Set(workspaces.pinnedSessionIds)
    // Pinned Sessions take the limit first, so eviction reaches them only after every unpinned Session.
    const kept = new Set([
      ...counted.filter(id => pinned.has(id)),
      ...counted.filter(id => !pinned.has(id)),
    ].slice(0, this.limit.getSnapshot() ?? Number.POSITIVE_INFINITY))
    return eligible.filter(id => kept.has(id) || !countedIds.has(id))
  }

  private acquire(sessionId: SessionId): void {
    const target = this.sessions.subagentAddress(sessionId) ?? sessionId
    try {
      this.held.set(sessionId, this.sessions.retain(target, { source: 'recentViews' }))
    } catch (error: unknown) {
      // Without the reference the Session is released with its main-view reference; navigation continues.
      console.warn('recent Session view retention failed:', error)
      this.order = this.order.filter(id => id !== sessionId)
      this.requests++
    }
  }
}

/** The row a Session may be kept by: listed, not blank, and not archived; absent while it may not. */
function eligibleRow(sessionId: SessionId, byId: SessionListState['byId'], workspaces: WorkspaceSnapshot) {
  const row = byId[sessionId]
  if (row === undefined || row.blank || workspaces.archivedSessionIds.includes(sessionId)) return undefined
  return row
}

/** Whether the user is likely to return to a Session: it runs, awaits the user, or has an unread completion. */
function needsAttention(sessionId: SessionId, byId: SessionListState['byId'], status: SessionStatusSnapshot): boolean {
  const current = status.get(sessionId)
  return byId[sessionId]?.running === true || current?.running === true
    || current?.pendingInteraction !== undefined || current?.completionUnread === true
}

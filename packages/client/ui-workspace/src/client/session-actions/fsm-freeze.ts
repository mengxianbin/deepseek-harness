/**
 * The manual unfreeze entry (freeze-reclaim-1127 §6.2 解冻永可用 + the
 * freeze-bind read side): one same-origin view of every frozen Session,
 * so a row can wear the ❄️/🔒 badge §2.1 defines and release it in one click.
 *
 * Data source — §6.7.1 B2 读面 (freeze-exit-fsm-1203 分期3): both maps fold
 * from the harness session list's own summary projections —
 * `SessionSummary.projectionValues['frozen']` ({mode, reason}) for键① and
 * `['freezeControl']` for键③ — the same `session/list` channel every other
 * row fact rides. The read is a structural re-read of the projection keys
 * (precedent = dsh-web `SessionClassLine.tsx:55-58`), so this package keeps
 * zero type coupling to the host plugins that register them.
 * `bindFreezeSummary` (wired once from this plugin's apply) subscribes the
 * list snapshot store; every list change re-folds both maps and raises the
 * listeners. Zero timers and zero read-face fetches: change propagation
 * rides the existing push (host append → projection fold → summary frame →
 * store rebuild), so the old 30s FSM state-route poll and its dual-state
 * `sessionControls` fold are retired — the A 案过渡态 head note
 * that described them went with them (§6.7.1 轮询退役 = 净减一).
 *
 * Fail-open by design: no bound source, a list that never arrives, a summary
 * without the projection keys, or a shape drift all answer "nothing frozen",
 * which is exactly the pre-badge world — the dot keeps painting and the human
 * simply has no button. The badge must never block a row or crash a render.
 *
 * 缺省单源一条规则 (§6.2, ask `birth-gear-default`, 2026-12-04 归人核;
 * row-perm-triaxis-1221 二值化): a missing `freezeControl` (null / key
 * absent / unreadable) falls back BY SESSION CLASS — human (or unknown) →
 * `'human'` (非托管), bot → `'auto'` — and says so with ONE console.warn
 * (never one per row). A missing `frozen` reads as not frozen (未冻).
 *
 * Wake keeps its route (`FSM_WAKE_ROUTE`: the write face is not a poll) and
 * its `{ taskRef, trigger }` body — row-perm-triaxis-1221 aligns the path to
 * the post-批4 `/api/session-freeze/wake` (the fsm-era `/api/task-fsm/*` bag
 * died with dsh-task-fsm and no alias is registered anywhere, so the old
 * constant 404'd); the fold puts the SESSION ID in `taskRef`
 * — the wake route's key = session id (the server parses both forms, a
 * record taskRef stays compatible), so a session with no FSM record can be
 * woken too (裁定 B, 2026-12-04). The trigger follows the record's own
 * reason — E1's queue position (排队位) releases through `quota-free` (E4),
 * a 前置 block through `prereq-terminal` (E6) — the wake route's existing
 * axis, never a new event.
 *
 * The store is module-level with `useSyncExternalStore`: one fold shared by
 * every mounted row; the snapshot already holds the current value at bind
 * time, so the first subscriber reads it synchronously. After a wake the
 * store asks the source for ONE list refresh so the badge clears without a
 * page event — event-driven (§6.7.1 推送 + 列表刷新), never on a timer.
 */
import { useSyncExternalStore } from 'react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SortTier } from '../tree.ts'

/**
 * The wake route (kept: the write face is not a poll); the server fences it
 * to loopback. row-perm-triaxis-1221: path aligned to the post-批4
 * `FREEZE_API_PREFIX = '/api/session-freeze'` — the fsm-era
 * `/api/task-fsm/*` bag died with dsh-task-fsm (zero aliases registered),
 * so the old constant 404'd on every badge wake.
 */
const FSM_WAKE_ROUTE = '/api/session-freeze/wake'

/** Request ceiling for the wake POST: local and tiny; five seconds is a wedged host. */
const FSM_TIMEOUT_MS = 5_000

/**
 * The ceiling's rejection reason: the abort carries why it fired, so a failed
 * freeze/thaw toast names the timeout instead of surfacing the browser's
 * reasonless "signal is aborted without reason" — every failure the row shows
 * must state its cause, a timeout included (freeze-toast-1230 盲区).
 * @returns the Error handed to `AbortController.abort`; fetch rejects with it.
 */
function timeoutReason(): Error {
  return new Error(`request timed out after ${String(FSM_TIMEOUT_MS)}ms`)
}

/** One frozen (or locked) record as a row badge sees it. */
export interface FrozenSessionView {
  /**
   * The wake route's key: the Session id (裁定 B, 2026-12-04 — the server
   * parses both forms, a record taskRef stays compatible).
   */
  readonly taskRef: string
  readonly mode: 'frozen' | 'locked'
  /** The frozen reason, shown in the badge's hover text. */
  readonly reason: string
}

/** sessionId → frozen view; summaries without a `frozen` projection never appear (no row to badge). */
export type FrozenMap = ReadonlyMap<string, FrozenSessionView>

/** sessionId → 权限·冻结轴 (summary `freezeControl`, 二值, 缺省按会话类分档); 键③ 轴1 sort source (2026-12-28 改称权限). */
export type TierMap = ReadonlyMap<string, SortTier>

export type WakeResult = { readonly ok: true } | { readonly ok: false; readonly message: string }

/**
 * The list read face this fold rides (structural, `freeze-block.ts` 同形): the
 * session list SnapshotStore plus ONE post-wake refresh — never a timer.
 */
export interface FreezeSummarySource {
  /** The session list store whose rows carry the freeze/class projection keys. */
  readonly list: {
    getSnapshot(): SessionListState
    subscribe(listener: () => void): () => void
  }
  /** One-shot list re-pull after a wake (§6.7.1 推送 + 列表刷新). */
  refresh?(): Promise<unknown>
}

let snapshot: FrozenMap = new Map()
let tierSnapshot: TierMap = new Map()
const listeners = new Set<() => void>()
let source: FreezeSummarySource | undefined
let unsubscribeSource: (() => void) | undefined
/** 缺省响亮报 (§6.2): one console.warn per reset — never one per row. */
let missingControlReported = false

function publish(next: FrozenMap, tiers: TierMap): void {
  snapshot = next
  tierSnapshot = tiers
  for (const listener of listeners) listener()
}

/**
 * The 缺省单源一条规则 (§6.2 / ask `birth-gear-default`, 2026-12-04 归人核;
 * row-perm-triaxis-1221 二值): a `freezeControl` that is not one of the two
 * stored values — null, key absent, or a drifted read — falls back BY
 * SESSION CLASS: human (or unknown) → `human` (非托管, 宁保守不误冻), bot →
 * `auto`. Legacy three-value spellings (`human-thaw` / `human-freeze`)
 * read-compat normalize to `human` (their difference lives in the现态).
 * The first miss says so once; a store of rows without the key never floods
 * the console.
 * @param control - the summary's `freezeControl` projection value.
 * @param sessionClass - the summary's `sessionClass` projection value (triclass, structural read).
 * @param sessionId - the row being folded; the one-shot warning's example.
 * @returns the sort tier (键③ 轴1).
 */
function tierOfControl(control: unknown, sessionClass: unknown, sessionId: string): SortTier {
  if (control === 'human' || control === 'auto') return control
  if (control === 'human-thaw' || control === 'human-freeze') return 'human'
  if (!missingControlReported) {
    missingControlReported = true
    console.warn(
      `freezeControl projection missing for session ${sessionId} (null/key absent/unreadable) — `
      + 'falling back by session class: human·unknown → human, bot → auto (row-perm-triaxis-1221 类缺省)',
    )
  }
  return sessionClass === 'bot-boss' || sessionClass === 'bot-worker' ? 'auto' : 'human'
}

/**
 * Fold one summary's `frozen` projection into a badge view.
 * @param sessionId - the row's Session id; the wake route's key (裁定 B).
 * @param value - the projection value; shape drift answers "not frozen".
 * @returns the view, or undefined while the Session is not frozen.
 */
function frozenViewOf(sessionId: string, value: unknown): FrozenSessionView | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { mode, reason } = value as { mode?: unknown; reason?: unknown }
  if (mode !== 'frozen' && mode !== 'locked') return undefined
  return { taskRef: sessionId, mode, reason: typeof reason === 'string' ? reason : '' }
}

/**
 * Fold the list snapshot into the badge map AND the tier map — one pass over
 * `byId` (the channel every row fact rides; read precedent = dsh-web
 * `SessionClassLine.tsx:55-58`, structural, zero type coupling).
 * @param state - the session list snapshot.
 * @returns frozen views (frozen/locked summaries only) and键③ tiers for
 *   every row — an absent control falls back by session class.
 */
function foldSummaries(state: SessionListState): { frozen: FrozenMap; tiers: TierMap } {
  const map = new Map<string, FrozenSessionView>()
  const tiers = new Map<string, SortTier>()
  for (const [sessionId, summary] of Object.entries(state.byId)) {
    // Structural re-read: these keys are registered by the host freeze/class
    // projections; this package declares no type coupling to them.
    const values = summary.projectionValues as Readonly<Record<string, unknown>> | undefined
    tiers.set(sessionId, tierOfControl(values?.['freezeControl'], values?.['sessionClass'], sessionId))
    const view = frozenViewOf(sessionId, values?.['frozen'])
    if (view !== undefined) map.set(sessionId, view)
  }
  return { frozen: map, tiers }
}

/** True when two badge maps carry the same views (identity-stable snapshots). */
function sameFrozen(a: FrozenMap, b: FrozenMap): boolean {
  if (a.size !== b.size) return false
  for (const [id, view] of b) {
    const prev = a.get(id)
    if (prev === undefined || prev.taskRef !== view.taskRef || prev.mode !== view.mode || prev.reason !== view.reason) return false
  }
  return true
}

/** True when two tier maps carry the same tiers (identity-stable snapshots). */
function sameTiers(a: TierMap, b: TierMap): boolean {
  if (a.size !== b.size) return false
  for (const [id, tier] of b) if (a.get(id) !== tier) return false
  return true
}

/** Re-fold one list snapshot; publish only when a fact actually moved. */
function foldAndPublish(state: SessionListState): void {
  const { frozen, tiers } = foldSummaries(state)
  if (sameFrozen(snapshot, frozen) && sameTiers(tierSnapshot, tiers)) return
  publish(frozen, tiers)
}

/**
 * Bind the session list snapshot store as this module's single read source
 * (wired from the plugin's apply; tests bind a fake). The current snapshot
 * folds synchronously — a subscriber that mounts afterwards reads it at once
 * (约束②) — and later list changes re-fold through the store's own push.
 * @param next - the list store plus the one-shot post-wake refresh.
 * @returns the unbind (plugin disposal; a newer bind supersedes it).
 */
export function bindFreezeSummary(next: FreezeSummarySource): () => void {
  unsubscribeSource?.()
  source = next
  foldAndPublish(next.list.getSnapshot())
  unsubscribeSource = next.list.subscribe(() => { foldAndPublish(next.list.getSnapshot()) })
  return () => {
    if (source !== next) return
    unsubscribeSource?.()
    unsubscribeSource = undefined
    source = undefined
  }
}

/**
 * The wake route's own trigger axis: a prerequisite block releases through
 * prereq-terminal (E6, which reads the checkbox mechanically); every other
 * freeze family — E1's queue position, E7's mem floor, quota — releases
 * through quota-free (E4), the generic wake proven on both families.
 * @param reason - the frozen reason the badge carries.
 * @returns which wake trigger releases this record.
 */
export function wakeTrigger(reason: string): 'quota-free' | 'prereq-terminal' {
  return reason.includes('前置') ? 'prereq-terminal' : 'quota-free'
}

/**
 * Release one frozen Session through the wake route, then ask the source for
 * ONE list refresh so the badge disappears without a page event.
 * @param view - the badge's record (its `taskRef` is the Session id).
 * @returns success, the server's own error message, or the ceiling's timeout
 *   label; never rejects.
 */
export async function wakeFrozen(view: FrozenSessionView): Promise<WakeResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort(timeoutReason()) }, FSM_TIMEOUT_MS)
  try {
    const response = await fetch(FSM_WAKE_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskRef: view.taskRef, trigger: wakeTrigger(view.reason) }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined
      return { ok: false, message: body?.error ?? String(response.status) }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
    // Event-driven re-pull on EVERY exit path (§6.7.1 推送 + 列表刷新;
    // freeze-toast-1230 判据⑥): a refused or timed-out write may still land
    // late server-side (假失败家族), and a 409 answers for state the list
    // never saw — one refresh either way. A failed pull leaves the badge to
    // the host push — fail-open either way.
    try {
      await source?.refresh?.()
    } catch {
      /* fail-open: the push still lands the release. */
    }
  }
}

/** The freeze route (compound write — row-perm-triaxis-1221 Q1 裁定: 动作复合). */
const FREEZE_ROUTE = '/api/session-freeze/freeze'

/**
 * Freeze one Session through the freeze route — the row 「…」 menu's 冻结
 * entry (row-perm-triaxis-1221 §二.3: the actions moved off the row-end
 * permission button into this menu). ONE POST is the whole compound write:
 * the host lands `freezeControl='human'` + `frozen` in a single freeze-side
 * write, and every refusal (403 总闸 / 404 查无 / 409 已冻) answers BEFORE
 * anything is written — never a half-open gear-without-frozen. Never rejects.
 * @param sessionId - the Session to freeze (sent as `taskRef`, the route's key).
 * @param reason - the frozen reason the badge and composer will show.
 * @returns success, the server's own error message, or the ceiling's timeout
 *   label.
 */
export async function freezeSession(sessionId: string, reason: string): Promise<WakeResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort(timeoutReason()) }, FSM_TIMEOUT_MS)
  try {
    const response = await fetch(FREEZE_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskRef: sessionId, reason, actor: 'row-menu' }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined
      return { ok: false, message: body?.error ?? String(response.status) }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
    // Event-driven re-pull on EVERY exit path (§6.7.1 推送 + 列表刷新;
    // freeze-toast-1230 判据⑥): a refused (409 已冻) or timed-out write may
    // still land late server-side (假失败家族 = 04:22 超时 → 04:24 晚落), and
    // the list would sit on the stale value until a manual F5 — one refresh
    // either way, so the badge/converge never waits for a page event. A failed
    // pull leaves the host push to land it — fail-open either way.
    try {
      await source?.refresh?.()
    } catch {
      /* fail-open: the push still lands the freeze. */
    }
  }
}

/** The current map (getSnapshot for `useSyncExternalStore`). */
export function frozenSnapshot(): FrozenMap {
  return snapshot
}

/** The current 权限·冻结轴 map (键③ 轴1, the same summary fold as the frozen map). */
export function tiersSnapshot(): TierMap {
  return tierSnapshot
}

/**
 * Subscribe to the frozen map. The fold itself belongs to the source bind —
 * no fetch and no poll starts or stops with the listener count (§6.7.1
 * 轮询退役); the first subscriber simply reads the bound snapshot.
 * @param listener - change callback.
 * @returns the unsubscribe function.
 */
export function subscribeFrozen(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * The row badge's hook: this Session's frozen view, absent while unfrozen.
 * @param sessionId - the row's Session id.
 * @returns the frozen view or undefined.
 */
export function useFrozenSession(sessionId: string): FrozenSessionView | undefined {
  const map = useSyncExternalStore(subscribeFrozen, frozenSnapshot, frozenSnapshot)
  return map.get(sessionId)
}

/**
 * Test-only: unbind the source, drop both maps and the one-shot warning so
 * cases start from the pre-badge world. Never called by production code.
 */
export function resetFrozenStore(): void {
  unsubscribeSource?.()
  unsubscribeSource = undefined
  source = undefined
  missingControlReported = false
  publish(new Map(), new Map())
}

// ——— §5.1 预告（freeze-reclaim-design-1127 分期5）———
//
// A preview announcement is pure client state: the Phase-2 pipeline (and
// fixtures today) call `setPreview` BEFORE any stop/reclaim action — zero
// LLM, zero round-trips, and a route of its own by design (§5.1 零 LLM、
// 零回合: talking to the model to announce a freeze would be 火上浇油).
// The row banner and the composer block both read this map; a release
// mirrors it out the moment the pipeline clears the announcement.

/** sessionId → localized preview reason; absent = no announcement pending. */
export type PreviewMap = ReadonlyMap<string, string>

let preview: PreviewMap = new Map()
const previewListeners = new Set<() => void>()

function publishPreview(next: PreviewMap): void {
  preview = next
  for (const listener of previewListeners) listener()
}

/** The current preview map (getSnapshot for `useSyncExternalStore`). */
export function previewSnapshot(): PreviewMap {
  return preview
}

/**
 * Subscribe to the preview map (no polling — announcements are local state).
 * @param listener - change callback.
 * @returns the unsubscribe function.
 */
export function subscribePreview(listener: () => void): () => void {
  previewListeners.add(listener)
  return () => { previewListeners.delete(listener) }
}

/**
 * Announce an upcoming freeze for one Session (§5.1 预告).
 * @param sessionId - the Session the announcement is about.
 * @param reason - localized banner/placeholder text.
 */
export function setPreview(sessionId: string, reason: string): void {
  if (preview.get(sessionId) === reason) return
  const next = new Map(preview)
  next.set(sessionId, reason)
  publishPreview(next)
}

/**
 * Clear one Session's announcement (frozen through, or the pipeline retracted it).
 * @param sessionId - the Session to release.
 */
export function clearPreview(sessionId: string): void {
  if (!preview.has(sessionId)) return
  const next = new Map(preview)
  next.delete(sessionId)
  publishPreview(next)
}

/**
 * The row banner's hook: this Session's pending preview reason.
 * @param sessionId - the row's Session id.
 * @returns the reason or undefined.
 */
export function usePreview(sessionId: string): string | undefined {
  return useSyncExternalStore(subscribePreview, previewSnapshot, previewSnapshot).get(sessionId)
}

/** Test-only: drop every announcement so cases start from the quiet world. */
export function resetPreviewStore(): void {
  publishPreview(new Map())
}

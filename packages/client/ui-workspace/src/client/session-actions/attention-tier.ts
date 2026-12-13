/**
 * The attention-tier (ABCD) row read face (abcd-attention-landing-1206
 * 分期1 读面; 设计 session-row-redesign-1202 §十一 拍板 #1).
 *
 * One fold over the session list's own `attentionTier` projection — the same
 * channel every other row fact rides (`SessionSummary.projectionValues`,
 * structural read like `fsm-freeze.ts`'s tier fold, zero type coupling to the
 * host plugin that registers the key). Rows wear it as the trailing 分组章,
 * the browser folds it into the five-layer sort's key ① (via `tree.ts`
 * `attentionTierOf`), and the view-options panel counts rows per tier from
 * this map.
 *
 * Fail-open by design: a summary without the key, a shape drift, or a list
 * that never arrives all answer `C` — the birth default and the pre-stamp
 * world's only row. The badge must never block a row or crash a render.
 *
 * The map is READ-ONLY here: writing goes through
 * {@link stampAttentionTier} → `setSessionAttentionTier` → the Host's single
 * writer (裁定① 视图层只读、永不第二本账). Change propagation rides the
 * existing list push (host append → projection fold → summary frame → store
 * rebuild); zero timers, zero read-face fetches.
 * @module ui-workspace/session-actions/attention-tier
 */
import { useSyncExternalStore } from 'react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  setSessionAttentionTier,
  type AttentionTier,
} from '@deepseek-ai/dsh-api-session-controller/client'

/** sessionId → attention tier; every known row carries one (缺省 C). */
export type AttentionTierMap = ReadonlyMap<string, AttentionTier>

/**
 * The list read face this fold rides (`fsm-freeze.ts` FreezeSummarySource
 * 同形): the session list SnapshotStore plus ONE post-stamp refresh — never a
 * timer.
 */
export interface AttentionSummarySource {
  /** The session list store whose rows carry the `attentionTier` projection key. */
  readonly list: {
    getSnapshot(): SessionListState
    subscribe(listener: () => void): () => void
  }
  /** One-shot list re-pull after a stamp that moved a cold Session's checkpoint. */
  refresh?(): Promise<unknown>
}

let snapshot: AttentionTierMap = new Map()
const listeners = new Set<() => void>()
let source: AttentionSummarySource | undefined
let unsubscribeSource: (() => void) | undefined

/**
 * The single default, one place (host `wire.view` resolves the same value):
 * anything that is not a stored `A|B|C|D` — null, key absent, drifted read —
 * reads `C`.
 * @param value - the summary's `attentionTier` projection value.
 * @returns the row's attention tier.
 */
export function attentionTierOfValue(value: unknown): AttentionTier {
  return value === 'A' || value === 'B' || value === 'C' || value === 'D' ? value : 'C'
}

/** True when two maps carry the same tiers (identity-stable snapshots). */
function sameTiers(a: AttentionTierMap, b: AttentionTierMap): boolean {
  if (a.size !== b.size) return false
  for (const [id, tier] of b) if (a.get(id) !== tier) return false
  return true
}

/** Fold one list snapshot into the tier map — one pass over `byId`. */
function foldSummaries(state: SessionListState): AttentionTierMap {
  const map = new Map<string, AttentionTier>()
  for (const [sessionId, summary] of Object.entries(state.byId)) {
    // Structural re-read: the key is registered by the host attention unit;
    // this package declares no type coupling to it.
    const values = summary.projectionValues as Readonly<Record<string, unknown>> | undefined
    map.set(sessionId, attentionTierOfValue(values?.['attentionTier']))
  }
  return map
}

/** Re-fold one list snapshot; publish only when a tier actually moved. */
function foldAndPublish(state: SessionListState): void {
  const next = foldSummaries(state)
  if (sameTiers(snapshot, next)) return
  snapshot = next
  for (const listener of listeners) listener()
}

/**
 * Bind the session list snapshot store as this module's single read source
 * (wired from the plugin's apply, beside `bindFreezeSummary`). The current
 * snapshot folds synchronously; later list changes re-fold through the
 * store's own push.
 * @param next - the list store plus the one-shot post-stamp refresh.
 * @returns the unbind (plugin disposal; a newer bind supersedes it).
 */
export function bindAttentionSummary(next: AttentionSummarySource): () => void {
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

/** Subscribe to tier-map changes (row badges, filter chips, browser sort reads). */
export function subscribeAttention(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The current tier map (identity-stable; the `useSyncExternalStore` snapshot). */
export function attentionSnapshot(): AttentionTierMap {
  return snapshot
}

/**
 * One row's attention tier (缺省 C — fail-open, never undefined).
 * @param sessionId - the row's Session id.
 * @returns the stored tier, or `C` while unknown.
 */
export function attentionTierOf(sessionId: string): AttentionTier {
  return snapshot.get(sessionId) ?? 'C'
}

/**
 * React seat for one row's tier (the trailing 分组章 reads it).
 * @param sessionId - the row's Session id.
 * @returns the tier; `C` before the first fold lands.
 */
export function useAttentionTier(sessionId: string): AttentionTier {
  return useSyncExternalStore(
    subscribeAttention,
    () => attentionTierOf(sessionId),
    () => attentionTierOf(sessionId),
  )
}

/**
 * Stamp one row's tier through the Host's single writer, then re-pull the
 * list when the log actually moved (a cold Session's checkpoint write-back
 * only reaches summaries on the next pull).
 * @param sessionId - the row's Session id.
 * @param tier - the tier the human picked.
 * @returns `true` when the Host accepted the stamp.
 */
export function stampAttentionTier(sessionId: string, tier: AttentionTier): Promise<boolean> {
  const src = source
  const refresh = src === undefined ? undefined : (): unknown => src.refresh?.()
  // Audit face (attention-tier-audit-1210): the row chip names itself on the
  // wire so the Host's access line attributes the stamp to this control.
  return setSessionAttentionTier(sessionId, tier, {
    ...(refresh === undefined ? {} : { refresh }),
    source: 'ui-workspace/row-chip',
  })
}

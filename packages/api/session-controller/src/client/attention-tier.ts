/**
 * The browser write face for the attention-tier (ABCD) stamp
 * (abcd-attention-landing-1206 分期1; 裁定① 「ABCD 存储：会话侧 单源」).
 *
 * The fold (`SessionSummary.projectionValues['attentionTier']`) is READ-ONLY
 * in every consumer — this function is the only browser path that moves a
 * tier, and it moves it through the Host's single writer
 * (`POST ATTENTION_TIER_PATH`, attention-tier.ts). There is no local copy:
 * not in the view store, not in localStorage, never a second ledger.
 *
 * Failure is loud-but-soft (row discipline): a rejected stamp warns once and
 * returns `false`, so a wedged host degrades to "the tier did not move"
 * instead of breaking the click that asked for it. When the Host reports
 * `changed`, the caller's optional `refresh` re-pulls the list so a COLD
 * session's new checkpoint lands in the summary without waiting for the next
 * natural pull (a live session's projection frame already carries it).
 * @module session-controller/client/attention-tier
 */
import type { AttentionTier } from '../types.ts'

/**
 * The stamp route. Twin of `ATTENTION_TIER_PATH` in
 * `@deepseek-ai/dsh-api-session-controller/types` (client bundles import no
 * host runtime — the alert-inbox path twins the same way).
 */
export const ATTENTION_TIER_PATH = '/api/session-controller/attention-tier'

/** Optional one-shot list re-pull after a stamp that actually moved the log. */
export interface AttentionTierWriteOptions {
  /** Re-pull the session list; a rejection is swallowed (the next pull carries it). */
  refresh?(): unknown
  /**
   * Forensic source label for THIS stamp — which control asked for it (the
   * hero pick, the cold-leg pending flush, the row chip). It travels as the
   * `trigger-source` header the Host's access line already records for every
   * exchange, so an unattributed tier write stays loud instead of silent
   * (audit-gap G1, attention-tier-audit-1210: the 2026-12-10 C→A mystery —
   * a stamp landed 3.7s after create with `trigger-source=-` and no way to
   * name the control). Omitted reads as `unknown` on the wire, mirroring the
   * `session/create` origin ledger's fail-open.
   */
  source?: string
}

/**
 * Stamp one Session's attention tier through the Host's single writer.
 *
 * Audit face (attention-tier-audit-1210): besides the JSON body, the request
 * carries `trigger-source`/`intent-timestamp` headers (the Host's generic
 * forensic fields) AND repeats `sessionId`/`tier` as query parameters, because
 * the access line logs the full path but never the body — so every stamp is
 * attributable to its control and its value straight from `dsh-web.log`
 * without a second ledger (裁定① 单源不动: the session log stays the only
 * STORE; this is wire metadata, not state).
 * @param sessionId - the Session to stamp (live or cold — the Host picks the path).
 * @param tier - the target tier; stamping the current tier is an idempotent no-op host-side.
 * @param options - optional list refresh after a moving write, plus the forensic source label.
 * @returns `true` when the Host accepted the stamp (moved or already there).
 */
export async function setSessionAttentionTier(
  sessionId: string,
  tier: AttentionTier,
  options?: AttentionTierWriteOptions,
): Promise<boolean> {
  try {
    const query = `sessionId=${encodeURIComponent(sessionId)}&tier=${tier}`
    const response = await fetch(`${ATTENTION_TIER_PATH}?${query}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'trigger-source': options?.source ?? 'unknown',
        'intent-timestamp': new Date().toISOString(),
      },
      body: JSON.stringify({ sessionId, tier }),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const result: unknown = await response.json()
    const changed = typeof result === 'object' && result !== null
      && Reflect.get(result, 'changed') === true
    if (changed) {
      try {
        await options?.refresh?.()
      } catch { /* the next natural pull carries it; a stamp must not fail loud twice */ }
    }
    return true
  } catch (error) {
    console.warn(`attention-tier stamp failed for ${sessionId} → ${tier}:`, error)
    return false
  }
}

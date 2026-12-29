/**
 * The read memo behind the narrow route's `extensions` column
 * (handoff-archive-unify-1223 G1; sidecar transition ext-migration-audit-1226 B).
 *
 * The extension area's durable carrier is now the per-session sidecar state
 * file (`state.json`, written whole-file by the write face); the
 * `session/extensions` event remains the carrier for sessions written before
 * that migration, so reads are dual-path: sidecar first, event fold as the
 * fallback. Reading the event carrier is a fold over one session's log — too
 * expensive to repeat per row of every list request — so the established
 * result lives in this process-wide memo:
 *
 * - the write face seeds it the moment it writes (`rememberSidecarExtensions`
 *   for the sidecar carrier, `rememberExtensions` for a legacy event fold),
 *   which makes the stop-turn path O(1) with no log read at all;
 * - a cold read (restart, or a session this process never wrote) establishes
 *   the row on demand — sidecar read first, then one fold — and stores the
 *   outcome, including a scanned **absence**, so a session with no extension
 *   state is never rescanned;
 * - every read goes through {@link readExtensions}: a memo miss answers from
 *   the header's create-time values only, exactly the pre-G1 behaviour, so a
 *   failed or unfunded establish degrades toward "state missing, caller
 *   recomputes" rather than toward a wrong answer (fail-closed direction of
 *   the design).
 *
 * @module @deepseek-ai/dsh-session-query/extensions
 */

import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { validateSessionExtensions } from '@deepseek-ai/dsh-session'

/**
 * Logs one cold request may open before it stops folding and answers the rest
 * of its rows from header values (they are folded by a later request, because
 * an unmemored id stays a candidate). Bounds a restart's first full-list read
 * to a slice instead of a whole-corpus log scan.
 */
export const SESSION_QUERY_EXTENSIONS_FOLD_BUDGET = 16

/**
 * How long a list/meta request waits for its background fold before answering
 * from the memo/header view it already has (session-query-hang-1228). A fast
 * fold — the in-process warm corpus the G1 carrier-equivalence spec folds —
 * lands inside this window, so those rows still render synchronously; a
 * storm's cold fold (5–30s+, session-query-fold-timeout-1224) loses the race,
 * the response goes out stale-but-true, and the run keeps folding for every
 * later request. Bounds the poll's added latency to this budget instead of
 * the fold's full duration — that full duration was the 90s+ hang.
 */
export const SESSION_QUERY_FOLD_WAIT_BUDGET_MS = 500

/** One folded snapshot paired with the seq of the event it came from. */
export interface ExtensionsFold {
  readonly seq: number
  readonly extensions: Readonly<Record<string, string>>
}

/**
 * One memo row. `folded` names the seq of the extension event the snapshot
 * came from, so a stale fold racing a newer write cannot overwrite it;
 * `absent` records a completed scan that found no such event; `sidecar` is
 * the state-file carrier's row (ext-migration-audit-1226 B), which outranks
 * both: once a session's state lives in `state.json`, the write face never
 * appends the event again, so any event-derived row is older by construction
 * and a fold must not displace it.
 */
type ExtensionsMemoEntry =
  | { readonly kind: 'folded'; readonly seq: number; readonly extensions: Readonly<Record<string, string>> }
  | { readonly kind: 'sidecar'; readonly extensions: Readonly<Record<string, string>> }
  | { readonly kind: 'absent' }

/** Session id → folded extension snapshot. Module-wide because the route, the
 * write face and the fold share one view of one process. */
const memo = new Map<SessionId, ExtensionsMemoEntry>()

/**
 * Record one session's folded snapshot — the write face's O(1) seeding path.
 * An older observation never displaces a newer one: the seq guard keeps a fold
 * that loaded the log before an in-flight append from rolling the row back.
 * @param sessionId - the session the snapshot belongs to.
 * @param extensions - the complete merged snapshot, already shape-validated.
 * @param seq - seq of the `session/extensions` event it came from.
 */
export function rememberExtensions(
  sessionId: SessionId,
  extensions: Readonly<Record<string, string>>,
  seq: number,
): void {
  const existing = memo.get(sessionId)
  // A sidecar row is the newer carrier: an event fold can never displace it
  // (ext-migration-audit-1226 B — the write face stopped appending events).
  if (existing !== undefined && existing.kind === 'sidecar') return
  if (existing !== undefined && existing.kind === 'folded' && existing.seq > seq) return
  memo.set(sessionId, { kind: 'folded', seq, extensions: { ...extensions } })
}

/**
 * Record the sidecar carrier's snapshot — the write face's O(1) seeding path
 * after ext-migration-audit-1226 B. Always wins: a sidecar write is the newest
 * durable state of the area, so it displaces folded and absent rows alike.
 * @param sessionId - the session the snapshot belongs to.
 * @param extensions - the complete merged snapshot, already shape-validated.
 */
export function rememberSidecarExtensions(
  sessionId: SessionId,
  extensions: Readonly<Record<string, string>>,
): void {
  memo.set(sessionId, { kind: 'sidecar', extensions: { ...extensions } })
}

/**
 * Record that a completed scan found no `session/extensions` event for the id,
 * so the route stops paying for that log. Never downgrades a folded row.
 * @param sessionId - the session that was scanned.
 */
export function markExtensionsAbsent(sessionId: SessionId): void {
  if (memo.has(sessionId)) return
  memo.set(sessionId, { kind: 'absent' })
}

/**
 * Whether the memo already answers for the id — the fold's skip test and the
 * write face's "is my current view complete?" probe.
 * @param sessionId - the session to probe.
 * @returns true when a fold or a write already established the row.
 */
export function hasExtensionsMemo(sessionId: SessionId): boolean {
  return memo.has(sessionId)
}

/** Drop every memo row; test isolation only (the rows are process state). */
export function resetExtensionsMemo(): void {
  memo.clear()
}

/**
 * Fold one log's `session/extensions` events into the current snapshot.
 *
 * The newest event carries the complete merged snapshot, so the scan stops at
 * the first hit walking backwards — never a replay of the whole log.
 * @param events - the session's events in ascending seq order.
 * @returns the snapshot with the seq it came from, or `undefined` when the log
 * holds no extension event.
 * @throws when the newest event's payload breaks the shape contract: a corrupt
 * snapshot must not silently widen into "no state" (fail closed to the caller,
 * which then answers from the header alone).
 */
export function foldExtensionsFromEvents(events: readonly SessionEvent[]): ExtensionsFold | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined || event.type !== 'session/extensions') continue
    validateSessionExtensions(event.data.extensions)
    return { seq: event.seq, extensions: { ...event.data.extensions } }
  }
  return undefined
}

/**
 * The extension area of one header as the route reads it: the memo's folded
 * snapshot when this process has one, otherwise the header's create-time
 * values (the pre-G1 read, so an un-folded row is stale-but-true rather than
 * invented). A folded snapshot already contains those values, so the union is
 * a no-op on the main path and only protects a writer that folded from a
 * header carrying keys the snapshot predates.
 * @param header - the stored or live header the row was built from.
 * @returns the extension key-values; `{}` when none exist.
 */
export function readExtensions(header: SessionHeader): Readonly<Record<string, string>> {
  const entry = memo.get(header.id)
  if (entry === undefined || entry.kind === 'absent') return header.extensions ?? {}
  return { ...header.extensions, ...entry.extensions }
}

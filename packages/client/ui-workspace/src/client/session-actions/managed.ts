/**
 * The archive managed-mode contract (archive-managed-rowbtn-1129): the
 * same-origin `POST /api/dsh-session-archive/managed` read/write the
 * dsh-session-archive plugin host half serves, offered on the Session row
 * beside the archive button (seal.ts is its same-directory precedent for
 * calling the plugin's REST straight from this package).
 *
 * The semantics mirror the plugin's own contract (dsh-web
 * `packages/dsh-session-archive`: its route, `host/managed-store.ts`, and the
 * settings card's `api.ts` wrapper — the single source this copy stays
 * aligned with): the effective mode is the human override when set and the
 * session-type default otherwise, `source` says which of the two is in
 * force, and a write sets either override or `'default'` to clear it.
 *
 * Reads are fail-closed by contract: an unreachable service, a non-2xx
 * answer, or a malformed row all resolve to `null`, which the caller
 * renders as the unreadable face — never as a guessed default. The calls
 * never reject, and the 5 s ceiling keeps a stalled service from holding a
 * hover-row click hostage.
 *
 * archive-managed-rowbtn-iconmenu-1130 (the l1-read-resilience ruling) adds
 * the memory beside that contract: every settled answer is remembered per
 * Session (`lastKnown`), so a later failure leaves the caller holding what
 * it already showed — 未知不吞已知, the HealthShield doctrine — while `null`
 * keeps meaning "the service failed". The combination is what the caller
 * renders on: a failure over a remembered answer paints the known value
 * (and the backoff table below keeps asking until the service answers
 * again), and only a failure with nothing ever remembered earns the
 * unreadable face. The 5 s per-attempt ceiling is untouched.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** The two effective modes a Session's archive policy can be in. */
export type ManagedMode = 'managed' | 'non-managed'

/**
 * What a write may set: an effective mode, or `'default'` to remove the
 * override so the session-type default applies again (the route accepts all
 * three; archive-managed-rowbtn-1129's menu wires the third leg).
 */
export type ManagedWriteMode = ManagedMode | 'default'

/** Where the effective mode came from: an override, or the session-type default. */
export type ManagedSource = 'default' | 'override'

/** Session types the route reports behind a default (`ManagedStateRow.sessionType`). */
export type ManagedSessionType = 'human' | 'bot-boss' | 'bot-worker'

/** One Session's managed档 as the plugin reports it (contract `ManagedStateRow`). */
export interface ManagedState {
  /** Effective mode: the override when set, else the session-type default. */
  mode: ManagedMode
  /** Which of the two is in force — the `（默认）` suffix reads from it. */
  source: ManagedSource
  /**
   * Session type behind the default; absent only when a row carried no
   * recognized one. Display-only: the mode and source above stay the
   * answer, this names what a restore would return to. `| undefined` under
   * `exactOptionalPropertyTypes`: the parser may hand the key over empty.
   */
  sessionType?: ManagedSessionType | undefined
}

/**
 * The session-type default behind one row — what the menu's reset leg would
 * return to. While the default is in force the server already answered it
 * (`source: 'default'` ⇒ `mode` IS the default); under an override it is the
 * type→default rule the host resolves with (dsh-web `managed-store.ts`
 * `defaultManagedMode`: human/unrecorded → non-managed, bot-* → managed),
 * restated here for display only — never a fact about the effective mode
 * above. Absent when an override is set and the row carried no recognized
 * session type: the caller then shows no default line rather than a guess.
 * @param state - one parsed row.
 * @returns the default mode, or nothing when it cannot be known.
 */
export function typeDefaultMode(state: ManagedState): ManagedMode | undefined {
  if (state.source === 'default') return state.mode
  if (state.sessionType === undefined) return undefined
  return state.sessionType === 'human' ? 'non-managed' : 'managed'
}

/** Same-origin managed档 route the plugin host half serves (POST-only; a GET answers 405). */
const MANAGED_ROUTE = '/api/dsh-session-archive/managed'

/** Request ceiling: a stalled mode store must not hold the row click hostage. */
const MANAGED_TIMEOUT_MS = 5_000

/**
 * The backoff after the 1st…nth definite read failure (l1): 2 s, 4 s, 8 s,
 * 15 s, then 30 s for as long as the row lives — a service that comes back
 * heals the face without an F5, while a dead one costs at most one 5 s
 * attempt per row per step instead of a hammering loop.
 */
const MANAGED_RETRY_BACKOFF_MS: readonly number[] = [2_000, 4_000, 8_000, 15_000, 30_000]

/**
 * A menu-open revalidation only fires when the face is at least this old
 * (l1): opening a freshly answered row still reads nothing — the shipped
 * contract — while a decision made minutes later asks the service again,
 * because the档 may have moved in the settings card since.
 */
export const MANAGED_REFRESH_MIN_AGE_MS = 30_000

/**
 * @param attempt - how many attempts have already failed (1-based).
 * @returns the delay before the next one (the last entry repeats).
 */
export function managedRetryDelay(attempt: number): number {
  const index = Math.min(Math.max(attempt, 1), MANAGED_RETRY_BACKOFF_MS.length) - 1
  // The index is clamped into range, so the table always answers; the `??`
  // chain is the type system's bookkeeping for indexed access, not a value
  // change — the table's own first entry (and then the 5 s ceiling) is what
  // a future table edit would fall back to.
  return MANAGED_RETRY_BACKOFF_MS[index] ?? MANAGED_RETRY_BACKOFF_MS[0] ?? MANAGED_TIMEOUT_MS
}

/**
 * The last settled answer per Session — the row's memory that keeps a
 * service outage from erasing what it already showed (未知不吞已知). Written
 * on every settled read or write answer; a `null` failure is never cached
 * (a failure is not a value).
 */
const lastKnown = new Map<SessionId, ManagedState>()

/**
 * The remembered answer for one Session, synchronously — the caller seeds
 * its face from it before any request flies, so a remount paints the known
 * value instead of a loading arc, and consults it when a read fails.
 * @param sessionId - the Session to look up.
 * @returns its last settled state, or `null` when this client never got one.
 */
export function peekManagedState(sessionId: SessionId): ManagedState | null {
  return lastKnown.get(sessionId) ?? null
}

/**
 * Drop remembered answers: one Session's, or every one of them. Cache
 * hygiene (an archived Session's row unmounts; its memory need not outlive
 * it) and the test seam that keeps one case's answer out of the next.
 * @param sessionId - the Session to forget, or nothing for all of them.
 */
export function clearManagedCache(sessionId?: SessionId): void {
  if (sessionId === undefined) lastKnown.clear()
  else lastKnown.delete(sessionId)
}

/** The known mode vocabulary, for response parsing. */
const MODES: ReadonlySet<string> = new Set(['managed', 'non-managed'])

/** The known source vocabulary, for response parsing. */
const SOURCES: ReadonlySet<string> = new Set(['default', 'override'])

/** The known session-type vocabulary, for response parsing (display-only). */
const SESSION_TYPES: ReadonlySet<string> = new Set(['human', 'bot-boss', 'bot-worker'])

/**
 * Parse one `results` row; a malformed row is dropped (the caller then reads
 * the answer as absent, which is the fail-closed face).
 * @param row - one element of `results`.
 * @returns the parsed state, or nothing.
 */
function parseManagedRow(row: unknown): ManagedState | undefined {
  if (typeof row !== 'object' || row === null) return undefined
  const candidate = row as { mode?: unknown; source?: unknown; sessionType?: unknown }
  if (typeof candidate.mode !== 'string' || !MODES.has(candidate.mode)) return undefined
  if (typeof candidate.source !== 'string' || !SOURCES.has(candidate.source)) return undefined
  // sessionType is display-only: a row without a recognized one still answers
  // mode/source (the menu footer degrades to a generic line, never to a guess).
  const sessionType = typeof candidate.sessionType === 'string'
    && SESSION_TYPES.has(candidate.sessionType)
    ? candidate.sessionType as ManagedSessionType
    : undefined
  return { mode: candidate.mode as ManagedMode, source: candidate.source as ManagedSource, sessionType }
}

/**
 * One POST against the managed档 route: `{ ids }` reads, `{ ids, mode }`
 * writes the override.
 * @param sessionId - the Session the read/write addresses.
 * @param mode - the override to set; absent makes this a read.
 * @returns the answered state, or `null` when the service failed — the
 *   fail-closed signal the caller renders the unreadable face on. Never rejects.
 */
async function postManaged(sessionId: SessionId, mode?: ManagedWriteMode): Promise<ManagedState | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, MANAGED_TIMEOUT_MS)
  try {
    const response = await fetch(MANAGED_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(mode === undefined ? { ids: [sessionId] } : { ids: [sessionId], mode }),
      signal: controller.signal,
    })
    if (!response.ok) {
      console.warn(`managed档 read rejected: HTTP ${String(response.status)}`)
      return null
    }
    const payload: unknown = await response.json()
    if (typeof payload !== 'object' || payload === null
      || !Array.isArray((payload as { results?: unknown }).results)) {
      console.warn('managed档 read answered without a results array')
      return null
    }
    let lone: ManagedState | undefined
    for (const row of (payload as { results: unknown[] }).results) {
      const parsed = parseManagedRow(row)
      if (parsed === undefined) continue
      const id = (row as { id?: unknown }).id
      // The route echoes the addressed ids: a row for another Session is not
      // ours to show, while an id-less single row still answers our question.
      if (id === sessionId) return parsed
      if (typeof id !== 'string') lone = parsed
    }
    // No row addressed this Session: absent is unreadable, never a guess.
    return lone ?? null
  } catch (reason) {
    console.warn('managed档 read rejected:', reason)
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Read one Session's effective managed档 (contract read leg). A settled
 * answer joins the memory (`lastKnown`); a `null` failure does not — the
 * caller must still see it to keep its backoff retries running, and falls
 * back to {@link peekManagedState} for what to paint.
 * @param sessionId - the Session to classify.
 * @returns its state, or `null` when the service failed (fail-closed). Never rejects.
 */
export function requestManagedState(sessionId: SessionId): Promise<ManagedState | null> {
  return postManaged(sessionId).then((answer) => {
    if (answer !== null) lastKnown.set(sessionId, answer)
    return answer
  })
}

/**
 * Write one Session's managed档 override (contract write leg): `'managed'`
 * and `'non-managed'` set it, `'default'` removes the override so the
 * session-type default applies again; the server persists it and answers
 * the new effective row — which joins the memory the same way a read's
 * answer does (l1), so the next failure paints the档 the write settled.
 * @param sessionId - the Session to rewrite.
 * @param mode - the override to set, or `'default'` to clear it.
 * @returns the updated state, or `null` when the service failed (fail-closed). Never rejects.
 */
export function setManagedState(sessionId: SessionId, mode: ManagedWriteMode): Promise<ManagedState | null> {
  return postManaged(sessionId, mode).then((answer) => {
    if (answer !== null) lastKnown.set(sessionId, answer)
    return answer
  })
}

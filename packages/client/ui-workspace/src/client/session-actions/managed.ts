/**
 * The archive managed-mode contract (archive-managed-rowbtn-1129): the
 * same-origin `POST /api/dsh-session-archive/managed` read/write the
 * dsh-session-archive plugin host half serves, offered on the Session row
 * beside the archive button (seal.ts is its same-directory precedent for
 * calling the plugin's REST straight from this package).
 *
 * The semantics mirror the settings card's toggle (dsh-web
 * `packages/dsh-session-archive/src/client/SessionArchiveCard.tsx` + its
 * `api.ts` wrapper — the single source this copy stays word-for-word
 * aligned with): the effective mode is the human override when set and the
 * session-type default otherwise, `source` says which of the two is in
 * force, and a click flips the override both ways (`'default'` clears it).
 *
 * Reads are fail-closed by contract: an unreachable service, a non-2xx
 * answer, or a malformed row all resolve to `null`, which the caller
 * renders as the unreadable face — never as a guessed default. The calls
 * never reject, and the 5 s ceiling keeps a stalled service from holding a
 * hover-row click hostage.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** The two effective modes a Session's archive policy can be in. */
export type ManagedMode = 'managed' | 'non-managed'

/** Where the effective mode came from: an override, or the session-type default. */
export type ManagedSource = 'default' | 'override'

/** One Session's managed档 as the plugin reports it (contract `ManagedStateRow`). */
export interface ManagedState {
  /** Effective mode: the override when set, else the session-type default. */
  mode: ManagedMode
  /** Which of the two is in force — the `（默认）` suffix reads from it. */
  source: ManagedSource
}

/** Same-origin managed档 route the plugin host half serves (POST-only; a GET answers 405). */
const MANAGED_ROUTE = '/api/dsh-session-archive/managed'

/** Request ceiling: a stalled mode store must not hold the row click hostage. */
const MANAGED_TIMEOUT_MS = 5_000

/** The known mode vocabulary, for response parsing. */
const MODES: ReadonlySet<string> = new Set(['managed', 'non-managed'])

/** The known source vocabulary, for response parsing. */
const SOURCES: ReadonlySet<string> = new Set(['default', 'override'])

/**
 * Parse one `results` row; a malformed row is dropped (the caller then reads
 * the answer as absent, which is the fail-closed face).
 * @param row - one element of `results`.
 * @returns the parsed state, or nothing.
 */
function parseManagedRow(row: unknown): ManagedState | undefined {
  if (typeof row !== 'object' || row === null) return undefined
  const candidate = row as { mode?: unknown; source?: unknown }
  if (typeof candidate.mode !== 'string' || !MODES.has(candidate.mode)) return undefined
  if (typeof candidate.source !== 'string' || !SOURCES.has(candidate.source)) return undefined
  return { mode: candidate.mode as ManagedMode, source: candidate.source as ManagedSource }
}

/**
 * One POST against the managed档 route: `{ ids }` reads, `{ ids, mode }`
 * writes the override.
 * @param sessionId - the Session the read/write addresses.
 * @param mode - the override to set; absent makes this a read.
 * @returns the answered state, or `null` when the service failed — the
 *   fail-closed signal the caller renders the unreadable face on. Never rejects.
 */
async function postManaged(sessionId: SessionId, mode?: ManagedMode): Promise<ManagedState | null> {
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
 * Read one Session's effective managed档 (contract read leg).
 * @param sessionId - the Session to classify.
 * @returns its state, or `null` when the service failed (fail-closed). Never rejects.
 */
export function requestManagedState(sessionId: SessionId): Promise<ManagedState | null> {
  return postManaged(sessionId)
}

/**
 * Write one Session's managed档 override (contract write leg): `'managed'`
 * and `'non-managed'` set it, so a click flips the current mode the other
 * way; the server persists it and answers the new effective row.
 * @param sessionId - the Session to rewrite.
 * @param mode - the override to set.
 * @returns the updated state, or `null` when the service failed (fail-closed). Never rejects.
 */
export function setManagedState(sessionId: SessionId, mode: ManagedMode): Promise<ManagedState | null> {
  return postManaged(sessionId, mode)
}

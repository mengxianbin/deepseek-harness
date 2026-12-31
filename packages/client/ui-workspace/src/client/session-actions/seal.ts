/**
 * The archive seal gate (FORK archive-seal-gate-ui-1028): the same-origin
 * seal check every archive entry fronts the Host call with (contract C1,
 * served by the dsh-session-archive plugin host half), and the ledger
 * write-back a confirmed seal archive raises afterwards (contract C4).
 *
 * The gate is fail-open by field decision (2026-10-28, recorded in the
 * dispatch report): the seal service being unreachable, absent (plugin not
 * installed yet), or malformed must not block a human archive — the undo
 * notice and the plugin's observed back-fill remain the existing safety nets.
 * Every such failure still logs `console.warn` so a silent degradation is
 * never invisible.
 *
 * The one non-fail-open answer is the request ceiling (archive-timeout-confirm-1224,
 * ruling 2026-12-24): when the 15s abort fires the check answers per-id with
 * `UNKNOWN / gate-timeout` rows instead of `null`, so the archive flow raises
 * the confirmation (timeout line + forced-reason audit) rather than archiving
 * quietly — the 12-24 08:17:16 measured blind spot. `null` still means
 * "unreachable / malformed" and stays fail-open.
 *
 * The write-back is the mirror image: it runs only from an archive-success
 * callback (never before, so a failed archive leaves no ghost ledger entry),
 * and its own failure is a console diagnostic — the archive already stands.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Contract C1 verdict vocabulary: the six seal groups. */
export type SessionSealVerdict = 'DONE' | 'N_A' | 'UNSEALED' | 'NEUTRAL' | 'LEGACY' | 'UNKNOWN'

/** Contract C1 `UNSEALED` detail vocabulary; `sentinel-stale` carries `followUpCount`.
 * `gate-timeout` (archive-timeout-confirm-1224, ruling 2026-12-24) is a
 * CLIENT-SYNTHETIC value the request ceiling raises — it is deliberately not
 * in the server vocabulary: `parseSealRow` keeps rejecting it on the wire, so
 * only this module can construct it.
 * `4t-red-<dim>` / `4t-unreadable-<dim>` (archive-dialog-detail-1230) are the
 * four-tuple fold's details — until this ticket the whitelist dropped them on
 * the wire, so the dialog lost the condition name and the ledger token fell
 * back to the bare verdict (the 27-sample attribution break). */
export type SessionSealDetail =
  | 'sentinel-pending'
  | 'save-tail-no-sentinel'
  | 'save-trace-no-sentinel'
  | 'sentinel-stale'
  | 'no-endorsement'
  | 'gate-timeout'
  | `4t-red-${FourTupleDim}`
  | `4t-unreadable-${FourTupleDim}`

/** The four-tuple dimension tokens the host folds into `4t-*` details (archive-dialog-detail-1230). */
export type FourTupleDim = 'contract' | 'e8' | 'pushed' | 'debt'

/** One four-tuple dimension's state as contract C1 reports it (host `DimState`). */
export type SealDimState = 'pass' | 'fail' | 'unreadable'

/**
 * One dimension's reading (archive-dialog-detail-1230): the fold state plus
 * the structured source anchor and machine note it came from. All three fields
 * are server wording — the dialog renders them verbatim and owns no copy of
 * them (verify-client-ui-i18n), exactly like the criteria table.
 */
export interface SealDimReading {
  /** Whether this dimension blocks the archive. */
  state: SealDimState
  /** Endpoint / script anchor this reading came from. */
  source: string
  /** Machine note (`alive-binding`, `task-not-done`, …). */
  note: string
}

/**
 * The four dimensions in fold order contract → e8 → pushed → debt
 * (archive-dialog-detail-1230): what the dialog's four-dim list renders and
 * what the C4 write-back stores for the audit.
 */
export interface SealReadings {
  contract: SealDimReading
  e8: SealDimReading
  pushed: SealDimReading
  debt: SealDimReading
}

/**
 * Criterion id vocabulary: an opaque server token, parsed as a non-blank
 * string. The transcript-layer five-dim ids (`readable|sentinel|endorsement|
 * stale|era`) were retired by the 2026-12-05 ruling — the new dimension ids
 * arrive with the new gate contract, and the panel never branches on them
 * (only `state` drives a row).
 */
export type SealCriterionId = string

/**
 * Contract C1 per-dimension outcome vocabulary: the seal tool's three states
 * plus the handoff reader's fail-closed `unreadable` — a value-domain
 * increment, field name unchanged (handoff-standard-twolevel-1205 §五).
 */
export type SealCriterionState = 'pass' | 'fail' | 'na' | 'unreadable'

/**
 * Which layer a reading came from: the session-anchored constant item or one
 * line's six questions (handoff-standard-twolevel-1205 §五).
 */
export type SealCriterionLayer = 'session' | 'line'

/**
 * One seal-check dimension as contract C1 reports it (archive-seal-criteria-1205):
 * the rule tool's expected-vs-actual reading. Every field is server wording —
 * the client renders it verbatim and owns no copy of it (verify-client-ui-i18n).
 */
export interface SealCriterion {
  /** Stable dimension id, also the row's identity in the panel. */
  id: SealCriterionId
  /** Dimension name as the rule tool words it. */
  name: string
  /** What the rule requires, in the rule tool's words. */
  expected: string
  /** What the transcript actually shows, in the rule tool's words. */
  actual: string
  /** Whether this dimension passed. */
  state: SealCriterionState
  /**
   * Which layer the reading came from — the session-anchored constant item or
   * one line's six questions (handoff-standard-twolevel-1205 §五). Optional:
   * the seal tool's own table carries none, and the panel renders the five
   * fields above regardless.
   */
  layer?: SealCriterionLayer
  /** The line a line-level reading refers to; absent on session-level items. */
  lineRef?: string
  /**
   * Which question of the two-level total program this reading answers —
   * `s1`–`s4` (session constants) or `q1`–`q6` (the six per-line questions),
   * archive-handoff-gate-brief-1205 §⑦. Typed as an opaque token on purpose:
   * the reader also reports rows outside the brief's list (its line-count
   * information row) and rejecting those would drop a valid whole table, which
   * is worse than rendering one more row. Ordering, not validity, is what the
   * panel uses it for; a present-but-blank one fails the table.
   */
  question?: string
  /**
   * The data sources this question read (e.g. `bindings`, `fsm`, `save-status`,
   * `debt-scan`, `handoff-check`, `grep-presence`) — archive-handoff-gate-brief-
   * 1205 §⑦: the former four-member tuple is demoted to a source, not a
   * dimension. Optional; an empty array is legitimate and the panel shows it as
   * such, because a question with no listed source is exactly the "under-counted"
   * case the operator is asked to spot.
   */
  sources?: readonly string[]
}

/** One Session's seal verdict as C1 reports it. */
export interface SessionSealInfo {
  /** The six-value group. */
  verdict: SessionSealVerdict
  /** The UNSEALED breakdown, when the server named one. */
  detail?: SessionSealDetail
  /** Messages after the DONE sentinel (stale only). */
  followUpCount?: number
  /**
   * The rule tool's per-dimension table, present whenever the server shipped
   * one (green and UNKNOWN rows included). Absent — after a fail-open parse of
   * a malformed table — falls the dialog back to the single status line.
   */
  criteria?: readonly SealCriterion[]
  /**
   * The host's four-tuple readings for this row (archive-dialog-detail-1230):
   * the dialog's four-dim list renders them, and the C4 write-back stores them
   * into the ledger so the audit carries what the dialog showed. Absent — a
   * synthetic row (gate-timeout) or a malformed table — the dialog falls back
   * to the status line (fail-open, same rule as `criteria`).
   */
  readings?: SealReadings
}

/** Contract C4 `POST /archive-override` body. */
export interface ArchiveOverrideRequest {
  /** Session ids the write-back addresses (one id per archive action). */
  ids: readonly SessionId[]
  /** `force` = confirmed red archive; `note` = stale line continued. */
  mode: 'force' | 'note'
  /** Force reason; absent stays absent — the server normalizes empty to `override:no-reason`. */
  reason?: string
  /** Ledger seal token (contract C3 stores it as a string). */
  seal?: string
  /**
   * The gate's folded detail, verbatim (archive-dialog-detail-1230): the
   * server stores it beside the seal token so the audit names the condition
   * even when the token is read as prose. Absent when the row carried none.
   */
  detail?: SessionSealDetail
  /**
   * The four-tuple readings the dialog showed (archive-dialog-detail-1230),
   * stored verbatim so the ledger carries what the operator confirmed.
   * Absent when the row carried none (e.g. a synthetic timeout row).
   */
  readings?: SealReadings
}

/** Same-origin seal check the plugin host half serves (contract C1). */
const SEAL_CHECK_ROUTE = '/api/dsh-session-archive/seal-check'

/** Same-origin ledger write-back the plugin host half serves (contract C4). */
const ARCHIVE_OVERRIDE_ROUTE = '/api/dsh-session-archive/archive-override'

/**
 * Request ceiling: a stalled seal service must not hold the archive click hostage.
 *
 * 15s 兜底上限（archive-stall-fix-1209 第③项）：服务端 `seal-check` 实测 11.35–12.57s
 * （2026-12-09 实读，热 11.35 / 冷 12.57，无跨请求缓存），旧 5s 预算永远等不到判决、
 * 每次点击都白等 5 秒后 fail-open。15s ≥ 实测 p95 12.57s 并留余量；待服务端降本
 * （总单①）把常态压进预算后再回落。taskRef: content/tech/ai/dsh/tasks.md#archive-stall-fix-1209
 */
const SEAL_GATE_TIMEOUT_MS = 15_000

/** The known verdict vocabulary, for response parsing. */
const VERDICTS: ReadonlySet<SessionSealVerdict> = new Set<SessionSealVerdict>([
  'DONE', 'N_A', 'UNSEALED', 'NEUTRAL', 'LEGACY', 'UNKNOWN',
])

/** The known detail vocabulary, for response parsing. */
const DETAILS: ReadonlySet<SessionSealDetail> = new Set<SessionSealDetail>([
  'sentinel-pending', 'save-tail-no-sentinel', 'save-trace-no-sentinel', 'sentinel-stale',
  'no-endorsement',
])

/** The known criterion states, for response parsing. */
const CRITERION_STATES: ReadonlySet<SealCriterionState> = new Set<SealCriterionState>([
  'pass', 'fail', 'na', 'unreadable',
])

/** The known criterion layers, for response parsing (absent is fine). */
const CRITERION_LAYERS: ReadonlySet<SealCriterionLayer> = new Set<SealCriterionLayer>(['session', 'line'])

/** The four-tuple dimensions, in the host's fold order, for response parsing. */
const FOUR_DIMS: readonly FourTupleDim[] = ['contract', 'e8', 'pushed', 'debt']

/** The known four-tuple dimension states, for response parsing. */
const DIM_STATES: ReadonlySet<SealDimState> = new Set<SealDimState>(['pass', 'fail', 'unreadable'])

/**
 * The host's four-tuple detail spelling (archive-dialog-detail-1230), checked
 * by pattern so a dirty value stays out: only the fold's own `4t-red-<dim>` /
 * `4t-unreadable-<dim>` over a known dimension pass. The five legacy details
 * and the client-synthetic `gate-timeout` stay in {@link DETAILS}.
 */
const FOUR_TUPLE_DETAIL_RE = /^4t-(?:red|unreadable)-(?:contract|e8|pushed|debt)$/

/**
 * Whether a server `detail` belongs to this module's vocabulary: the legacy
 * set or the four-tuple fold's spelling (whitelist-by-pattern — the whole
 * point of the whitelist is that unknown strings never reach the dialog or the
 * ledger token).
 * @param value - the raw `detail` field.
 * @returns true for a known detail.
 */
function isKnownDetail(value: string): boolean {
  return DETAILS.has(value as SessionSealDetail) || FOUR_TUPLE_DETAIL_RE.test(value)
}

/**
 * Parse one row's four-tuple `readings` (archive-dialog-detail-1230): the four
 * dims in fold order, each a `{state, source, note}` server-worded reading.
 * Dropped as a whole when anything is off (missing dim, unknown state, non-
 * string field) — the row keeps its verdict and detail, and the dialog falls
 * back to the status line. This never drops the row (same rule as the criteria
 * table: a partially valid reading could hide the dimension that blocks).
 * @param value - the raw `readings` field.
 * @returns the parsed readings, or nothing when they cannot be trusted as a whole.
 */
function parseSealReadings(value: unknown): SealReadings | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const candidate = value as Record<string, unknown>
  const parsed = {} as SealReadings
  for (const dim of FOUR_DIMS) {
    const entry = candidate[dim]
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
    const reading = entry as { state?: unknown; source?: unknown; note?: unknown }
    if (typeof reading.state !== 'string' || !DIM_STATES.has(reading.state as SealDimState)) return undefined
    if (typeof reading.source !== 'string' || typeof reading.note !== 'string') return undefined
    parsed[dim] = { state: reading.state as SealDimState, source: reading.source, note: reading.note }
  }
  return Object.freeze(parsed)
}

/**
 * Parse one row's `criteria` table (archive-seal-criteria-1205), item by item
 * against the contract's field vocabulary. The table is dropped as a whole when
 * any item fails validation (or when it arrives empty or not as an array): a
 * partially valid table could hide the very dimension that blocks the archive,
 * so the honest answer is the no-table one — the row keeps its verdict and the
 * dialog falls back to the single status line. This never drops the row.
 *
 * The handoff reader's incremental fields ride along when they are present
 * and well formed (`layer` ∈ session|line, `lineRef` a non-blank string,
 * `question` a non-blank token, `sources` an array of non-blank strings — an
 * empty `sources` array is well formed and means "no source listed"); a
 * present-but-malformed one fails the table the same way, and unknown fields
 * are ignored (handoff-standard-twolevel-1205 §五: the door passes the readings
 * through, the client owns no copy of them).
 * @param value - the raw `criteria` field.
 * @returns the parsed table, or nothing when it cannot be trusted as a whole.
 */
function parseSealCriteria(value: unknown): readonly SealCriterion[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const parsed: SealCriterion[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const item = entry as {
      id?: unknown
      name?: unknown
      expected?: unknown
      actual?: unknown
      state?: unknown
      layer?: unknown
      lineRef?: unknown
      question?: unknown
      sources?: unknown
    }
    if (typeof item.id !== 'string' || item.id === '') return undefined
    if (typeof item.name !== 'string' || typeof item.expected !== 'string' || typeof item.actual !== 'string') return undefined
    if (typeof item.state !== 'string' || !CRITERION_STATES.has(item.state as SealCriterionState)) return undefined
    const layer = item.layer === undefined || item.layer === null ? undefined : item.layer
    if (layer !== undefined && (typeof layer !== 'string' || !CRITERION_LAYERS.has(layer as SealCriterionLayer))) return undefined
    const lineRef = item.lineRef === undefined || item.lineRef === null ? undefined : item.lineRef
    if (lineRef !== undefined && (typeof lineRef !== 'string' || lineRef === '')) return undefined
    const question = item.question === undefined || item.question === null ? undefined : item.question
    if (question !== undefined && (typeof question !== 'string' || question === '')) return undefined
    const sources = item.sources === undefined || item.sources === null ? undefined : item.sources
    if (sources !== undefined && !Array.isArray(sources)) return undefined
    if (sources !== undefined && sources.some(source => typeof source !== 'string' || source === '')) return undefined
    const criterion: SealCriterion = {
      id: item.id,
      name: item.name,
      expected: item.expected,
      actual: item.actual,
      state: item.state as SealCriterionState,
    }
    if (layer !== undefined) criterion.layer = layer as SealCriterionLayer
    if (lineRef !== undefined) criterion.lineRef = lineRef
    if (question !== undefined) criterion.question = question
    if (sources !== undefined) criterion.sources = Object.freeze([...sources as string[]])
    parsed.push(criterion)
  }
  return Object.freeze(parsed)
}

/**
 * The stale verdict the one-line notice reports, kept as the single shape the
 * continue action and the `note` write-back share.
 */
export const STALE_SEAL: SessionSealInfo = { verdict: 'UNSEALED', detail: 'sentinel-stale' }

/**
 * Green groups archive exactly like before the gate: quiet action, undo notice.
 * @param seal - the verdict the check answered with.
 * @returns whether the verdict needs no interruption.
 */
export function isGreenSeal(seal: SessionSealInfo): boolean {
  return seal.verdict === 'DONE' || seal.verdict === 'N_A' || seal.verdict === 'NEUTRAL' || seal.verdict === 'LEGACY'
}

/**
 * The stale tier (ruling 2026-10-28 `stale-tier`): a save that reached DONE
 * followed by later chatter — a one-line notice, never the full dialog.
 * @param seal - the verdict the check answered with.
 * @returns whether this is the stale demotion.
 */
export function isStaleSeal(seal: SessionSealInfo): boolean {
  return seal.detail === 'sentinel-stale'
}

/**
 * The ledger `seal` string a forced archive carries (C3 stores a string, so
 * the token keeps the condition nameable: detail when the server named one,
 * the verdict group otherwise — e.g. `sentinel-pending` / `UNKNOWN`).
 * @param seal - the verdict behind the confirmation.
 * @returns the ledger token.
 */
export function sealLedgerToken(seal: SessionSealInfo): string {
  return seal.detail ?? seal.verdict
}

/**
 * Build the C4 write-back for one archived Session: `note` pins
 * `seal: "stale"`; `force` carries the verdict token and the operator's
 * reason only when one was typed (empty normalizes server-side to
 * `override:no-reason`, ruling 2026-10-28 `reason-marker`).
 * @param sessionId - the archived Session.
 * @param seal - the verdict the confirmation was about.
 * @param reason - the typed force reason, if any.
 * @returns the request body.
 */
export function archiveOverrideRequest(
  sessionId: SessionId,
  seal: SessionSealInfo,
  reason?: string,
): ArchiveOverrideRequest {
  if (isStaleSeal(seal)) return { ids: [sessionId], mode: 'note', seal: 'stale' }
  const trimmed = reason === undefined ? '' : reason.trim()
  return {
    ids: [sessionId],
    mode: 'force',
    seal: sealLedgerToken(seal),
    // archive-dialog-detail-1230: carry the gate's own detail + readings so
    // the ledger stores the condition name and the four-dim readings instead
    // of only the bare verdict group.
    ...(seal.detail !== undefined ? { detail: seal.detail } : {}),
    ...(seal.readings !== undefined ? { readings: seal.readings } : {}),
    ...(trimmed === '' ? {} : { reason: trimmed }),
  }
}

/**
 * Parse one C1 result row; a malformed row is dropped (its Session then reads
 * as absent, which the caller treats as fail-open).
 * @param row - one element of `results`.
 * @returns the parsed id and verdict, or nothing.
 */
function parseSealRow(row: unknown): { id: SessionId; seal: SessionSealInfo } | undefined {
  if (typeof row !== 'object' || row === null) return undefined
  const candidate = row as {
    id?: unknown
    verdict?: unknown
    detail?: unknown
    followUpCount?: unknown
    criteria?: unknown
    readings?: unknown
  }
  if (typeof candidate.id !== 'string' || candidate.id === '') return undefined
  if (typeof candidate.verdict !== 'string') return undefined
  if (!VERDICTS.has(candidate.verdict as SessionSealVerdict)) return undefined
  const seal: SessionSealInfo = { verdict: candidate.verdict as SessionSealVerdict }
  // Whitelist-only (legacy set + the `4t-*` fold spelling): an unknown detail
  // never reaches the dialog copy or the ledger token.
  if (typeof candidate.detail === 'string' && isKnownDetail(candidate.detail)) {
    seal.detail = candidate.detail as SessionSealDetail
  }
  if (typeof candidate.followUpCount === 'number' && Number.isFinite(candidate.followUpCount)) {
    seal.followUpCount = candidate.followUpCount
  }
  // Whitelist-only: a malformed table drops this field and keeps the row
  // (fail-open), so verdict/detail/followUpCount decisions stay untouched.
  const criteria = parseSealCriteria(candidate.criteria)
  if (criteria !== undefined) seal.criteria = criteria
  // Same fail-open rule as `criteria` (archive-dialog-detail-1230): a malformed
  // four-tuple drops the list, never the row.
  const readings = parseSealReadings(candidate.readings)
  if (readings !== undefined) seal.readings = readings
  return { id: candidate.id as SessionId, seal }
}

/**
 * Ask the seal service about one batch of Sessions (contract C1).
 * @param ids - Session ids to classify.
 * @param options - `recheck` (archive-seal-falsered-1116 段2) marks a
 *   click-time ask: the server re-probes a memoized `no-endorsement` red
 *   instead of serving it frozen to the transcript stamp. Lamp pulls omit it
 *   and keep the memo window (板行四问②：重探只在判红时触发、灯查频度不变).
 * @returns the verdicts by id; `null` when the service failed — the
 * fail-open signal the caller archives quietly on; or, when the request
 * ceiling fired (archive-timeout-confirm-1224), one synthetic
 * `UNKNOWN`/`gate-timeout` row per asked id so the click chain raises the
 * confirmation instead of archiving into the blind spot. Never rejects.
 */
export async function requestSealCheck(
  ids: readonly SessionId[],
  options?: { readonly recheck?: boolean },
): Promise<Map<SessionId, SessionSealInfo> | null> {
  if (ids.length === 0) return new Map()
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, SEAL_GATE_TIMEOUT_MS)
  try {
    const response = await fetch(SEAL_CHECK_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(options?.recheck === true ? { ids, recheck: true } : { ids }),
      signal: controller.signal,
    })
    if (!response.ok) {
      console.warn(`seal check rejected: HTTP ${String(response.status)}`)
      return null
    }
    const payload: unknown = await response.json()
    if (typeof payload !== 'object' || payload === null
      || !Array.isArray((payload as { results?: unknown }).results)) {
      console.warn('seal check answered without a results array')
      return null
    }
    const seals = new Map<SessionId, SessionSealInfo>()
    for (const row of (payload as { results: unknown[] }).results) {
      const parsed = parseSealRow(row)
      if (parsed !== undefined) seals.set(parsed.id, parsed.seal)
    }
    return seals
  } catch (reason) {
    // The request ceiling is this function's only abort source, so an aborted
    // signal IS the timeout — and a timeout is not the silence of a dead
    // service: it answers every asked id UNKNOWN/gate-timeout (ruling 2026-12-24
    // 「确认框 给出 超时提示…盲区问题就解决了」), which the click chain turns
    // into the confirmation dialog. Transport/HTTP/malformed failures keep
    // failing open exactly as before.
    if (controller.signal.aborted) {
      console.warn(`seal check timed out after ${String(SEAL_GATE_TIMEOUT_MS)}ms`)
      const seals = new Map<SessionId, SessionSealInfo>()
      for (const id of ids) seals.set(id, { verdict: 'UNKNOWN', detail: 'gate-timeout' })
      return seals
    }
    console.warn('seal check rejected:', reason)
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Write one confirmed archive into the plugin ledger (contract C4).
 * @param request - the write-back body.
 * @returns whether the ledger accepted it; failures warn and answer `false`
 * (the archive itself already stands), and the call never rejects.
 */
export async function postArchiveOverride(request: ArchiveOverrideRequest): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, SEAL_GATE_TIMEOUT_MS)
  try {
    const response = await fetch(ARCHIVE_OVERRIDE_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: controller.signal,
    })
    if (!response.ok) {
      console.warn(`archive override write-back rejected: HTTP ${String(response.status)}`)
      return false
    }
    return true
  } catch (reason) {
    console.warn('archive override write-back rejected:', reason)
    return false
  } finally {
    clearTimeout(timer)
  }
}

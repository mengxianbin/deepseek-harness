/**
 * Transport ledger for `session/create` origin instrumentation.
 *
 * Home (bundle purity, create-origin-instr-1204): the ledger is module-level
 * singleton state written by the feature layer (ui-workspace enqueues the
 * gesture source) and read by the transport (connection stamps the wire), so
 * it must exist exactly once per page. The client bundle purity gate refuses
 * a feature plugin's runtime import of another plugin's values
 * (`packages/client/AGENTS.md` shared-modules rule), and an inlined second
 * copy would split the queue silently — enqueue in one bundle, pop in
 * another, headers forever `unknown`. This package is the sanctioned narrow
 * static owner: `@deepseek-ai/dsh-client-store` is a shell-seeded platform
 * module (`PLATFORM_MODULES`), so every dynamic bundle resolves the one frozen
 * instance the shell shares. Transport and features therefore both import it
 * here, from the shared module-table row, not from each other.
 *
 * Scope: this ledger records only the three transport timestamps of the
 * `session/create` endpoint — queued (the initiating layer declared who
 * decided and when), sent (the request went on the wire), receipt (the
 * response or failure arrived) — and carries no submission, echo, or
 * retirement semantics. Three sibling ledgers own those and are deliberately
 * not extended here: session-controller's `PendingSubmission` (local prompt
 * echo), ui-conversation's submit attempts and QueueDock, and
 * `client/file-upload`'s staged receipt.
 *
 * Memory-only like `PendingSubmission`: entries die with the page reload.
 * The ledger retains the most recent {@link CREATE_INTENT_LIMIT} records.
 *
 * Handoff: the initiating layer calls {@link enqueueCreateIntent} just before
 * it calls through; the RPC caller stamps the oldest unsent entry when the
 * request goes on the wire, so concurrent creates pair by queue order and an
 * entry that never reaches the wire stays at outcome `unknown`.
 *
 * Transports: the browser HTTP carrier and the Web Worker tunnel forward the
 * origin headers; the liveshare viewer relay drops request headers, but that
 * relay answers in-process and never reaches the Host listener, so it has no
 * access line to attribute.
 */

/** Lifecycle of one create intent's transport attempt. */
export type CreateIntentOutcome =
  /** Enqueued but not observed on the wire yet, or a send the ledger could not record. */
  | 'unknown'
  /** Sent; no response or failure recorded yet. */
  | 'in-flight'
  /** The call resolved: a 2xx response with a parsed, matching envelope. */
  | 'ok'
  /** The call failed: non-2xx, envelope or rpcId failure, or a thrown transport. */
  | 'error'

/** One create intent's transport record; timestamps are client wall-clock ms. */
export interface CreateIntentRecord {
  /** Triggering source label from the initiating layer, or `unknown` when it declared none. */
  readonly source: string
  /** Wall-clock ms when the intent entered the queue. */
  readonly queuedAt: number
  /** Wall-clock ms immediately before the request went on the wire; absent while unsent. */
  readonly sentAt?: number
  /** Wall-clock ms when the response or failure arrived; absent while unsent or in flight. */
  readonly receiptAt?: number
  /** Last recorded transport outcome. */
  readonly outcome: CreateIntentOutcome
}

/** The writable ledger row behind a {@link CreateIntentRecord} snapshot. */
type MutableCreateIntent = { -readonly [Key in keyof CreateIntentRecord]: CreateIntentRecord[Key] }

/** Records retained before the oldest falls off the front. */
const CREATE_INTENT_LIMIT = 32

/** The in-memory ledger, oldest first; a page reload wipes it. */
const ledger: MutableCreateIntent[] = []

/** Append one record and drop the oldest beyond the retention limit. */
function push(record: MutableCreateIntent): void {
  ledger.push(record)
  while (ledger.length > CREATE_INTENT_LIMIT) ledger.shift()
}

/**
 * Declare a create intent before the initiating layer calls through, so the
 * outgoing request carries who decided and when it was queued.
 * Fail-open: a ledger failure warns and never throws to the caller — the
 * create proceeds, and the RPC caller sends an `unknown` origin instead.
 * @param source - triggering source label, for example `ui-workspace/createNamed`.
 */
export function enqueueCreateIntent(source: string): void {
  try {
    push({ source, queuedAt: Date.now(), outcome: 'unknown' })
  } catch (error) {
    console.warn('[connection] create intent enqueue failed; the create proceeds unattributed:', error)
  }
}

/**
 * Read the retained create intents, oldest first, as frozen snapshots.
 * Memory-only: the ledger is lost on page reload, like `PendingSubmission`.
 * @returns the current records; a failed read warns and reports empty so a
 *   troubleshooting read never throws.
 */
export function createIntentLedger(): readonly CreateIntentRecord[] {
  try {
    return ledger.map(record => Object.freeze({ ...record }))
  } catch (error) {
    console.warn('[connection] create intent ledger read failed:', error)
    return []
  }
}

/**
 * Read the most recently recorded create intent.
 * @returns its frozen snapshot, or undefined when the ledger is empty.
 */
export function latestCreateIntent(): CreateIntentRecord | undefined {
  return createIntentLedger().at(-1)
}

/** The origin headers one `session/create` request sends, plus its receipt handle. */
export interface CreateIntentSend {
  /** `trigger-source` header value: the queued intent's source. */
  readonly source: string
  /** `intent-timestamp` header value: the queued instant as an ISO-8601 string. */
  readonly intentTimestamp: string
  /**
   * Record the call's outcome on the ledger record this send owns.
   * Fail-open: a ledger failure warns and never throws to the call.
   * @param outcome - `ok` when the call resolved, `error` when it failed.
   */
  settle(outcome: 'ok' | 'error'): void
}

/**
 * Stamp the `session/create` request about to go on the wire: pop the oldest
 * unsent intent — synthesizing an `unknown` record when the initiating layer
 * declared none — stamp its send time, and return the origin headers with
 * which to send it. The RPC caller contains a thrown ledger fault and falls
 * back to an `unknown` origin, so both headers travel regardless.
 * @returns the send's origin headers and its receipt handle.
 */
export function beginCreateSend(): CreateIntentSend {
  const pending = ledger.find(candidate => candidate.sentAt === undefined)
  const record: MutableCreateIntent = pending ?? { source: 'unknown', queuedAt: Date.now(), outcome: 'unknown' }
  if (pending === undefined) push(record)
  record.sentAt = Date.now()
  record.outcome = 'in-flight'
  const source = record.source
  const intentTimestamp = new Date(record.queuedAt).toISOString()
  return {
    source,
    intentTimestamp,
    settle(outcome) {
      try {
        record.receiptAt = Date.now()
        record.outcome = outcome
      } catch (error) {
        console.warn('[connection] create intent receipt stamp failed:', error)
      }
    },
  }
}

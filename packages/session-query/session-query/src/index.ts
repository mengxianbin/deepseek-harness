/**
 * Service Definition for combined session-history reads, traces, filters, and full-text search.
 *
 * @module @deepseek-ai/dsh-session-query
 */

import { currentSessionMessageProjections } from '@deepseek-ai/dsh-session-format-catalog/message-projections'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  type Session,
  SessionSeq,
  snapshotSessionEvent,
  validateSessionExtensions,
  validateSessionLog,
  type SessionId,
  type SessionSeq as SessionSeqType,
} from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { foldSessionTitle } from '@deepseek-ai/dsh-session-title'
import type { SessionTitleSnapshot } from '@deepseek-ai/dsh-session-title'
import type {
  SessionEventResultFilter,
  SessionEventSearchPage,
  SessionEventReadRequest,
  SessionEventRecord,
  SessionEventSearchDocument,
  SessionEventSearchRequest,
  SessionEventTraceObservation,
  SessionEventTraceRequest,
  SessionEventWindow,
  SessionLineageTrace,
  SessionListQueryOptions,
  SessionLogSnapshot,
  SessionRecord,
  SessionResultFilter,
  SessionSearchExecContext,
  SessionSearchHit,
  SessionSearchPage,
  SessionListMetadata,
  SessionSearchRequest,
  SessionSurfaceSnapshot,
  SessionTitleObservation,
  SessionTitleObservationResult,
} from './types.ts'
import {
  SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
  SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  SESSION_QUERY_READ_WINDOW_MAX,
  SessionQueryError,
  type Config,
} from './config.ts'
import { SessionCorpus } from './corpus.ts'
import { sessionListMetadataDefinition } from './list-metadata.ts'
import {
  SessionObservationReader,
  type SessionObservation,
  type SessionObservationOptions,
} from './observation.ts'
import { buildSessionEventSearchDocuments } from './documents.ts'
import { registerSessionQueryRoute } from './routes.ts'
import {
  SESSION_QUERY_EXTENSIONS_FOLD_BUDGET,
  foldExtensionsFromEvents,
  hasExtensionsMemo,
  markExtensionsAbsent,
  rememberExtensions,
  rememberSidecarExtensions,
} from './extensions.ts'
import {
  filterSessionEventDocuments,
  filterSessionResults,
  materializeSessionEventResultFilters,
  materializeSessionResultFilters,
} from './filters.ts'
import * as tracing from './tracing.ts'

export type * from './types.ts'
export { SessionSearchCursor } from './cursor.ts'
export type { Config, SessionQueryErrorCode } from './config.ts'
export {
  SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
  SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  SESSION_QUERY_READ_WINDOW_MAX,
  SessionQueryError,
} from './config.ts'
export { readColdSessionLog } from './cold-read.ts'
export { SESSION_QUERY_PATH } from './routes.ts'
export type { ColdSessionLog } from './cold-read.ts'
export { extractSessionEventText } from './extraction.ts'
export { buildSessionEventRecords, buildSessionEventSearchDocuments } from './documents.ts'
export {
  compileSessionTextFilter,
  filterSessionEventDocuments,
  filterSessionResults,
  materializeSessionEventResultFilters,
  materializeSessionResultFilters,
} from './filters.ts'
export { assertSessionHeadersCompatible } from './sources.ts'
export type { SessionObservation, SessionObservationOptions } from './observation.ts'
export {
  SESSION_QUERY_EXTENSIONS_FOLD_BUDGET,
  foldExtensionsFromEvents,
  hasExtensionsMemo,
  markExtensionsAbsent,
  readExtensions,
  rememberExtensions,
  rememberSidecarExtensions,
  resetExtensionsMemo,
} from './extensions.ts'
export type { ExtensionsFold } from './extensions.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionQuery: SessionQueryEngine
  }
}

/**
 * Unified live-preferred session query service.
 *
 * Exact reads, filters, and traces are backend-independent concrete behavior.
 * A backend implements full-text observation, reconciliation, ranking, cursor
 * generations, and query execution on the same `ctx.sessionQuery` service.
 */
export abstract class SessionQueryEngine extends Service {
  static inject = ['sessions', 'sessionProjections']

  private readonly _readWindowMax: number
  private _listMetadata!: ProjectionHandle<SessionListMetadata>
  private readonly _corpus: SessionCorpus
  private readonly _observations: SessionObservationReader
  /**
   * The one controller cold fold runs read under (session-query-hang-1228):
   * never aborted by a caller, so a run outlives every client that asked for
   * it and still memoizes — the property that ends the per-poll re-burn loop.
   */
  private readonly _foldAbort = new AbortController()
  /** Tail of the single-flight fold chain: one cold run at a time per service. */
  private _foldChain: Promise<unknown> = Promise.resolve()

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'sessionQuery')
    this._readWindowMax = config.readWindowMax ?? SESSION_QUERY_READ_WINDOW_MAX
    if (!Number.isInteger(this._readWindowMax) || this._readWindowMax < 0) {
      throw new SessionQueryError(
        'session-query: readWindowMax must be a non-negative integer',
        'SESSION_QUERY_INVALID_CONFIG',
      )
    }
    const persistedReadConcurrency = config.persistedReadConcurrency
      ?? SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY
    if (!Number.isSafeInteger(persistedReadConcurrency) || persistedReadConcurrency < 1) {
      throw new SessionQueryError(
        'session-query: persistedReadConcurrency must be a positive safe integer',
        'SESSION_QUERY_INVALID_CONFIG',
      )
    }
    const preparedSessionCacheSize = config.preparedSessionCacheSize
      ?? SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE
    if (!Number.isSafeInteger(preparedSessionCacheSize) || preparedSessionCacheSize < 1) {
      throw new SessionQueryError(
        'session-query: preparedSessionCacheSize must be a positive safe integer',
        'SESSION_QUERY_INVALID_CONFIG',
      )
    }
    this._corpus = new SessionCorpus(ctx, persistedReadConcurrency)
    this._observations = new SessionObservationReader(ctx, preparedSessionCacheSize)
    // native-session-http-1216 P1: the narrow loopback HTTP face registers as
    // soon as the webserver service appears; the inject child owns the route
    // and disposes it with its own scope (a listenerless deployment never
    // fires it, leaving the engine untouched).
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => registerSessionQueryRoute(webCtx), 'sessionQuery: narrow route')
    })
  }

  /** Register the Session-list metadata projection for this service's lifetime. */
  protected async [Service.init](): Promise<void> {
    this._listMetadata = await this.ctx.sessionProjections.register(sessionListMetadataDefinition)
  }

  /**
   * Read the metadata that summarizes one live or prepared Session in a Session list.
   * @param session - live or prepared Session to summarize.
   * @returns whether the Session has no turn, and its latest human-authored prompt time.
   */
  getListMetadata(session: Session): SessionListMetadata {
    return this._listMetadata.stateOf(session)
  }

  /**
   * Observe one exact live or prepared Session without a persistence listing preflight.
   * @param sessionId - logical Session identity.
   * @param options - cancellation and projection selection for this read.
   * @returns a caller-owned observation lease.
   */
  observeSession(
    sessionId: SessionId,
    options: SessionObservationOptions = {},
  ): Promise<SessionObservation> {
    return this._observations.read(sessionId, options)
  }

  /**
   * Search the live-preferred logical corpus and group by session.
   * @param request - query text, metadata filters, page size, and cursor.
   * @param exec - optional cancellation control.
   * @returns session hits ranked by their strongest matching event.
   */
  abstract searchSessions(
    request: SessionSearchRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionSearchPage<SessionSearchHit>>

  /**
   * Search events within one live-preferred logical session.
   * @param request - target session, query text, filters, page size, and cursor.
   * @param exec - optional cancellation control.
   * @returns matching event hits and their target header from one indexed generation.
   */
  abstract searchEvents(
    request: SessionEventSearchRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionEventSearchPage>

  /**
   * List the complete logical corpus using live-preferred records.
   * @param signal - optional cancellation for persistence listing.
   * @param options - optional listing filters (pre-excluded ids and a
   * post-header predicate), applied to persisted and live sources alike.
   * @returns deterministic newest-first cloned session records.
   */
  listSessions(signal?: AbortSignal, options?: SessionListQueryOptions): Promise<SessionRecord[]> {
    return this._corpus.listSessions(signal, options)
  }

  /**
   * Read and replay-validate one complete logical session log without making it live.
   * @param sessionId - live or persisted session id to read.
   * @returns cloned header and complete raw event log from one observation.
   * @throws when persistence, header compatibility, or replay validation fails.
   */
  async readSession(sessionId: SessionId): Promise<SessionLogSnapshot> {
    const loaded = await this._corpus.load(sessionId)
    validateSessionLog(
      loaded.header,
      loaded.events,
      loaded.inheritedEventCount,
      undefined,
      currentSessionMessageProjections,
    )
    return {
      session: structuredClone(loaded.header),
      inheritedEventCount: loaded.inheritedEventCount,
      events: loaded.events.map(snapshotSessionEvent),
    }
  }

  /**
   * Filter the complete logical corpus with provider-independent predicates.
   * @param filters - ANDed session metadata and availability clauses.
   * @param signal - optional cancellation for persistence listing.
   * @returns matching cloned records in deterministic newest-first order.
   */
  async filterSessions(
    filters: readonly SessionResultFilter[],
    signal?: AbortSignal,
  ): Promise<SessionRecord[]> {
    const ownedFilters = materializeSessionResultFilters(filters)
    return this._filterSessions(ownedFilters, signal)
  }

  /**
   * Fold the latest log-backed title from one live-preferred logical session.
   * @param sessionId - live or persisted session id to read.
   * @param signal - optional cancellation for source resolution and title folding.
   * @returns latest title snapshot, or `undefined` when the log has no title event.
   */
  async readTitle(
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<SessionTitleSnapshot | undefined> {
    return (await this.readTitleSnapshot(sessionId, signal)).title
  }

  /**
   * Fold the latest title and return its source header from one corpus observation.
   * @param sessionId - live or persisted session id to read.
   * @param signal - optional cancellation for source resolution and title folding.
   * @returns cloned source header and optional latest title snapshot.
   */
  async readTitleSnapshot(
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<SessionTitleObservation> {
    const result = (await this.readTitleSnapshots([sessionId], signal))[0] as SessionTitleObservationResult
    if (result.status === 'rejected') throw result.reason
    return result.value
  }

  /**
   * Fold titles for unique sessions from one cancellable corpus observation.
   *
   * Results preserve first-occurrence input order. Operational failures stay
   * isolated per session, while cancellation rejects the complete operation.
   * @param sessionIds - live or persisted session ids to observe.
   * @param signal - optional cancellation shared by all source reads.
   * @returns one fulfilled or rejected result per unique requested id.
   */
  async readTitleSnapshots(
    sessionIds: readonly SessionId[],
    signal?: AbortSignal,
  ): Promise<SessionTitleObservationResult[]> {
    return this._corpus.projectMany(sessionIds, (source): SessionTitleObservation => {
      const title = foldSessionTitle(source.events)
      return {
        session: structuredClone(source.header),
        ...title === undefined ? {} : { title },
      }
    }, signal)
  }

  /**
   * Fold the durable extension snapshot of each id into the shared read memo
   * (handoff-archive-unify-1223 G1; sidecar transition ext-migration-audit-1226 B):
   * the sidecar `state.json` establishes an id without opening its log, and only
   * sessions written before that migration fall back to folding their
   * `session/extensions` events — one authority per session, never both.
   *
   * Only ids the memo does not already answer for are read, and at most
   * `budget` logs open per call: a restart's first full-list request pays for a
   * bounded slice and later requests finish the rest, instead of one cold scan
   * of the whole corpus. A completed scan without state memoizes the
   * absence (never read twice); a failed read memoizes nothing, so the row
   * falls back to the header's create-time values and the next request
   * retries — fail-closed toward "state missing", never toward a wrong value.
   *
   * Cold work is single-flight and detached (session-query-hang-1228): runs
   * queue on one per-service chain, so a herd of concurrent pollers pays for
   * one fold instead of one each, and each run reads under this service's own
   * controller — a caller that goes away (the dispatch gate aborts at its 5s
   * budget) stops only its own wait while the run finishes and memoizes, which
   * is what ends the re-burn loop a memory storm used to sustain for minutes.
   * A caller whose ids the memo already answers returns without joining the
   * chain at all.
   * @param sessionIds - ids to establish; duplicates fold once.
   * @param options - `budget` of logs to open (default
   * {@link SESSION_QUERY_EXTENSIONS_FOLD_BUDGET}) and caller cancellation,
   * which cancels the wait, never the underlying run.
   * @returns how many ids this call established (sidecar or fold).
   */
  async foldExtensions(
    sessionIds: readonly SessionId[],
    options: { readonly budget?: number; readonly signal?: AbortSignal } = {},
  ): Promise<number> {
    const budget = options.budget ?? SESSION_QUERY_EXTENSIONS_FOLD_BUDGET
    if (!Number.isSafeInteger(budget) || budget < 0) {
      throw new SessionQueryError(
        'session-query: extension fold budget must be a non-negative safe integer',
        'SESSION_QUERY_INVALID_CONFIG',
      )
    }
    if (foldCandidates(sessionIds, budget).length === 0) return 0
    const signal = options.signal
    if (signal?.aborted === true) {
      throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
    }
    const run = this._enqueueFold(sessionIds, budget)
    return signal === undefined ? run : await raceFoldAbort(run, signal)
  }

  /**
   * Append one fold run to the single-flight chain and return its result.
   * Candidates are recomputed when the run actually starts, so a run queued
   * behind an earlier one skips every id that run just established and never
   * re-opens a memoized log.
   * @param sessionIds - ids this run may establish.
   * @param budget - logs this run may open.
   * @returns this run's established count; rejects with its failure.
   */
  private _enqueueFold(sessionIds: readonly SessionId[], budget: number): Promise<number> {
    const run = async (): Promise<number> => {
      const candidates = foldCandidates(sessionIds, budget)
      if (candidates.length === 0) return 0
      const signal = this._foldAbort.signal
      // Sidecar first (ext-migration-audit-1226 B): a session whose state lives
      // in `state.json` is established from the file alone — its log never opens
      // for this. Only sessions without a state file reach the event fold below.
      // A state file that fails its shape contract memoizes nothing and answers
      // from the header, the same fail-closed direction a corrupt event payload
      // takes; without a mounted persistence the sidecar leg is simply skipped.
      const persistence = this._corpus.persistence
      const legacy: SessionId[] = []
      let established = 0
      for (const sessionId of candidates) {
        if (persistence === undefined) {
          legacy.push(sessionId)
          continue
        }
        try {
          const state = await persistence.readState(sessionId, { signal })
          if (state?.extensions === undefined) {
            legacy.push(sessionId)
            continue
          }
          validateSessionExtensions(state.extensions)
          rememberSidecarExtensions(sessionId, state.extensions)
          established += 1
        } catch {
          // Fail closed to the header answer: no memo row, retried next call.
        }
      }
      if (legacy.length === 0) return established
      // One listing resolves every candidate (projectMany's own batching), so the
      // slice costs one corpus listing rather than one per id.
      const results = await this._corpus.projectMany(legacy, (source) => {
        const fold = foldExtensionsFromEvents(source.events)
        if (fold === undefined) markExtensionsAbsent(source.header.id)
        else rememberExtensions(source.header.id, fold.extensions, fold.seq)
      }, signal)
      return established + results.filter(result => result.status === 'fulfilled').length
    }
    const chained = this._foldChain.then(run, run)
    this._foldChain = chained.then(() => {}, () => {})
    return chained
  }

  /**
   * List lightweight raw-log event records for one logical session.
   * @param sessionId - live-preferred session id to read.
   * @returns event records in ascending seq order.
   */
  async listEvents(sessionId: SessionId): Promise<SessionEventRecord[]> {
    const loaded = await this._corpus.load(sessionId)
    return tracing.eventRecords(sessionId, loaded.events)
  }

  /**
   * Scan first-party semantic event documents with provider-independent filters.
   * @param sessionId - live-preferred session id to scan.
   * @param filters - ANDed metadata and literal-text predicates.
   * @returns matching semantic documents in ascending seq order.
   */
  async filterEvents(
    sessionId: SessionId,
    filters: readonly SessionEventResultFilter[],
  ): Promise<SessionEventSearchDocument[]> {
    const ownedFilters = materializeSessionEventResultFilters(filters)
    return this._filterEvents(sessionId, ownedFilters)
  }

  private async _filterSessions(
    filters: readonly SessionResultFilter[],
    signal?: AbortSignal,
  ): Promise<SessionRecord[]> {
    return filterSessionResults(await this._corpus.listSessions(signal), filters)
  }

  private async _filterEvents(
    sessionId: SessionId,
    filters: readonly SessionEventResultFilter[],
  ): Promise<SessionEventSearchDocument[]> {
    const loaded = await this._corpus.load(sessionId)
    const documents = buildSessionEventSearchDocuments(sessionId, loaded.events)
    return filterSessionEventDocuments(documents, filters)
  }

  /**
   * Read one session's complete current model surface from one corpus observation.
   * @param sessionId - live-preferred session id to read.
   * @returns cloned header, current surface, and the last sequence number included in the raw-log capture.
   * @throws when source resolution fails or the session surface is invalid.
   */
  async readSurface(sessionId: SessionId): Promise<SessionSurfaceSnapshot> {
    const loaded = await this._corpus.load(sessionId)
    return {
      session: structuredClone(loaded.header),
      inheritedEventCount: loaded.inheritedEventCount,
      capturedThroughSeq: loaded.events.at(-1)?.seq ?? null,
      events: tracing.currentSurfaceEvents(sessionId, loaded.events),
    }
  }

  /**
   * Trace known ancestry and descendants from one corpus observation.
   * @param sessionId - logical session id to trace.
   * @param signal - optional cancellation for persistence listing.
   * @returns a complete lineage or the first parent that could not be resolved.
   * @throws when corpus resolution fails, the target is absent, or its known ancestry cycles.
   */
  async traceSession(sessionId: SessionId, signal?: AbortSignal): Promise<SessionLineageTrace> {
    const records = await this._corpus.listSessions(signal)
    signal?.throwIfAborted()
    return tracing.traceSession(records, sessionId)
  }

  /**
   * Trace one event's direct positional replacements and cited source events.
   * @param request - target session id and event seq.
   * @param signal - optional cancellation for persisted source resolution.
   * @returns source header, direct links, and the target's positional replacement chain.
   * @throws when source resolution fails, the target is absent, or surface/source-event validation fails.
   */
  async traceEvent(request: SessionEventTraceRequest, signal?: AbortSignal): Promise<SessionEventTraceObservation> {
    const loaded = await this._corpus.load(request.sessionId, signal)
    signal?.throwIfAborted()
    return {
      session: loaded.header,
      ...tracing.traceEvent(request.sessionId, loaded.events, request.seq),
    }
  }

  /**
   * Read one full event plus a bounded raw-log context window.
   * @param request - target session/seq and context sizes.
   * @param signal - optional cancellation for persisted source resolution.
   * @returns cloned target and neighboring events.
   */
  async readEvent(request: SessionEventReadRequest, signal?: AbortSignal): Promise<SessionEventWindow> {
    const before = this._readWindow('before', request.before)
    const after = this._readWindow('after', request.after)
    const sessionId = request.sessionId
    const seq = request.seq
    return this._readEvent(sessionId, seq, before, after, signal)
  }

  private async _readEvent(
    sessionId: SessionId,
    seq: SessionSeqType,
    before: number,
    after: number,
    signal?: AbortSignal,
  ): Promise<SessionEventWindow> {
    const loaded = await this._corpus.load(sessionId, signal)
    signal?.throwIfAborted()
    const target = loaded.events[seq]
    if (target === undefined || target.seq !== seq) {
      throw new SessionQueryError(
        `session "${sessionId}" has no event at seq ${seq}`,
        'SESSION_QUERY_EVENT_NOT_FOUND',
      )
    }
    const startSeq = SessionSeq(Math.max(0, seq - before))
    const endSeq = SessionSeq(Math.min(loaded.events.length - 1, seq + after))
    const targetSnapshot = snapshotSessionEvent(target)
    const events = loaded.events.slice(startSeq, endSeq + 1)
      .map(event => event === target
        ? targetSnapshot
        : snapshotSessionEvent(event))
    return {
      session: structuredClone(loaded.header),
      inheritedEventCount: loaded.inheritedEventCount,
      target: targetSnapshot,
      events,
      startSeq,
      endSeq,
    }
  }

  private _readWindow(name: 'before' | 'after', value: number | undefined): number {
    if (value === undefined) return 0
    if (!Number.isInteger(value) || value < 0 || value > this._readWindowMax) {
      throw new SessionQueryError(
        `${name} must be an integer between 0 and ${this._readWindowMax}`,
        'SESSION_QUERY_INVALID_WINDOW',
      )
    }
    return value
  }
}

/**
 * The ids one fold run may establish: first-occurrence order, memoized ids
 * skipped, capped at `budget` — the same slice the pre-chain code built at
 * entry, now rebuilt when a run actually starts.
 * @param sessionIds - ids a caller asked to establish.
 * @param budget - logs the run may open.
 * @returns the candidate slice; empty when the memo already answers every id.
 */
function foldCandidates(sessionIds: readonly SessionId[], budget: number): SessionId[] {
  const seen = new Set<SessionId>()
  const candidates: SessionId[] = []
  for (const sessionId of sessionIds) {
    if (candidates.length >= budget) break
    if (seen.has(sessionId)) continue
    seen.add(sessionId)
    if (hasExtensionsMemo(sessionId)) continue
    candidates.push(sessionId)
  }
  return candidates
}

/**
 * Wait for a queued fold run while honouring caller cancellation: the abort
 * rejects this wait only — the run reads under the service's own controller
 * and finishes, so the memo still lands for every later request
 * (session-query-hang-1228: a dispatch gate that gives up at 5s must not kill
 * the fold, or every poll re-burns the same cold logs).
 * @param run - the queued run's promise.
 * @param signal - caller cancellation.
 * @returns the run's established count.
 * @throws the abort reason when the caller cancels first.
 */
async function raceFoldAbort(run: Promise<number>, signal: AbortSignal): Promise<number> {
  let rejectAbort: (reason?: unknown) => void = () => {}
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject })
  const onAbort = (): void => {
    rejectAbort(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([run, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export default SessionQueryEngine

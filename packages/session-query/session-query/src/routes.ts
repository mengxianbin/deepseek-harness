/**
 * The narrow HTTP face over the session query service: online sessions by
 * default, bounded by-id and by-extension-meta (`?meta.<key>=<value>`)
 * lookups, and no full-corpus mode. The
 * host registers it from {@link SessionQueryEngine} so a loopback Python
 * caller — the worktree reaper — reads session liveness without the archive
 * plugin's full inventory (native-session-http-1216 P1; extension shape =
 * session-ext-area-design-1217).
 *
 * The response carries only the liveness columns (`id`, `cwd`, `origin`,
 * `running`, `archived`, `extensions`); titles, sizes and projection hints stay
 * out of this wire. Read failures answer 4xx/5xx and never an empty success,
 * so a caller can tell "the id is unknown" (rows omit it) from "the read
 * failed" (non-200) — the distinction the reaper's fail-closed gate needs.
 *
 * @module @deepseek-ai/dsh-session-query/routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { SESSION_EXTENSIONS_KEY_MAX, SESSION_EXTENSIONS_VALUE_MAX } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { SESSION_QUERY_EXTENSIONS_FOLD_BUDGET, SESSION_QUERY_FOLD_WAIT_BUDGET_MS, readExtensions } from './extensions.ts'
import { bootTrace } from './boot-trace.ts'

/** Absolute registration path for the narrow listing and lookup route. */
export const SESSION_QUERY_PATH = '/api/session.query'

/** Largest accepted `?ids=` list: a by-id read stays O(k) against this cap. */
export const SESSION_QUERY_IDS_MAX = 64

/** Longest accepted `?meta.<key>=` value; a binding anchor is short, never a blob. */
export const SESSION_QUERY_META_VALUE_MAX = SESSION_EXTENSIONS_VALUE_MAX

/** Longest accepted `?meta.<key>` key name. */
export const SESSION_QUERY_META_KEY_MAX = SESSION_EXTENSIONS_KEY_MAX

/** One response row: the liveness columns, never the display-heavy ones. */
export interface SessionQueryRow {
  readonly id: SessionId
  readonly cwd: string | null
  readonly origin: 'subagent' | null
  readonly running: boolean
  readonly archived: boolean
  /** The session's extension key-values (session-ext-area-design-1217); `{}` when absent. */
  readonly extensions: Readonly<Record<string, string>>
}

/**
 * The host reads the route performs, resolved once per request so service
 * mount order never matters. Every member answers a bounded question: the
 * default listing pre-excludes archived ids at directory enumeration, and the
 * two lookups are O(k) / one in-memory pass.
 */
export interface SessionQueryRouteFaces {
  /**
   * Corpus listing with `excludeSessionIds` applied at directory enumeration:
   * an excluded id costs no open, no decompression and no stat.
   * @param signal - caller cancellation, honoured by the persistence listing.
   * @param options - the archived-id pre-exclusion set.
   * @returns records in the corpus' deterministic newest-first order.
   */
  listSessions(
    signal: AbortSignal,
    options: { excludeSessionIds: ReadonlySet<SessionId> },
  ): Promise<readonly { readonly header: SessionHeader }[]>
  /**
   * The stored or live header of one id.
   * @returns the header, or `undefined` when the id is unknown — a definite
   * answer, distinct from a failed read (which the handler turns into 5xx).
   */
  headerById(id: SessionId): SessionHeader | undefined
  /**
   * Every header the host knows (stored index merged with live sessions,
   * live wins), for the extension-meta scan. One in-memory pass, no I/O.
   */
  allHeaders(): Iterable<SessionHeader>
  /**
   * Establish the folded `session/extensions` snapshot for the ids a request
   * is about to render, opening at most `budget` logs (handoff-archive-unify-1223
   * G1). Optional: a deployment that mounts no fold answers every row from the
   * header's create-time values, exactly the pre-G1 read. A fold that fails for
   * one id leaves it unanswered — that row falls back the same way, and a later
   * request retries it, so a failed fold can never widen into a wrong value.
   * @param sessionIds - ids about to be rendered.
   * @param budget - logs this request may open for the fold.
   * @param signal - caller cancellation.
   * @returns how many ids this call folded.
   */
  foldExtensions?(sessionIds: readonly SessionId[], budget: number, signal?: AbortSignal): Promise<number>
  /** Durably archived ids. */
  archivedSessionIds(): readonly SessionId[]
  /**
   * Whether the id's agent is executing right now. False when the deployment
   * has no agent service: nothing can run there, so the absence is the answer.
   */
  isRunning(id: SessionId): boolean
}

/** The request facts the loopback fence reads; a Node `IncomingMessage` supplies both members structurally. */
export interface LoopbackProbeRequest {
  readonly headers: IncomingMessage['headers']
  readonly socket: { readonly remoteAddress: string | undefined }
}

/** Whether a decimal IPv4 literal lies in 127/8 (RFC 5735 loopback). */
function isIPv4Loopback(value: string): boolean {
  const octets = value.split('.')
  return octets.length === 4
    && octets[0] === '127'
    && octets.every(octet => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
}

/** Whether a socket peer address names loopback: 127/8, `::1`, or the IPv4-mapped form of either. */
function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false
  const normalized = address.toLowerCase()
  if (normalized === '::1') return true
  if (normalized.startsWith('::ffff:')) return isIPv4Loopback(normalized.slice('::ffff:'.length))
  return isIPv4Loopback(normalized)
}

/** Whether a parsed URL hostname names loopback: `localhost`, `[::1]`, or a 127/8 literal. */
function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || isIPv4Loopback(hostname)
}

/**
 * The route's fence — the socket peer must be loopback AND the Host header
 * must name a loopback authority AND browser same-origin markers must agree
 * (`sec-fetch-site: cross-site` refused outright; an attached Origin must be
 * exactly the Host authority). The socket address is authoritative and
 * `X-Forwarded-For` is never read. Ported from the unit-scheduler state
 * probe's fence (guard/unit-scheduler `isLoopbackProbeRequest`), the
 * harness-side precedent for an `auth: 'anonymous'` loopback-fenced GET.
 * @param request - the incoming request (headers plus socket peer address).
 * @returns true only for a loopback caller speaking for this loopback authority.
 */
export function isLoopbackQueryRequest(request: LoopbackProbeRequest): boolean {
  if (!isLoopbackAddress(request.socket.remoteAddress)) return false
  const host = request.headers.host
  if (host === undefined) return false
  let hostUrl: URL
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  if (!isLoopbackHostname(hostUrl.hostname)) return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

/** A rejected request parameter; the handler answers it 400 with the message. */
class RouteInputError extends Error {}

/** The three whitelisted request modes; anything else on the query string is refused. */
type QueryMode =
  | { readonly kind: 'list' }
  | { readonly kind: 'ids'; readonly ids: readonly SessionId[] }
  | { readonly kind: 'meta'; readonly key: string; readonly value: string }

const SESSION_ID_PATTERN = /^session-[0-9A-Za-z-]{1,120}$/

/** Prefix naming one extension-meta filter: `?meta.<key>=<value>`. */
const META_PREFIX = 'meta.'

/**
 * Parse the query string against the mode whitelist.
 * @param search - the raw query string including its leading `?`, if any.
 * @returns the single mode the request asked for.
 * @throws {RouteInputError} on any parameter outside `ids` / `meta.<key>`, on
 * combining both, on more than one meta filter, or on a value failing its
 * bound — a whitelist, not a filter.
 */
function parseQueryMode(search: string): QueryMode {
  const params = new URLSearchParams(search)
  const metaKeys: string[] = []
  for (const key of params.keys()) {
    if (key === 'ids') continue
    if (key.startsWith(META_PREFIX) && key.length > META_PREFIX.length) {
      metaKeys.push(key)
      continue
    }
    throw new RouteInputError(`unknown parameter: ${key}`)
  }
  // Read both values first: `has` then `get ?? ''` would leave a `??` right
  // arm no request can reach (has ⇒ get answers), a dead branch the per-file
  // coverage gate rightly refuses.
  const idsRaw = params.get('ids')
  if (idsRaw !== null && metaKeys.length > 0) throw new RouteInputError('ids and meta filters are mutually exclusive')
  if (metaKeys.length > 1) throw new RouteInputError('at most one meta filter per request')
  if (metaKeys.length === 1) {
    // `length === 1` above plus the `> 1` refusal make this element defined;
    // binding it first keeps the indexed read out of the strict-null path.
    const metaKey = metaKeys[0] as string
    const key = metaKey.slice(META_PREFIX.length)
    if (key.length > SESSION_QUERY_META_KEY_MAX) {
      throw new RouteInputError(`meta key exceeds ${String(SESSION_QUERY_META_KEY_MAX)} characters`)
    }
    const value = params.get(metaKey) ?? ''
    if (value.length === 0) throw new RouteInputError('meta value must not be empty')
    if (value.length > SESSION_QUERY_META_VALUE_MAX) {
      throw new RouteInputError(`meta value exceeds ${String(SESSION_QUERY_META_VALUE_MAX)} characters`)
    }
    return { kind: 'meta', key, value }
  }
  if (idsRaw !== null) {
    if (idsRaw.length === 0) throw new RouteInputError('ids must not be empty')
    const parts = idsRaw.split(',')
    if (parts.length > SESSION_QUERY_IDS_MAX) {
      throw new RouteInputError(`ids exceeds ${String(SESSION_QUERY_IDS_MAX)} entries`)
    }
    const ids: SessionId[] = []
    for (const part of parts) {
      if (!SESSION_ID_PATTERN.test(part)) throw new RouteInputError(`invalid session id: ${part.slice(0, 140)}`)
      ids.push(part as SessionId)
    }
    return { kind: 'ids', ids }
  }
  return { kind: 'list' }
}

/** Write one JSON body with the family default headers. */
function writeJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(JSON.stringify(payload))
}

/**
 * One response row from one header plus its liveness facts.
 *
 * The `extensions` column is the single merge point of the read face
 * (handoff-archive-unify-1223 G1): the memo's folded `session/extensions`
 * snapshot when this process has one, otherwise the header's create-time
 * values — so every mode renders the same view of the same state.
 */
function toRow(header: SessionHeader, archived: boolean, running: boolean): SessionQueryRow {
  return {
    id: header.id,
    cwd: header.cwd ?? null,
    origin: header.origin ?? null,
    running,
    archived,
    extensions: readExtensions(header),
  }
}

/**
 * Wait for a background fold at most SESSION_QUERY_FOLD_WAIT_BUDGET_MS, then
 * let the request answer from the memo/header view it already has while the
 * run keeps going (session-query-hang-1228).
 *
 * Losing the race is not an error: a fast fold still lands before the rows
 * render — the handoff-archive-unify-1223 G1 carrier equivalence stays
 * synchronous for the warm corpus the spec folds — and a slow fold is the
 * memory-storm case the budget exists for. A late rejection is swallowed by
 * the race handler, so a failed run never surfaces here: foldExtensions
 * memoizes nothing on failure and the next request retries (fail-closed).
 * The run itself is never aborted — the caller's signal is not passed in.
 *
 * @param fold - the fold run to wait on; `undefined` when the face is absent.
 * @returns after the fold settles or the budget expires, whichever first.
 */
async function raceFoldWait(fold: Promise<unknown> | undefined): Promise<void> {
  if (fold === undefined) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SESSION_QUERY_FOLD_WAIT_BUDGET_MS)
  })
  try {
    await Promise.race([fold.then(() => undefined, () => undefined), budget])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Build the route handler.
 * @param resolveFaces - reads the host services for one request; `undefined`
 * means a required service is absent and the handler answers 503 (a read
 * failure for the caller, never an empty success).
 * @returns the handler owning the full response lifecycle.
 */
export function makeSessionQueryHandler(
  resolveFaces: () => SessionQueryRouteFaces | undefined,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    if (!isLoopbackQueryRequest(req)) {
      writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
      return
    }
    if (req.method !== 'GET') {
      writeJson(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'GET' })
      return
    }
    let mode: QueryMode
    try {
      mode = parseQueryMode(new URL(req.url ?? '/', 'http://localhost').search)
    } catch (error) {
      if (error instanceof RouteInputError) {
        writeJson(res, 400, { ok: false, error: error.message })
        return
      }
      writeJson(res, 400, { ok: false, error: 'malformed request target' })
      return
    }
    const faces = resolveFaces()
    if (faces === undefined) {
      writeJson(res, 503, { ok: false, error: 'session query services unavailable' })
      return
    }
    // A client that goes away cancels the read; an already-sent response
    // leaves the guard disarmed so completion never aborts its own work.
    const controller = new AbortController()
    res.on('close', () => { if (!res.writableEnded) controller.abort() })
    try {
      const archived = new Set(faces.archivedSessionIds())
      const rows: SessionQueryRow[] = []
      if (mode.kind === 'list') {
        // Default narrow mode: archived ids are excluded at directory
        // enumeration, so an archived session is never opened, decompressed
        // or stat'ed. The union with `running` keeps a running-but-archived
        // session visible — online means "not archived OR executing".
        const records = await faces.listSessions(controller.signal, { excludeSessionIds: archived })
        const onlineArchived: SessionHeader[] = []
        for (const id of archived) {
          if (!faces.isRunning(id)) continue
          const header = faces.headerById(id)
          if (header !== undefined) onlineArchived.push(header)
        }
        // Fold the snapshot for exactly the ids these rows render, bounded:
        // a restart's first list pays for a slice, later requests finish the
        // rest (unmemored ids stay candidates), and a live session this
        // process just wrote is already in the memo — O(1), no log opened.
        // Bounded wait, no caller signal (session-query-hang-1228): under a
        // memory storm one cold fold runs minutes, and awaiting it in full
        // made every 10s poll a 90s+ hang whose own disconnect aborted the
        // fold — so the run now outlives this response (single-flight,
        // memoizing once for every later request) and this request waits at
        // most SESSION_QUERY_FOLD_WAIT_BUDGET_MS: a fast fold still lands
        // before the rows render (G1 carrier equivalence), a slow one loses
        // the race and the row renders the memo/header view it already has:
        // stale-but-true, the pre-G1 read.
        await raceFoldWait(
          faces.foldExtensions?.(
            [...records.map(record => record.header.id), ...onlineArchived.map(header => header.id)],
            SESSION_QUERY_EXTENSIONS_FOLD_BUDGET,
          ),
        )
        for (const record of records) {
          rows.push(toRow(record.header, false, faces.isRunning(record.header.id)))
        }
        for (const header of onlineArchived) {
          rows.push(toRow(header, true, true))
        }
      } else if (mode.kind === 'ids') {
        // By-id mode reads headers the host already holds: O(k), archived
        // included, unknown ids simply absent from `rows`.
        const headers: SessionHeader[] = []
        for (const id of mode.ids) {
          const header = faces.headerById(id)
          if (header === undefined) continue
          headers.push(header)
        }
        await faces.foldExtensions?.(
          headers.map(header => header.id),
          SESSION_QUERY_IDS_MAX,
          controller.signal,
        )
        for (const header of headers) {
          rows.push(toRow(header, archived.has(header.id), faces.isRunning(header.id)))
        }
      } else {
        // Extension-meta mode is one in-memory pass over the header index.
        const headers = [...faces.allHeaders()]
        // Fold exactly the online set the default mode folds (not archived,
        // plus a running-but-archived session that can still write). Archived
        // rows answer from the header's create-time values: `taskRef` is
        // create-once with no backfill path (session-ext-area-design-1217),
        // so its header value never goes stale, and every consumer of a key
        // written after create (handoffState) reads through the ids mode,
        // which still folds each id it renders. Folding the whole corpus here
        // instead materialized every archived log per request — budget 16 ⇒
        // ~50 requests to converge at 5–30s each — and blew the dispatch
        // gate's 5s budget (session-query-fold-timeout-1224).
        // Bounded wait, no caller signal (session-query-hang-1228): the filter
        // itself needs no wait — its consumers all read `taskRef`, which
        // lands with the session create (dsh-web dispatch create payload),
        // so the match is exact from the header alone — while awaiting the
        // fold in full was the 90s+ hang that starved the gate in a memory
        // storm. The budget keeps a fast fold synchronous and caps a slow
        // one; the run outlives the response either way.
        await raceFoldWait(
          faces.foldExtensions?.(
            headers
              .filter(header => !archived.has(header.id) || faces.isRunning(header.id))
              .map(header => header.id),
            SESSION_QUERY_EXTENSIONS_FOLD_BUDGET,
          ),
        )
        for (const header of headers) {
          // Online rows: the filter reads the same merged view the row
          // renders, so a key written after create is both matchable and
          // visible. Archived rows filter on header values — exact for
          // create-once keys; see the fold note above.
          if (readExtensions(header)[mode.key] !== mode.value) continue
          rows.push(toRow(header, archived.has(header.id), faces.isRunning(header.id)))
        }
      }
      writeJson(res, 200, { ok: true, rows })
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 300) : String(error)
      writeJson(res, 500, { ok: false, error: detail })
    }
  }
}

/** The minimal `Context` face this module needs; cordis `ctx.get` is the optional read. */
interface RouteContext {
  get(name: string): unknown
}

/**
 * Register the narrow route on the context's webserver.
 * @param ctx - a `webServer` inject child (its `get` sees the parent scope).
 * @returns the disposer unregistering the route; a no-disposer function when
 * the webserver service is somehow absent (an inject child never fires
 * without it, so this arm is belt-and-braces).
 */
export function registerSessionQueryRoute(ctx: RouteContext): () => void {
  const server = ctx.get('webServer') as {
    register(route: {
      readonly kind: 'exact'
      readonly path: string
      readonly auth: 'anonymous'
      readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
    }): () => void
  } | undefined
  if (server === undefined) return () => {}
  const queryHandler = makeSessionQueryHandler(() => resolveSessionQueryRouteFaces(ctx))
  return server.register({
    kind: 'exact',
    path: SESSION_QUERY_PATH,
    auth: 'anonymous',
    // restart-frame-lag A案 S3: trace every query's wall time (zero behaviour
    // change) — the boot attribution read that says whether the list/fold
    // storm or the background passes dominated this restart.
    handler: async (req, res) => {
      const startedAt = Date.now()
      try {
        await queryHandler(req, res)
      } finally {
        bootTrace('session-query', startedAt, { url: (req.url ?? '').slice(0, 160) })
      }
    },
  })
}

/**
 * Read the host services behind the route from one context.
 * @param ctx - the context the route registers in (a `webServer` inject child
 * sees every service its parent has by request time).
 * @returns the faces bound to `ctx.sessionQuery`'s listing, or `undefined`
 * when the query service or workspace registry is absent.
 */
export function resolveSessionQueryRouteFaces(ctx: RouteContext): SessionQueryRouteFaces | undefined {
  const query = ctx.get('sessionQuery') as {
    listSessions: SessionQueryRouteFaces['listSessions']
    foldExtensions?: (
      sessionIds: readonly SessionId[],
      options?: { readonly budget?: number; readonly signal?: AbortSignal },
    ) => Promise<number>
  } | undefined
  const registry = ctx.get('workspaceRegistry') as {
    readonly archivedSessionIds: readonly SessionId[]
    readonly sessionHeaders: ReadonlyMap<SessionId, SessionHeader>
  } | undefined
  if (query === undefined || registry === undefined) return undefined
  const sessions = ctx.get('sessions') as {
    get(id: SessionId): { readonly header: SessionHeader } | undefined
    list(): readonly { readonly header: SessionHeader }[]
  } | undefined
  const agents = ctx.get('agents') as { get(id: SessionId): { readonly status?: string } | undefined } | undefined
  const liveById = (id: SessionId): SessionHeader | undefined => sessions?.get(id)?.header
  return {
    listSessions: (signal, options) => query.listSessions(signal, options),
    foldExtensions: async (sessionIds, budget, signal) =>
      (await query.foldExtensions?.(
        sessionIds,
        { budget, ...(signal === undefined ? {} : { signal }) },
      )) ?? 0,
    headerById: id => registry.sessionHeaders.get(id) ?? liveById(id),
    allHeaders: () => {
      const seen = new Set<SessionId>()
      const merged: SessionHeader[] = []
      for (const session of sessions?.list() ?? []) {
        seen.add(session.header.id)
        merged.push(session.header)
      }
      for (const header of registry.sessionHeaders.values()) {
        if (seen.has(header.id)) continue
        merged.push(header)
      }
      return merged
    },
    archivedSessionIds: () => registry.archivedSessionIds,
    isRunning: id => agents?.get(id)?.status === 'running',
  }
}

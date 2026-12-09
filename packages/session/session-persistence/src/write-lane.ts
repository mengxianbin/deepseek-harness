/**
 * Session write lane — 单写者门面 + 每会话串行写 (session-write-serialize-1209).
 *
 * Why this unit exists (2026-12-09 报障复盘, 判据源 = ask `write-handle-race`):
 * every episodic session writer (freeze-side, attention-tier, message-feedback,
 * class-projection) did its own check-then-act — `sessions.get` → else cold
 * `open(id,'write')` — and the store probe and the claim are two steps with a
 * window between them. A resume attaching in that window takes the write
 * handle FIRST (agent-loop claims ownership before the store registers the
 * session), so the cold open threw `SessionAlreadyOwnedError` and the route
 * passed the raw English storage sentence to the user with zero logging.
 * The user's ruling: 从机制设计层面确保安全 —— 单写，串行写. Hence:
 *
 *  · **One lane per session id** — every `withSessionWrite` for the same id
 *    runs FIFO (a tail-chained queue), so writer-vs-writer read-modify-write
 *    on the same log can never interleave (单写 + 串行写). Writers outside the
 *    lane (the long-lived attach owner) are handled by the wait below.
 *  · **Lifecycle wait** — inside the lane, a cold open that trips a busy
 *    claim re-checks the store first: if the owner finished attaching (a live
 *    session is now in the store) the op switches to the LIVE path; otherwise
 *    it polls until the deadline and then throws {@link SessionWriteBusyError}.
 *    The busy message keeps the `already owned by an active write handle`
 *    substring (existing translators match it) and names the lane — never a
 *    bare storage sentence (错误面).
 *  · **No fallback** — writers probe this service at write time; an absent
 *    lane is a loud absence at the call site, never a silent return to
 *    unserialized opens.
 *
 * Reads may ride the lane too (`open('read')` never claims): they inherit the
 * lane's ordering and read-after-write consistency for free. Never re-enter
 * the lane for the same id from inside an op (self-deadlock on the tail).
 *
 * @module session-persistence/write-lane
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionAccess, SessionHandle } from './handle.ts'
import { SessionAlreadyOwnedError } from './errors.ts'

/** Default lifecycle wait for a busy claim (see header). */
export const DEFAULT_LANE_WAIT_MS = 5_000
/** Default poll cadence while waiting out a busy claim. */
export const DEFAULT_LANE_POLL_MS = 25

/**
 * Thrown when a busy write claim outlives the lane's lifecycle wait. The
 * message deliberately embeds the storage layer's `already owned by an active
 * write handle` substring so existing error translators keep matching, while
 * naming the lane and the waited duration (诊断线索 in the UI and the log).
 */
export class SessionWriteBusyError extends Error {
  /** The session whose lane timed out. */
  readonly sessionId: SessionId

  /**
   * @param sessionId - the session whose claim stayed busy.
   * @param waitMs - the lifecycle wait that elapsed.
   */
  constructor(sessionId: SessionId, waitMs: number) {
    super(`session "${sessionId}" is already owned by an active write handle (write lane wait exceeded ${waitMs}ms)`)
    this.name = 'SessionWriteBusyError'
    this.sessionId = sessionId
  }
}

/** The ops a caller brings; the lane owns channel selection and ordering. */
export interface SessionWriteOps<T> {
  /**
   * Run against the LIVE session (store hit) — no handle; the Host's own
   * `append` only. Called with the store's session, never a stale probe.
   */
  live(session: Session): T | Promise<T>
  /**
   * Run with a freshly opened handle (cold path). `open` performs the claim
   * (default `'write'`); a busy claim rejects, and the lane either switches
   * to `live` (the owner attached meanwhile) or re-runs this callback until
   * the deadline. Callers keep their own `stat` precheck and reason strings —
   * the lane only owns the channel.
   */
  cold(open: (access?: SessionAccess) => Promise<SessionHandle>): Promise<T>
}

/** The registered service shape consumers probe through `ctx.get`. */
export interface SessionWriteLaneService {
  /**
   * Serialize one operation on one session's log (FIFO per id) with the
   * lifecycle wait described in the module header.
   * @param sessionId - the session to write (or read) through the lane.
   * @param ops - the live-path and cold-path callbacks.
   * @returns whatever the executed callback returns.
   */
  withSessionWrite<T>(sessionId: SessionId, ops: SessionWriteOps<T>): Promise<T>
}

/** Tuning knobs; production keeps the defaults, tests shrink the wait. */
export interface SessionWriteLaneOptions {
  /** Lifecycle wait for a busy claim; default {@link DEFAULT_LANE_WAIT_MS}. */
  waitMs?: number
  /** Poll cadence while waiting; default {@link DEFAULT_LANE_POLL_MS}. */
  pollMs?: number
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 单写者门面 (session-write-serialize-1209); mounted by every persistence backend. */
    sessionWriteLane: SessionWriteLaneService
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

/**
 * The per-context write lane. Mounted once per Context tree ON THE ROOT
 * context through {@link registerSessionWriteLane} (every backend's base
 * constructor calls it), consumed by writers through `ctx.get('sessionWriteLane')`.
 */
export class SessionWriteLane extends Service implements SessionWriteLaneService {
  /** FIFO tails per session id; entries self-delete once settled. */
  private readonly tails = new Map<SessionId, Promise<void>>()
  private readonly waitMs: number
  private readonly pollMs: number

  /**
   * @param ctx - any context in the tree; registration normalizes to the ROOT
   *   (the root fiber outlives every backend instance — a per-instance mount
   *   collided on provider replacement: `service "sessionWriteLane" has been
   *   registered at <...>`).
   * @param options - wait/poll tuning (tests shrink the wait).
   */
  constructor(ctx: Context, options: SessionWriteLaneOptions = {}) {
    super(ctx[Context.root], 'sessionWriteLane')
    this.waitMs = options.waitMs ?? DEFAULT_LANE_WAIT_MS
    this.pollMs = options.pollMs ?? DEFAULT_LANE_POLL_MS
  }

  withSessionWrite<T>(sessionId: SessionId, ops: SessionWriteOps<T>): Promise<T> {
    // FIFO per id: the next op starts only when the previous settled. The
    // stored tail swallows rejections so one failed op never poisons the
    // chain; the caller's own promise still rejects with the real error.
    const previous = this.tails.get(sessionId) ?? Promise.resolve()
    const run = previous.then(() => this.run(sessionId, ops))
    const tail = run.then(() => undefined, () => undefined)
    this.tails.set(sessionId, tail)
    void tail.then(() => {
      if (this.tails.get(sessionId) === tail) this.tails.delete(sessionId)
    })
    return run
  }

  /**
   * The lifecycle loop: live-first, cold with busy handling. Runs AFTER the
   * FIFO turn, so the deadline measures the op's own wait, not queue time.
   * @param sessionId - the session being operated on.
   * @param ops - the caller's callbacks.
   * @returns the executed callback's value.
   */
  private async run<T>(sessionId: SessionId, ops: SessionWriteOps<T>): Promise<T> {
    // `get` (not the property proxy): the lane mounts on the root context and
    // never declares `inject` — property access would throw
    // `cannot get property "sessions" without inject`.
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) {
      // The lane is mounted BY the persistence backend, so this means the
      // service went away underneath us — loud, never an unserialized open.
      throw new Error('sessionWriteLane: no session write surface (sessionPersistence absent)')
    }
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined) {
      throw new Error('sessionWriteLane: session store absent (sessions service missing)')
    }
    const deadline = Date.now() + this.waitMs
    for (;;) {
      const live = sessions.get(sessionId)
      if (live !== undefined) return await ops.live(live)
      try {
        return await ops.cold((access: SessionAccess = 'write') => persistence.open(sessionId, access))
      } catch (error) {
        // Only a busy claim retries: anything else is the caller's error.
        if (!(error instanceof SessionAlreadyOwnedError)) throw error
        if (Date.now() >= deadline) throw new SessionWriteBusyError(sessionId, this.waitMs)
        await sleep(this.pollMs)
      }
    }
  }
}

/**
 * Mount the lane once per Context tree, guarded: a second backend instance
 * (provider replacement) finds the existing mount instead of colliding with
 * the still-tearing-down one. Consumers anywhere in the tree resolve it via
 * `ctx.get('sessionWriteLane')` — `get` needs no `inject` declaration.
 * @param ctx - any context in the tree (the backend's own).
 * @returns nothing; an existing mount is reused as-is.
 */
export function registerSessionWriteLane(ctx: Context): void {
  const root = ctx[Context.root]
  if (root.get('sessionWriteLane') === undefined) new SessionWriteLane(root)
}

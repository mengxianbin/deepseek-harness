/**
 * Host restart-signal state route: registers `POST /api/restart-signal/state`
 * on Connection's authenticated exact-fetch fence — the same fence the restart
 * dispatch rides — and answers with the judgment the external collector
 * collected (offhost-1110): the route itself recomputes nothing,
 * it reads the DSH-home state file through `collectRestartSignal` (fresh file
 * served directly, stale file falls back to the last fresh judgment). Unlike
 * the restart dispatch, the route registers unconditionally: the signal
 * machine matters whether or not the user configured a restart command (the
 * browser badge gates itself on the configured capability).
 *
 * Registration is also the host's two off-host wiring points, both one-shot:
 * it persists this process's runtime capture (R) for the collector to judge
 * against, and it maps state refreshes onto the allowlisted
 * `restart-signal/changed` push, so every open page pulls when — and only
 * when — a new collection moved the judgment.
 *
 * Every answer stays deadline-bounded (the 1107 cache/timeout fix's semantics,
 * unchanged by the move): past {@link RESTART_SIGNAL_STATE_TIMEOUT_MS} the
 * route serves the last fresh judgment — or 504 when none exists yet —
 * instead of hanging the request behind a stalled read. A collect that finds
 * no servable state (file absent or stale with no previous judgment) answers
 * that same 504 shape; a malformed state file answers 500 with one stderr
 * line. The attestation leg is untouched: the body is recorded before the
 * deadline races, so a served-from-timeout or cached answer never starves the
 * 90s freshness window.
 */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: pulls the ctx.connection merge (exact Fetch-route registry).
import type {} from '@deepseek-ai/dsh-client-connection'
// Type-only: the `settings/document-updated` event signature the restamp
// wiring listens on (P2 热写后重拍).
import type {} from '@deepseek-ai/dsh-settings'
// Type-only: the `app-boot/config-reload` event signature the DIRECT hand-edit
// chain listener listens on (谎B 手改链重拍, config-stamp-truth-1225) —
// chokidar → reconcileProfilePatches → this event applies the patch surface.
import type {} from '@deepseek-ai/dsh-app-boot'
// Loopback fence for the anonymous exact leg (auth-anonymous-fix-1129) — same
// probe predicate the event-loop and unit-scheduler state routes serve behind.
import { isLoopbackProbeRequest } from '@deepseek-ai/dsh-unit-scheduler'
import { recordClientRunningCount } from './restart-disposition.ts'
import {
  collectRestartSignal,
  lastRestartSignalJudgment,
  onRestartSignalStateRefresh,
  persistRestartSignalRuntime,
  RestartSignalStateUnavailableError,
  type RestartSignalJudgment,
} from './restart-signal.ts'
import { configReloadVouchPaths, restampRuntimeConfig } from './restart-stamp.ts'
import { RESTART_SIGNAL_STATE_PATH } from './restart.ts'

/** Ceiling for one state answer: past it the route serves the last fresh
 * judgment (or 504 with none) instead of hanging the request. Kept under the
 * client flow's own fetch deadline so the server's fallback wins the race. */
export const RESTART_SIGNAL_STATE_TIMEOUT_MS = 12_000

/** Injectable gatherer seam: tests substitute a fixed judgment. */
export interface RestartSignalInternals {
  /** Judgment source; defaults to the production state-file read. */
  readonly collect?: () => Promise<RestartSignalJudgment>
  /** Answer deadline in milliseconds; defaults to {@link RESTART_SIGNAL_STATE_TIMEOUT_MS}. Tests shorten it. */
  readonly timeoutMs?: number
  /** Last-fresh judgment behind the timeout and the stale file; defaults to the state reader's own store. */
  readonly lastJudgment?: () => RestartSignalJudgment | undefined
  /** Push the `restart-signal/changed` bell on a refreshed judgment; defaults to the host event. Tests spy. */
  readonly emitChanged?: () => void
  /** Persist this process's runtime capture for the collector; defaults to the production writer. Tests observe. */
  readonly persistRuntime?: () => void
  /** Re-photograph R's S_cfg segment with the caller's vouched paths (谎A
   * receipt: only the paths the event proves the application loaded); defaults
   * to the production restamp + re-persist pair. Tests observe. */
  readonly restampRuntime?: (vouchedPaths: readonly string[]) => void
}

/** The wire body of one judgment: the two axes plus the display seats the
 * version button renders (prod-version-mgmt-1211 P1). `startedAt` rides only
 * on a BUILDING axis whose start capture carried a readable time; the browser
 * renders it as the timer tooltip's start stamp + elapsed age
 * (build-timer-tooltip-1101) — a cached or timeout-served answer carries the
 * same absolute instant, so the client's own 30s refresh keeps the elapsed
 * age walking. `linkedRepo`/`linkedBuild` ride only on a linked-only host
 * NEED_BUILD. `release` (the served build identity), `version` (label
 * parts), `effectiveVersion` (the formatted host-effective label,
 * E案生效版本), and `buildVersion` (the newest on-disk build's label,
 * 三号直显 分期4) ride whenever the collector gathered them — display/merge data,
 * an absent seat reaches the browser as absent. Pass-through only: this route
 * never recomputes anything. */
function judgmentBody(judgment: RestartSignalJudgment): Record<string, unknown> {
  const axis = (seat: RestartSignalJudgment['host']): Record<string, unknown> => ({
    state: seat.state,
    ...(seat.reasons === undefined ? {} : { reasons: seat.reasons }),
    ...(seat.startedAt === undefined ? {} : { startedAt: seat.startedAt }),
    ...(seat.linkedRepo === undefined ? {} : { linkedRepo: seat.linkedRepo }),
    ...(seat.linkedBuild === undefined ? {} : { linkedBuild: seat.linkedBuild }),
    ...(seat.linkedBuildFailures === undefined ? {} : { linkedBuildFailures: seat.linkedBuildFailures }),
    // P2 刷新粗分: the classified config action rides only on a config-carrying
    // host NEED_ACTIVATE; an absent seat reaches the browser as absent.
    ...(seat.configAction === undefined ? {} : { configAction: seat.configAction }),
  })
  return {
    host: axis(judgment.host),
    client: axis(judgment.client),
    ...(judgment.release === undefined ? {} : { release: judgment.release }),
    ...(judgment.version === undefined ? {} : { version: judgment.version }),
    ...(judgment.effectiveVersion === undefined ? {} : { effectiveVersion: judgment.effectiveVersion }),
    ...(judgment.buildVersion === undefined ? {} : { buildVersion: judgment.buildVersion }),
    // P3 配置加载回执: pass-through only, fail-soft to absent.
    ...(judgment.configLoad === undefined ? {} : { configLoad: judgment.configLoad }),
    // Pipeline display seat (version-lamp-selfconsistency-1224): pass-through
    // only, fail-soft to absent — an absent seat reaches the browser as absent.
    ...(judgment.pipeline === undefined ? {} : { pipeline: judgment.pipeline }),
  }
}

/**
 * Serve `POST /api/restart-signal/state`: answer the externally collected
 * judgment; a malformed state file answers 500 with one stderr line instead
 * of crashing the route, an absent/unfresh state answers 504 (响亮，不静默),
 * and a read past the deadline answers the last fresh judgment (504 when none
 * exists) with one stderr line instead of hanging.
 * @param ctx - Host context carrying the connection service and the push event bus.
 * @param internals - Injectable gatherer, deadline, last-judgment, push, and persist seams for tests.
 */
export function registerRestartSignal(ctx: Context, internals: RestartSignalInternals = {}): void {
  const collect = internals.collect ?? (() => collectRestartSignal())
  const timeoutMs = internals.timeoutMs ?? RESTART_SIGNAL_STATE_TIMEOUT_MS
  const lastJudgment = internals.lastJudgment ?? lastRestartSignalJudgment
  // Off-host wiring ①: a refreshed judgment rings every open page (payload-free
  // by design — the judgment itself keeps riding this route, so the push can
  // never drift from the state the reader served).
  const emitChanged = internals.emitChanged ?? ((): void => { ctx.emit('restart-signal/changed') })
  const offRefresh = onRestartSignalStateRefresh(() => { emitChanged() })
  ctx.effect(() => () => { offRefresh() }, 'ui-settings-general: restart-signal state push')
  // Off-host wiring ②: R (what this process loaded) leaves the process here,
  // once, so the collector's judgment can keep its NEED_ACTIVATE['built'] branch.
  const persistRuntime = internals.persistRuntime ?? ((): void => { persistRestartSignalRuntime() })
  persistRuntime()
  // Off-host wiring ③ (P2 热写后重拍, prod-version-mgmt-1211): a settings
  // write path that hot-applied its own documents re-photographs R's S_cfg
  // segment (R's semantics: 已生效) and re-persists the capture, so a hot
  // write stops demanding a restart while hand edits of cold files — which
  // fire no event — keep demanding one. The listener rides the application's
  // single events bus (one EventsService per root), so the settings
  // service's `ownerContext` emit reaches this context regardless of which
  // fiber registered either side; failures degrade to one stderr line and
  // never take the route down.
  // 谎A receipt (config-stamp-truth-1225): every restamp carries the paths
  // THIS event proves the application loaded — the settings write's document
  // target for chain A, plus the patch surface (profile AND home) a successful
  // reconcile composed for chain B. Nothing else may be adopted.
  const documentReceipt = (): string[] => {
    try {
      const document = ctx.settings?.documentPath
      return typeof document === 'string' && document !== '' ? [document] : []
    } catch {
      // No settings service in this context → nothing to vouch beyond the empty set.
      return []
    }
  }
  const restampRuntime = internals.restampRuntime ?? ((vouchedPaths: readonly string[]): void => {
    if (process.env.VITEST !== undefined && process.env.DSH_HOME === undefined) return
    if (restampRuntimeConfig({ receipt: { paths: vouchedPaths } }) === undefined) return
    persistRestartSignalRuntime()
  })
  const offSettings = ctx.on('settings/document-updated', () => {
    try {
      restampRuntime(documentReceipt())
    } catch (error) {
      process.stderr.write(`ui-settings-general: config restamp failed: ${error instanceof Error ? error.message : String(error)}\n`)
    }
  })
  ctx.effect(() => () => { offSettings() }, 'ui-settings-general: config restamp on settings write')
  // 谎B direct chain (config-stamp-truth-1225): the hand-edit chain
  // chokidar → reconcileProfilePatches → `app-boot/config-reload` applies the
  // patch surface, but the restamp used to ride only the settings relay —
  // this listener vouches the patch surface directly, so an applied hand edit
  // re-photographs R immediately (sCfgAppliedAt updates) instead of leaving
  // the comparison lamp red on an already-applied change. The vouch covers
  // every patch `readProfilePatches` composed for the event — profile patches
  // AND the HOME patch hmr watches (残余2 扩面, config-stamp-residuals-1228):
  // without that leg the home patch would classify `refresh` yet never adopt,
  // and `pending-refresh` would never clear. Failures degrade to one stderr
  // line, same as the settings-write listener.
  const offReload = ctx.on('app-boot/config-reload', () => {
    try {
      restampRuntime([...configReloadVouchPaths(), ...documentReceipt()])
    } catch (error) {
      process.stderr.write(`ui-settings-general: config restamp on reload failed: ${error instanceof Error ? error.message : String(error)}\n`)
    }
  })
  ctx.effect(() => () => { offReload() }, 'ui-settings-general: config restamp on patch reload')
  // The browser rides its own running-count report on the state pull (P3
  // attestation): the disposition compares it against the host count and a
  // missing or malformed body simply leaves the slot unrefreshed, which
  // holds the automatic restart (fail-closed, P11 报告 §五). Shared by both
  // registration legs below so the attestation can never drift between them.
  const recordBody = (text: string): void => {
    if (text.trim() === '') return
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { return }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
    recordClientRunningCount(Reflect.get(parsed, 'runningCount'))
  }
  // One deadline per request. `Promise.race` subscribes to the collect
  // outcome too, so a late rejection of the timed-out read is absorbed
  // here instead of surfacing as an unhandled rejection, and the timer
  // never outlives the answer. Shared answer core (auth-anonymous-fix-1129):
  // the Connection leg and the anonymous loopback leg serve byte-identical
  // judgments from this single function.
  const serveState = (): Promise<Response> => {
    let deadline: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      deadline = setTimeout(() => { resolve('timeout') }, timeoutMs)
      deadline.unref()
    })
    const outcome = collect().then(
      judgment => ({ judgment }),
      (error: unknown) => ({ error }),
    )
    return Promise.race([outcome, timeout]).then((winner): Response => {
      if (winner === 'timeout') {
        const last = lastJudgment()
        process.stderr.write(`ui-settings-general: restart-signal state read timed out after ${String(timeoutMs)}ms${last === undefined ? '' : '; answering with the last judgment'}\n`)
        if (last === undefined) return Response.json({ error: 'restart-signal state read timed out' }, { status: 504 })
        return Response.json(judgmentBody(last))
      }
      if ('error' in winner) {
        if (winner.error instanceof RestartSignalStateUnavailableError) {
          process.stderr.write(`ui-settings-general: restart-signal state unavailable: ${winner.error.message}\n`)
          return Response.json({ error: 'restart-signal state unavailable' }, { status: 504 })
        }
        process.stderr.write(`ui-settings-general: restart-signal state read failed: ${winner.error instanceof Error ? winner.error.message : String(winner.error)}\n`)
        return Response.json({ error: 'restart-signal state read failed' }, { status: 500 })
      }
      return Response.json(judgmentBody(winner.judgment))
    }).finally(() => {
      if (deadline !== undefined) clearTimeout(deadline)
    })
  }
  ctx.connection.fetch.register({
    path: RESTART_SIGNAL_STATE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => {
      void request.text().then(recordBody, () => {})
      return serveState()
    },
  })

  // Anonymous loopback leg (auth-anonymous-fix-1129): cookieless local
  // callers (restart probes) reach the state through an exact WebRoute that
  // shadows client/connection's `/api` prefix `auth:'required'` — the
  // webserver match order is exact → longest prefix (host/webserver
  // src/index.ts), and the fence runs before the method check so an
  // untrusted caller learns nothing — not even the schema (the same shape
  // the event-loop and unit-scheduler state probes serve behind). The
  // Connection leg above stays untouched for its owner in-process callers.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: RESTART_SIGNAL_STATE_PATH,
      auth: 'anonymous',
      handler: (req, res) => {
        if (!isLoopbackProbeRequest(req)) {
          res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: false, error: 'forbidden: loopback-only' }))
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
          res.end()
          return
        }
        if (res.destroyed) return
        const chunks: Buffer[] = []
        let size = 0
        req.on('data', (chunk: Buffer) => {
          // Bounded like Connection's buffered body: an oversized attestation
          // truncates instead of growing the heap (the disposition treats a
          // malformed body as unrefreshed, fail-closed).
          if (size + chunk.length <= 65536) { chunks.push(chunk); size += chunk.length }
        })
        req.on('error', () => {
          if (!res.headersSent) { res.writeHead(500, { 'cache-control': 'no-store' }); res.end() }
        })
        req.on('end', () => {
          recordBody(Buffer.concat(chunks).toString('utf8'))
          void serveState().then(async (answer) => {
            if (res.destroyed) return
            const body = await answer.text()
            res.writeHead(answer.status, {
              'content-type': answer.headers.get('content-type') ?? 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(body)
          }, () => {
            if (!res.headersSent) { res.writeHead(500, { 'cache-control': 'no-store' }); res.end() }
          })
        })
      },
    }), 'ui-settings-general: restart-signal state anonymous exact route')
  })
}

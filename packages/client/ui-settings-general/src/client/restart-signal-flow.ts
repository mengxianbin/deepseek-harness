/**
 * Restart-signal recheck flow: the browser half's single command — ask the
 * Host for the current restart-signal state and publish the delivered
 * judgment (the Host answers its externally collected state file, off-host
 * since offhost-1110 — this half never knew the difference).
 *
 * The flow runs once at start (the page's boot recheck), re-runs whenever the
 * page returns to visibility (design trigger ③), and exposes `recheck` for
 * the connection-reconnect leg of the灯自灭 chain (R6: reconnect → pull
 * → delivery). Failures — network, non-OK status, malformed body — keep the
 * previous published badge and warn once per attempt; so does a fetch that
 * outlives its deadline (the 1107 cache/timeout fix's client leg), so a host
 * stuck answering can never pin this page on a wait.
 *
 * P3 additions, both dark until the host's flag is on: every recheck carries
 * the page's own running-Session count (`runningCount`, the host's automatic
 * fork compares it against its own reading), and a `NEED_ACTIVATE` badge keeps
 * the attestation fresh with a quiet 30s refresh until the state moves on;
 * a `BUILDING` badge rides the same refresh so its timer tooltip's elapsed
 * age stays current (build-timer-tooltip-1101); a `NEED_BUILD` badge rides
 * it too, so a build that starts while the page idles shows up within one
 * cadence even when the host push leg never fires
 * (restart-badge-blindspot-1103).
 */
import { mergeClientRelease, RESTART_SIGNAL_STATE_PATH, resolveRestartSignal, restartSignalActive, type RestartSignalView } from '../restart.ts'

/** Minimal response facts the recheck acts on. */
interface RecheckResponse {
  readonly ok: boolean
  readonly status: number
  json(): Promise<unknown>
}

/** Default cadence of the NEED_ACTIVATE attestation refresh (P3; host freshness window 90s). */
const DEFAULT_REFRESH_MS = 30_000

/** Default ceiling for one recheck fetch: past it the attempt drops into the
 * existing failure path (previous badge kept, one warn), so no host-side hang
 * ever holds the page. Sits above the host route's own 12s deadline — the
 * server's last-judgment fallback normally wins the race, and this is the
 * backstop for a host that stops answering entirely. */
const DEFAULT_TIMEOUT_MS = 15_000

/** Injectable browser surfaces; defaults come from the served page. */
export interface RestartSignalSurfaces {
  /** Same-origin fetch of the recheck route. */
  fetch?: (this: void, input: string, init?: {
    readonly method: string
    readonly body?: string
    readonly headers?: Readonly<Record<string, string>>
  }) => Promise<RecheckResponse>
  /** Page-visibility event target; a visible page rechecks. */
  visibility?: {
    readonly visibilityState: string
    addEventListener(type: 'visibilitychange', listener: () => void): void
    removeEventListener(type: 'visibilitychange', listener: () => void): void
  } | undefined
  /** The page's running-Session count, reported with every recheck (P3 attestation). */
  runningCount?: () => number | undefined
  /** Cadence of the NEED_ACTIVATE attestation refresh in milliseconds; `0` disables it. */
  refreshMs?: number
  /** Ceiling for one recheck fetch in milliseconds; defaults to {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number
  /** Failure sink; defaults to a console warning. */
  warn?: (message: string) => void
}

/** Browser page globals the flow reads when no surfaces are injected. */
interface PageGlobals {
  fetch?: (this: void, input: string, init?: { readonly method: string }) => Promise<RecheckResponse>
  document?: { readonly visibilityState: string } & Pick<NonNullable<RestartSignalSurfaces['visibility']>, 'addEventListener' | 'removeEventListener'>
  console?: Pick<Console, 'warn'>
}

/** The recheck handle: one command plus the visibility-listener lifetime. */
export interface RestartSignalFlow {
  /** Ask the Host to recompute and deliver the signal; a failure keeps the previous badge. */
  recheck(): void
  /** Stop the visibility listener. */
  dispose(): void
}

/**
 * Race one recheck fetch against a deadline: a fetch that never settles
 * rejects into the flow's existing failure path (previous badge kept, one
 * warn) instead of holding the attempt forever. The losing side is an ordinary
 * promise — nothing to abort; the timer is the only cleanup.
 * @param response - The in-flight recheck fetch.
 * @param timeoutMs - Deadline in milliseconds.
 * @returns The response when it lands inside the deadline; rejects at the deadline.
 */
function withDeadline(response: Promise<RecheckResponse>, timeoutMs: number): Promise<RecheckResponse> {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => { reject(new Error(`recheck timed out after ${String(timeoutMs)}ms`)) }, timeoutMs)
    response.then(
      (value) => { clearTimeout(deadline); resolve(value) },
      (error: unknown) => {
        clearTimeout(deadline)
        // fetch rejects with an Error by specification, so a real reason
        // travels on untouched; the wrap only guards an injected surface that
        // rejects with anything else (the flow's catch formats both the same).
        /* v8 ignore next -- fetch rejections are Errors by specification; the wrap is defensive */
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

function defaultSurfaces(): RestartSignalSurfaces {
  const globals = globalThis as PageGlobals
  return {
    ...(globals.fetch === undefined ? {} : { fetch: globals.fetch }),
    visibility: globals.document,
    ...(globals.console === undefined ? {} : { warn: (message: string) => { globals.console?.warn(message) } }),
  }
}

/**
 * Start the recheck flow: publish once at start, then on every return to
 * visibility.
 * @param publish - Sink for each delivered, validated judgment; malformed responses never reach it.
 * @param injected - Test seams replacing the page's fetch, visibility, and warning surfaces.
 * @returns The flow handle; `dispose` removes the visibility listener.
 */
export function startRestartSignalFlow(
  publish: (view: RestartSignalView) => void,
  injected: RestartSignalSurfaces = {},
): RestartSignalFlow {
  const surfaces: RestartSignalSurfaces = { ...defaultSurfaces(), ...injected }
  const fetchImpl = surfaces.fetch
  const warn = surfaces.warn ?? ((message: string) => { (globalThis as PageGlobals).console?.warn(message) })
  const refreshMs = surfaces.refreshMs ?? DEFAULT_REFRESH_MS
  const timeoutMs = surfaces.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let refreshTimer: ReturnType<typeof setInterval> | undefined
  const stopRefresh = (): void => {
    if (refreshTimer !== undefined) clearInterval(refreshTimer)
    refreshTimer = undefined
  }
  const startRefresh = (): void => {
    if (refreshTimer !== undefined || refreshMs <= 0) return
    refreshTimer = setInterval(() => { recheck() }, refreshMs)
  }
  const recheck = (): void => {
    if (fetchImpl === undefined) return
    // The attestation rides along only when the caller supplies a counter;
    // without it the request stays exactly the pre-P3 shape.
    const runningCount = surfaces.runningCount?.()
    const init = typeof runningCount === 'number'
      ? { method: 'POST', body: JSON.stringify({ runningCount }), headers: { 'content-type': 'application/json' } }
      : { method: 'POST' }
    void Promise.resolve()
      .then(() => withDeadline(fetchImpl(RESTART_SIGNAL_STATE_PATH, init), timeoutMs))
      .then(async (response) => {
        if (!response.ok) throw new Error(`recheck answered HTTP ${String(response.status)}`)
        const served = resolveRestartSignal(await response.json())
        if (served === undefined) throw new Error('recheck answered a malformed body')
        // The client axis's activation half is the browser's to judge (待核①):
        // the server sends the served build's release, this page compares its
        // baked identity against it — fail-soft to the server's axis when any
        // half is missing.
        const view = mergeClientRelease(served, {
          commit: process.env.DSH_CLIENT_COMMIT_HASH,
          dirty: process.env.DSH_CLIENT_GIT_DIRTY === 'true',
        })
        publish(view)
        // An activation badge keeps its attestation fresh (the host's fork
        // window is 90s), a BUILDING badge keeps its timer tooltip's
        // elapsed age fresh on the same cadence (build-timer-tooltip-1101),
        // and a NEED_BUILD badge polls so the next state (BUILDING or OK)
        // lands within one cadence even when the host push leg is missed
        // (restart-badge-blindspot-1103); any other pair stops the refresh.
        if (restartSignalActive(view)) startRefresh()
        else stopRefresh()
      })
      .catch((error: unknown) => {
        warn(`[ui-settings-general] restart-signal recheck failed: ${error instanceof Error ? error.message : String(error)}`)
      })
  }
  const visibility = surfaces.visibility
  const onVisible = (): void => {
    if (visibility?.visibilityState !== 'visible') return
    recheck()
  }
  visibility?.addEventListener('visibilitychange', onVisible)
  recheck()
  return {
    recheck,
    dispose: () => {
      visibility?.removeEventListener('visibilitychange', onVisible)
      stopRefresh()
    },
  }
}

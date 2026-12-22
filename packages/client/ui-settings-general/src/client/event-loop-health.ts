/**
 * Event-loop health pull flow (browser half of the settings System-health
 * card): same-origin GETs of the loopback-fenced `GET /api/event-loop/state`
 * probe (design event-loop-monitor-1108 §三.3) and the existing
 * `GET /api/unit-scheduler/state` queue probe, parsed into the card's view
 * shapes. Both fetches are independent and fail soft — an absent or refused
 * probe (the fence answers 403 off-host) publishes `null` for that half, so
 * the card shows a quiet unavailable line instead of a broken face
 * (availability Q4: 面消失 ≠ 面变坏).
 */

/** The event-loop watch probe route (mirrors the host package's STATE_PATH). */
export const EVENT_LOOP_STATE_PATH = '/api/event-loop/state'

/** The unit-scheduler queue probe route the design's contrast card reads. */
export const UNIT_SCHEDULER_STATE_PATH = '/api/unit-scheduler/state'

/**
 * Card refresh cadence while the settings page is open; visibility re-pulls on return.
 * The probe now answers the sampler's rolling trailing-60 s readout
 * (`event-loop-roll-1213`, rewritten every second and overlaid by the host
 * thin shell), so a 5 s pull already yields a reading at most ~5 s stale —
 * the old 10 s cadence no longer buys anything the roll does not.
 */
export const HEALTH_POLL_MS = 5_000

/**
 * Frame-pill hover cadence (`event-loop-roll-1213`): while the pointer rests
 * on the pill, poll at 1 s so the glance chip tracks the live rolling reading.
 */
export const HOVER_POLL_MS = 1_000

/** One sampled window as the probe history carries it. */
export interface EventLoopWindowView {
  at: number
  p50: number | null
  p99: number | null
  max: number | null
  mean: number | null
  elu: number
  over: boolean
  light: 'green' | 'yellow' | 'red' | 'gray'
  /**
   * The window's frame-delay reading for the lamp face; `null` = this window
   * had no readable data (eventloop-nodata-lamp-1129). Optional because
   * pre-gray sampler states predate the key — absence still means "has data".
   */
  dataMs?: number | null
}

/** Cumulative slice-overshoot attribution row. */
export interface SliceAttributionView {
  slice: 'list' | 'migration' | 'zstd' | 'sweep'
  count: number
  worstMs: number
  lastAt: number
}

/** Unattributed spike tally (the design's gray fallback row). */
export interface UnattributedView {
  count: number
  worstMs: number
  lastAt: number
  dumps: number
}

/** One timeline entry: spike / red / recovery / no-data window. */
export interface TimelineEventView {
  at: number
  kind: 'spike' | 'red' | 'recover' | 'unavailable'
  max?: number
  slices?: readonly string[]
  redMs?: number
  /** Probe count that read nothing in the unavailable window (edge-triggered entry). */
  nodata?: number
}

/** The `GET /api/event-loop/state` payload the card renders (host EventLoopState, structural copy). */
export interface EventLoopStateView {
  at: number
  windowSec: number
  p50: number | null
  p99: number | null
  max: number | null
  mean: number | null
  elu: number
  light: 'green' | 'yellow' | 'red' | 'gray'
  /** Current window's frame-delay reading; `null` = no data (gray face `--`). */
  dataMs?: number | null
  consecutiveOver: number
  consecutiveNormal: number
  overWindows: number
  history: readonly EventLoopWindowView[]
  attribution: readonly SliceAttributionView[]
  unattributed: UnattributedView
  events: readonly TimelineEventView[]
}

/** The fields of `GET /api/unit-scheduler/state` the contrast card renders. */
export interface UnitSchedulerStateView {
  at: number
  maxSlots: number
  held: number
  queued: number
  queueOldestMs: number
  waitP95: number
}

/** One card refresh: each half `null` when its probe is absent or refused. */
export interface EventLoopHealthSnapshot {
  eventLoop: EventLoopStateView | null
  scheduler: UnitSchedulerStateView | null
}

/** Minimal shape guard: a probe answer either passes its check or is treated as absent. */
function asView(payload: unknown, check: (value: Record<string, unknown>) => boolean): object | null {
  if (typeof payload !== 'object' || payload === null) return null
  return check(payload as Record<string, unknown>) ? payload : null
}

function parseEventLoop(payload: unknown): EventLoopStateView | null {
  return asView(payload, (value) => {
    if (typeof value.light !== 'string' || !Array.isArray(value.history) || !Array.isArray(value.attribution)) return false
    if (value.light === 'gray') {
      // 无数据态（eventloop-nodata-lamp-1129）：p99 与 dataMs 双 null 才认灰面；
      // 缺 dataMs 键 = 旧格式 state，走下面的数值分支（向后兼容不误判）。
      return value.dataMs === null && value.p99 === null && typeof value.elu === 'number'
    }
    return typeof value.p99 === 'number' && typeof value.max === 'number' && typeof value.elu === 'number'
  }) as EventLoopStateView | null
}

function parseScheduler(payload: unknown): UnitSchedulerStateView | null {
  return asView(payload, value =>
    typeof value.held === 'number' && typeof value.queued === 'number') as UnitSchedulerStateView | null
}

/** Injectable fetch seam; defaults to the page's same-origin fetch. */
export type HealthFetch = (input: string, init?: { readonly method: string }) => Promise<{ ok: boolean; json(): Promise<unknown> }>

async function pullOne<T>(fetchImpl: HealthFetch, path: string, parse: (payload: unknown) => T | null): Promise<T | null> {
  try {
    const response = await fetchImpl(path, { method: 'GET' })
    if (!response.ok) return null
    return parse(await response.json())
  } catch {
    return null
  }
}

/**
 * Pull both probe halves once. Never rejects: a refused fence, a missing
 * route, or a malformed body each degrade their half to `null`.
 * @param fetchImpl - test seam; defaults to the served page's same-origin fetch.
 * @returns the snapshot the card renders.
 */
export async function pullEventLoopHealth(fetchImpl?: HealthFetch): Promise<EventLoopHealthSnapshot> {
  const resolve: HealthFetch = fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const [eventLoop, scheduler] = await Promise.all([
    pullOne(resolve, EVENT_LOOP_STATE_PATH, parseEventLoop),
    pullOne(resolve, UNIT_SCHEDULER_STATE_PATH, parseScheduler),
  ])
  return { eventLoop, scheduler }
}

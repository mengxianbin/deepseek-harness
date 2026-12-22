/** Session Controller adapter for React selector hooks and Slot scope data. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type {
  ISessions,
  SessionBinding,
  SessionListState,
  SessionReference,
  SessionRetainInfo,
  SessionSnapshot,
  SessionSummary,
  UseProjection,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionHealthReport, SessionSealState } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { IJobs, JobView } from '@deepseek-ai/dsh-api-job-controller/client'
import type { ConnectionHandle, ConnectionStateSource } from '@deepseek-ai/dsh-client-connection/client'
// Type-only: pulls the `goal` SessionProjectionMap key merge the wake-up read names.
import type {} from '@deepseek-ai/dsh-goal/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { AccessEffect, RemoteEndpoint } from '@deepseek-ai/dsh-api-remote-access/client'
import { notifySubscribers } from '@deepseek-ai/dsh-client-store'
import { WeakMapWithValues } from '@deepseek-ai/dsh-util-values'
import { standardHookPropName } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  HostObservable,
  KeyedStandardSource,
  MaybeSnapshotSelectorHook,
  RootStandardSourceContribution,
  ScopedStandardSourceBinding,
  SlotScopeAdapter,
  SnapshotSelectorHook,
  StandardSourceBinding,
} from '@deepseek-ai/dsh-client-ui-slots'
// Type-only service merge for ctx.slots.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { renderSessionArea } from './session-provider.tsx'

/** Selector hook over the Session Controller list and current selection. */
export type UseSessions = SnapshotSelectorHook<SessionListState>
/** Selector hook over one Session's lifecycle and control state. */
export type SessionSnapshotSelector = SnapshotSelectorHook<SessionSnapshot>
/** Public name for the Session lifecycle selector hook. */
export type UseSession = SessionSnapshotSelector

/** Common identity carried by every Session-scoped pending interaction. */
export interface SessionPendingInteractionBase {
  /** Opaque request identity; a replacement request must use a new key. */
  readonly key: string
  /** Domain-owned presentation discriminator. */
  readonly kind: string
  /** Session whose UI can answer this interaction. */
  readonly sessionId: SessionId
}

/** Declaration-merged map of domain keys to their pending-interaction values. */
export interface SessionPendingInteractionMap {}

/** Union of every pending-interaction value contributed by the assembled Client. */
export type SessionPendingInteraction =
  [keyof SessionPendingInteractionMap] extends [never]
    ? SessionPendingInteractionBase
    : SessionPendingInteractionMap[keyof SessionPendingInteractionMap]

/** How an observed stop ended: a failed run acknowledges differently from a clean one. */
export type SessionCompletionOutcome = 'completed' | 'failed'

/** Whether one roster row counts toward a Session's active-job mark: its own live job (`running`/`stopping`). */
function countsAsActiveOwnJob(job: JobView, sessionId: SessionId): boolean {
  // A roster also carries every unowned job; those belong to no Session row.
  // The live-status vocabulary mirrors JobListAction's dot state in ui-jobs.
  return job.owner === sessionId && (job.status === 'running' || job.status === 'stopping')
}

/** Whether the connection currently withholds confirmation of row status (outage or reconnect). */
function isConnectionStale(state: string | undefined): boolean {
  return state === 'disconnected' || state === 'connecting'
}

/**
 * Whether a list-pull divergence's own snapshot says the stop it observed
 * ended failed: a passive read carries the durable verdict a dead Host never
 * got to frame — an open turn nothing closed (被打断未重开红点, ruling
 * 2026-11-02) or a failed `lastTurnOutcome` (任务已停止红点 2026-11-01 /
 * 中止统一红 2026-11-04). Absent both, the row shows a clean end and the stop
 * records green like any other observation. Deliberately NOT consulted for a
 * status-frame stop: there the in-memory observation outranks an older durable
 * interruption (绿点耐久, ruling 2026-11-01).
 * @param row - the fresh list row the divergence read the running flip from.
 * @returns whether the snapshot itself judges the stop failed.
 */
function listRowStopFailed(row: SessionSummary | undefined): boolean {
  const values = row?.projectionValues
  if (values === undefined) return false
  // 缺口 H (statusdot-gap-h-1122): a turn its parent stopped on purpose is
  // not a stop that failed — 主动中止不入红 (入队判据表 §4.1, pure-worker-design
  // 1123 §4.1「主动中止 = 不入」). The abort cause rides the row through the
  // `deliberateStop` projection, so this lifts only the case we asked for;
  // every other abort keeps its red (统一红裁定 2026-11-04).
  if (values.deliberateStop != null) return false
  const kind = values.lastTurnOutcome?.kind
  return values.turnBoundary?.openTurnStartSeq != null
    || kind === 'error' || kind === 'interrupted' || kind === 'aborted'
}

/**
 * Silence after which one Session's status is flagged unconfirmable: twice the
 * Host's heartbeat cadence (collab step2 §4.2), so a dropped frame heals within
 * one interval and only a missed sweep shows a ring.
 */
export const SESSION_HEARTBEAT_STALE_MS = 30_000

/** Re-fold cadence of the status snapshot, so an elapsed-time flag can flip without an unrelated event. */
const SESSION_HEARTBEAT_TICK_MS = 5_000

/** Independent UI status facts for one Session identity. */
export interface SessionStatus {
  /** Latest known running state; absent until a baseline or event establishes it. */
  readonly running: boolean | undefined
  /** Highest-precedence domain request currently awaiting user interaction. */
  readonly pendingInteraction: SessionPendingInteraction | undefined
  /** Whether an observed stop outside the main view still needs acknowledgement. */
  readonly completionUnread: boolean
  /** Outcome of that unread stop; present exactly while `completionUnread` is true. */
  readonly completionOutcome?: SessionCompletionOutcome
  /**
   * The failed stop was a shutdown cutting work off mid-flight
   * (session-status-icon-redesign-1118 §三): the Host died with this Session's
   * own open turn, a subagent child, or a background job still running, so an
   * all-clean green would report work that is gone. Present exactly while
   * `completionOutcome` is `'failed'` and the cause is the cut; an ordinary
   * turn failure omits it and keeps the row's default label — the sub-reason
   * rides the hover card only, never the dot (红点不带子原因).
   */
  readonly completionInterrupted?: true
  /**
   * This Session's last turn was stopped **on purpose by its parent Session**
   * (缺口 H statusdot-gap-h-1122): the row lights nothing — 主动中止不入红 —
   * and this flag is what the hover card names the stop by, so it stays
   * visible without borrowing the red face. Absent for every other end.
   */
  readonly deliberateStop?: true
  /**
   * Composition of this row's stopped subagent children (缺口 H): how many
   * ended clean, how many were stopped on purpose, how many failed. Present
   * only while at least one child was deliberately stopped — the fact the
   * aggregate would otherwise swallow (状态折叠的结果构成不可见, 回执 Q-b).
   */
  readonly childComposition?: {
    readonly done: number
    readonly stopped: number
    readonly failed: number
  }
  /**
   * Live background jobs this Session owns; present exactly while the count is
   * positive. A framed roster settles it (an empty framed roster clears it); an
   * unframed roster gap — the row's watch released on unmount, a dead
   * generation — keeps the last framed count, so a remounted row repaints it
   * before the reopened stream's first frame lands.
   */
  readonly activeJobCount?: number
  /**
   * A durable, still-owed goal is on the books while the Session is stopped —
   * the wake-up weak mark. Present exactly while a list row carries a `goal`
   * projection value whose phase is not `complete` and `running` is observed
   * false; clears when the Session runs, the goal leaves the books or
   * completes, or the Session is removed.
   */
  readonly pendingWakeup?: true
  /**
   * The status itself could not be confirmed: the connection is down or
   * reconnecting, so the snapshot on display may be stale. Present for every
   * row while the connection withholds confirmation, absent otherwise.
   */
  readonly statusStale?: true
  /**
   * The Host's periodic status heartbeat stopped arriving for this Session
   * (collab step2 §4.2): the shown status is the last one that did arrive and
   * can no longer be confirmed. Present for the stale Session alone, absent
   * while heartbeats keep arriving — and never for a row that has received no
   * frame at all in this connection (collab step4b 件E: a never-run idle row's
   * baseline is "nothing to confirm", not "unconfirmable").
   */
  readonly heartbeatStale?: true
  /**
   * Rounded seconds since the last confirmed Host frame behind `heartbeatStale`
   * (collab step3 §5.1: the hover names how long the shown last-known state has
   * gone unconfirmable). Re-folded on the heartbeat tick, so the age counts up
   * without any other event.
   */
  readonly heartbeatStaleSeconds?: number
  /**
   * The user opened this Session's row (点名) while its signals were showing, a
   * pure observation with zero state side effects (collab step1 §2.6, step3
   * §四): the signals stay lit and only this secondary row-end check records
   * "I saw it". Drops the moment any signed fact changes — a new event clears
   * the read mark automatically.
   */
  readonly readMarked?: true
  /**
   * The Session's latest done receipt (collab step2 §二 亮灯层, step4b 件A):
   * the Host folds `deliverables/receipt` from the transcript, so the 待收讫
   * light survives refreshes and restarts; the board row `[x]` stays the
   * authority layer. Carried with its 判据自证 for the hover card.
   */
  readonly deliverableReceipt?: SessionDeliverableReceipt
  /**
   * The Host's latest archive-seal verdict for this Session
   * (seal-light-host-state-1109 裁点2A/3A): pushed on `api-session/status`
   * frames, reconciled against `SessionSummary.projections.seal` on every
   * list read, and re-sent by the Host's 15s sweep — the status icon's three
   * insurances applied to the row lamp's channel. Absent while the Host holds
   * no verdict (registering unit absent or no record folded yet).
   */
  readonly seal?: SessionSealState
}

/** One Session's latest done receipt as the UI status carries it (collab step2 §二). */
export interface SessionDeliverableReceipt {
  /** 验章 attribute: AI 初验通过, or an exception awaiting a human ruling. */
  readonly verdict: 'pass' | 'exception'
  /** One-line 判据自证 the Session declared at close-out. */
  readonly summary: string
  /** Structured evidence anchors (commit hashes, gate names); absent when none were supplied. */
  readonly evidence?: readonly string[]
}

/**
 * 安康位 state as the UI carries it (collab step3 §3.3/§5.2, step4b 接力批2
 * 件C5): the shield badge reads the Host sweep's three-invariant audit, and
 * the frame's own silence becomes a signal about the shield itself.
 */
export interface SessionHealthState {
  /** The Host's latest sweep audit; absent until the first frame lands. */
  readonly report: SessionHealthReport | undefined
  /**
   * The health frames stopped arriving (step3 §5.2 执法者纪律, 自指
   * fail-closed): more than twice the Host sweep cadence since the last one —
   * or since this client subscribed, so a page load never rings for a Host
   * that is simply between sweeps. The shield keeps the last known verdict
   * painted under the ring (未知不吞已知) and counts the interruption up.
   */
  readonly stale?: true
  /** Rounded seconds since the last confirmed frame behind `stale`. */
  readonly staleSeconds?: number
}

/** Selector hook over the 安康位 shield state. */
export type UseSessionHealth = SnapshotSelectorHook<SessionHealthState>

/**
 * Silence after which the 安康位 frame is flagged unreadable: twice the
 * Host's sweep cadence (15s, `SESSION_STATUS_SWEEP_MS`) — the same 2×
 * relationship the per-Session heartbeat ring uses (step3 §5.1/§5.2).
 */
export const SESSION_HEALTH_STALE_MS = 30_000

/** Current UI status indexed by Session identity. */
export type SessionStatusSnapshot = ReadonlyMap<SessionId, SessionStatus>
/** Selector hook over the unified Session UI status snapshot. */
export type UseSessionStatus = SnapshotSelectorHook<SessionStatusSnapshot>

/** Selector hook for explicit or surrounding-Provider Session reference counts. */
export interface UseSessionRetainInfo {
  /**
   * Read the complete retain information for an explicit Session identity.
   * @param sessionId - Session identity to inspect without retaining it.
   * @returns current local reference counts, or absence while the source is unavailable.
   */
  (sessionId: SessionId): SessionRetainInfo | undefined
  /**
   * Select from the retain information for an explicit Session identity.
   * @param sessionId - Session identity to inspect without retaining it.
   * @param selector - projection over the current value.
   * @param equal - optional selected-value equality.
   * @returns selected value.
   */
  <Selected>(
    sessionId: SessionId,
    selector: (value: SessionRetainInfo | undefined) => Selected,
    equal?: (left: Selected, right: Selected) => boolean,
  ): Selected
  /**
   * Select from the surrounding Provider's Session retain information.
   * @param selector - projection receiving absence outside a Session binding.
   * @param equal - optional selected-value equality.
   * @returns selected value.
   */
  <Selected>(
    selector: (value: SessionRetainInfo | undefined) => Selected,
    equal?: (left: Selected, right: Selected) => boolean,
  ): Selected
}

/** Publish one pending interaction and define how plugin teardown delegates it. */
export type PendingInteractionPublisher<T extends SessionPendingInteractionBase> = (
  interaction: T,
  delegate: () => Promise<void>,
) => () => void

interface PendingInteractionEntry<T> {
  readonly interaction: T
  readonly delegate: () => Promise<void>
}

class PendingInteractionDomain<T extends SessionPendingInteractionBase> {
  private readonly values = new Map<string, PendingInteractionEntry<T>>()

  constructor(
    readonly precedence: (interaction: T) => number,
    private readonly changed: () => void,
  ) {}

  valuesSnapshot(): readonly T[] {
    return [...this.values.values()].map(entry => entry.interaction)
  }

  publish(interaction: T, delegate: () => Promise<void>): () => void {
    if (this.values.has(interaction.key)) {
      throw new Error(`ui-session: duplicate pending interaction key '${interaction.key}'`)
    }
    this.values.set(interaction.key, { interaction, delegate })
    this.changed()
    let active = true
    return () => {
      if (!active) return
      active = false
      if (!this.values.delete(interaction.key)) return
      this.changed()
    }
  }

  /** Remove every pending value and return the operations that settle their owners. */
  release(): readonly (() => Promise<void>)[] {
    const delegates = [...this.values.values()].map(entry => entry.delegate)
    this.values.clear()
    return delegates
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotScopeTargetMap {
    session: SessionReference
  }

  interface GlobalStandardProps {
    /** Session list and current selection. */
    useSessions: UseSessions
    useSessionRetainInfo: UseSessionRetainInfo
    /** Whether the current Peer may call `action` on one Session resource. */
    useSessionAccess: (sessionId: SessionId, action: RemoteEndpoint) => boolean
    /**
     * Keep one Session's background-job roster current while its row renders;
     * the roster feeds `SessionStatus.activeJobCount`. Rows call it on mount
     * and release on unmount; reference-counted, a no-op when the bundle
     * carries no jobs service. Optional: a composition without ui-session's
     * root props (direct-render tests, minimal assemblies) simply lacks it.
     */
    watchSessionJobs?: (sessionId: SessionId) => () => void
    /**
     * The 安康位 shield state (collab step3 §3.3, step4b 接力批2 件C5): the
     * sidebar top strip's shield badge and the queue segment's auto cut-in
     * alert read it. Optional: a composition without ui-session's root props
     * (direct-render tests, minimal assemblies) simply lacks it.
     */
    useSessionHealth?: UseSessionHealth
  }

  interface SessionStandardProps {
    /** Current Session lifecycle and control state. */
    useSession: SessionSnapshotSelector
    /** Current Session identity. */
    sessionId: SessionId
    /** Host-computed projection values addressed by projection key. */
    useProjection: UseProjection
    /** Whether the current Peer may call `action` on this Session resource. */
    useAccess: (action: RemoteEndpoint) => boolean
  }

  interface SessionMaybeStandardProps {
    /** Current Session state, absent while no Session is selected. */
    useSession: MaybeSnapshotSelectorHook<SessionSnapshot>
    /** Current Session identity, absent while no Session is selected. */
    sessionId: SessionId | undefined
    /** Host-computed projection values; every key is absent without a Session. */
    useProjection: UseProjection
    /** The bound Session's access answer; `undefined` without a Session, which callers treat as not allowed. */
    useAccess: (action: RemoteEndpoint) => boolean | undefined
  }
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    mainView: unknown
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Session Controller adapter and session-scoped source registry. */
    uiSession: UiSessionService
  }
}

/**
 * Type of `ctx.uiSession`: the {@link UiSession} service plus the sub-services other Client packages provide beneath
 * it. A package declares its sub-service `x`, provided as the Cordis service `uiSession.x` and read as
 * `ctx.uiSession.x`, by merging a member into this interface; Typert analysis rejects members merged into the class.
 */
export interface UiSessionService extends UiSession {}

type SessionSourceRoster = readonly string[] | undefined
type StandardMemberKind = 'hook' | 'keyed hook' | 'prop'

type SessionSourceRecord<Roster extends SessionSourceRoster, Value> =
  Roster extends readonly string[] ? Readonly<Record<Roster[number], Value>> : never

/** Bare values produced by one Session-scoped source contribution. */
export interface SessionSourceContribution<
  Hooks extends SessionSourceRoster = SessionSourceRoster,
  KeyedHooks extends SessionSourceRoster = SessionSourceRoster,
  Props extends SessionSourceRoster = SessionSourceRoster,
> {
  readonly hooks?: SessionSourceRecord<Hooks, HostObservable<unknown>>
  readonly keyedHooks?: SessionSourceRecord<KeyedHooks, KeyedStandardSource>
  readonly props?: SessionSourceRecord<Props, unknown>
}

/** Static roster and per-Session resolver for one standard-props contribution. */
export interface SessionSourceDescriptor<
  Hooks extends SessionSourceRoster = SessionSourceRoster,
  KeyedHooks extends SessionSourceRoster = SessionSourceRoster,
  Props extends SessionSourceRoster = SessionSourceRoster,
> {
  readonly hooks?: Hooks
  readonly keyedHooks?: KeyedHooks
  readonly props?: Props
  /**
   * Resolve every declared member for one Session binding.
   * @param binding - Controller-owned Session binding.
   * @returns all declared bare sources and stable props.
   */
  resolve(binding: SessionBinding): SessionSourceContribution<
    NoInfer<Hooks>,
    NoInfer<KeyedHooks>,
    NoInfer<Props>
  >
}

interface RuntimeSessionSourceContribution {
  readonly hooks?: Readonly<Record<string, HostObservable<unknown>>>
  readonly keyedHooks?: Readonly<Record<string, KeyedStandardSource>>
  readonly props?: Readonly<Record<string, unknown>>
}

interface RuntimeSessionSourceDescriptor {
  readonly hooks?: readonly string[]
  readonly keyedHooks?: readonly string[]
  readonly props?: readonly string[]
  resolve(binding: SessionBinding): RuntimeSessionSourceContribution
}

type RuntimePendingDomain = PendingInteractionDomain<SessionPendingInteractionBase>

interface MaterializedBinding {
  readonly owner: SessionBinding
  readonly source: BindingSource
  readonly release: () => void
}

interface BindingSource extends HostObservable<StandardSourceBinding> {
  value: StandardSourceBinding
  readonly listeners: Set<() => void>
}

const BUILTIN_SOURCE = {
  hooks: ['session'],
  keyedHooks: ['projection'],
  props: ['sessionId'],
  resolve: binding => ({
    hooks: { session: binding.session },
    keyedHooks: { projection: key => binding.session.projections.faceOf(key) },
    props: { sessionId: binding.sessionId },
  }),
} satisfies SessionSourceDescriptor<
  readonly ['session'],
  readonly ['projection'],
  readonly ['sessionId']
>

/** One row's roster watch registered before the jobs service resolved. */
interface PendingRowWatch {
  /** The Session whose roster the caller wants mirrored. */
  readonly sessionId: SessionId
  /** Whether the caller still holds the watch (released before the service arrived). */
  active: boolean
  /** The live release, once {@link UiSession.attachJobs} started the watch. */
  release: (() => void) | undefined
}

/** Session-scoped source roster and renderer adapter. */
export class UiSession extends Service {
  private readonly descriptors: RuntimeSessionSourceDescriptor[] = [
    BUILTIN_SOURCE,
  ]
  private readonly bindings = new WeakMapWithValues<SessionBinding, MaterializedBinding>()
  private readonly absent: BindingSource
  private readonly current: BindingSource
  private readonly pendingDomains: RuntimePendingDomain[] = []
  private pendingSnapshot: ReadonlyMap<SessionId, SessionPendingInteractionBase> = new Map()
  /**
   * The host's objective blocked-on-the-user kinds, carried by status events:
   * card-free attention facts that fill sessions no pending domain holds, so
   * an unanswered question stays amber across views, tabs, and read receipts
   * until it settles (2026-10-28 design ruling: attention never rides read state).
   */
  private readonly attention = new Map<SessionId, string>()
  private readonly running = new Map<SessionId, boolean>()
  /**
   * The Host's latest archive-seal verdict per Session
   * (seal-light-host-state-1109): filled by status-frame arg4 (推 + sweep
   * 重播) and reconciled from `SessionSummary.projections.seal` on list reads
   * (对账腿) — the same three-insurance shape `running`/`attention` ride.
   * A frame without the arg clears the row: the Host then holds no verdict.
   */
  private readonly seals = new Map<SessionId, SessionSealState>()
  /**
   * Wall-clock of the most recent Host status frame for each Session — an
   * `api-session/status` event and nothing else (collab step2 §4.2
   * 「last-帧时刻」). Drives the per-Session heartbeat staleness flag: past
   * the interval the shown status is the last one heard and can no longer be
   * confirmed. List reads never arm it (collab step4b 件E, A案): the Host
   * sweep only re-sends status for Sessions it has already published status
   * for, so arming off a list row would ring idle rows 30s after every load
   * while nothing is unread — noise that reads "unconfirmable" over "nothing
   * to confirm". The clock belongs to one connection epoch: an outage clears
   * the whole map (see the connection subscription), because a timestamp
   * heard on the dead transport cannot confirm status on the new one and,
   * after a Host restart, the memory-only sweep set may never re-send for an
   * idle row — carrying it across the outage would ring that row forever.
   */
  private readonly lastStatusAt = new Map<SessionId, number>()
  private readonly unreadStops = new Map<SessionId, SessionCompletionOutcome>()
  /**
   * What the durable `lastTurnOutcome` said at the moment each remembered
   * stop was recorded (statusdot-falsered-1214). A stop marked failed while
   * the projection still showed something else is refutable: when the clean
   * durable end lands afterwards, the projection is the fresher fact and the
   * stale red goes with it. A stop marked failed with the projection already
   * clean stays red — that is the live verdict (点名不改态 / 崩溃中断) the
   * 2026-11-01 rank order protects.
   */
  private readonly stopDurableKind = new Map<SessionId, string | undefined>()
  private readonly observedFailures = new Set<SessionId>()
  /**
   * Stops remembered before the catalog baseline (幽灵停记): the frame leg
   * `previous === undefined && beforeBaseline` (see {@link observeRunning})
   * inferred a stop this page never watched happen — no turn ran under it,
   * so the memory carries none of 绿点耐久's live-observation rank (ruling
   * 2026-11-01, whose premise is "the in-memory stop is the live fact").
   * Membership is consumed by the landing leg in `reconcileStatus` (落地
   * 对账): the moment the row lands present, its durable verdict owns the
   * outcome, and a phantom 'completed' must not outrank a durable red
   * (幽灵停记压红, row-status-ghost-1114).
   */
  private readonly phantomStops = new Set<SessionId>()
  /**
   * Jobs pinned at the moment the connection went stale
   * (session-status-icon-redesign-1118 §三, job leg): the roster keeps its
   * last-known state through an outage, so the way-in snapshot is the only
   * read of "what was still in flight when the Host could have died". Each
   * pin holds the roster array it was taken against, so a later fold only
   * adjudicates once a fresh frame has actually replaced that roster — a
   * stale pre-rebaseline view never answers for the Host.
   */
  private readonly outageJobs = new Map<SessionId, { roster: readonly JobView[]; jobs: Set<JobView['id']> }>()
  /**
   * Sessions whose pinned jobs vanished without a settlement after an outage —
   * the 停机打断 half of the aggregate red (green = turn + subagents + jobs all
   * clean). The value holds the convicted job ids so a fresh framed roster
   * carrying one back retracts exactly that verdict (job再现即清,
   * statusdot-falsered-1214): a deterministic job id re-registering after the
   * Host restart falsifies「killed with the Host」for that job, while a
   * co-convicted job still missing keeps the red. Cleared when the Session
   * runs again (a rerun is the legal channel, same as `unreadStops`) and when
   * the row leaves the catalog. In-memory by design: the roster that proves
   * the kill lives only while this page does.
   */
  private readonly interruptedJobs = new Map<SessionId, Set<JobView['id']>>()
  /**
   * Row-held roster watches per Session (reference-counted through
   * {@link UiSession.watchSessionJobs}): a roster gap only reads as a killed
   * job while a rendered row still watches that roster — an unmounted row's
   * released stream is an unknown, not a verdict.
   */
  private readonly rowJobWatches = new Map<SessionId, number>()
  /**
   * Last framed live-job count per Session — the count a framed roster proved,
   * held until another frame settles it. An unframed roster absence proves
   * nothing: the row's watch releases on unmount (a sidebar collapse unmounts
   * every row, so `rowsDropped` clears the roster and its framed mark) and a
   * dead generation leaves the same gap, so the last framed count stands
   * instead of folding to zero. A row remounting on sidebar re-expand paints
   * its spinner from this map before the reopened stream's first frame lands;
   * the next framed roster (empty or not) overwrites it authoritatively.
   * Retired with the row's other per-Session facts when the Session leaves the
   * catalog.
   */
  private readonly activeJobCounts = new Map<SessionId, number>()
  /**
   * Read marks (已阅勾标): set when a row becomes the main view while showing
   * signals — the pure-observation receipt of collab step3 §四's read-mark
   * ruling (点名不改态; the check is a secondary row-end glyph, never a signal
   * clearer). The value is the signed-fact signature at mark time; a later
   * signature mismatch drops the mark, so a new event clears it automatically.
   */
  private readonly readMarks = new Map<SessionId, string>()
  /** Rows whose main-view entry just happened; the next snapshot folds them into read marks. */
  private readonly pendingReadMarks = new Set<SessionId>()
  /** Main-view identities as of the last reconcile; membership transitions arm a read mark. */
  private readonly knownMainIds = new Set<SessionId>()
  private statusSnapshot: SessionStatusSnapshot = new Map()
  private readonly statusListeners = new Set<() => void>()
  private readonly pendingListeners = new Set<() => void>()
  private mainRetainId: SessionId | undefined
  private disposeMainRetain = (): void => {}
  private active = true
  /**
   * Fork status engine's raw table: running, pending interaction, completion
   * reminders, and the rich per-Session facts (outcome, jobs, heartbeat, read
   * mark, deliverable receipt, seal) this controller derives. The
   * `ui-session-status` face captures it in `apply()` and folds it into the
   * published union; with that plugin absent the dotted lookup falls through
   * to this field and the raw table is itself the `uiSession.sessionStatus`
   * service.
   */
  readonly sessionStatus: HostObservable<SessionStatusSnapshot> = {
    getSnapshot: () => this.statusSnapshot,
    subscribe: (listener) => {
      this.statusListeners.add(listener)
      return () => { this.statusListeners.delete(listener) }
    },
  }
  /**
   * Read-only view of every Session's highest-precedence pending interaction. The snapshot keeps its
   * reference until an effective request changes; a throwing listener is reported without stopping later listeners.
   */
  readonly pendingInteractions: HostObservable<ReadonlyMap<SessionId, SessionPendingInteraction>> = {
    getSnapshot: () => this.pendingSnapshot,
    subscribe: (listener) => {
      this.pendingListeners.add(listener)
      return () => { this.pendingListeners.delete(listener) }
    },
  }
  /**
   * The Host's latest 安康位 audit and the wall-clock of the frame that
   * carried it (step4b 接力批2 件C5). The clock arms when the subscription
   * installs, so a fresh page waits one grace window before calling the
   * chain unreadable; every frame — changed or not — re-arms it.
   */
  private healthReport: SessionHealthReport | undefined
  private lastHealthFrame = ''
  private lastHealthAt = Date.now()
  private healthSnapshot: SessionHealthState = { report: undefined }
  private readonly healthListeners = new Set<() => void>()
  /** Root source over the 安康位 shield facts (last audit plus self-staleness). */
  readonly sessionHealth: HostObservable<SessionHealthState> = {
    getSnapshot: () => this.healthSnapshot,
    subscribe: (listener) => {
      this.healthListeners.add(listener)
      return () => { this.healthListeners.delete(listener) }
    },
  }
  /** Renderer-facing adapter for `session` and `session-maybe` scopes. */
  readonly adapter: SlotScopeAdapter
  /** The jobs service once resolved; an assembly may provide it after this plugin applies. */
  private jobs?: IJobs
  /** State subscription armed by {@link UiSession.attachJobs}; replaced on re-attach, torn down with the controller. */
  private disposeJobsState?: () => void
  /** Row watchers registered while the jobs service was still unresolved. */
  private readonly pendingRowWatches = new Set<PendingRowWatch>()

  /**
   * @param ctx - Client root context.
   * @param sessions - Controller-owned Session object layer.
   * @param jobs - Read-only background-job rosters, when they are already
   *   resolvable; an assembly that provides them later adopts them through
   *   {@link UiSession.attachJobs} instead of staying count-less forever.
   * @param connectionState - Connection recovery state; absent outside a connected assembly.
   */
  constructor(
    ctx: Context,
    private readonly sessions: ISessions,
    jobs?: IJobs,
    private readonly connectionState?: ConnectionStateSource,
  ) {
    super(ctx, 'uiSession')
    this.absent = createBindingSource(this.materializeAbsent())
    this.current = createBindingSource(this.absent.value)
    this.adapter = {
      current: this.current,
      bindingSource: target => this.bindingSource(target),
      renderArea: renderSessionArea,
    }

    ctx.effect(() => {
      const disposeList = sessions.list.subscribe(() => { this.publishMain() })
      const disposeStatus = sessions.list.subscribe(() => { this.reconcileStatus() })
      const disposeRemoteStatus = ctx.remote.$on('api-session/status', (sessionId, running, attention, seal) => {
        // One frame is one heartbeat for the row (collab step2 §4.2
        // 「last-帧时刻」): the clock arms here, at the frame's receipt and
        // before any fold, so an unchanged frame still proves the Host is
        // alive for this Session. This is the ONLY arming site — the
        // list-pull legs never arm (collab step4b 件E) and an outage resets
        // the whole epoch (connection subscription below).
        this.lastStatusAt.set(sessionId, Date.now())
        this.observeRunning(sessionId, running)
        this.observeAttention(sessionId, attention)
        this.observeSeal(sessionId, seal)
      })
      const disposeRemoteError = ctx.remote.$on('api-session/error', (sessionId) => {
        this.observeFailure(sessionId)
      })
      // The 安康位 frame (step4b 接力批2 件C5): one audit per Host sweep
      // cadence; the subscription start arms the self-staleness clock.
      const disposeRemoteHealth = ctx.remote.$on('api-session/health', (report: SessionHealthReport) => {
        this.observeHealth(report)
      })
      // Optional read-only sources: their snapshot changes re-fold the status
      // facts that read them (job counts, the stale flag). The jobs side arms
      // through `attachJobs` — in an assembled composition the service can
      // resolve after this effect has already run.
      // An outage ends the status-frame epoch (`lastStatusAt`): a timestamp
      // heard on the dead transport cannot confirm status on the new one, and
      // after a Host restart the memory-only sweep set may never re-send for
      // an idle row (attention-dot-reverify-1031 候选①) — carrying the old
      // clocks over would ring every armed row forever (the long-lived tab's
      // phantom rings). Clear on the way into an outage and on the way out:
      // every row re-baselines exactly like a fresh load (collab step4b 件E,
      // A案) and re-arms on its first frame of the new epoch.
      let epochState = this.connectionState?.getSnapshot()
      const disposeConnection = this.connectionState?.subscribe(() => {
        const state = this.connectionState?.getSnapshot()
        if (isConnectionStale(state) || isConnectionStale(epochState)) this.lastStatusAt.clear()
        // Way into an outage: pin the jobs still in flight, so the roster's
        // post-reconnect refresh can tell a job the Host killed from one that
        // merely settled while the page was deaf (停机打断, aggregate red).
        if (isConnectionStale(state) && !isConnectionStale(epochState)) this.snapshotOutageJobs()
        epochState = state
        this.publishStatus()
      })
      // Heartbeat staleness is a function of elapsed time, so it needs a tick
      // of its own: without one a quiet Host would only surface on the next
      // unrelated event. publishStatus de-duplicates, so an idle tick costs a
      // comparison per row. The 安康位 shield's staleness rides the same tick
      // (one 5s fold per surface, no second timer).
      const heartbeatTick = setInterval(() => { this.publishStatus(); this.publishHealth() }, SESSION_HEARTBEAT_TICK_MS)
      this.publishMain()
      this.reconcileStatus()
      this.publishHealth()
      return () => {
        this.active = false
        clearInterval(heartbeatTick)
        disposeList()
        disposeStatus()
        disposeRemoteStatus()
        disposeRemoteError()
        disposeRemoteHealth()
        this.disposeJobsState?.()
        disposeConnection?.()
        this.disposeMainRetain()
        const records = [...this.bindings.values]
        this.bindings.clear()
        for (const record of records) record.release()
      }
    }, 'ui-session: Session binding projection')

    if (jobs !== undefined) this.attachJobs(jobs)
  }

  /**
   * Adopt the jobs service the moment it exists, whenever that is. An
   * assembled composition resolves `jobs` behind its own fiber, whose inject
   * gate (`remote.job`) can trail this plugin's — so the one-shot read at
   * apply time legitimately sees nothing, and without this late adoption the
   * roster fold and every row's ⚙ⁿ stay dark for the page's lifetime
   * (green-dot-jobs-bug-1101: the green ③ mark outranked a ② signal that
   * never arrived).
   * @param jobs - the client jobs service to fold counts and stream rosters through.
   */
  attachJobs(jobs: IJobs): void {
    if (this.jobs === jobs) return
    this.jobs = jobs
    this.disposeJobsState?.()
    this.disposeJobsState = jobs.state.subscribe(() => { this.resolveOutageJobs(); this.reconcileInterruptedJobs(); this.publishStatus() })
    for (const pending of [...this.pendingRowWatches]) {
      this.pendingRowWatches.delete(pending)
      if (pending.active) pending.release = jobs.watchRows(pending.sessionId)
    }
    this.resolveOutageJobs()
    this.reconcileInterruptedJobs()
    this.publishStatus()
  }

  /**
   * Keep one Session's background-job roster current for as long as the caller
   * (a rendered Session row) holds the release. Reference-counted by the
   * client jobs service, so a row and the open session's header panel share
   * one stream; a row mounting before the jobs service resolves keeps its
   * watch pending and starts it on {@link UiSession.attachJobs}, and a
   * caller whose assembly never carries jobs still gets a working release.
   * @param sessionId - Session whose owned live jobs feed `activeJobCount`.
   * @returns the release for this watcher.
   */
  watchSessionJobs(sessionId: SessionId): () => void {
    this.rowJobWatches.set(sessionId, (this.rowJobWatches.get(sessionId) ?? 0) + 1)
    const jobs = this.jobs
    const stopWatch = jobs !== undefined
      ? jobs.watchRows(sessionId)
      : (() => {
        const pending: PendingRowWatch = { sessionId, active: true, release: undefined }
        this.pendingRowWatches.add(pending)
        return () => {
          const release = pending.release
          if (release !== undefined) {
            pending.release = undefined
            release()
            return
          }
          pending.active = false
          this.pendingRowWatches.delete(pending)
        }
      })()
    let released = false
    return () => {
      if (released) return
      released = true
      const count = (this.rowJobWatches.get(sessionId) ?? 1) - 1
      if (count <= 0) this.rowJobWatches.delete(sessionId)
      else this.rowJobWatches.set(sessionId, count)
      stopWatch()
    }
  }

  /**
   * Pin every Session's in-flight jobs at the moment the connection goes
   * stale (停机打断 job leg): the roster freezes at its last-known state, so
   * this way-in read is the only record of what a Host restart would kill.
   */
  private snapshotOutageJobs(): void {
    const rows = this.jobs?.state.getSnapshot().rows
    if (rows === undefined) return
    for (const [key, views] of Object.entries(rows)) {
      const id = key as SessionId
      const active = views.filter(job => countsAsActiveOwnJob(job, id))
      if (active.length > 0) {
        this.outageJobs.set(id, { roster: views, jobs: new Set(active.map(job => job.id)) })
      }
    }
  }

  /**
   * Settle the pinned jobs against a roster the Host refreshed after the
   * outage: a fresh frame that still carries the job proves it survived, a
   * terminal row proves it settled, and a frame that lost it while a rendered
   * row still watches the roster proves the Host killed it — record the
   * interruption. Runs only once the connection confirms again and only on a
   * roster that actually changed since the pin, so neither a stale
   * pre-rebaseline view nor a released (unwatched) stream ever adjudicates;
   * every unknown keeps the pin and stays fail-open.
   */
  private resolveOutageJobs(): void {
    if (this.outageJobs.size === 0) return
    if (isConnectionStale(this.connectionState?.getSnapshot())) return
    const snapshot = this.jobs?.state.getSnapshot()
    if (snapshot === undefined) return
    const rows = snapshot.rows
    for (const [id, pin] of [...this.outageJobs]) {
      if ((this.rowJobWatches.get(id) ?? 0) <= 0) continue
      const roster = rows[String(id)]
      if (roster === pin.roster) continue
      // An absent key means "no frame has ever arrived for this session" only
      // when no generation has delivered one either: a dead generation drops
      // the key wholesale (statusdot-falsered-1214), and convicting a pinned
      // job on that transitional absence lit「停机打断」red on rows whose Host
      // held zero failure facts. Authoritative emptiness arrives framed
      // (empty set stored as absent key + framed mark), so only a framed
      // absence may adjudicate; everything else keeps the pin, fail-open.
      if (roster === undefined && !snapshot.framed.has(String(id))) continue
      const remaining = new Set<JobView['id']>()
      const missing = new Set<JobView['id']>()
      for (const jobId of pin.jobs) {
        const view = roster?.find(job => job.id === jobId)
        if (view === undefined) missing.add(jobId)
        else if (view.status === 'running' || view.status === 'stopping') remaining.add(jobId)
      }
      if (missing.size > 0) {
        const convicted = this.interruptedJobs.get(id) ?? new Set<JobView['id']>()
        for (const jobId of missing) convicted.add(jobId)
        this.interruptedJobs.set(id, convicted)
      }
      // A frame whose roster key is gone proves the same thing as one that
      // dropped every pinned job (the loop above found no view for any of
      // them), so it settles the pin instead of re-arming it — and it keeps
      // the stored roster type honest: `rows[...]` reads `… | undefined`.
      if (roster === undefined || remaining.size === 0) this.outageJobs.delete(id)
      else this.outageJobs.set(id, { roster, jobs: remaining })
    }
  }

  /**
   * Retract a 停机打断 verdict whose job shows up alive in a fresh framed
   * roster (job再现即清, statusdot-falsered-1214): a deterministic job id
   * re-registering after the Host restart falsifies「killed with the Host」for
   * that job, so the aggregate red must not outlive its own evidence. Only a
   * framed roster adjudicates — a transitional absence proves nothing in
   * either direction — and only the reappeared ids retract; a co-convicted
   * job still missing keeps the verdict. Fail-open by construction: this only
   * ever removes red, never adds it.
   */
  private reconcileInterruptedJobs(): void {
    if (this.interruptedJobs.size === 0) return
    const snapshot = this.jobs?.state.getSnapshot()
    if (snapshot === undefined) return
    for (const [id, convicted] of [...this.interruptedJobs]) {
      const key = String(id)
      if (!snapshot.framed.has(key)) continue
      const roster = snapshot.rows[key]
      if (roster === undefined) continue
      for (const jobId of [...convicted]) {
        if (roster.some(job => job.id === jobId)) convicted.delete(jobId)
      }
      if (convicted.size === 0) this.interruptedJobs.delete(id)
    }
  }

  /**
   * Resolve a stable renderer source for an owned Session reference or explicit absence.
   * @param reference - active reference supplied by the Provider owner, or absence.
   * @returns the binding source, which falls back to the absent projection when its generation ends.
   * @throws when the reference does not belong to the active Controller generation.
   */
  bindingSource(reference: SessionReference | undefined): HostObservable<StandardSourceBinding> {
    if (!this.active) return this.absent
    if (reference === undefined) return this.absent
    const owner = reference.binding
    if (this.sessions.binding(reference.sessionId) !== owner) {
      throw new Error('ui-session: Session reference is not active in this Controller')
    }
    return this.sourceFor(owner)
  }

  /**
   * Keep `callback`'s effects installed while the current Peer may call
   * `action` on one Session resource, with the semantics of
   * `ctx.remoteAccess.whenAccess`: `useSessionAccess` answers the same
   * question during render.
   * @param sessionId - the Session resource the guarded effects depend on.
   * @param action - endpoint action the guarded effects depend on.
   * @param callback - creates one disposer or an iterable of disposers.
   * @returns idempotent disposer owned by the caller's Cordis fiber.
   */
  whenAccess(sessionId: SessionId, action: RemoteEndpoint, callback: () => AccessEffect): () => void {
    // `ctx.get` traces the service to the caller's Context, which then owns the controller.
    const access = this.ctx.get('remoteAccess')
    /* v8 ignore next -- this plugin injects remoteAccess, so the service is active while uiSession is reachable. */
    if (access === undefined) throw new Error('ui-session: whenAccess requires the remoteAccess service')
    return access.whenResourceAccess('session', sessionId, action, callback)
  }

  /**
   * Register one Session-scoped standard-source contribution.
   * @param descriptor - static member roster and per-binding resolver.
   * @returns disposer owned by the caller's Cordis fiber.
   */
  provide<
    const Hooks extends SessionSourceRoster = undefined,
    const KeyedHooks extends SessionSourceRoster = undefined,
    const Props extends SessionSourceRoster = undefined,
  >(descriptor: SessionSourceDescriptor<Hooks, KeyedHooks, Props>): () => void {
    const runtimeDescriptor = descriptor as unknown as RuntimeSessionSourceDescriptor
    const dispose = this.ctx.effect(() => {
      this.descriptors.push(runtimeDescriptor)
      try {
        this.rebuildBindings()
      } catch (error) {
        this.descriptors.pop()
        throw error
      }
      return () => {
        const index = this.descriptors.indexOf(runtimeDescriptor)
        this.descriptors.splice(index, 1)
        this.rebuildBindings()
      }
    }, 'uiSession.provide()')
    return () => { void dispose() }
  }

  /**
   * Register one pending-interaction domain and return its publication function.
   * Domain teardown first removes its visible values, then delegates and awaits
   * every still-active owner request.
   * @param precedence - deterministic cross-domain precedence; larger values win.
   * @returns a function that publishes one interaction and its teardown delegation.
   */
  registerPendingInteraction<T extends SessionPendingInteractionBase>(
    precedence: (interaction: T) => number,
  ): PendingInteractionPublisher<T> {
    const domain = new PendingInteractionDomain(precedence, () => {
      this.publishPendingInteractions()
    })
    const runtimeDomain = domain as unknown as RuntimePendingDomain
    this.ctx.effect(() => {
      this.pendingDomains.push(runtimeDomain)
      this.publishPendingInteractions()
      return async () => {
        const delegates = domain.release()
        const index = this.pendingDomains.indexOf(runtimeDomain)
        this.pendingDomains.splice(index, 1)
        this.publishPendingInteractions()
        await Promise.allSettled(delegates.map(delegate => Promise.resolve().then(delegate)))
      }
    }, 'uiSession.registerPendingInteraction()')
    return (interaction, delegate) => domain.publish(interaction, delegate)
  }

  private rebuildBindings(): void {
    const absent = this.materializeAbsent()
    const updates = [...this.bindings.values].map(record => ({
      source: record.source,
      value: this.materialize(record.owner),
    }))
    this.absent.value = absent
    for (const { source, value } of updates) source.value = value
    notifySubscribers(this.absent.listeners, '[ui-session] absent binding')
    for (const { source } of updates) {
      notifySubscribers(source.listeners, '[ui-session] Session binding')
    }
    this.publishMain()
  }

  private sourceFor(owner: SessionBinding): BindingSource {
    const cached = this.bindings.get(owner)
    if (cached !== undefined) return cached.source
    const record = this.createMaterializedBinding(owner)
    this.bindings.set(owner, record)
    return record.source
  }

  private publishMain(): void {
    if (!this.active) return
    const byId = this.sessions.list.getSnapshot().byId
    const currentId = this.current.value.key as SessionId | undefined
    const currentIsMain = currentId !== undefined
      && (this.sessions.retainInfo(currentId).getSnapshot().retainedBy.mainView ?? 0) > 0
    const nextId = currentIsMain
      ? currentId
      : Object.values(byId).find(candidate => (candidate.retainedBy.mainView ?? 0) > 0)?.id
    this.watchMainRetention(nextId)
    const owner = nextId === undefined ? undefined : this.sessions.binding(nextId)
    const value = owner === undefined ? this.absent.value : this.sourceFor(owner).value
    if (this.current.value === value) return
    this.current.value = value
    notifySubscribers(this.current.listeners, '[ui-session] main binding')
  }

  private watchMainRetention(sessionId: SessionId | undefined): void {
    if (sessionId === this.mainRetainId) return
    this.disposeMainRetain()
    this.mainRetainId = sessionId
    this.disposeMainRetain = sessionId === undefined
      ? () => {}
      : this.sessions.retainInfo(sessionId).subscribe(() => { this.publishMain() })
  }

  private publishPendingInteractions(): void {
    const next = new Map<SessionId, {
      interaction: SessionPendingInteractionBase
      precedence: number
    }>()
    for (const domain of this.pendingDomains) {
      for (const interaction of domain.valuesSnapshot()) {
        const precedence = domain.precedence(interaction)
        const previous = next.get(interaction.sessionId)
        if (previous === undefined || precedence >= previous.precedence) {
          next.set(interaction.sessionId, { interaction, precedence })
        }
      }
    }
    // The host's objective attention fills sessions no domain holds: the
    // blocking fact exists whether or not any tab built the answering card.
    for (const [sessionId, kind] of this.attention) {
      if (next.has(sessionId)) continue
      next.set(sessionId, {
        interaction: { key: `attention:${kind}:${String(sessionId)}`, kind, sessionId },
        precedence: Number.NEGATIVE_INFINITY,
      })
    }
    const projected = new Map(
      [...next].map(([sessionId, value]) => [sessionId, value.interaction] as const),
    )
    if (samePendingInteractions(this.pendingSnapshot, projected)) return
    this.pendingSnapshot = projected
    this.publishStatus()
    notifySubscribers(this.pendingListeners, '[ui-session] pending interactions')
  }

  /**
   * Fold the host's objective blocked-on-the-user fact into the status: it
   * fills sessions no pending domain holds, never displacing a live card.
   * @param sessionId - Session whose host-reported attention kind refreshed.
   * @param attention - the objective kind while one is active; absent otherwise.
   */
  private observeAttention(sessionId: SessionId, attention: string | null | undefined): void {
    // `null` is the positional placeholder a seal-bearing frame fills into
    // arg3 (seal-light-host-state-1109): fold it to absent here so the map
    // never stores a null "attention kind" from a frame that simply has none.
    const kind = attention ?? undefined
    const previous = this.attention.get(sessionId)
    if (previous === kind) return
    if (kind === undefined) this.attention.delete(sessionId)
    else this.attention.set(sessionId, kind)
    this.publishPendingInteractions()
  }

  /**
   * Fold the Host's archive-seal verdict into the status
   * (seal-light-host-state-1109 裁点2A): content-equal frames repeat the
   * truth without republishing, and an absent arg clears the row — the Host
   * then holds no verdict for it (key absent / no record), which the lamp
   * renders fail-visible rather than as a sealed state.
   * @param sessionId - Session whose seal verdict refreshed.
   * @param seal - the verdict the frame carried; absent when the Host holds none.
   */
  private observeSeal(sessionId: SessionId, seal: SessionSealState | undefined): void {
    const previous = this.seals.get(sessionId)
    if (sameSeal(previous, seal)) return
    if (seal === undefined) this.seals.delete(sessionId)
    else this.seals.set(sessionId, seal)
    this.publishStatus()
  }

  /**
   * The list-pull half of the seal channel (裁点3A 对账腿): same map, no
   * heartbeat arming — see the call site in `reconcileStatus`.
   * @param sessionId - Session whose summary block carried the seal key.
   * @param seal - the summary's verdict; absent when the block held `null`.
   */
  private foldSealFromList(sessionId: SessionId, seal: SessionSealState | undefined): void {
    const previous = this.seals.get(sessionId)
    if (sameSeal(previous, seal)) return
    if (seal === undefined) this.seals.delete(sessionId)
    else this.seals.set(sessionId, seal)
  }

  /**
   * The list-pull half of the attention channel: reconcile one Session's
   * objective blocked-on-the-user kind from its summary's `userQuestions`
   * block (attention 对账腿, closing attention-dot-reverify-1031 候选① — the
   * frame leg only reaches Sessions the Host has published status for since
   * boot, and the map is empty on every load). Live rows read the live fold
   * and cold rows the checkpoint, so the list leg and the frame leg converge
   * on one source; a row whose block omits the key must not fold at all
   * (callers guard with `in`, 未知不吞已知). Deliberately NOT
   * `observeAttention`: a list read is not a status frame, so this never arms
   * the heartbeat clock (collab step4b 件E) and never touches `lastStatusAt`.
   * @param sessionId - Session whose summary block carried the projection.
   * @param hasQuestion - whether the block still holds an active question.
   * @returns whether the map changed, so the caller refolds the pending snapshot.
   */
  private foldAttentionFromList(sessionId: SessionId, hasQuestion: boolean): boolean {
    if (hasQuestion) {
      if (this.attention.get(sessionId) === 'question') return false
      this.attention.set(sessionId, 'question')
      return true
    }
    if (this.attention.get(sessionId) === undefined) return false
    this.attention.delete(sessionId)
    return true
  }

  /**
   * Fold one running-state truth into the status and record the stop it may end.
   * @param sessionId - Session whose running state was observed.
   * @param running - the observed state.
   * @param listRow - the fresh list row when the observation is a list-pull
   *   divergence rather than a status frame. A divergence is a passive read:
   *   the Host died before any `api-session/error` could ride the frame that
   *   would have carried the failure (崩溃中断), so its stop records what the
   *   same snapshot says — see {@link listRowStopFailed}. A frame stop keeps
   *   the live-observation rank: the in-memory clean stop still wins over an
   *   older durable interruption (绿点耐久, ruling 2026-11-01). The one frame
   *   stop that rank does not cover is the pre-baseline phantom
   *   (`previous === undefined` while the catalog is still pending): it
   *   watched no turn, so it is merely remembered — {@link phantomStops}
   *   marks it and the landing leg of `reconcileStatus` re-adjudicates it
   *   against the row's durable verdict (幽灵停记压红, row-status-ghost-1114).
   */
  private observeRunning(sessionId: SessionId, running: boolean, listRow?: SessionSummary): void {
    const previous = this.running.get(sessionId)
    const beforeBaseline = this.sessions.list.getSnapshot().phase === 'pending'
    this.running.set(sessionId, running)
    if (running) {
      this.unreadStops.delete(sessionId)
      this.observedFailures.delete(sessionId)
      this.phantomStops.delete(sessionId)
      // A rerun is the legal channel for a shutdown-killed job too: the new
      // turn supersedes the interruption it may have caused (aggregate red).
      this.interruptedJobs.delete(sessionId)
    } else {
      // A pre-baseline idle frame observed no turn: the fact still records so
      // the row lights before the catalog lands, but it is marked phantom —
      // the landing leg re-adjudicates it against the durable verdict instead
      // of letting it outrank one (幽灵停记压红).
      const phantom = previous === undefined && beforeBaseline
      const stopped = previous === true || phantom
      // The failure report arrives before the stop it ends, so the stop reads it here.
      const failed = this.observedFailures.delete(sessionId) || listRowStopFailed(listRow)
      // The stop fact records for every view, the main one included (collab
      // step3 §四 点名不改态): opening a Session never was a legal signal
      // clearer, so the acknowledgment it used to suppress now lights there too.
      if (stopped) {
        this.unreadStops.set(sessionId, failed ? 'failed' : 'completed')
        this.stopDurableKind.set(
          sessionId,
          this.sessions.list.getSnapshot().byId[sessionId]?.projectionValues?.lastTurnOutcome?.kind,
        )
        if (phantom) this.phantomStops.add(sessionId)
      }
    }
    this.publishStatus()
  }

  /**
   * Record one Host-reported failure so the stop it ends acknowledges as failed.
   * @param sessionId - Session whose Agent reported the failure.
   */
  private observeFailure(sessionId: SessionId): void {
    this.observedFailures.add(sessionId)
  }

  /**
   * Record one Host 安康位 frame (step4b 接力批2 件C5): an unchanged audit
   * still proves the chain is alive, so the clock records before the
   * equality shortcut.
   * @param report - the sweep's three-invariant audit.
   */
  private observeHealth(report: SessionHealthReport): void {
    this.lastHealthAt = Date.now()
    const frame = JSON.stringify(report)
    if (frame === this.lastHealthFrame) return
    this.lastHealthFrame = frame
    this.healthReport = report
    this.publishHealth()
  }

  /** Re-fold the shield facts: the last audit under the elapsed-time stale flag. */
  private publishHealth(): void {
    const now = Date.now()
    const stale = now - this.lastHealthAt > SESSION_HEALTH_STALE_MS ? true : undefined
    const previous = this.healthSnapshot
    const next: SessionHealthState = {
      report: this.healthReport,
      ...(stale === undefined
        ? {}
        : { stale, staleSeconds: Math.round((now - this.lastHealthAt) / 1000) }),
    }
    if (previous.report === next.report
      && previous.stale === next.stale
      && previous.staleSeconds === next.staleSeconds) return
    this.healthSnapshot = next
    notifySubscribers(this.healthListeners, '[ui-session] Session health')
  }

  private reconcileStatus(): void {
    const list = this.sessions.list.getSnapshot()
    const present = new Set(Object.keys(list.byId) as SessionId[])
    let attentionChanged = false
    // Subagent catalog rows and retained subagent fallback rows do not establish Host running state.
    for (const id of list.ids) {
      const row = list.byId[id] as SessionSummary
      // 落地对账 (幽灵停记压红, row-status-ghost-1114): a stop remembered
      // before this page ever saw the catalog observed no turn, so the row's
      // durable verdict owns the outcome — the phantom memory dies the moment
      // its row lands, and the fold below reads the durable red instead of a
      // green that masked it. It runs before the baseline/divergence legs so
      // a fresh divergence stop (which already carries the durable verdict
      // via listRowStopFailed) is never consumed. Absent rows never reach
      // here; the purge retires them.
      if (this.phantomStops.delete(id)) this.unreadStops.delete(id)
      const previous = this.running.get(id)
      // The list pull establishes the shown running state but does NOT arm
      // the heartbeat clock (collab step4b 件E, A案): the Host sweep only
      // re-sends status for Sessions it has already published status for, so
      // a never-run idle row baselined here would go permanently
      // "unconfirmable" 30s after every load. The clock arms on the row's
      // first frame; until then the baseline stands ring-free — a divergence
      // carries no frame either, so it does not arm either (step2 §4.2
      // 「last-帧时刻」). What a divergence does carry is the fresh row: its
      // stop records that snapshot's durable verdict (崩溃中断 — the frame
      // that would have carried the failure died with the Host).
      if (previous === undefined) this.running.set(id, row.running)
      else if (previous !== row.running) this.observeRunning(id, row.running, row)
      // 对账腿 (seal-light-host-state-1109 裁点3A): a summary block that
      // carries the `seal` key (including `null` = no verdict yet) is the
      // Host's truth and folds in; a row whose block omits it leaves the
      // pushed value alone. Deliberately NOT `observeSeal`: a list read is
      // not a status frame, and arming the heartbeat clock here would mask
      // the running frame-stale ring the baseline carve-out protects
      // (collab step4b 件E).
      const sealBlock = row.projectionValues
      if (sealBlock !== undefined && 'seal' in sealBlock) {
        this.foldSealFromList(id, sealBlock.seal ?? undefined)
      }
      // attention 对账腿 — the baseline refill the status frames alone never
      // deliver (attention-dot-reverify-1031 候选①): frames only reach Sessions
      // the Host has published status for since boot (`sweepSessions` is a
      // memory-only set), while this `attention` map starts empty on every
      // load, so a cold Session holding a pending question showed no amber
      // until the row was opened (card domain). The `userQuestions` projection
      // rides every Session summary (summaryKeys default, not trim-cut), so
      // the list itself carries the objective fact — fold it exactly like the
      // seal leg above; a row whose block omits the key leaves the frame-set
      // value standing (未知不吞已知).
      const questionBlock = row.projectionValues
      if (questionBlock !== undefined && 'userQuestions' in questionBlock) {
        if (this.foldAttentionFromList(id, questionBlock.userQuestions.active.length > 0)) {
          attentionChanged = true
        }
      }
    }
    // 点名不改态 (collab step3 §四): becoming the main view arms a read mark
    // and clears no signal — the row keeps its lit facts and gains only the
    // secondary "I saw it" check the snapshot arms below.
    for (const id of present) {
      if (this.isMain(id)) {
        if (!this.knownMainIds.has(id)) this.pendingReadMarks.add(id)
        this.knownMainIds.add(id)
      } else this.knownMainIds.delete(id)
    }
    // 剪枝只对已定稿的快照生效 (投影清库窗口, row-status-subagent-1114): a
    // Host-generation repair discards every projection cut before its re-pull
    // lands, and until that pull settles `byId` is missing exactly the
    // catalog-fallback subagent rows whose sessions are still alive — their
    // parent row survives (it rides `summaries`, which no repair clears), so
    // pruning here reads "this child is gone" from an incomplete roster and
    // destroys the running fact the Host already reported for it. The fold
    // above only walks `list.ids`, so a row that is not a Host-list member is
    // never rebuilt: the loss lasts until the next status frame (the Host's
    // 15s sweep), which under a reconnecting link is most of the time. A
    // pull that failed leaves the same incomplete roster behind, so it
    // suppresses the prune for the same reason. `state` is absent only in
    // hand-built fixtures, which read as "no pull activity" and keep the
    // original always-prune behaviour.
    const settled = list.state === undefined || list.state === 'idle'
    if (list.phase === 'ready' && settled) {
      for (const id of this.running.keys()) {
        if (present.has(id)) continue
        this.running.delete(id)
        this.unreadStops.delete(id)
        this.observedFailures.delete(id)
        this.phantomStops.delete(id)
        this.interruptedJobs.delete(id)
        this.outageJobs.delete(id)
        this.attention.delete(id)
        this.seals.delete(id)
        this.lastStatusAt.delete(id)
        this.readMarks.delete(id)
        this.pendingReadMarks.delete(id)
        this.knownMainIds.delete(id)
      }
      // The held job count iterates its own keys: a Session can leave the
      // catalog carrying only this fact (its row unmounted long ago, so no
      // other per-Session map still names it), and a stale count must not
      // repaint if the same id ever returns.
      for (const id of this.activeJobCounts.keys()) {
        if (present.has(id)) continue
        this.activeJobCounts.delete(id)
      }
    }
    // The pending snapshot only rebuilds here, so a list-folded attention
    // change must refold it before the snapshot publish below — the amber row
    // and the P0 queue entry both read that snapshot.
    if (attentionChanged) this.publishPendingInteractions()
    this.publishStatus()
  }

  private isMain(sessionId: SessionId): boolean {
    return (this.sessions.list.getSnapshot().byId[sessionId]?.retainedBy.mainView ?? 0) > 0
  }

  private publishStatus(): void {
    const list = this.sessions.list.getSnapshot()
    const ids = new Set<SessionId>([
      ...(Object.keys(list.byId) as SessionId[]),
      ...this.running.keys(),
      ...this.pendingSnapshot.keys(),
      ...this.unreadStops.keys(),
      ...this.attention.keys(),
      ...this.seals.keys(),
    ])
    const statusStale: true | undefined = this.connectionState !== undefined
      && isConnectionStale(this.connectionState.getSnapshot())
      ? true
      : undefined
    const next = new Map<SessionId, SessionStatus>()
    const now = Date.now()
    for (const id of ids) {
      const remembered = this.unreadStops.get(id)
      // The Host folds the last turn's end reason into a durable projection
      // (collab step2 §7.2; 绿点耐久裁定 2026-11-01): every end reason rides
      // it now — a failure, a crash interruption, or an abort reads red and a
      // genuinely clean end (completed / blocked) reads green — so both marks
      // survive a refresh and a restart until a later turn supersedes them.
      // The abort flip (统一红裁定 2026-11-04): `aborted` used to ride the
      // green side, so a turn an outside force cut short (a profile hot-reload
      // tearing the agent-loop fiber down, a host dispose) lit「有新完成」on a
      // row holding nothing completed — the icon promised work that was not
      // there. A user-stopped turn carries the same reason and turns red with
      // it; the sub-reason never reaches this projection (the row folds only
      // `{kind, at}`), and splitting it would need the projection shape change
      // the 2026-11-03 甲案 ruling rejected for its 1191-row mass mismatch.
      // The in-memory unread map still wins while it holds, being the live
      // observation.
      const durableKind = list.byId[id]?.projectionValues?.lastTurnOutcome?.kind
      // The done receipt (collab step2 §二 亮灯层, step4b 件A) rides its own
      // durable projection: the Host folds `deliverables/receipt` from the
      // transcript, so the 待收讫 light survives refreshes and restarts while
      // the board row stays the authority. The live in-memory stop and the
      // turn-end failure both outrank it (they are the fresher facts); the
      // receipt in turn refines a clean durable end — an exception verdict
      // turns the durable green into the red ! (待收讫·例外, step3 §3.1).
      // The verdict maps onto the outcome vocabulary the row already renders:
      // pass → 绿点 ✓ (待收讫·通过), exception → 红点 !.
      const receiptValue = list.byId[id]?.projectionValues?.lastReceipt
      const deliverableReceipt: SessionDeliverableReceipt | undefined = receiptValue == null
        ? undefined
        : {
          verdict: receiptValue.verdict,
          summary: receiptValue.summary,
          ...(receiptValue.evidence === undefined || receiptValue.evidence.length === 0
            ? {}
            : { evidence: receiptValue.evidence }),
        }
      const receiptOutcome = deliverableReceipt === undefined
        ? undefined
        : deliverableReceipt.verdict === 'exception' ? 'failed' as const : 'completed' as const
      // `interrupted` — the crash closer for a turn the DSH process left open
      // — reads red with `error`: the chat face already shows its task-stopped
      // row, and a row that stayed silent through the restart hid that残局.
      // That closer is written only when the Session is opened, so a row that
      // has never been reopened still folds to its pre-crash value (or null
      // when no turn ever ended) and would hide the same残局. The open turn's
      // own `turn/start` seq closes that gap from the transcript: an unclosed
      // turn on a Session that is not running died before anything could close
      // it, and reads red exactly as the reopened row does. `running === false`
      // is the whole guard, matching `pendingWakeup` below: the Host appends
      // `turn/start` only after it publishes the running transition, so a live
      // Agent always reports running for as long as its own turn stays open.
      const openTurn = list.byId[id]?.projectionValues?.turnBoundary?.openTurnStartSeq != null
      const diedMidTurn = openTurn && this.running.get(id) === false
      // 缺口 H (statusdot-gap-h-1122): 主动中止不入红 — a turn this row's parent
      // stopped on purpose carries `deliberateStop`, so it is neither a failed
      // stop (below) nor a remembered one (further below): the row stays
      // unlit instead of claiming「上轮失败」. Every other abort keeps its red
      // (统一红裁定 2026-11-04) and an exception receipt still wins through
      // `receiptOutcome`.
      const deliberateStop = list.byId[id]?.projectionValues?.deliberateStop != null
      const durableFailed = !deliberateStop
        && (durableKind === 'error' || durableKind === 'interrupted' || durableKind === 'aborted' || diedMidTurn)
        ? 'failed' as const
        : undefined
      const durableClean = durableKind === undefined
        || durableKind === 'error'
        || durableKind === 'interrupted'
        || durableKind === 'aborted'
        ? undefined
        : 'completed' as const
      // 假红否证 (statusdot-falsered-1214): the in-memory stop wins while it
      // holds because it is the fresher fact — but only until the durable
      // projection says otherwise *later*. A remembered `failed` whose
      // projection was not yet clean when the stop was recorded, and which
      // the Host has since folded to a clean `completed`, is a stale leg-①
      // mark (the stop read a list row the current turn's `turn/end` had not
      // landed in yet); the durable end is now the fresher fact, so the red
      // goes with it. The 2026-11-01 rank order is untouched: a stop recorded
      // while the projection already read clean keeps its live verdict
      // (点名不改态, tested at the durable-green rank assertion), and crash
      // red survives outright — an error / interrupted / aborted end or an
      // open turn on a stopped row never folds to `completed`, so
      // `durableFailed` and `diedMidTurn` keep their red, and a receipt
      // exception still wins through `receiptOutcome` below.
      const refuted = remembered === 'failed'
        && durableKind === 'completed'
        && this.stopDurableKind.get(id) !== 'completed'
      if (refuted) {
        this.unreadStops.delete(id)
        this.stopDurableKind.delete(id)
      }
      // 缺口 H: an unread stop remembered for a turn we stopped on purpose has
      // nothing to acknowledge — drop it the way `refuted` drops a stale leg-①
      // mark, so the row neither lights red nor keeps a ghost receipt.
      if (deliberateStop && remembered !== undefined) {
        this.unreadStops.delete(id)
        this.stopDurableKind.delete(id)
      }
      const outcome = (refuted || deliberateStop ? undefined : remembered)
        ?? durableFailed ?? receiptOutcome ?? durableClean
      // 整体聚合 (session-status-icon-redesign-1118 §三): green promises
      // "nothing here left to look at", so it may only stand while every
      // subagent child also ended clean — an open turn or a failed /
      // interrupted end on a stopped child is work left behind, and the parent
      // row is the only place a hidden child row would ever be seen. Missing
      // child rows and missing projections read as clean (fail-open): an
      // unknown never invents a red. The gate only tightens green to red — an
      // already-failed stop keeps its own cause, and a child still running
      // belongs to the busy tier, not to a verdict.
      const children = list.projectionsBySession[id]?.values.subagentCatalog
      let childUnclean = false
      let childInterrupted = false
      // 缺口 H (statusdot-gap-h-1122): the fold's composition, so the hover card
      // can say what the aggregate actually swallowed — a deliberate stop must
      // not disappear into a plain green either.
      let childDone = 0
      let childStopped = 0
      let childFailed = 0
      if (children !== undefined) {
        for (const child of children) {
          const childRow = list.byId[child.id]
          if (childRow === undefined) continue
          if (this.running.get(child.id) ?? childRow.running) continue
          const childValues = childRow.projectionValues
          if (childValues?.deliberateStop != null) {
            // 主动中止不入红: counted for the composition line, never for the verdict.
            childStopped += 1
            continue
          }
          if (!listRowStopFailed(childRow)) {
            const kind = childValues?.lastTurnOutcome?.kind
            if (kind === 'completed' || kind === 'blocked') childDone += 1
            continue
          }
          childUnclean = true
          childFailed += 1
          if (childValues?.turnBoundary?.openTurnStartSeq != null
            || childValues?.lastTurnOutcome?.kind === 'interrupted') childInterrupted = true
        }
      }
      const jobInterrupted = this.interruptedJobs.has(id)
      const aggregateRed = outcome === 'completed' && (childUnclean || jobInterrupted)
      const finalOutcome = aggregateRed ? 'failed' as const : outcome
      // The sub-reason rides the hover card only (红点不带子原因, §三): a
      // shutdown cut — this row's own open/interrupted turn, a killed child,
      // or a job the Host took down with it — names itself「停机打断」instead
      // of the ordinary「上轮失败」, because the recovery differs (resume or
      // re-dispatch vs retry).
      const completionInterrupted = finalOutcome === 'failed'
        && (diedMidTurn || durableKind === 'interrupted' || jobInterrupted
          || (aggregateRed && childInterrupted))
        ? true as const
        : undefined
      const snapshot = this.jobs?.state.getSnapshot()
      const roster = snapshot?.rows[String(id)]
      // Only a framed roster settles the count. An unframed absence is a gap —
      // the row's watch released with its unmount (a sidebar collapse unmounts
      // every row, so `rowsDropped` clears the roster and its framed mark) or a
      // generation died between frames — and proves nothing, so the last framed
      // count stands instead of folding to zero. A row remounting on sidebar
      // re-expand therefore paints its spinner at once instead of falling back
      // to the green completion dot for one roster round-trip; the next framed
      // roster (empty or not) overwrites the held count authoritatively.
      if (roster !== undefined || snapshot?.framed.has(String(id)) === true) {
        const counted = roster === undefined
          ? 0
          : roster.filter(job => countsAsActiveOwnJob(job, id)).length
        if (counted > 0) this.activeJobCounts.set(id, counted)
        else this.activeJobCounts.delete(id)
      }
      const activeJobCount = this.activeJobCounts.get(id) ?? 0
      // A completed goal owes nothing: it stays on the books but must not keep
      // the wake-up mark lit (same phase line the GoalBar, the input runMode,
      // and the host `/goal` hint draw — see GoalBar's complete gate).
      const goal = list.byId[id]?.projectionValues?.goal
      const pendingWakeup: true | undefined = goal != null
        && goal.goal.phase !== 'complete'
        && this.running.get(id) === false
        ? true
        : undefined
      // A heartbeat that never arrived leaves the shown status unconfirmable;
      // a row with no Host truth at all is still loading, not stale.
      const lastStatusAt = this.lastStatusAt.get(id)
      const heartbeatStale: true | undefined = lastStatusAt !== undefined
        && now - lastStatusAt > SESSION_HEARTBEAT_STALE_MS
        ? true
        : undefined
      // 已阅勾标 (collab step3 §四, q4-readmark): a mark armed on main-view
      // entry survives while every signed fact stands still and drops the
      // moment any of them changes — a new event clears the read receipt
      // automatically. Only acknowledgement-worthy facts (a pending
      // interaction, an unread stop, a live job roster) earn a mark; running
      // and the wake-up weak mark are self-evident and stay check-free.
      const signature = sessionStatusSignature(
        this.running.get(id),
        this.pendingSnapshot.get(id),
        finalOutcome,
        activeJobCount,
        pendingWakeup,
      )
      const signs = this.pendingSnapshot.get(id) !== undefined
        || finalOutcome !== undefined
        || activeJobCount > 0
      if (this.pendingReadMarks.delete(id)) {
        if (signs) this.readMarks.set(id, signature)
      } else {
        const marked = this.readMarks.get(id)
        if (marked !== undefined && marked !== signature) this.readMarks.delete(id)
      }
      const seal = this.seals.get(id)
      next.set(id, {
        running: this.running.get(id),
        pendingInteraction: this.pendingSnapshot.get(id),
        completionUnread: finalOutcome !== undefined,
        ...(finalOutcome === undefined ? {} : { completionOutcome: finalOutcome }),
        ...(completionInterrupted === undefined ? {} : { completionInterrupted }),
        // 缺口 H: name the deliberate stop on the hover card only while the row
        // is not itself claiming a failure — an exception receipt outranks it
        // and the red face then explains the row alone.
        ...(deliberateStop && finalOutcome !== 'failed' ? { deliberateStop: true as const } : {}),
        ...(childStopped > 0
          ? { childComposition: { done: childDone, stopped: childStopped, failed: childFailed } }
          : {}),
        ...(activeJobCount === 0 ? {} : { activeJobCount }),
        ...(pendingWakeup === undefined ? {} : { pendingWakeup }),
        ...(statusStale === undefined ? {} : { statusStale }),
        ...(heartbeatStale === undefined ? {} : { heartbeatStale }),
        ...(heartbeatStale === undefined || lastStatusAt === undefined
          ? {}
          : { heartbeatStaleSeconds: Math.round((now - lastStatusAt) / 1000) }),
        ...(this.readMarks.has(id) ? { readMarked: true as const } : {}),
        ...(deliverableReceipt === undefined ? {} : { deliverableReceipt }),
        ...(seal === undefined ? {} : { seal }),
      })
    }
    if (sameSessionStatus(this.statusSnapshot, next)) return
    this.statusSnapshot = next
    notifySubscribers(this.statusListeners, '[ui-session] Session status')
  }

  private createMaterializedBinding(owner: SessionBinding): MaterializedBinding {
    const value = this.materialize(owner)
    this.ctx.slots.bindStoreScope(value)
    const source = createBindingSource(value)
    const releaseEffect = owner.ctx.effect(() => () => {
      if (this.bindings.get(owner) === record) this.bindings.delete(owner)
      source.value = this.absent.value
      notifySubscribers(source.listeners, '[ui-session] Session binding')
      this.publishMain()
    }, `ui-session: binding ${owner.sessionId}`)
    const record: MaterializedBinding = {
      owner,
      source,
      release: () => { void releaseEffect() },
    }
    return record
  }

  private materialize(binding: SessionBinding): ScopedStandardSourceBinding {
    const hooks: Record<string, HostObservable<unknown>> = {}
    const keyedHooks: Record<string, KeyedStandardSource> = {}
    const props: Record<string, unknown> = {}
    const finalProps = new Set<string>()
    for (const descriptor of this.descriptors) {
      const contribution = descriptor.resolve(binding)
      validateContribution(descriptor, contribution)
      copyDeclared('hook', hooks, descriptor.hooks, contribution.hooks, finalProps)
      copyDeclared('keyed hook', keyedHooks, descriptor.keyedHooks, contribution.keyedHooks, finalProps)
      copyDeclared('prop', props, descriptor.props, contribution.props, finalProps)
    }
    const value: ScopedStandardSourceBinding = {
      key: binding.sessionId,
      ctx: binding.ctx,
      hooks,
      keyedHooks,
      props,
    }
    return value
  }

  private materializeAbsent(): StandardSourceBinding {
    const hooks: Record<string, undefined> = {}
    const keyedHooks: Record<string, undefined> = {}
    const props: Record<string, undefined> = {}
    const finalProps = new Set<string>()
    for (const descriptor of this.descriptors) {
      declareAbsent('hook', hooks, descriptor.hooks, finalProps)
      declareAbsent('keyed hook', keyedHooks, descriptor.keyedHooks, finalProps)
      declareAbsent('prop', props, descriptor.props, finalProps)
    }
    return { key: undefined, hooks, keyedHooks, props }
  }
}

function createBindingSource(value: StandardSourceBinding): BindingSource {
  const source: BindingSource = {
    value,
    listeners: new Set(),
    getSnapshot: () => source.value,
    subscribe: (listener) => {
      source.listeners.add(listener)
      return () => { source.listeners.delete(listener) }
    },
  }
  return source
}

function validateContribution(
  descriptor: RuntimeSessionSourceDescriptor,
  contribution: RuntimeSessionSourceContribution,
): void {
  rejectUndeclared('hook', descriptor.hooks, contribution.hooks)
  rejectUndeclared('keyed hook', descriptor.keyedHooks, contribution.keyedHooks)
  rejectUndeclared('prop', descriptor.props, contribution.props)
}

function rejectUndeclared(
  kind: string,
  declared: readonly string[] | undefined,
  values: Readonly<Record<string, unknown>> | undefined,
): void {
  for (const name of Object.keys(values ?? {})) {
    if (!(declared ?? []).includes(name)) {
      throw new Error(`uiSession.provide: undeclared ${kind} '${name}'`)
    }
  }
}

function copyDeclared<T>(
  kind: StandardMemberKind,
  target: Record<string, T>,
  declared: readonly string[] | undefined,
  values: Readonly<Record<string, T>> | undefined,
  finalProps: Set<string>,
): void {
  for (const name of declared ?? []) {
    claimStandardProp(kind, name, finalProps)
    const value = values?.[name]
    if (value === undefined) throw new Error(`uiSession.provide: missing ${kind} '${name}'`)
    target[name] = value
  }
}

function declareAbsent(
  kind: StandardMemberKind,
  target: Record<string, undefined>,
  declared: readonly string[] | undefined,
  finalProps: Set<string>,
): void {
  for (const name of declared ?? []) {
    claimStandardProp(kind, name, finalProps)
    target[name] = undefined
  }
}

function claimStandardProp(kind: StandardMemberKind, name: string, finalProps: Set<string>): void {
  const propName = kind === 'prop' ? name : standardHookPropName(name)
  if (finalProps.has(propName)) {
    throw new Error(`uiSession.provide: duplicate ${kind} '${name}' at prop '${propName}'`)
  }
  finalProps.add(propName)
}

/** Required Controller, renderer, and access services. */
// `remote` stays: the api-session/status|error|health listeners below read
// ctx.remote directly (fork seal/status channel); upstream's shorter list
// dropped it because upstream dropped those listeners (merge对账 2026-11-28).
export const inject = ['sessions', 'slots', 'remote', 'remoteAccess']

/**
 * Install the Session root source and scoped adapter.
 * @param ctx - Client Cordis context.
 */
export function apply(ctx: Context): void {
  // Optional read-only sources: `ctx.get` reports absence rather than failing
  // the status source, so a bundle without either degrades to "no such signal"
  // (no job count, no stale flag) instead of breaking every row's status.
  // The connection cast mirrors ui-settings-general's `ctx.get('connection')`
  // precedent: that key resolves through the untyped `get` overload.
  //
  // Absence-at-this-instant is not absence-for-the-assembly, though: the jobs
  // service's own fiber waits on `remote.job`, whose sequential mount can
  // trail this plugin's inject gates, so this read may legitimately lose the
  // race (green-dot-jobs-bug-1101). The waiter below adopts the service the
  // moment it appears — a bundle that never carries one simply never wakes it.
  const jobs = ctx.get('jobs')
  const connection = ctx.get('connection') as ConnectionHandle | undefined
  const service = new UiSession(ctx, ctx.sessions, jobs, connection?.state)
  ctx.inject(['jobs'], (scope) => {
    const jobs = scope.get('jobs')
    if (jobs !== undefined) service.attachJobs(jobs)
  })
  ctx.slots.provideRoot({
    hooks: {
      sessions: ctx.sessions.list,
      sessionHealth: service.sessionHealth,
    },
    keyedHooks: {
      sessionRetainInfo: key => ctx.sessions.retainInfo(key as SessionId),
      sessionAccess: (sessionId, action) => action === undefined
        ? undefined
        : ctx.remoteAccess.source('session', sessionId, action),
    },
    props: {
      // Rows call this while mounted; the roster it keeps current feeds
      // `activeJobCount`. Stable for the registration's lifetime.
      watchSessionJobs: (sessionId: SessionId): (() => void) => service.watchSessionJobs(sessionId),
    },
  } satisfies RootStandardSourceContribution)
  ctx.slots.installScope('session', service.adapter)
  service.provide({
    keyedHooks: ['access'],
    resolve: binding => ({
      keyedHooks: { access: action => ctx.remoteAccess.source('session', binding.sessionId, action) },
    }),
  })
}

/**
 * Stable signature of one row's signed facts (collab step3 §四): the read mark
 * stores it at 点名 time and drops on mismatch, so "new event clears the check"
 * needs no event plumbing — the facts themselves are the channel.
 * @param running - latest known running state.
 * @param pendingInteraction - highest-precedence awaiting-interaction kind.
 * @param outcome - acknowledged-stop outcome, present while one is unread.
 * @param activeJobCount - live owned background-job count.
 * @param pendingWakeup - the stopped-with-a-goal weak mark.
 * @returns a stable comparison string for the signed facts.
 */
function sessionStatusSignature(
  running: boolean | undefined,
  pendingInteraction: SessionPendingInteraction | undefined,
  outcome: SessionCompletionOutcome | undefined,
  activeJobCount: number,
  pendingWakeup: true | undefined,
): string {
  return JSON.stringify([
    running ?? null,
    pendingInteraction ?? null,
    outcome ?? null,
    activeJobCount === 0 ? null : activeJobCount,
    pendingWakeup ?? null,
  ])
}

function sameSessionStatus(left: SessionStatusSnapshot, right: SessionStatusSnapshot): boolean {
  if (left.size !== right.size) return false
  for (const [id, status] of left) {
    const candidate = right.get(id)
    if (candidate === undefined
      || candidate.running !== status.running
      || candidate.pendingInteraction !== status.pendingInteraction
      || candidate.completionUnread !== status.completionUnread
      || candidate.completionOutcome !== status.completionOutcome
      || candidate.completionInterrupted !== status.completionInterrupted
      || candidate.deliberateStop !== status.deliberateStop
      || candidate.childComposition?.done !== status.childComposition?.done
      || candidate.childComposition?.stopped !== status.childComposition?.stopped
      || candidate.childComposition?.failed !== status.childComposition?.failed
      || candidate.activeJobCount !== status.activeJobCount
      || candidate.pendingWakeup !== status.pendingWakeup
      || candidate.statusStale !== status.statusStale
      || candidate.heartbeatStale !== status.heartbeatStale
      || candidate.heartbeatStaleSeconds !== status.heartbeatStaleSeconds
      || candidate.readMarked !== status.readMarked
      || candidate.deliverableReceipt?.verdict !== status.deliverableReceipt?.verdict
      || candidate.deliverableReceipt?.summary !== status.deliverableReceipt?.summary
      || !sameSeal(candidate.seal, status.seal)) return false
  }
  return true
}

/** Content equality for the seal verdict: frames repeat objects, so `Object.is` would republish every heartbeat. */
function sameSeal(left: SessionSealState | undefined, right: SessionSealState | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.verdict === right.verdict
    && left.detail === right.detail
    && left.followUpCount === right.followUpCount
}

function samePendingInteractions(
  left: ReadonlyMap<SessionId, SessionPendingInteractionBase>,
  right: ReadonlyMap<SessionId, SessionPendingInteractionBase>,
): boolean {
  if (left.size !== right.size) return false
  for (const [sessionId, interaction] of left) {
    if (right.get(sessionId) !== interaction) return false
  }
  return true
}

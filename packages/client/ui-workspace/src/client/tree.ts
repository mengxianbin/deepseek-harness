/**
 * Derives the workspace browser tree from caller-projected Workspace and
 * Session order. Unassigned Sessions trail under Ungrouped; blank (empty)
 * Sessions stay visible alongside ordinary ones.
 */
import {
  type AttentionTier,
  type SessionListState, type SessionSearchResultItem, type SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
export type { AttentionTier }
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  SessionCompletionOutcome,
  SessionStatus,
  SessionStatusSnapshot,
} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { TextSearchIndex, type SearchKeys } from '@deepseek-ai/dsh-util-text-search'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'

/** Group key for Sessions outside every Workspace. */
export const UNGROUPED_KEY = ''

/**
 * Resolve the Workspace browser group that owns one Session.
 * @param workspaces - authoritative Workspace membership.
 * @param sessionId - Session whose browser group is required.
 * @returns owning Workspace id, or {@link UNGROUPED_KEY} when no Workspace accounts for it.
 */
export function owningGroupKey(
  workspaces: readonly WorkspaceView[],
  sessionId: SessionId,
): string {
  return (workspaces.find(workspace => workspace.sessionIds.includes(sessionId))
    ?.workspaceId as string | undefined) ?? UNGROUPED_KEY
}

/** Pending interaction kinds with dedicated Workspace-row presentation. */
export type SessionPendingInteractionStatus = 'approval' | 'plan-review' | 'question'
type SessionStatuses = SessionStatusSnapshot

function mainSessionId(list: SessionListState): SessionId | undefined {
  return Object.values(list.byId)
    .find(session => (session.retainedBy.mainView ?? 0) > 0)?.id
}

/** One top-level session row in a group or the flat list. */
export interface SessionNode {
  id: SessionId
  /** Stored title, or empty; the renderer localizes blank and unnamed row labels. */
  title: string
  /** The provisional blank session (renderer shows the localized New Session title). */
  blank: boolean
  /** A Session-scoped UI consumer is awaiting this user. */
  pendingInteraction?: SessionPendingInteractionStatus
  /**
   * Every active ask card is past its foreground wait (`continued`): the row
   * carries leftover cards, none in flight. A running row with this flag
   * works rather than waits, so it wears only the running spinner — never the
   * 等人 warning seat (B″, ask-nopass-lamp-1126). Absent when no card is
   * listed, any card is still `open`, or the projection block is unreadable.
   */
  pendingQuestionContinued?: true
  running: boolean
  /** Running direct children in the loaded subagent catalog. */
  runningSubagentCount: number
  /** Finished running while not selected and not yet opened (the reminder dot). */
  completed: boolean
  /** Outcome of that unviewed stop: `'failed'` renders the red error reminder. */
  completionOutcome?: SessionCompletionOutcome
  /** The stop was a shutdown cut (own turn, killed subagent, or killed job): the red dot names it 停机打断 in its tooltip. */
  completionInterrupted?: true
  /** The last turn was stopped on purpose by this Session's parent (缺口 H): a hover-only line, never the dot. */
  deliberateStop?: true
  /** Stopped subagent children behind the aggregate verdict (缺口 H): a hover-only composition line. */
  childComposition?: { done: number; stopped: number; failed: number }
  /** Live background jobs this Session owns; omitted while the count is zero. */
  activeJobCount?: number
  /** A durable goal is on the books while the Session is stopped — the wake-up weak mark. */
  pendingWakeup?: true
  /** The status could not be confirmed: the connection is down or reconnecting. */
  statusStale?: true
  /** The Host's status heartbeat went quiet for this Session: the shown status is the last one heard. */
  heartbeatStale?: true
  /** Wall-clock of that last confirmed frame — the stale ring's hover names the interruption's floor age. */
  heartbeatStaleSeconds?: number
  /** The user opened this row while it showed signals: a secondary row-end 已阅 check, never a signal clearer. */
  readMarked?: true
  /**
   * The Session's latest done receipt (collab step2 §二 亮灯层, step4b 件A):
   * verdict plus its 判据自证 for the hover card's third channel; the row dot
   * itself already carries the verdict through `completionOutcome`.
   */
  deliverableReceipt?: { verdict: 'pass' | 'exception'; summary: string; evidence?: readonly string[] }
  /** Latest unread completion ended with an execution error. */
  failed?: boolean
  /** In the registry-global pin set: leads its section, reorderable only among pinned rows. */
  pinned: boolean
  /** In the registry-global archive set: shown grayed in place and not openable. */
  archived: boolean
  updatedAt: number
  /** Workspace root the Session works in; absent when the Host reports none or an empty path. */
  cwd?: string
  /**
   * The owning group's short label for this row (collab step3 §6.1 一眼层:
   * title + home label + active time), sourced from the same Workspace title
   * the group header renders; absent for the ungrouped bucket, whose rows the
   * renderer localizes with `group.ungrouped`.
   */
  homeLabel?: string
}

/** One workspace group section: header row facts + visible top-level session rows. */
export interface GroupNode {
  /** Group key: the workspace id or {@link UNGROUPED_KEY}. */
  key: string
  /** Backing Workspace id; absent only for the ungrouped bucket. */
  workspaceId: WorkspaceId | undefined
  cwd: string | undefined
  /** Workspace creation time (epoch ms); absent only for the ungrouped bucket. */
  createdAt: number | undefined
  label: string
  /** Total visible sessions in the group (queued rows included — nothing is extracted anymore). */
  sessionCount: number
  /** Visible members queued red: tier p1, unread failed stops awaiting a ruling (queue-zone-1113). */
  queuedRed: number
  /** Visible members queued yellow: tier p0, rows awaiting the user's reply (queue-zone-1113). */
  queuedYellow: number
  /**
   * Visible members at rest — completed / failed / idle / awaiting reply alike
   * (header-count-1213): the group header's second grey statistic, 已停轮. A
   * member whose own turn is stopped but that still carries a live subagent or
   * background job draws the spinner and sorts under 运行中, so it is running
   * here too (busy 修正 2026-12-16) — the number never exceeds the rows that
   * read as stopped. Tallied from the UNFILTERED members like `sessionCount`,
   * so the folded header carries it too; running = sessionCount − stoppedCount
   * and never renders its own number.
   */
  stoppedCount: number
  expanded: boolean
  /** The group contains the selected session (active folder tint; supplied here so the renderer never scans). */
  containsCurrent: boolean
  /** Visible session rows (empty while the group is folded). */
  sessions: readonly SessionNode[]
}

/** One flat search row combining list metadata with an optional content match. */
export interface SearchResultNode {
  id: SessionId
  title: string
  workspace: string
  /** A Session-scoped UI consumer is awaiting this user. */
  pendingInteraction?: SessionPendingInteractionStatus
  /** Every active ask card is `continued` (none in flight): a running row
   * spins instead of waiting — see {@link SessionNode.pendingQuestionContinued}. */
  pendingQuestionContinued?: true
  running: boolean
  /** Running direct children in the loaded subagent catalog. */
  runningSubagentCount: number
  /** Finished running while not selected and not yet opened (the reminder dot). */
  completed: boolean
  /** Outcome of that unviewed stop: `'failed'` renders the red error reminder. */
  completionOutcome?: SessionCompletionOutcome
  /** The stop was a shutdown cut: the red dot names it 停机打断 in its tooltip. */
  completionInterrupted?: true
  /** The last turn was stopped on purpose by this Session's parent (缺口 H): a hover-only line, never the dot. */
  deliberateStop?: true
  /** Stopped subagent children behind the aggregate verdict (缺口 H): a hover-only composition line. */
  childComposition?: { done: number; stopped: number; failed: number }
  /** Live background jobs this Session owns; omitted while the count is zero. */
  activeJobCount?: number
  /** A durable goal is on the books while the Session is stopped — the wake-up weak mark. */
  pendingWakeup?: true
  /** The status could not be confirmed: the connection is down or reconnecting. */
  statusStale?: true
  /** The Host's status heartbeat went quiet for this Session: the shown status is the last one heard. */
  heartbeatStale?: true
  /** Wall-clock of that last confirmed frame — the stale ring's hover names the interruption's floor age. */
  heartbeatStaleSeconds?: number
  /** Latest unread completion ended with an execution error. */
  failed?: boolean
  /** In the registry-global archive set: shown grayed and not openable. */
  archived: boolean
  snippet?: string
}

/** Bounded merged search projection plus the refine-query hint bit. */
export interface SearchResultSet {
  items: readonly SearchResultNode[]
  hasMore: boolean
}

/** Viewing state consumed by the derivation. */
export interface TreeView {
  expandedGroups: readonly string[]
  /** Browser-local order for Sessions without a backing Workspace account. */
  ungroupedOrder?: readonly string[]
}

interface Group {
  key: string
  workspaceId: WorkspaceId | undefined
  cwd: string | undefined
  createdAt: number | undefined
  label: string
  sessions: SessionSummary[]
}

/**
 * Directory display label: basename of the path (both separators accepted).
 * Ungrouped-bucket fallback for surfaces without a workspace title.
 * @param cwd - directory path, or undefined for the ungrouped bucket.
 * @returns basename, the raw cwd when it has no basename, or an empty ungrouped marker.
 */
export function workspaceLabel(cwd: string | undefined): string {
  if (cwd === undefined || cwd === '') return ''
  const base = workspaceTitleOf(cwd)
  return base !== '' ? base : cwd
}

/**
 * Project known Workspace titles by Session identity: the group header's label
 * source, so row-level home labels (collab step3 §6.1 归宿短标), search result
 * labels, and the header itself all read one map instead of re-deriving.
 * @param workspaces - Workspace membership and display labels.
 * @returns the first Workspace title per member Session; loose Sessions are absent.
 */
function workspaceTitleBySession(workspaces: readonly WorkspaceView[]): Map<SessionId, string> {
  const titles = new Map<SessionId, string>()
  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds) {
      if (!titles.has(sessionId)) titles.set(sessionId, workspace.title)
    }
  }
  return titles
}

/**
 * Project known account members by current Session recency.
 * @param sessionIds - authoritative account membership.
 * @param summaries - current Session summaries; members without a summary are omitted until it arrives.
 * @returns known members newest first, with Session identity as the deterministic tie-break.
 */
export function orderByRecency(
  sessionIds: readonly SessionId[],
  summaries: SessionListState['byId'],
): SessionId[] {
  return sessionIds.flatMap((id) => {
    const summary = summaries[id]
    if (summary === undefined) return []
    return [{ id, rank: summary.updatedAt }]
  })
    .sort((a, b) => {
      if (a.rank !== b.rank) return b.rank - a.rank
      return a.id < b.id ? -1 : 1
    })
    .map(member => member.id)
}

/**
 * Reconcile a browser-local manual order with current account membership.
 * Saved entries retain their relative order; new ordinary members follow them by recency.
 * @param memberIds - authoritative account membership.
 * @param savedOrder - previously saved browser-local order.
 * @param summaries - current Session metadata; unknown new members wait for their summaries.
 * @param rowState - global pin and archive membership; only account members can supplement the order.
 * @returns saved relative positions plus missing members ordered by pin, recency, and archive status.
 */
export function reconcileManualOrder(
  memberIds: readonly SessionId[],
  savedOrder: readonly string[] | undefined,
  summaries: SessionListState['byId'],
  rowState?: Pick<SessionRowState, 'pinnedSessionIds' | 'archivedSessionIds'>,
): SessionId[] {
  const members = new Map(memberIds.map(id => [id as string, id]))
  const included = new Set<string>()
  const ordered: SessionId[] = []
  for (const key of savedOrder ?? []) {
    const id = members.get(key)
    if (id === undefined || included.has(key)) continue
    ordered.push(id)
    included.add(key)
  }
  const archived = new Set(rowState?.archivedSessionIds)
  const pins: SessionId[] = []
  for (const sessionId of rowState?.pinnedSessionIds ?? []) {
    const id = members.get(sessionId)
    if (id === undefined || included.has(id) || archived.has(id) || summaries[id] === undefined) continue
    pins.push(id)
    included.add(id)
  }
  const ordinary: SessionId[] = []
  const archives: SessionId[] = []
  for (const id of orderByRecency([...members.values()].filter(id => !included.has(id)), summaries)) {
    if (archived.has(id)) archives.push(id)
    else ordinary.push(id)
  }
  return [...pins, ...ordered, ...ordinary, ...archives]
}

/**
 * Keep the selected provisional New Session ahead of either base order.
 * @param order - recency or reconciled manual order.
 * @param currentBlank - selected blank Session in this account, when present.
 * @returns a copy with the selected blank first and no duplicate slot.
 */
export function pinCurrentBlank(
  order: readonly SessionId[],
  currentBlank: SessionId | undefined,
): SessionId[] {
  if (currentBlank === undefined) return [...order]
  return [currentBlank, ...order.filter(id => id !== currentBlank)]
}

/**
 * Archived-row visibility choice: the default hides archived rows, `show`
 * mixes them into their kept slots, and `only` restricts the view (and
 * search) to archived rows.
 */
export type ArchivedFilter = 'default' | 'show' | 'only'

/**
 * Ordinary and blank (empty) sessions are both visible; blank rows keep the
 * provisional New Session presentation. Subagent children use their parent
 * header catalog; archived sessions follow the archived filter, while their
 * accounting slots remain either way so unarchiving restores position.
 */
function sessionVisible(
  session: SessionSummary,
  archived: ReadonlySet<SessionId>,
  archivedFilter: ArchivedFilter,
): boolean {
  if (session.origin === 'subagent') return false
  switch (archivedFilter) {
    case 'default':
      return !archived.has(session.id)
    case 'show':
      return true
    case 'only':
      return archived.has(session.id)
    /* v8 ignore next 2 -- closed-union backstop; only reached if the filter is forged */
    default:
      return assertNever(archivedFilter)
  }
}

/** Registry-global row state consumed by every tree derivation. */
export interface SessionRowState {
  /**
   * Registry-global pin ids. Pin no longer bands the display order — the
   * four-key formula is the sole order (置顶分区退役, sort-tier-diverge-1204);
   * the set still feeds each row's pin flag and the pin write's own
   * reconciliation (stores `pinSessionOrder`).
   */
  pinnedSessionIds: readonly SessionId[]
  /** Archive set; members keep their slots and show grayed while visible. */
  archivedSessionIds: readonly SessionId[]
  /** Archived-row visibility choice applied to lists and search alike. */
  archivedFilter: ArchivedFilter
}

/**
 * Keep the visible New Session placeholder first; every other row keeps the
 * caller's order untouched.
 *
 * 置顶分区退役 (sort-tier-diverge-1204): the pinned band that used to front
 * pinned rows here cut **across 档位** — an unpinned 人解 row sank below a
 * pinned 托管 row, so 「人解置顶」 (session-row-redesign-1202 §一 键表 逐字)
 * failed on the production UI whenever a pin existed. The four-key order the
 * caller hands in (§九① 四键唯一公式) is the only order; pin is absorbed into
 * 人解 (§设想10) and keeps no display segment of its own.
 * @param members - section rows already in the caller's four-key order.
 * @returns blank placeholder first, then every row in that same order.
 */
function sectionMembers(members: readonly SessionSummary[]): SessionSummary[] {
  const placeholders: SessionSummary[] = []
  const rest: SessionSummary[] = []
  for (const member of members) {
    if (member.blank) placeholders.push(member)
    else rest.push(member)
  }
  return [...placeholders, ...rest]
}


/**
 * A blank session is the selected Workspace's provisional New Session row;
 * its canonical title never enters search (blank rows are query-excluded)
 * and the renderer localizes its display label. Unnamed history also yields an
 * empty title for localization and does not match a directory-name title search.
 */
function sessionTitle(session: SessionSummary): string {
  return session.blank ? '' : (session.title?.trim() ?? '')
}

/** Build one group without projecting session lineage into presentation. */
function buildGroup(
  key: string,
  workspaceId: WorkspaceId | undefined,
  cwd: string | undefined,
  createdAt: number | undefined,
  label: string,
  members: readonly SessionSummary[],
): Group {
  return { key, workspaceId, cwd, createdAt, label, sessions: [...members] }
}

/** Apply a stored Ungrouped order and append newly loose Sessions by recency. */
function orderedUngrouped(
  members: readonly SessionSummary[],
  stored: readonly string[] | undefined,
  summaries: SessionListState['byId'],
): SessionSummary[] {
  const byId = new Map(members.map(session => [session.id as string, session]))
  const ids = stored === undefined
    ? orderByRecency(members.map(session => session.id), summaries)
    : reconcileManualOrder(members.map(session => session.id), stored, summaries)
  return ids.flatMap((id) => {
    const session = byId.get(id)
    /* v8 ignore next -- ids are projected exclusively from the members used to build byId. */
    return session === undefined ? [] : [session]
  })
}

/**
 * Group Sessions by Workspace: one group per caller-ordered entity, with
 * members resolved from caller-ordered sessionIds. Sessions outside every
 * Workspace trail in the browser-local Ungrouped order, which falls back to
 * recency before that order is initialized.
 */
function groupByWorkspace(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  archived: ReadonlySet<SessionId>,
  archivedFilter: ArchivedFilter,
  ungroupedOrder: readonly string[] | undefined,
): Group[] {
  const groups: Group[] = []
  const accounted = new Set<SessionId>()
  for (const workspace of workspaces) {
    const members: SessionSummary[] = []
    for (const id of workspace.sessionIds) {
      const summary = list.byId[id]
      if (summary === undefined) continue // account may lead the list pull; the row appears when the summary lands
      accounted.add(id)
      if (!sessionVisible(summary, archived, archivedFilter)) continue
      members.push(summary)
    }
    // The archived-only view lists archives, not the Workspace inventory, so
    // a Workspace without archived Sessions contributes no group.
    if (archivedFilter === 'only' && members.length === 0) continue
    groups.push(buildGroup(
      workspace.workspaceId, workspace.workspaceId, workspace.path,
      Date.parse(workspace.createdAt), workspace.title, members,
    ))
  }
  const stray = list.ids
    .map(id => list.byId[id])
    .filter((s): s is SessionSummary =>
      s !== undefined && !accounted.has(s.id) && sessionVisible(s, archived, archivedFilter))
  if (stray.length > 0) {
    groups.push(buildGroup(
      UNGROUPED_KEY,
      undefined,
      undefined,
      undefined,
      '',
      orderedUngrouped(stray, ungroupedOrder, list.byId),
    ))
  }
  return groups
}

/** Keep navigation presentation independent from domain-owned interaction objects. */
function visiblePendingKind(kind: string | undefined): SessionPendingInteractionStatus | undefined {
  switch (kind) {
    case 'approval':
    case 'plan-review':
    case 'question':
      return kind
    default:
      return undefined
  }
}

function runningChildCount(list: SessionListState, parentId: SessionId, statuses: SessionStatuses): number {
  return list.projectionsBySession[parentId]?.values.subagentCatalog?.reduce(
    (count, child) => count + ((statuses.get(child.id)?.running ?? list.byId[child.id]?.running) === true ? 1 : 0),
    0,
  ) ?? 0
}

/**
 * Whether every active ask card on this Session is past its foreground wait
 * (`continued`): the row then carries leftover cards rather than a card in
 * flight, so a running row must not wear the 等人 seat (B″,
 * ask-nopass-lamp-1126). The read rides the same summary projection block the
 * attention fold reads (`ui-session` list leg); absent block, an empty
 * active list, or any `open` card leaves the flag off, so unknown state keeps
 * the awaiting presentation instead of swallowing it.
 * @param list - the session list carrying shared projection values.
 * @param sessionId - Session whose cards are read.
 * @param kind - the row's pending interaction kind; only `question` cards ride this projection.
 * @returns `true` only when a listed card exists and all of them are `continued`.
 */
function leftoverQuestionCards(
  list: SessionListState,
  sessionId: SessionId,
  kind: SessionPendingInteractionStatus | undefined,
): true | undefined {
  if (kind !== 'question') return undefined
  const active = list.projectionsBySession[sessionId]?.values.userQuestions?.active
  if (active === undefined || active.length === 0) return undefined
  return active.every(card => card.state === 'continued') ? true : undefined
}

function sessionNode(
  s: SessionSummary,
  list: SessionListState,
  statuses: SessionStatuses,
  pinned: ReadonlySet<SessionId>,
  archived: ReadonlySet<SessionId>,
  homeLabel: string,
): SessionNode {
  const status = statuses.get(s.id)
  const pendingInteraction = visiblePendingKind(status?.pendingInteraction?.kind)
  const pendingQuestionContinued = leftoverQuestionCards(list, s.id, pendingInteraction)
  const completionOutcome = status?.completionOutcome
  const completionInterrupted = status?.completionInterrupted
  const deliberateStop = status?.deliberateStop
  const childComposition = status?.childComposition
  const activeJobCount = status?.activeJobCount
  const pendingWakeup = status?.pendingWakeup
  const statusStale = status?.statusStale
  const heartbeatStale = status?.heartbeatStale
  const heartbeatStaleSeconds = status?.heartbeatStaleSeconds
  const readMarked = status?.readMarked
  const deliverableReceipt = status?.deliverableReceipt
  return {
    id: s.id,
    title: sessionTitle(s),
    blank: s.blank,
    running: status?.running ?? s.running,
    runningSubagentCount: runningChildCount(list, s.id, statuses),
    completed: status?.completionUnread === true,
    ...(completionOutcome === undefined ? {} : { completionOutcome }),
    ...(completionInterrupted === undefined ? {} : { completionInterrupted }),
    ...(deliberateStop === undefined ? {} : { deliberateStop }),
    ...(childComposition === undefined ? {} : { childComposition }),
    ...(activeJobCount === undefined ? {} : { activeJobCount }),
    ...(pendingWakeup === undefined ? {} : { pendingWakeup }),
    ...(statusStale === undefined ? {} : { statusStale }),
    ...(heartbeatStale === undefined ? {} : { heartbeatStale }),
    ...(heartbeatStaleSeconds === undefined ? {} : { heartbeatStaleSeconds }),
    ...(readMarked === undefined ? {} : { readMarked }),
    ...(deliverableReceipt === undefined ? {} : { deliverableReceipt }),
    failed: status?.completionFailed === true,
    pinned: !archived.has(s.id) && pinned.has(s.id),
    archived: archived.has(s.id),
    updatedAt: s.updatedAt,
    ...(s.cwd === undefined || s.cwd === '' ? {} : { cwd: s.cwd }),
    ...(homeLabel === '' ? {} : { homeLabel }),
    ...(pendingInteraction === undefined ? {} : { pendingInteraction }),
    ...(pendingQuestionContinued === undefined ? {} : { pendingQuestionContinued }),
  }
}

/**
 * Derive the workspace browser groups with every session as a top-level row.
 *
 * Every group shows, except that the archived-only filter drops groups
 * without visible members; sessions populate under expanded groups in the
 * caller's four-key order (置顶分区退役, sort-tier-diverge-1204). Blank
 * sessions stay
 * visible (the selected provisional New Session row leads its section);
 * archived sessions keep their slots and appear per the archived filter.
 * Content search lives outside this derivation (see {@link deriveSearchResults}).
 *
 * Queue classification (queue-zone-1113 归类义, 2026-12-03 对齐四键): there is no
 * global 「要我拿主意」 segment, and no queued band lifts above the sort either —
 * `queued` is a pure classifier whose only product here is the header badge.
 * Every row (queued or not) keeps its caller-supplied four-key order
 * (设计 session-row-redesign-1202 §一 + ask `four-key-adoption`「改为四维模型后，
 * 没有【红黄压过档位】的案例了吧？」): the queue zone's cross-tier lift retired with
 * 四键唯一公式 (§九①). Folded groups keep their `queuedRed`/`queuedYellow`
 * counts. **header-count-1213 (2026-12-13)**: the queued pair's header BADGE
 * rendering retired (统计位全灰) — the classifier and its counts stay as the
 * data channel (只报不删, per the row's boundary), while the header now also
 * tallies `stoppedCount` (resting tier ≠ running — a stopped turn with a live
 * subagent or job still counts as running, busy 修正 2026-12-16) as its second
 * grey statistic.
 * @param list - sessions list snapshot (`mainView` retention feeds containsCurrent).
 * @param workspaces - real Workspaces in Host group order with caller-projected Session order.
 * @param rowState - registry-global pin and archive sets plus the archived filter.
 * @param statuses - unified UI status by Session.
 * @param view - local expansion arrays.
 * @param queued - every queued Session id → its tier (`'p1'` red / `'p0'` yellow),
 *   from {@link deriveQueue}; empty in compositions that queue nothing.
 * @param tierFilter - attention-tier whitelist (ABCD 筛选, 视图选项小面板): rows
 *   outside the set stay out of the rendered member list. `undefined`/empty =
 *   全不选 = 不过滤. Counts (`sessionCount`/`queuedRed`/`queuedYellow`) are
 *   tallied from the UNFILTERED members — 工作区总数与红黄数不随筛选变 (A 全量
 *   恒显口径, 1202 §十一#5), so a filtered-empty group keeps its header numbers.
 * @returns group sections in render order.
 */
export function deriveGroups(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  rowState: SessionRowState,
  statuses: SessionStatuses,
  view: TreeView,
  queued: ReadonlyMap<SessionId, QueueTierId> = new Map(),
  tierFilter?: ReadonlySet<AttentionTier>,
): GroupNode[] {
  const archived = new Set(rowState.archivedSessionIds)
  const pinned = new Set(rowState.pinnedSessionIds)
  const expandedGroups = new Set(view.expandedGroups)
  const current = mainSessionId(list)
  const currentGroup = current === undefined
    ? undefined
    : owningGroupKey(workspaces, current)
  const groups: GroupNode[] = []
  for (const g of groupByWorkspace(list, workspaces, archived, rowState.archivedFilter, view.ungroupedOrder)) {
    const expanded = expandedGroups.has(g.key)
    const members = g.sessions
    let queuedRed = 0
    let queuedYellow = 0
    let stoppedCount = 0
    for (const member of members) {
      const tier = queued.get(member.id)
      if (tier === 'p1') queuedRed += 1
      else if (tier === 'p0') queuedYellow += 1
      // 已停轮口径 (header-count-1213, busy 修正 2026-12-16): the row's own
      // resting tier (statuses last, summary fallback), so a stopped main turn
      // that still carries a live subagent or background job — which draws the
      // spinner and sorts under 运行中 — counts as running here too. Reading
      // only `!running` made the header outnumber the rows that look stopped
      // (m-note folder: 4 shown, 3 readable as stopped).
      const status = statuses.get(member.id)
      if (restingStateOf(member, status, runningChildCount(list, member.id, statuses)) !== 'running') stoppedCount += 1
    }
    groups.push({
      key: g.key,
      workspaceId: g.workspaceId,
      cwd: g.cwd,
      createdAt: g.createdAt,
      label: g.label,
      sessionCount: members.length,
      queuedRed,
      queuedYellow,
      stoppedCount,
      expanded,
      containsCurrent: g.key === currentGroup,
      sessions: expanded
        ? sectionMembers(members)
          .filter(session => attentionTierPasses(session, tierFilter))
          .map(session => sessionNode(session, list, statuses, pinned, archived, g.label))
        : [],
    })
  }
  return groups
}

/**
 * Select complete flat-list membership, independently of archive visibility.
 * @param list - sessions list snapshot.
 * @returns known ordinary Session ids, including archives and blanks.
 */
export function sessionMemberIds(list: SessionListState): SessionId[] {
  return visibleSessionIds(list, [], 'show')
}

/**
 * Select visible flat-list members without deriving row presentation or ordering.
 * @param list - sessions list snapshot.
 * @param archivedSessionIds - registry-global archive set.
 * @param archivedFilter - archived-row visibility choice.
 * @returns known visible Session ids in list order, including ordinary forks and blanks.
 */
export function visibleSessionIds(
  list: SessionListState,
  archivedSessionIds: readonly SessionId[],
  archivedFilter: ArchivedFilter,
): SessionId[] {
  const archived = new Set(archivedSessionIds)
  return list.ids.filter((id) => {
    const s = list.byId[id]
    return s !== undefined && sessionVisible(s, archived, archivedFilter)
  })
}

/**
 * Derive flat rows from the browser's complete ordered Session ids: the blank
 * placeholder leads and every other row keeps the supplied order (置顶分区
 * 退役, sort-tier-diverge-1204).
 * @param list - sessions list snapshot used to select the ids.
 * @param sessionIds - complete account members in the selected order, including hidden archives.
 * @param rowState - registry-global pin and archive sets plus the archived filter.
 * @param statuses - unified UI status by Session.
 * @param workspaces - Workspace membership for each row's home label (collab step3
 *   §6.1 归宿短标); empty in compositions without the Workspace baseline.
 * @param tierFilter - attention-tier whitelist (ABCD 筛选); `undefined`/empty =
 *   全不选 = 不过滤. Hides rows only — the supplied order is untouched (正交).
 * @returns flat rows in the supplied order with current status indicators.
 */
export function deriveFlat(
  list: SessionListState,
  sessionIds: readonly SessionId[],
  rowState: SessionRowState,
  statuses: SessionStatuses,
  workspaces: readonly WorkspaceView[] = [],
  tierFilter?: ReadonlySet<AttentionTier>,
): SessionNode[] {
  const archived = new Set(rowState.archivedSessionIds)
  const pinned = new Set(rowState.pinnedSessionIds)
  const homeLabels = workspaceTitleBySession(workspaces)
  const members = sessionIds.flatMap((id) => {
    const session = list.byId[id]
    return session !== undefined && sessionVisible(session, archived, rowState.archivedFilter)
      ? [session]
      : []
  })
  return sectionMembers(members)
    .filter(session => attentionTierPasses(session, tierFilter))
    .map(session => sessionNode(session, list, statuses, pinned, archived, homeLabels.get(session.id) ?? ''))
}


/** Display label of each Session's Workspace: its first Workspace's title, else its cwd label. */
function workspaceLabels(workspaces: readonly WorkspaceView[]): (summary: SessionSummary) => string {
  const workspaceBySession = new Map<SessionId, string>()
  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds) {
      if (!workspaceBySession.has(sessionId)) workspaceBySession.set(sessionId, workspace.title)
    }
  }
  return summary => workspaceBySession.get(summary.id) ?? workspaceLabel(summary.cwd)
}

/**
 * Search index over the Sessions sidebar search can show, newest first: title
 * and Workspace match fuzzily, the Session id as a substring. Blank placeholders
 * are left out because their canonical title displays localized.
 * @param list - session metadata authority.
 * @param workspaces - Workspace membership and display labels.
 * @param archivedSessionIds - registry-global archive set (members match per the archived filter).
 * @param archivedFilter - archived-row visibility choice; search follows it.
 * @param previous - the index of an earlier list; its prepared titles, labels, and ids are reused.
 * @returns the index {@link deriveSearchResults} searches.
 */
export function sessionSearchIndex(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  archivedSessionIds: readonly SessionId[],
  archivedFilter: ArchivedFilter,
  previous?: TextSearchIndex<SessionSummary>,
): TextSearchIndex<SessionSummary> {
  const archived = new Set(archivedSessionIds)
  const labelOf = workspaceLabels(workspaces)
  const visible = list.ids.filter((id) => {
    const summary = list.byId[id]
    return summary !== undefined && !summary.blank && sessionVisible(summary, archived, archivedFilter)
  })
  const sessions = orderByRecency(visible, list.byId).map(id => list.byId[id] as SessionSummary)
  const keys = (summary: SessionSummary): SearchKeys => ({ fuzzy: [sessionTitle(summary), labelOf(summary)], substring: [summary.id] })
  return previous === undefined ? new TextSearchIndex(sessions, keys) : previous.update(sessions, keys)
}

/**
 * Merge immediate title/Workspace/Session id fuzzy matches with ranked Host content
 * matches. Local rows lead best match first, newest first among equal matches;
 * content-only rows retain backend order, and duplicate sessions receive the
 * backend snippet in place.
 * @param list - session metadata authority.
 * @param workspaces - Workspace membership and display labels.
 * @param query - caller text; surrounding whitespace is ignored.
 * @param archivedSessionIds - registry-global archive set (members match per the archived filter).
 * @param archivedFilter - archived-row visibility choice; search follows it.
 * @param statuses - unified UI status by Session.
 * @param content - ranked Host content-search page.
 * @param limit - protocol-owned maximum merged row count.
 * @param index - {@link sessionSearchIndex} of the same list, Workspaces, and archive choice.
 * @param tierFilter - attention-tier whitelist (ABCD 筛选); `undefined`/empty =
 *   全不选 = 不过滤. Applied before the `limit` cut so a filtered search still
 *   fills its page from the rows the human chose to see.
 * @returns bounded deduplicated flat rows and a refine-query hint bit.
 */
export function deriveSearchResults(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  query: string,
  archivedSessionIds: readonly SessionId[],
  archivedFilter: ArchivedFilter,
  statuses: SessionStatuses,
  content: { items: readonly SessionSearchResultItem[]; hasMore: boolean },
  limit: number,
  index: TextSearchIndex<SessionSummary>,
  tierFilter?: ReadonlySet<AttentionTier>,
): SearchResultSet {
  if (query.trim() === '') return { items: [], hasMore: false }
  const archived = new Set(archivedSessionIds)

  const workspaceBySession = workspaceTitleBySession(workspaces)
  const labelOf = (summary: SessionSummary): string =>
    workspaceBySession.get(summary.id) ?? workspaceLabel(summary.cwd)
  const contentBySession = new Map<SessionId, SessionSearchResultItem>()
  for (const item of content.items) {
    if (!contentBySession.has(item.sessionId)) contentBySession.set(item.sessionId, item)
  }

  const orderedLocal = index.search(query)

  const ordered: SessionSummary[] = []
  const included = new Set<SessionId>()
  const include = (summary: SessionSummary): void => {
    if (included.has(summary.id)) return
    included.add(summary.id)
    ordered.push(summary)
  }
  for (const summary of orderedLocal) include(summary)
  for (const item of content.items) {
    const summary = list.byId[item.sessionId]
    if (summary !== undefined && !summary.blank && sessionVisible(summary, archived, archivedFilter)) include(summary)
  }

  return {
    items: ordered.filter(summary => attentionTierPasses(summary, tierFilter)).slice(0, limit).map((summary) => {
      const match = contentBySession.get(summary.id)
      const status = statuses.get(summary.id)
      const pendingInteraction = visiblePendingKind(status?.pendingInteraction?.kind)
      const pendingQuestionContinued = leftoverQuestionCards(list, summary.id, pendingInteraction)
      const completionOutcome = status?.completionOutcome
      const completionInterrupted = status?.completionInterrupted
      const deliberateStop = status?.deliberateStop
      const childComposition = status?.childComposition
      const activeJobCount = status?.activeJobCount
      const pendingWakeup = status?.pendingWakeup
      const statusStale = status?.statusStale
      const heartbeatStale = status?.heartbeatStale
      return {
        id: summary.id,
        title: sessionTitle(summary),
        workspace: labelOf(summary),
        running: status?.running ?? summary.running,
        runningSubagentCount: runningChildCount(list, summary.id, statuses),
        ...(pendingInteraction === undefined
          ? {}
          : { pendingInteraction }),
        ...(pendingQuestionContinued === undefined
          ? {}
          : { pendingQuestionContinued }),
        completed: status?.completionUnread === true,
        ...(completionOutcome === undefined ? {} : { completionOutcome }),
        ...(completionInterrupted === undefined ? {} : { completionInterrupted }),
        ...(deliberateStop === undefined ? {} : { deliberateStop }),
        ...(childComposition === undefined ? {} : { childComposition }),
        ...(activeJobCount === undefined ? {} : { activeJobCount }),
        ...(pendingWakeup === undefined ? {} : { pendingWakeup }),
        ...(statusStale === undefined ? {} : { statusStale }),
        ...(heartbeatStale === undefined ? {} : { heartbeatStale }),
        ...(status?.heartbeatStaleSeconds === undefined ? {} : { heartbeatStaleSeconds: status.heartbeatStaleSeconds }),
        failed: status?.completionFailed === true,
        archived: archived.has(summary.id),
        ...match === undefined ? {} : { snippet: match.snippet },
      }
    }),
    hasMore: content.hasMore || ordered.length > limit,
  }
}

/** Normalize separators for comparison without interpreting POSIX backslashes as separators. */
function folderPath(path: string): string {
  const windows = /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
  return (windows ? path.replaceAll('\\', '/') : path).replace(/\/+$/, '')
}

/**
 * Find the nearest registered ancestor, excluding the Workspace directory itself.
 * Paths use Host spelling; matching is case-sensitive, like Workspace identity.
 * @param path - Workspace directory.
 * @param parents - registered Workspace directory paths.
 * @returns the owning parent path, or undefined when no parent contains the Workspace.
 */
export function owningParentFolder(path: string, parents: readonly string[]): string | undefined {
  const child = folderPath(path)
  let owner: string | undefined
  let length = -1
  for (const parent of parents) {
    const root = folderPath(parent)
    if (root.length > length && child !== root && child.startsWith(`${root}/`)) {
      owner = parent
      length = root.length
    }
  }
  return owner
}

/** One queue tier (classification only since queue-zone-1113 — nothing renders a tier as a segment). */
export interface QueueTier {
  /** Human-queue tier label key: `'p0'` (等回话·被卡, yellow) or `'p1'` (死局/验收例外, red). */
  tier: QueueTierId
  /** Tier rows ordered by recency; severity deliberately stays out of the order. */
  sessions: readonly SessionNode[]
}

/**
 * Queue tier of one queued Session: `'p1'` red (unread failed stop awaiting a
 * ruling) or `'p0'` yellow (awaiting the user's reply). Rendered order is
 * always red first (queue-zone-1113), whatever the internal tier array order.
 */
export type QueueTierId = 'p0' | 'p1'

/** The queue classification: populated tiers plus every queued id with its tier. */
export interface QueueSegment {
  /**
   * Populated tiers in internal tier order (P0 before P1). No surface renders
   * them directly — the group header badge reads `queued` (red before yellow);
   * placement belongs to the four-key order (queue lift retired 2026-12-03).
   */
  tiers: readonly QueueTier[]
  /**
   * Every queued Session id → its tier. Queued rows never leave their
   * Workspace group and keep their four-key position (queue-zone-1113 归类义,
   * 2026-12-03 对齐四键); this map is what the group header badge counts.
   */
  queued: ReadonlyMap<SessionId, QueueTierId>
}

/**
 * Classify the 「要我拿主意」 rows (collab step3 §一 裁定 C · 混合): P0 holds
 * awaiting-interaction rows, P1 holds unread failed stops awaiting a ruling.
 * P1 skips rows currently running (2026-10-31 在跑出队裁定): a re-run is
 * already being handled, yet its previous failure's durable projection only
 * flips when the new turn ends, which used to strand a live run in the queue
 * for its whole duration. P0 keeps its rows regardless — 等回话 outranks. P2
 * (泄漏) and P3 (没在跑) keep no mechanical carrier on this list yet (step3
 * §3.1 marks both 无现行), so they populate nothing rather than guess. Within a
 * tier rows order by recency — severity is a hover/color label and never a
 * queue key (step1 §2.3 终态收敛). Archived and blank rows never queue.
 * Subagent rows never queue either — same rule as `sessionVisible`: they
 * surface through their parent's catalog, never as standalone rows.
 *
 * queue-zone-1113 (2026-11-13 ruling) · 2026-12-03 对齐四键: this is a pure
 * classifier, not a placement. There is no global segment, count bar, or fold —
 * every queued row renders at its four-key position inside its group (or in the
 * flat list's four-key order); the queue's cross-tier lift retired with 四键
 * 唯一公式 (设计 session-row-redesign-1202 §九①, ask `four-key-adoption`).
 * @param list - sessions list snapshot.
 * @param statuses - unified UI status by Session.
 * @param archivedIds - registry-global archive set.
 * @param workspaces - Workspace membership for each queued row's home label
 *   (collab step3 §6.1 归宿短标); empty in compositions without the Workspace baseline.
 * @returns the populated tiers plus the queued id → tier map.
 */
export function deriveQueue(
  list: SessionListState,
  statuses: SessionStatuses,
  archivedIds: readonly SessionId[],
  workspaces: readonly WorkspaceView[] = [],
): QueueSegment {
  const archived = new Set(archivedIds)
  const pinned = new Set<SessionId>()
  const homeLabels = workspaceTitleBySession(workspaces)
  const p0: SessionNode[] = []
  const p1: SessionNode[] = []
  for (const id of list.ids) {
    const s = list.byId[id]
    if (s === undefined || s.blank || s.origin === 'subagent' || archived.has(id)) continue
    const node = sessionNode(s, list, statuses, pinned, archived, homeLabels.get(id) ?? '')
    if (node.pendingInteraction !== undefined) p0.push(node)
    // 在跑不出队 (2026-10-31 裁定): a live re-run is being handled, not
    // awaiting a ruling; an unknown running state keeps the row visible.
    // 被打断入黄 (statusdot-cut-amber-1230): a shutdown cut is not a ruling —
    // it files with the yellow tier (stays visible, no red band / 🔴 count);
    // an ordinary failed stop keeps p1.
    else if (!node.running && node.completed && node.completionOutcome === 'failed') {
      if (node.completionInterrupted === true) p0.push(node)
      else p1.push(node)
    }
  }
  const byRecency = (left: SessionNode, right: SessionNode): number => right.updatedAt - left.updatedAt
  p0.sort(byRecency)
  p1.sort(byRecency)
  const tiers: QueueTier[] = []
  const queued = new Map<SessionId, QueueTierId>()
  if (p0.length > 0) {
    tiers.push({ tier: 'p0', sessions: p0 })
    for (const node of p0) queued.set(node.id, 'p0')
  }
  if (p1.length > 0) {
    tiers.push({ tier: 'p1', sessions: p1 })
    for (const node of p1) queued.set(node.id, 'p1')
  }
  return { tiers, queued }
}

/**
 * 回合归属状态序档位 (拍板账⑧, 2026-11-01 修订): the three tiers the ②段
 * sorts by — 已完成 > 静默 > 运行中.
 */
export type RestingState = 'completed' | 'silent' | 'running'

/** Rank of each {@link RestingState}; lower sorts earlier. */
const RESTING_STATE_RANK: Readonly<Record<RestingState, number>> = {
  completed: 0,
  silent: 1,
  running: 2,
}

/**
 * Map one row onto its 回合归属 tier (状态序 mapping 口径, step3 §一 ⑧):
 * - now-failed — a stopped turn whose unread stop failed keeps the row's red
 *   face (statusdot-chain-order-1123 镜像行面): `sessionBaseStatuses` ranks
 *   that branch above the busy arrangements under the same `!running` gate, so
 *   this判定 runs first and 旁路在跑 (subagents / jobs) never sinks the row
 *   into `running`. It files with the other "waiting on me" reminders.
 * - `running` — the ball is under the bot's feet, so the row sinks (防打扰).
 *   Checked next: a durable green dot from a previous turn stays lit while the
 *   next turn runs, and that row is not awaiting my acceptance yet.
 * - live subagents / live background jobs — the same answer for the same
 *   reason: the bot is still working this row even though its own turn is
 *   closed. `sessionBaseStatuses` ranks both above the unread-completion dot,
 *   so the row *renders* as busy (spinner / gear) while a tier built from
 *   `running` + `completionUnread` alone would file it under 已完成 — a busy
 *   row parked inside the acceptance block, which is what the sidebar showed
 *   for `ask panel` (1 subagent running) and `taskbot-接管` (background job).
 *   The tier has to agree with the glyph the row actually draws — which is
 *   exactly why the now-failed branch above must outrank this one: that row
 *   draws the red ✕, not the spinner.
 * - otherwise `completionUnread` — the 待收讫 dot is the "waiting on me" state.
 * - otherwise `silent` — stopped with nothing owed to either side.
 * `running` reads the live status when it carries one and falls back to the
 * Host list row, the same precedence `sessionNode` uses for the rendered dot.
 * @param summary - list row carrying the Host running baseline.
 * @param status - live UI status for that row, when one has been published.
 * @param runningSubagents - direct running subagent count (default 0 when the
 * caller has no catalog yet), the same number `sessionNode` renders.
 * @returns the row's tier.
 */
export function restingStateOf(
  summary: Pick<SessionSummary, 'running'>,
  status: SessionStatus | undefined,
  runningSubagents = 0,
): RestingState {
  const running = status?.running ?? summary.running
  // 停轮未读失败先于 busy 判 (statusdot-chain-order-1123): the row renders
  // the red ✕ even while subagents/jobs are alive, so it must not sink into
  // `running`; it files with the "waiting on me" reminders instead.
  if (!running && status?.completionUnread === true && status.completionOutcome === 'failed') {
    return 'completed'
  }
  if (running || runningSubagents > 0) return 'running'
  if ((status?.activeJobCount ?? 0) > 0) return 'running'
  if (status?.completionUnread === true) return 'completed'
  return 'silent'
}

/**
 * Ordering of the rows the caller hands over (collab step3 §6.2 q6-attr,
 * revised by 拍板账⑧): `f(置顶过渡优先, 状态序[已完成 > 静默 > 运行中], 最近活跃时间)`.
 * Nothing sits above this comparator anymore — the queued red/yellow bands that
 * used to lift over it (queue-zone-1113) retired on 2026-12-03 with 四键唯一公式
 * (设计 session-row-redesign-1202 §九①), so queued rows rank here like every
 * other row. The comparator still fixes the order of everything else.
 * Pure: the caller feeds the row facts and holds no second state. The
 * attribute plane is out of the sort key as of 拍板账⑧ — 优先级 no longer
 * ranks anything here; the 属性缺省 hover hint in `rows/Rows.tsx` keeps naming
 * the default placement to the user, which is display only.
 *
 * 排序只在加载/刷新时计算 (取舍记录): the sort is a pure function of the
 * snapshot the caller hands over, so the order changes only when a list or
 * status snapshot lands — never per render tick and never off a relative clock,
 * which is what keeps rows from jittering. A status snapshot *is* a load, so a
 * state transition does move its row once (完成时状态翻转自然上浮 = 状态迁移即
 * 通知); the secondary key is the absolute `updatedAt`, so a moved row never
 * re-shuffles inside its new tier and one transition never moves a row twice.
 * The render phase cannot postpone that single move without holding a stale
 * snapshot, so "只在加载/刷新时计算" is realized as "computed from the
 * snapshot, not from the clock" — recorded here because the tradeoff is a
 * deliberate one rather than an oversight.
 *
 * Reserved slots (四留口子, 槽位已留不接线 — comments only, zero behaviour):
 * ① 红点例外拉起 — a provably hung red-dot row lifts above its own tier;
 * ② 假运行中降级 — a stuck "running" row drops to its true tier;
 * ③ 完成者二级键 — owner-aware tie-break inside 已完成 (needs the bot/human
 * ownership ruling first, so the slot stays empty until then);
 * ④ bot 泳道 — owner lanes that keep bot churn out of human work in-tray.
 * None of the four feeds this comparator yet; adding one is a follow-up task.
 *
 * Manual drag order stays the caller's business (this comparator ranks rows
 * handed to it unsorted).
 * @param left - left row facts.
 * @param right - right row facts.
 * @returns the sort rank: negative when left leads.
 */
export function compareRestingRows(
  left: { readonly pinned: boolean; readonly state: RestingState; readonly updatedAt: number },
  right: { readonly pinned: boolean; readonly state: RestingState; readonly updatedAt: number },
): number {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1
  const rank = RESTING_STATE_RANK[left.state] - RESTING_STATE_RANK[right.state]
  if (rank !== 0) return rank
  return right.updatedAt - left.updatedAt
}

/**
 * 权限·冻结轴 (freeze-permission tier) — 键③ 的轴1 (设计
 * session-row-redesign-1202 §一 排序键表, 2026-12-28 四次修订 改称「权限」).
 * row-perm-triaxis-1221 二值化: the freeze-permission axis's two values —
 * 托管 `auto` / 非托管 `human` (legacy `human-thaw` / `human-freeze`
 * read-compat normalize to `human`; their difference lives in the 现态,
 * carried by key ② `frozen`). 键③ now ranks BOTH permission axes together:
 * this tier plus the archive axis ({@link archiveManagedOf}) collapse into
 * the four units 双非 ＞ A非F托 ＞ A托F非 ＞ 双托 ({@link permissionRank4});
 * key ② frozen stays above, so the 8 zones sort 未冻 4 区 then 已冻 4 区.
 */
export type SortTier = 'human' | 'auto'

/**
 * 状态色 (status color) — key ④ of the five-layer ordering (设计
 * session-row-redesign-1202 §一 排序键表, 2026-12-28 四次修订编号): 红 ＞ 黄 ＞
 * 绿 ＞ 转圈 ＞ 灰, one whole segment read at once; 红黄 never lifts across tiers.
 */
export type SortColor = 'red' | 'yellow' | 'green' | 'spinning' | 'gray'

/**
 * Read a row's 分组章·注意力温度 (attention tier) off its projection wire value — the
 * client-side canonical default for the five-layer ordering (设计
 * session-row-redesign-1202 §十一 拍板①). The wire value is the session-side
 * single source (`attentionTier` projection, `?? 'C'` fail-open at the host);
 * this reader is the client mirror of that same rule: anything missing or
 * malformed is `C`, so an un-upgraded row keeps today's four-key order (零回归
 * anchor — every row C ⇒ key ① is constant).
 * @param value - raw wire value from `projectionValues.attentionTier`.
 * @returns the tier, failing open to `C`.
 */
export function attentionTierFromValue(value: unknown): AttentionTier {
  return value === 'A' || value === 'B' || value === 'C' || value === 'D' ? value : 'C'
}

/**
 * Read a row's attention tier off its list projection — the `FourKeyFacts`
 * input for key ①. Structural read only: the fold owns the live snapshot, the
 * sort never holds a second copy (裁定① 单源: 视图层只读).
 * @param summary - the session list row carrying the projection values.
 * @returns the tier, failing open to `C`.
 */
export function attentionTierOf(summary: Pick<SessionSummary, 'projectionValues'>): AttentionTier {
  return attentionTierFromValue(
    (summary.projectionValues as Readonly<Record<string, unknown>> | undefined)?.['attentionTier'],
  )
}

/**
 * The attention-tier row filter predicate (ABCD 筛选, 视图选项小面板): a
 * whitelist where 全不选 = 不过滤. Applied at row-render level only, AFTER the
 * group's counts are tallied, so filtering never rewrites a header's numbers
 * and never reorders members (正交于排序 — 过滤不改组内序).
 * @param summary - the row's list projection.
 * @param tierFilter - the active whitelist; `undefined`/empty shows everything.
 * @returns `true` when the row may render.
 */
export function attentionTierPasses(
  summary: Pick<SessionSummary, 'projectionValues'>,
  tierFilter: ReadonlySet<AttentionTier> | undefined,
): boolean {
  return tierFilter === undefined || tierFilter.size === 0 || tierFilter.has(attentionTierOf(summary))
}

/**
 * Rank of each {@link AttentionTier}; lower sorts earlier (A 0 … D 3) — key ①
 * of the five-layer chain (A ＞ B ＞ C ＞ D, 设计 §十一 拍板②). Default all-C
 * makes this key constant ⇒ zero regression against today's four-key order.
 */
const SORT_ATTENTION_RANK: Readonly<Record<AttentionTier, number>> = {
  A: 0, B: 1, C: 2, D: 3,
}

/** The four attention tiers a row can carry, in descending sort order. */
export const ATTENTION_TIERS: readonly AttentionTier[] = ['A', 'B', 'C', 'D']

/**
 * The row facts the five-layer formula ranks; pure input, no second state.
 */
export interface FourKeyFacts {
  /**
   * 键① 分组章 (注意力温度 ABCD): A ＞ B ＞ C ＞ D. Absent ⇒ `C` (fail-open, so
   * every legacy caller's facts are all-C and key ① never fires — 零回归).
   */
  attention?: AttentionTier
  /** 键② 冻结态: `false` (未冻) sorts before `true` (已冻). */
  frozen: boolean
  /**
   * 键③ 权限·冻结轴 (四档 row-perm-triaxis-1221 轴1): 非托管 `human` (F非) ／
   * 托管 `auto` (F托); 与 {@link archiveManagedOf} 合成四档 rank
   * (见 {@link permissionRank4}) — 2026-12-28 起不再随键② 分道。
   */
  tier: SortTier
  /**
   * 键③ 权限·归档轴 (轴2, 2026-12-28 接入排序): `false` = 非托管归档 (A非),
   * `true` = 托管归档 (A托); 投影缺省已在 {@link archiveManagedOf} 按类解析。
   */
  archiveManaged: boolean
  /** 键④ 状态色: 红 0 ＞ 黄 1 ＞ 绿 2 ＞ 转圈 3 ＞ 灰 4. */
  color: SortColor
  /** 键⑤ 最近更新: newer sorts first. */
  updatedAt: number
}

/**
 * Read a row's 归档权限 (archive permission, 键③ 轴2) off its projection wire
 * value — the axis row-perm-triaxis-1221 split out on 2026-12-22, picked up
 * by the sort on 2026-12-28 (裁定 = ask `sort-perm` Q1 甲). Structural read of
 * `projectionValues['managed']` (wire `{mode, source, sessionType}`, the
 * `SessionClassLine` precedent): `mode === 'managed'` ⇒ 托管, `mode ===
 * 'non-managed'` ⇒ 非托管; missing or malformed fails open to the
 * session-class default — `bot-boss`/`bot-worker` ⇒ 托管, human/unknown ⇒
 * 非托管 (the same direction `managed-projection` computes host-side, so a
 * standalone row without the archive plugin sorts exactly like its class
 * says). Worst case = rows carrying neither projection all read A非 and key ③
 * degrades to the freeze axis alone (fail-open, 不炸不卡).
 * @param summary - the session list row carrying the projection values.
 * @returns whether the row's archive permission is managed.
 */
export function archiveManagedOf(summary: Pick<SessionSummary, 'projectionValues'>): boolean {
  const values = summary.projectionValues as Readonly<Record<string, unknown>> | undefined
  const managed = values?.['managed']
  if (managed !== null && typeof managed === 'object') {
    const mode = (managed as { mode?: unknown }).mode
    if (mode === 'managed') return true
    if (mode === 'non-managed') return false
  }
  return values?.['sessionClass'] === 'bot-boss' || values?.['sessionClass'] === 'bot-worker'
}

/**
 * Rank of the four permission units (键③, 裁定甲 2026-12-28 = ask `sort-perm`
 * Q1): the archive axis is primary (A非 ＞ A托 — 归档决定行到终态消不消失),
 * the freeze axis breaks the tie (F非 ＞ F托 — 冻结只决定动不动), i.e. the
 * user's `F红A红 > F蓝A红 > F红A蓝 > F蓝A蓝` expanded as
 * `(A非 ? 0 : 2) + (F非 ? 0 : 1)`:
 *
 * - 双非 (F非A非) 0 ＞ A非F托 (F蓝A红) 1 ＞ A托F非 (F红A蓝) 2 ＞ 双托 (F蓝A蓝) 3.
 *
 * Key ② frozen stays above this key ⇒ the 8 zones of row-perm-triaxis-1221 §2
 * sort as 未冻 4 区 then 已冻 4 区, each in this order. 知情点 = 已冻道翻面:
 * 人冻 (已冻双非) rises above 托管已冻 (old park-last reversed, accepted with
 * 甲 — mixed units stay rare under the class default 双非/双托).
 * @param tier - the row's freeze-permission tier (轴1).
 * @param archiveManaged - the row's archive permission (轴2).
 * @returns the rank, lower sorts earlier.
 */
function permissionRank4(tier: SortTier, archiveManaged: boolean): number {
  return (archiveManaged ? 2 : 0) + (tier === 'human' ? 0 : 1)
}

/** Rank of each {@link SortColor}; lower sorts earlier (红 0 … 灰 4). */
const SORT_COLOR_RANK: Readonly<Record<SortColor, number>> = {
  red: 0,
  yellow: 1,
  green: 2,
  spinning: 3,
  gray: 4,
}

/**
 * Five-layer lexicographic ordering of session rows — the single sorting
 * formula (设计 session-row-redesign-1202 §一 排序键表, 2026-12-02 二次修订;
 * §九① 拍板「四键唯一公式」; §十一 拍板② 扩为五层; 2026-12-28 四次修订 =
 * 键③接归档轴成 4 档 + 键①改称分组章、键③改称权限 — ask `sort-perm` Q1 甲 +
 * `sort-names-2` 按推荐). Keys are compared in order and the first difference
 * decides:
 *
 * 1. 分组章 (注意力温度, attention): A ＞ B ＞ C ＞ D — key ① of the
 *    五层排序链 (分组章 ＞ 冻结态 ＞ 权限 ＞ 状态色 ＞ 时间). Fail-open `C`
 *    when absent, so an all-C field (今天 every row) is constant ⇒ identical
 *    output to today's four-key order (零回归). The workspace grouping stays
 *    the outer loop; this key only reorders *inside* one group.
 * 2. 冻结态 (处置): 未冻 ＞ 已冻 — freezing is the explicit "leave it for
 *    now", so a frozen row sinks below everything (键② 判据源 = 「有的红灯黄灯，
 *    我也想先冻结」); a frozen row's red/yellow dot still shows, it just does
 *    not rise.
 * 3. 权限 (处置, 四档 row-perm-triaxis-1221 轴1×轴2): 双非 ＞ A非F托 ＞
 *    A托F非 ＞ 双托 ({@link permissionRank4}, A 主 F 次) — 归档权限压冻结
 *    权限, 因为归档决定滞留、冻结只决定暂缓. Key ② frozen stays above, so the
 *    8 zones sort 未冻 4 区 then 已冻 4 区; 翻面知情点 = 人冻 (已冻双非) 先于
 *    托管已冻 (裁定甲 2026-12-28).
 * 4. 状态色: 红 ＞ 黄 ＞ 绿 ＞ 转圈 ＞ 灰 — the status layer's only key, read as
 *    one whole segment; 红黄 never lifts across tiers.
 * 5. 最近更新: newest first (`right.updatedAt - left.updatedAt`), the tail key.
 *
 * Keys ②+③ (处置) therefore always outrank key ④ (状态色) — 处置 ＞ 紧急, the
 * ruling carried by ask `four-key-adoption`: 「处置 > 紧急 … 处置才是最大的
 * 【紧急】」(2026-12-02). Pure: the caller feeds the row facts and holds no
 * second state; fully equal facts return 0 (callers tie-break separately).
 * @param left - left row facts.
 * @param right - right row facts.
 * @returns the sort rank: negative when left leads.
 */
export function compareFourKeyRows(left: FourKeyFacts, right: FourKeyFacts): number {
  // 键① 分组章 (注意力温度): A ＞ B ＞ C ＞ D (缺省一律 C, 恒等键 — 零回归).
  const attention = SORT_ATTENTION_RANK[left.attention ?? 'C'] - SORT_ATTENTION_RANK[right.attention ?? 'C']
  if (attention !== 0) return attention
  // 键② 冻结态: 未冻 ＞ 已冻.
  if (left.frozen !== right.frozen) return left.frozen ? 1 : -1
  // 键③ 权限 (四档, 裁定甲 2026-12-28): A 主 F 次 — 双非 ＞ A非F托 ＞ A托F非 ＞
  // 双托 (lane 已同, 轴1×轴2 统一 rank, 不再随键② 分道; 处置层, 压过状态色).
  const tier = permissionRank4(left.tier, left.archiveManaged) - permissionRank4(right.tier, right.archiveManaged)
  if (tier !== 0) return tier
  // 键④ 状态色: 红 ＞ 黄 ＞ 绿 ＞ 转圈 ＞ 灰 (同权限档内整段一次读).
  const color = SORT_COLOR_RANK[left.color] - SORT_COLOR_RANK[right.color]
  if (color !== 0) return color
  // 键⑤ 最近更新: 新 ＞ 旧, 尾键.
  return right.updatedAt - left.updatedAt
}

/**
 * Map one row onto the status color the five-layer formula ranks (键④, 设计
 * session-row-redesign-1202 §一 排序键表: 红 ＞ 黄 ＞ 绿 ＞ 转圈 ＞ 灰).
 *
 * This is the primary-seat chain `sessionBaseStatuses` in `rows/Rows.tsx`
 * paints, transposed onto the sort's pure inputs: 等人 warning (黄) → stopped
 * unread failure (红) → the running turn (转圈) → the 💤 wake-up mark (the
 * idle dot's glyph, so 灰) → live subagents/jobs (转圈) → unread completion
 * (绿) → idle (灰). The stale ring rides the last-known state's dot and never
 * changes its color, so `statusStale`/`heartbeatStale` deliberately do not
 * appear. The two chains must stay in step: the sort ranks the color the row
 * actually draws (a busy row sinking under the完成 block is exactly the
 * statusdot-chain-order-1123 mirror the old 状态序 tier carried).
 * @param list - session list carrying the question-card projection B″ reads.
 * @param summary - list row carrying the Host running baseline.
 * @param status - live UI status for that row, when one has been published.
 * @param runningSubagents - direct running-subagent count (default 0 when the
 *   caller has no catalog yet), the same number `sessionNode` renders.
 * @returns the row's status color.
 */
export function sortColorOf(
  list: SessionListState,
  summary: Pick<SessionSummary, 'id' | 'running'>,
  status: SessionStatus | undefined,
  runningSubagents = 0,
): SortColor {
  const running = status?.running ?? summary.running
  const pendingInteraction = visiblePendingKind(status?.pendingInteraction?.kind)
  const pendingQuestionContinued = leftoverQuestionCards(list, summary.id, pendingInteraction)
  // B″ 灯改真 (ask-nopass-lamp-1126): a RUNNING row whose question cards are
  // all `continued` works rather than waits — spinner, never 黄灯.
  if (pendingInteraction !== undefined && !(running && pendingQuestionContinued === true)) return 'yellow'
  // 失败例外 + 改序 (statusdot-chain-order-1123): a stopped unread failure
  // keeps the red face even while subagents or jobs are alive.被打断入黄
  // (statusdot-cut-amber-1230): an external cut files yellow, never red.
  if (!running && status?.completionUnread === true && status.completionOutcome === 'failed') {
    return status.completionInterrupted === true ? 'yellow' : 'red'
  }
  if (running) return 'spinning'
  // 💤 待唤醒 above the busy arrangements (2026-11-23 chain): the mark rides
  // the idle dot, so the row reads 灰 while its live counts stay hover lines.
  if (status?.pendingWakeup === true) return 'gray'
  if (runningSubagents > 0 || (status?.activeJobCount ?? 0) > 0) return 'spinning'
  // 待收讫·通过 embeds ✓ in the enlarged green dot (五态定稿 §二).
  if (status?.completionUnread === true) return 'green'
  return 'gray'
}

/**
 * Project known account members by the five-layer formula — the single
 * sorting formula (设计 session-row-redesign-1202 §一 排序键表, 2026-12-02 二次
 * 修订; §九① 拍板「A 废弃：拖拽与 order-by 一并下岗，四键唯一公式」; §十一 拍板
 * ② 扩为五层「ABCD ＞ 会话活动温度 ＞ 状态色 ＞ 时间」):
 *
 * 1. 分组章 (注意力温度, attention): A ＞ B ＞ C ＞ D.
 * 2. 冻结态 (处置): 未冻 ＞ 已冻.
 * 3. 权限 (处置, 四档 row-perm-triaxis-1221 轴1×轴2): 双非 ＞ A非F托 ＞
 *    A托F非 ＞ 双托 — 未冻 4 区在前、已冻 4 区在后 (键② 仍压键③).
 * 4. 状态色: 红 ＞ 黄 ＞ 绿 ＞ 转圈 ＞ 灰 (via {@link sortColorOf}).
 * 5. 最近更新: newest first; the Session id tie-break keeps equal facts
 *    deterministic.
 *
 * Rows without a summary are omitted until it arrives.
 *
 * 数据源 (freeze-exit-fsm-1203 分期3, §6.7.1 B2 + ABCD 落地施工分期1):
 * 键① 分组章 (注意力温度) reads the summary's own `projectionValues ['attentionTier']`
 * — the session-side single source written by
 * `api-session-controller/attention-tier` (裁定①, no second copy), fail-open
 * C when absent (零回归: every row C ⇒ key ① constant). 键③ 权限 reads the
 * caller's tier map for the freeze axis — the fold of `SessionSummary
 * .projectionValues ['freezeControl']` in `session-actions/fsm-freeze.ts` (an
 * absent control falls back by session class, §6.2 缺省单源一条规则) — plus the
 * archive axis straight off the summary via {@link archiveManagedOf}
 * (2026-12-28 接入, fail-open 类缺省), so every known row carries the four-
 * unit permission. 键② reads the caller's frozen-id set (the same summary
 * fold the ❄/🔒 row badge paints).
 * @param sessionIds - authoritative account membership.
 * @param list - current Session list state; `byId` feeds the summary facts,
 *   `projectionsBySession` feeds the running-subagent count the color reads.
 * @param statuses - unified UI status by Session, for the 状态色.
 * @param frozenIds - Sessions currently frozen (键② 已冻); absent = none.
 *   Keyed by plain string because that is how the fsm-freeze store
 *   (`FrozenMap`) keys its snapshot — SessionId widens to string freely.
 * @returns known members ranked by the five keys, newest first within equal facts.
 */
export function orderByResting(
  sessionIds: readonly SessionId[],
  list: SessionListState,
  statuses: SessionStatusSnapshot,
  frozenIds?: ReadonlySet<string>,
  tiers?: ReadonlyMap<string, SortTier>,
): SessionId[] {
  return sessionIds.flatMap((id) => {
    const summary = list.byId[id]
    if (summary === undefined) return []
    return [{
      id,
      facts: {
        // 键① attention: read straight off the session projection — the
        // session-side single source (裁定①); no second copy, fail-open C.
        attention: attentionTierOf(summary),
        frozen: frozenIds?.has(id) ?? false,
        // 键③ 权限·冻结轴: the summary freezeControl fold (fsm-freeze tier
        // map); absent = schema default 'auto'.
        tier: tiers?.get(id) ?? 'auto',
        // 键③ 权限·归档轴: managed projection structural read, class
        // fail-open (2026-12-28 接入, 裁定甲).
        archiveManaged: archiveManagedOf(summary),
        color: sortColorOf(list, summary, statuses.get(id), runningChildCount(list, id, statuses)),
        updatedAt: summary.updatedAt,
      },
    }]
  })
    .sort((a, b) => {
      const rank = compareFourKeyRows(a.facts, b.facts)
      if (rank !== 0) return rank
      return a.id < b.id ? -1 : 1
    })
    .map(member => member.id)
}

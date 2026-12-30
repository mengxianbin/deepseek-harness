/**
 * Workspace browser tree row components (figma Cell set 14:3080): pure presentational —
 * all data and callbacks arrive via props. Hover swaps (folder->chevron,
 * time->ellipsis, action buttons) are CSS-only, and a session row's clipped
 * title marquees while the row is hovered or its menu is open. Workspace row
 * menus share captured Workspace actions with right-click. Both row types
 * render the shared `contextMenu.button` factory for their menu trigger.
 * Session hover buttons use the browser's `renderSlot` for the
 * `sidebar.workspaces.session.row.action` list. Session and Workspace
 * hover cards are suppressed while their menu is open.
 */
import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import {
  HoverCard, IconArchiveOutlineRegular,
  IconFlatListOutlineRegular,
  IconFolderCloseRegular, IconFolderOpenRegular,
  IconNewChatOutlineRegular,
  IconSleepOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconTriangleRightFillRegular, IconUnarchiveOutlineRegular, MarqueeText, Menu, relativeTime, StateDot, Tooltip,
  useHoverMarquee, useRowDragPreview,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import { abbreviateHomePath } from '@deepseek-ai/dsh-util-workspace-path'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  ArchivableSnapshot, SealRowObserver, SessionDragType, WorkspaceBrowserProps,
} from '../contract/slots.ts'
import { formatAgeSec } from '../format-age.ts'
import { ATTENTION_TIERS } from '../tree.ts'
import type { AttentionTier, GroupNode, SearchResultNode, SessionNode } from '../tree.ts'
import { useFrozenSession, wakeFrozen } from '../session-actions/fsm-freeze.ts'
import type { FrozenSessionView } from '../session-actions/fsm-freeze.ts'
import { stampAttentionTier, useAttentionTier } from '../session-actions/attention-tier.ts'
import css from './Rows.module.css'

/** Sidebar-owned layout values needed by row copies mounted outside the sidebar. */
const DRAG_PREVIEW_PROPERTIES = [
  '--dsh-sidebar-row-padding',
  '--dsh-sidebar-label-gap',
  '--dsh-sidebar-paint-inset',
] as const

/** Drag data type carrying a dragged Session row's id. */
const SESSION_DRAG_TYPE: SessionDragType = 'application/x-dsh-session'

/** The standard locale seat, prop-passed from the browser root. */
type RowTranslate = WorkspaceBrowserProps['t']

/** The row-level background-job roster watcher, prop-passed from the browser root as a global standard prop. */
type RowJobWatcher = WorkspaceBrowserProps['watchSessionJobs']

/**
 * Child-seat renderer threaded from the browser root: the row's action lists,
 * its leading and trailing decorations, and its hover-card section. The leading
 * seat is rendered only while the row's primary state is idle, so a status dot and a
 * leading occupant never share the row; the hover seat only while the row's
 * card is open.
 */
type RowRenderSlots = PropsRenderSlots<
  | 'sidebar.workspaces.session.row.action'
  | 'sidebar.session.row.trailing'
  | 'sidebar.session.row.leading'
  | 'sidebar.session.row.hover'
>['renderSlot']

/** Row display title: blank rows show the localized New Session label. */
function displayTitle(node: SessionNode, t: RowTranslate): string {
  return node.blank ? t('session.new') : (node.title || t('session.untitled'))
}

/** Localized compact relative time ("刚刚"/"5分钟" in zh, "now"/"5min" in en). */
function timeLabel(updatedAt: number, now: number, t: RowTranslate): string {
  const { unit, n } = relativeTime(updatedAt, now)
  return unit === 'now' ? t('time.now') : t(`time.${unit}`, { n })
}

/** Hover-card variant: distances wrap in the ago template; the now bucket stays bare (no "now ago"). */
function hoverTimeLabel(updatedAt: number, now: number, t: RowTranslate): string {
  const { unit, n } = relativeTime(updatedAt, now)
  return unit === 'now' ? t('time.now') : t('time.ago', { t: t(`time.${unit}`, { n }) })
}

/**
 * Absolute creation time through the dictionary's date template (the message
 * clock pattern): `toLocaleString` would follow the browser language, not the
 * app locale, and produce mixed-language text after a switch.
 */
function createdLabel(createdAt: number, t: RowTranslate): string {
  const d = new Date(createdAt)
  const pad2 = (v: number): string => String(v).padStart(2, '0')
  const date = t('date.ymd', { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() })
  return t('hover.created', { time: `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` })
}

/** Hover-card body: workspace title, display directory path, absolute creation time. */
function WorkspaceHoverContent({ label, cwd, createdAt, t }: {
  label: string
  cwd: string | undefined
  createdAt: number
  t: RowTranslate
}) {
  return (
    <div className={css.hoverContent}>
      <div className={css.hoverTitle}>{label}</div>
      <div className={css.hoverPath}>{cwd}</div>
      <div className={css.hoverTime}>{createdLabel(createdAt, t)}</div>
    </div>
  )
}

/**
 * Row drag wiring supplied by the tree owner. `drop` reports the half of the
 * row where the pointer released so the owner can resolve an insert anchor.
 */
export interface RowDragProps {
  /** Start dragging this row. */
  start: () => void
  /** A compatible row drag is in flight. */
  active: boolean
  /** Current marker on this row: insert line above, below, or none. */
  marker: 'before' | 'after' | null
  /** Report the hovered half while a compatible drag passes over this row. */
  hover: (half: 'before' | 'after') => void
  drop: (half: 'before' | 'after') => void
  /**
   * End the drag.
   * @param claimed - another drop target accepted the Session as a copy; the owner discards the insert marker.
   */
  end: (claimed: boolean) => void
}

/** Drag lifecycle owned by a workspace row; its enclosing group owns hit testing. */
interface WorkspaceRowDragProps {
  start: () => void
  end: () => void
}

/** Pointer-position half of a row (insert line above or below). */
function rowHalf(e: { clientY: number; currentTarget: HTMLElement }): 'before' | 'after' {
  const rect = e.currentTarget.getBoundingClientRect()
  return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}

/**
 * The group's total visible session count, riding the title's line just left
 * of the stopped count (session-count-badge-1122; dot → flat-list glyph by
 * header-count-1213). A plain grey fact, not an attention signal: red/yellow
 * left the header entirely, so the total keeps the secondary label grey, the
 * weight-500 / 12px size, and now leads with the list glyph instead of the 7px
 * dot (that geometry retired with the attention pair). The number is tabular
 * so the row never jitters as sessions come and go. Zero shows: an empty
 * group's zero is information. The count is read from GroupNode.sessionCount
 * as given; the tree's sessionVisible already applies the per-workspace /
 * unarchived / non-subagent filters, so this row never recounts. The
 * accessible name (role="img") spells the count from the existing
 * sessions.count plural keys — no new key.
 */
function SessionCount({ count, t }: { count: number; t: RowTranslate }) {
  return (
    <span
      className={css.sessionCount}
      role="img"
      aria-label={t(count === 1 ? 'sessions.count.one' : 'sessions.count.other', { n: count })}
    >
      <IconFlatListOutlineRegular size={14} />
      {count}
    </span>
  )
}

/**
 * The group's stopped count (header-count-1213, 2026-12-13 全灰裁定): the
 * second plain-grey statistic beside the total — 已停轮 = every visible member
 * at rest (completed / failed / idle / awaiting reply alike), i.e. one whose
 * main turn is stopped and that no live subagent or background job keeps busy
 * (busy 修正 2026-12-16: such a row draws the spinner, so counting it here
 * made the header outnumber the rows that read as stopped), so running =
 * total − stopped and never renders its own number.
 * Statistics carry no colour: the row lights keep the attention anchors
 * (统计本身吸引注意力没用，问题本身有注意力锚点就够了); colour returns only if a
 * count ever gains a warning threshold. The glyph is a circled pause — the
 * universal media pause key — because a bare double bar reads as "11" at 12px.
 * Accessible name and hover title come from ONE key (消歧判据 1：一个数字只有
 * 一种读法), spelling the full-set definition and explicitly denying the
 * "count of yellow lamps" misreading. Zero shows, like the total.
 * @param props.count - the group's stopped member count (GroupNode.stoppedCount).
 * @param props.t - the browser root's locale seat.
 * @returns the count element.
 */
function StoppedCount({ count, t }: { count: number; t: RowTranslate }) {
  const label = t('group.stopped', { n: count })
  return (
    <span className={css.stoppedCount} role="img" aria-label={label} title={label}>
      <StoppedGlyph />
      {count}
    </span>
  )
}

/**
 * Circle-bounded double bar (媒体暂停键共识字形), drawn inline so the 1.3px
 * ring and the bars keep the approved preview geometry at 14px — the sprite's
 * bare pause outline is exactly the "11" shape this glyph exists to
 * disambiguate. currentColor keeps it on the same grey as the number.
 * @returns the glyph svg (aria-hidden; the label rows carry the meaning).
 */
function StoppedGlyph() {
  return (
    <svg
      className={css.stoppedGlyph}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="6.1" />
      <line x1="6.7" y1="5.7" x2="6.7" y2="10.3" strokeWidth="1.5" />
      <line x1="9.3" y1="5.7" x2="9.3" y2="10.3" strokeWidth="1.5" />
    </svg>
  )
}

/**
 * The trailing 分组章 (abcd-attention-landing-1206 分期3): the bright ABCD
 * attention-tier chip that pairs with the dark tri-state 档位钮 behind the
 * trailing slot — the row's resident 恒双 (1202 §十一#2: 常驻、无空槽、无条件位;
 * this chip is harness-owned and always renders for a non-blank row, the
 * 档位钮 rides the slot it sits beside). Reads the session-side projection
 * through the read-only fold (裁定① 视图层只读), fail-open `C`, zero timers.
 * 绿禁: no green face — 状态绿 stays on the row-head dot only (1202 §十一 色值).
 * 迭代 (abcd-tier-ui-1209, 用户 2026-12-09 实机反馈): the章 is a BUTTON — click
 * opens the four-tier menu and stamps through {@link stampAttentionTier} (the
 * Host's single writer); its click never bubbles into the row's open. While
 * the pointer rests on it (`data-attention-chip`) the row's own hover stays
 * suppressed — the JS interception selectors and the CSS `:has` rules both
 * carry it alongside the 档位钮.
 * @param props.sessionId - the row's Session id.
 * @param props.t - the browser root's locale seat.
 * @param props.onMenuOpenChange - lifts the menu's open state so the row's hover card stays disabled while it is up.
 * @returns the chip element.
 */
function AttentionTierChip({ sessionId, t, onMenuOpenChange }: {
  sessionId: string
  t: RowTranslate
  onMenuOpenChange: (open: boolean) => void
}) {
  const tier = useAttentionTier(sessionId)
  const [menuOpen, setMenuOpen] = useState(false)
  const setMenu = (open: boolean): void => {
    setMenuOpen(open)
    onMenuOpenChange(open)
  }
  return (
    <Menu
      open={menuOpen}
      onClose={() => { setMenu(false) }}
      items={ATTENTION_TIERS.map(value => ({ id: `row-tier-${value}`, label: value }))}
      selectedIds={[`row-tier-${tier}`]}
      onSelect={(id) => {
        if (!id.startsWith('row-tier-')) return
        setMenu(false)
        void stampAttentionTier(sessionId, id.slice('row-tier-'.length) as AttentionTier)
      }}
      align="end"
      dense
      portal
      anchor={(
        <button
          type="button"
          className={clsx(
            css.tierChip,
            tier === 'A' && css.tierA,
            tier === 'B' && css.tierB,
            tier === 'C' && css.tierC,
            tier === 'D' && css.tierD,
          )}
          data-tier={tier}
          data-attention-chip=""
          aria-label={t('row.attentionTier', { tier })}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={(event) => {
            // 行点击不开会话：分组章的点击只开自己的四档菜单。
            event.stopPropagation()
            setMenu(!menuOpen)
          }}
        >
          {tier}
        </button>
      )}
    />
  )
}

/**
 * 区级 view options（view-options-split-1210）：workspace 行自己的 VO 控件的
 * 数据座位——与总控 VO（工具行 ⋯ 菜单内）不共享入口、不共享面板状态（用户
 * 2026-12-10 ②：「工作区行的 view options 和 工作区总控按钮行的 view options
 * 不是同一个控件」）。
 */
export interface ProjectRowViewOptions {
  /** Active attention-tier whitelist; empty = 全不选 = 不过滤. */
  tierFilter: ReadonlySet<AttentionTier>
  /** Toggle one tier in the whitelist (multi-select, the panel stays open). */
  onTierToggle: (tier: AttentionTier) => void
}

/** Owner props of one Workspace header row; the access Hooks are the browser root's own standard seats. */
type ProjectRowItemProps = {
  group: GroupNode
  newShortcut?: ShortcutCatalogEntry | undefined
  containsCurrentDescendant?: boolean
  onToggle: () => void
  onCreate: (workspaceId: WorkspaceId) => void
  /** Present only for real Workspace rows in the grouped view. */
  drag?: WorkspaceRowDragProps | undefined
  /** Host account home; POSIX home-rooted hover paths display as `~`. */
  home?: string | undefined
  /** 区级 VO 座位；未分组桶（无工作区）不带 → 不渲染锚钮。 */
  viewOptions?: ProjectRowViewOptions | undefined
  t: RowTranslate
} & Pick<WorkspaceBrowserProps, 'useWorkspaceAccess' | 'renderFactorySlot' | 'useContextMenuTarget' | 'useContextMenu'>

/** The header actions one row offers; an absent create offers no New Session button. */
interface ProjectRowActions {
  readonly create?: (() => void) | undefined
  readonly reorder: boolean
}

/**
 * Project (workspace) header row: folder + title;
 * hover reveals the chevron and, on a real Workspace, the create button;
 * dwelling on a real Workspace shows its hover card. The ungrouped bucket
 * has neither, because it has no backing Workspace to start a Session in.
 * `containsCurrent` arrives on the node (derivation fact, no renderer scan).
 * Create and drag follow the Workspace access snapshot. Menu providers own
 * their access checks; the ungrouped bucket has no Workspace menu.
 * @param props.group - derived group node.
 * @param props.containsCurrentDescendant - highlight an ancestor even when its subtree is collapsed.
 * @param props.onToggle - expand/collapse the group.
 * @param props.onCreate - start a frontend Session inside the given Workspace.
 * @param props.drag - optional workspace-row drag wiring.
 * @param props.home - host account home for POSIX hover-path abbreviation.
 * @param props.t - the browser root's locale seat.
 * @returns the row element.
 */
export function ProjectRowItem(props: ProjectRowItemProps) {
  const workspaceId = props.group.workspaceId
  return workspaceId === undefined
    ? <UngroupedProjectRow {...props} />
    : <WorkspaceProjectRow {...props} workspaceId={workspaceId} />
}

/** The ungrouped bucket's header: no backing Workspace to start a Session in or reorder. */
function UngroupedProjectRow(props: ProjectRowItemProps) {
  return <ProjectRow {...props} actions={{ reorder: false }} />
}

/** A real Workspace's header: every action asks that Workspace's resource. */
function WorkspaceProjectRow({ workspaceId, ...props }: ProjectRowItemProps & { workspaceId: WorkspaceId }) {
  const { useWorkspaceAccess } = props
  const create = useWorkspaceAccess(workspaceId, 'session/create')
  const actions: ProjectRowActions = {
    create: create ? () => { props.onCreate(workspaceId) } : undefined,
    reorder: useWorkspaceAccess(workspaceId, 'workspace/insertBefore'),
  }
  return <ProjectRow {...props} actions={actions} />
}

/**
 * 区级 view options（view-options-split-1210）：workspace 行尾常驻的独立锚钮 +
 * 只含 A/B/C/D 过滤的小面板（Group by / Filter sessions 不进区级面板，用户
 * 2026-12-10 ②「区级 VO：只控制 ABCD 分组，不控制别的」）。锚钮⛔ 不进该行
 * ⋯ 菜单（①「不藏到 [...] 菜单：未 hover 显示到最右端；hover 显示到 [...]
 * 按钮左边」——换位由 Rows.module.css 作用域 order 承载）；多选白名单口径与
 * abcd-attention-landing-1206 分期4 相同（toggle 不关面板、全不选 = 不过滤）。
 */
function RowViewOptionsMenu({ viewOptions, t }: { viewOptions: ProjectRowViewOptions; t: RowTranslate }) {
  const [open, setOpen] = useState(false)
  const activeTiers = new Set(viewOptions.tierFilter)
  return (
    <Menu
      open={open}
      onClose={() => { setOpen(false) }}
      items={ATTENTION_TIERS.map(tier => ({ id: `tier-${tier}`, label: tier }))}
      selectedIds={ATTENTION_TIERS.filter(tier => activeTiers.has(tier)).map(tier => `tier-${tier}`)}
      onSelect={(id) => {
        if (!id.startsWith('tier-')) return
        // 多选白名单：toggle 后面板保持打开，可一次勾多档。
        viewOptions.onTierToggle(id.slice('tier-'.length) as AttentionTier)
      }}
      align="end"
      dense
      portal
      className={css.rowViewOptions}
      anchor={(
        <Tooltip label={t('viewOptions.label')} side="bottom" delayMs={500} portal>
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('viewOptions.label')}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={(event) => {
              // 行点击 = 展开/收起组：锚钮只开自己的面板。
              event.stopPropagation()
              setOpen(v => !v)
            }}
          >
            <IconSlidersTwoOutlineRegular />
          </button>
        </Tooltip>
      )}
    />
  )
}

function ProjectRow({
  group, containsCurrentDescendant = false, onToggle, drag: offeredDrag, home, newShortcut, t, actions,
  viewOptions,
  renderFactorySlot, useContextMenuTarget, useContextMenu,
}: Omit<ProjectRowItemProps, 'onCreate'> & { actions: ProjectRowActions }) {
  const { getTriggerProps } = useContextMenu()
  const drag = actions.reorder ? offeredDrag : undefined
  const create = actions.create
  const row = group
  // The ungrouped bucket has no workspace title: its label is dictionary copy.
  const label = row.workspaceId === undefined ? t('group.ungrouped') : row.label
  const active = containsCurrentDescendant || (group.expanded && group.containsCurrent)
  const menuOpen = useContextMenuTarget(target => target?.kind === 'workspace' && target.value.workspaceId === row.workspaceId)
  const dragPreview = useRowDragPreview(css.dragPreview as string, DRAG_PREVIEW_PROPERTIES)
  const workspaceMenuTarget = row.workspaceId !== undefined && row.cwd !== undefined
    ? { workspaceId: row.workspaceId, path: row.cwd } : undefined
  const ownRow = (
    <div
      className={clsx(css.projectRow, menuOpen && css.menuOpen)}
      data-row-key={`workspace:${group.key}`}
      role="treeitem"
      aria-expanded={row.expanded}
      onClick={onToggle}
      {...getTriggerProps(workspaceMenuTarget === undefined ? undefined : { kind: 'workspace', value: { ...workspaceMenuTarget, displayTitle: label } })}
      draggable={drag !== undefined}
      onDragStart={drag === undefined
        ? undefined
        : (e) => {
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', row.key)
          drag.start()
          dragPreview.start(e)
        }}
      onDragEnd={() => { if (dragPreview.clear()) drag?.end() }}
    >
      <span className={clsx(css.slot, css.folder, active && css.folderActive)}>
        {row.expanded ? <IconFolderOpenRegular /> : <IconFolderCloseRegular />}
      </span>
      <span className={clsx(css.slot, css.chevron)}>
        <IconTriangleRightFillRegular className={clsx(css.arrow, row.expanded && css.arrowOpen)} />
      </span>
      <span className={css.projectText}>
        <span className={css.title}>{label}</span>
        <SessionCount count={row.sessionCount} t={t} />
        <StoppedCount count={row.stoppedCount} t={t} />
      </span>
      <span className={css.rowActions}>
        {workspaceMenuTarget !== undefined && (
          renderFactorySlot('contextMenu.button', {
            target: { kind: 'workspace', value: { ...workspaceMenuTarget, displayTitle: label } },
            label: t('actions.workspace.aria', { name: label }),
            className: css.iconButton,
          })
        )}
        {create !== undefined && (
          <Tooltip label={t('actions.newSession')} shortcutKeys={newShortcut?.keys} side="bottom" align="end" delayMs={500} portal>
            <button
              type="button"
              className={css.iconButton}
              aria-keyshortcuts={newShortcut?.aria}
              aria-label={t('actions.newSession.aria', { name: label })}
              onClick={(e) => { e.stopPropagation(); create() }}
            >
              <IconNewChatOutlineRegular size={14} />
            </button>
          </Tooltip>
        )}
      </span>
      {/* 区级 VO 锚钮（view-options-split-1210）：DOM 末位 = 静息态行最右端；
          hover 态由作用域 order 让位条在右、锚钮贴 ⋯ 左（换位不藏）。 */}
      {viewOptions !== undefined && row.workspaceId !== undefined && (
        <RowViewOptionsMenu viewOptions={viewOptions} t={t} />
      )}
    </div>
  )
  // The ungrouped bucket has no backing Workspace: no card to show.
  if (row.createdAt === undefined) return ownRow
  return (
    <HoverCard
      anchor={ownRow}
      content={<WorkspaceHoverContent
        label={row.label}
        cwd={row.cwd === undefined ? undefined : abbreviateHomePath(row.cwd, home)}
        createdAt={row.createdAt}
        t={t}
      />}
      openDelayMs={800}
      grouped
      disabled={menuOpen}
      copyText={row.cwd}
      copyLabel={t('copy')}
      copiedLabel={t('hover.copied')}
    />
  )
}

/* v8 ignore next 3 -- closed-union backstop; only reached if the status is forged */
function assertNever(value: never): never {
  throw new Error(`unknown pending interaction: ${String(value)}`)
}

/** One row-cell glyph drawn where the dot would go; secondary statuses never carry one. */
type StatusGlyph = { kind: 'wakeup' }

/**
 * The unreadable-confirmation overlay (collab step3 §5.1, q5-failclosed):
 * confirmation went quiet, so the last-known state stays painted inside a
 * dashed ring — 未知不吞已知, the unreadable never replaces the known.
 */
type StatusStaleRing = { kind: 'connection' } | { kind: 'heartbeat' }

interface SessionStatus {
  state: StateDotState
  label: string
  /** Compact text that replaces the Session row's update time. */
  trailingLabel?: string
  /** Glyph drawn in place of the dot on the row's leading cell. */
  glyph?: StatusGlyph
  /**
   * Busy entities riding the ongoing gray ring (五态定稿 §二): running
   * subagents plus live jobs on one numeric badge; absent at zero.
   */
  busyCount?: number
  /** Confirmation overlay: the dot keeps the last-known state inside a dashed ring. */
  staleRing?: StatusStaleRing
  /** Hover text naming the stale overlay's interruption and the shown last-known state. */
  staleLabel?: string
}

/** Whether this status owns the row's leading cell (dot or glyph) instead of offering it to the seat. */
function ownsLeadingCell(status: SessionStatus): boolean {
  // A ringed status keeps the cell too (collab step3 §5.1, q5): the dashed
  // ring rides the last-known state's dot, so even a confirmed-nothing dot
  // holds the cell while its confirmation is unreadable.
  return status.state !== 'idle' || status.glyph !== undefined || status.staleRing !== undefined
}

/**
 * Session status presentation; the primary seat follows the 2026-11-23 chain
 * **待裁 > 失败 > running > 💤 > 子代理 > 后台 > done > idle**
 * (statusdot-chain-order-1123): pending interaction leads, a failed stop ranks
 * over live activity and the wake-up mark, live activity ranks over the wake-up
 * mark, and both ②-tier arrangements — subagents and the live background-job
 * roster — sit above the unread-completion reminder (四档序：② 档高于 ③ 档).
 * Every arrangement that loses its primary seat rides into the hover card as a
 * secondary line.
 *
 * One exception to the leading pending seat (B″ 灯改真,
 * ask-nopass-lamp-1126): a **running** row whose `question` cards are all
 * `continued` (leftover, none in flight) is working rather than waiting, so
 * it wears the running spinner and no 等人 wording — an `open` card or a
 * stopped row still leads with the warning seat.
 *
 * The chain only ranks 现态: a **failed** primary carries the `!running` gate
 * (失败 ⟺ 停轮未读 — a re-run still wears the ongoing ring), and the 💤 mark
 * sits behind `running` by branch order (💤 ⟺ goal 活跃 + `!running`), so a
 * live turn never reads as a stopped one. The failed branch inherits collab
 * step2 §7.2 失败例外 — the red dot stays above the wake-up weak mark, which
 * used to swallow it whole — and now also outranks the busy arrangements, so
 * 旁路在跑 never covers the red face (`#statusdot-gap-A-1029` 副态半边: the
 * losing subagent/job lines stay visible on the hover card). A clean
 * completion keeps its ③-tier place below every ②-tier arrangement.
 */
function sessionBaseStatuses(
  node: Pick<SessionNode, 'pendingInteraction' | 'pendingQuestionContinued' | 'running' | 'runningSubagentCount'
    | 'completed' | 'completionOutcome' | 'completionInterrupted' | 'deliberateStop' | 'childComposition'
    | 'activeJobCount' | 'pendingWakeup'
    | 'statusStale' | 'heartbeatStale' | 'heartbeatStaleSeconds'>,
  t: RowTranslate,
): readonly [SessionStatus, ...SessionStatus[]] {
  // 五态定稿 §二: the gray ring wears one numeric badge = active subagents +
  // live jobs (the main turn is not a discrete entity and never counts);
  // zero renders no badge.
  const busyCount = node.runningSubagentCount + (node.activeJobCount ?? 0)
  const busyBadge = busyCount > 0 ? { busyCount } : {}
  const subagents: SessionStatus | undefined = node.runningSubagentCount === 0
    ? undefined
    : {
      state: 'ongoing',
      ...busyBadge,
      label: t(
        node.runningSubagentCount === 1
          ? 'status.subagentsRunning.one'
          : 'status.subagentsRunning.other',
        { n: node.runningSubagentCount },
      ),
    }
  const jobs: SessionStatus | undefined = node.activeJobCount === undefined
    ? undefined
    : {
      state: 'ongoing',
      ...busyBadge,
      label: t(
        node.activeJobCount === 1 ? 'status.jobsRunning.one' : 'status.jobsRunning.other',
        { n: node.activeJobCount },
      ),
    }
  const wakeup: SessionStatus | undefined = node.pendingWakeup === undefined
    ? undefined
    : { state: 'idle', glyph: { kind: 'wakeup' }, label: t('status.pendingWakeup') }
  let pending: SessionStatus | undefined
  switch (node.pendingInteraction) {
    case 'approval':
      pending = {
        state: 'warning',
        label: t('status.waitingApproval'),
        trailingLabel: t('status.compact.approval'),
      }
      break
    case 'plan-review':
      pending = {
        state: 'warning',
        label: t('status.planReview'),
        trailingLabel: t('status.compact.planReview'),
      }
      break
    case 'question':
      pending = {
        state: 'warning',
        label: t('status.waitingAnswer'),
        trailingLabel: t('status.compact.answer'),
      }
      break
    case undefined: break
    /* v8 ignore next -- closed PendingInteractionStatus union */
    default: return assertNever(node.pendingInteraction)
  }
  /** Rank one primary against its ordered optional secondaries, each present one riding the hover card. */
  const ranked = (
    primary: SessionStatus,
    ...rest: readonly (SessionStatus | undefined)[]
  ): [SessionStatus, ...SessionStatus[]] => [
    primary,
    ...rest.filter((status): status is SessionStatus => status !== undefined),
  ]
  // B″ 灯改真 (ask-nopass-lamp-1126): 等人 seats only while somebody is
  // truly waited on — a card in flight (`open`) or a stopped row holding its
  // cards. A RUNNING row whose question cards are all past their foreground
  // wait works with leftovers instead: it drops the warning seat to the
  // running spinner below, so no 黄灯 and no 等人 wording while the machine
  // keeps working. approval / plan-review cards never ride that projection
  // state and keep the seat unchanged.
  if (pending !== undefined && !(node.running && node.pendingQuestionContinued === true)) {
    return ranked(pending, subagents, jobs, wakeup)
  }
  // 失败例外 + 改序 (statusdot-chain-order-1123, 2026-11-23 裁定): a failed
  // stop ranks over live activity and the wake-up weak mark — but only while
  // the row is not itself running (失败 ⟺ 停轮未读带 `!running` 闸): a re-run
  // still wears the ongoing ring, and neither a running subagent nor a live
  // job may cover the red face. The red dot embeds ✕ (勾成了/叹号等你/叉败了,
  // 五态定稿 §二). A shutdown cut — own turn, killed subagent, or killed job —
  // is an external interruption rather than the row's own failure, so since
  // statusdot-cut-amber-1230 it takes the amber warning seat under its own
  // name 停机打断 instead of the red face (红只给真异常, the same 红纯度 line
  // gap-H drew for 主动中止); the recovery differs (resume vs retry), which is
  // why its wording stays distinct from the ordinary 上轮失败. The losing
  // wake-up and both busy arrangements ride the hover card as secondary lines.
  if (!node.running && node.completed && node.completionOutcome === 'failed') {
    if (node.completionInterrupted === true) {
      return ranked({
        state: 'warning',
        label: t('status.workInterrupted'),
      }, subagents, jobs, wakeup)
    }
    return ranked({
      state: 'error',
      label: t('status.turnFailed'),
    }, subagents, jobs, wakeup)
  }
  if (node.running) {
    return ranked({ state: 'ongoing', ...busyBadge, label: t('status.running') }, subagents, jobs, wakeup)
  }
  // 💤 待唤醒 above the busy arrangements (2026-11-23 chain): the goal is on
  // the books while the row is stopped, so the sleep mark takes the seat and
  // the live subagent/job counts stay visible as hover secondaries.
  if (wakeup !== undefined) return ranked(wakeup, subagents, jobs)
  if (subagents !== undefined) return ranked(subagents, jobs)
  if (jobs !== undefined) return ranked(jobs)
  // 待收讫·通过 embeds ✓ in the enlarged green dot (五态定稿 §二).
  if (node.completed) return [{ state: 'done', label: t('status.completed') }]
  // ④ splits: a confirmed nothing stays blank. Unreadability no longer swaps in
  // here — the wrapper below rings whatever state this chain landed on
  // (未知不吞已知, collab step3 §5.1 q5).
  return [{ state: 'idle', label: t('status.idle') }]
}

/**
 * The hover-only lines behind a deliberate stop (缺口 H
 * statusdot-gap-h-1122): 主动中止不入红, so the dot never carries them — they
 * name the stop the row deliberately does not light, and the composition the
 * parent's aggregate folded away (子行状态 / 折叠构成不可见). Both drop while
 * the row is running, whose busy tier already says the stop was superseded,
 * and both use the idle state so the archived-row filter drops them with every
 * other resting line.
 * @param node - row status facts the two lines read.
 * @param t - the browser root's locale seat.
 * @returns the trailing lines, empty when there is nothing to name.
 */
function deliberateStopNotes(
  node: Pick<SessionNode, 'running' | 'deliberateStop' | 'childComposition'>,
  t: RowTranslate,
): readonly SessionStatus[] {
  if (node.running) return []
  const notes: SessionStatus[] = []
  if (node.deliberateStop === true) {
    notes.push({ state: 'idle', label: t('status.deliberateStop') })
  }
  const composition = node.childComposition
  if (composition !== undefined && composition.stopped > 0) {
    notes.push({ state: 'idle', label: t('status.childComposition', composition) })
  }
  return notes
}

/**
 * The confirmation-overlay wrapper (collab step3 §5.1, q5-failclosed 裁定): a
 * status that can no longer be confirmed — the connection dropped, or this
 * Session's heartbeat went quiet — never swaps the shown state for a
 * placeholder. The chain's last-known state stays primary inside a dashed
 * ring, and a trailing line carries the interruption's wording on the hover
 * card (第三通道) and to screen readers.
 * @param node - row status facts, staleness flags included.
 * @param t - the browser root's locale seat.
 * @returns the primary status (ringed while unconfirmable) plus every secondary line.
 */
function sessionStatuses(
  node: Pick<SessionNode, 'pendingInteraction' | 'pendingQuestionContinued' | 'running' | 'runningSubagentCount'
    | 'completed' | 'completionOutcome' | 'completionInterrupted' | 'deliberateStop' | 'childComposition'
    | 'activeJobCount' | 'pendingWakeup'
    | 'statusStale' | 'heartbeatStale' | 'heartbeatStaleSeconds'>,
  t: RowTranslate,
): readonly [SessionStatus, ...SessionStatus[]] {
  const chain = sessionBaseStatuses(node, t)
  // 缺口 H (statusdot-gap-h-1122): the deliberate stop and the aggregate's
  // composition ride as trailing lines — the dot stays whatever the chain
  // decided (主动中止不入红, so it is never the red face) and the hover card
  // carries the sub-reason, exactly where 红点不带子原因 says it belongs.
  const notes = deliberateStopNotes(node, t)
  const base: readonly [SessionStatus, ...SessionStatus[]] = notes.length === 0
    ? chain
    : [chain[0], ...chain.slice(1), ...notes]
  const kind: StatusStaleRing['kind'] | undefined = node.statusStale !== undefined
    ? 'connection'
    : node.heartbeatStale !== undefined
      ? 'heartbeat'
      : undefined
  if (kind === undefined) return base
  const primary = base[0]
  const staleLabel = kind === 'connection'
    ? t('status.staleLastKnown', { state: primary.label })
    : node.heartbeatStaleSeconds === undefined
      ? t('status.heartbeatStaleLastKnown', { state: primary.label })
      : t('status.heartbeatStaleSince', { s: formatAgeSec(node.heartbeatStaleSeconds), state: primary.label })
  return [
    { ...primary, staleRing: { kind }, staleLabel },
    ...base.slice(1),
    { state: 'stale', label: staleLabel },
  ]
}

/**
 * The row-cell glyph standing where the dot would go: the wake-up sleep mark.
 * Like the dot it stays aria-hidden — the label rows beside it carry the
 * meaning.
 * @param props.glyph - which glyph to draw.
 * @returns the glyph element.
 */
function StatusGlyphMark({ glyph }: { glyph: StatusGlyph }) {
  return (
    <span className={css.statusGlyph} data-status-glyph={glyph.kind} aria-hidden="true">
      <IconSleepOutlineRegular size={14} />
    </span>
  )
}

/**
 * Embedded glyph per solid state (五态定稿 §二 图形三联语义): ✓ 成了, ✕ 败了,
 * ! 等你 — the shape channel that keeps the red/green pair readable without
 * colour, and the reason the retired top-right statusMark badge carried no
 * information the dot did not already have.
 */
const STATE_DOT_GLYPHS: Partial<Record<StateDotState, string>> = {
  done: '✓', error: '✕', warning: '!',
}

/**
 * The row's status dot (五态定稿 §二): solid states render as a filled circle
 * at the gray ring's outer diameter with their glyph embedded; the ongoing
 * gray ring wears one numeric badge = running subagents + live jobs (absent
 * at zero). Idle and stale keep the primitive dot — they are not among the
 * five states' glyph-bearing faces.
 * @param props.state - which state to draw.
 * @param props.busyCount - entities behind the badge; omit for no badge.
 * @returns the dot element (aria-hidden; the label rows carry the meaning).
 */
function RowStateDot({ state, busyCount }: { state: StateDotState; busyCount?: number | undefined }) {
  const glyph = STATE_DOT_GLYPHS[state]
  if (glyph !== undefined) {
    return (
      <span className={css.stateDot} data-state={state} aria-hidden="true">{glyph}</span>
    )
  }
  const badge = state === 'ongoing' && busyCount !== undefined && busyCount > 0
    ? <span className={css.busyBadge} data-busy-count={busyCount}>{busyCount}</span>
    : null
  if (badge === null) return <StateDot state={state} />
  return (
    <span className={css.stateDotBusy}>
      <StateDot state={state} />
      {badge}
    </span>
  )
}

/**
 * Primary status dot (or glyph) plus every status's screen-reader label, shared by the search and session rows.
 * While the row's Session wears the FSM badge (freeze-reclaim §2.1), the
 * ❄️/🔒副状态 rides the dot's bottom-right corner and is itself the button
 * for the human unfreeze path (§6.2 解冻永可用).
 */
export function SessionStatusDots({ statuses, frozen, t }: {
  statuses: readonly [SessionStatus, ...SessionStatus[]]
  /** The row's FSM view when frozen/locked; absent = no badge. */
  frozen?: FrozenSessionView | undefined
  t: RowTranslate
}) {
  const primary = statuses[0]
  const dot = primary.glyph === undefined
    ? <RowStateDot state={primary.state} busyCount={primary.busyCount} />
    : <StatusGlyphMark glyph={primary.glyph} />
  const ringed = primary.staleRing === undefined
    ? dot
    : (
      <span
        className={css.staleRing}
        data-stale-kind={primary.staleRing.kind}
        title={primary.staleLabel}
      >{dot}</span>
    )
  const marked = frozen === undefined
    ? ringed
    : (
      <span className={css.freezeWrap}>
        {ringed}
        {/* A button, not a div: it stops the row's own click and keeps its
            label out of the dot's aria-hidden shell. The wake it fires is
            human-only — nothing in the auto paths may call this. */}
        <button
          type="button"
          className={css.freezeBadge}
          aria-label={t('row.frozenBadge', { reason: frozen.reason })}
          title={t('row.frozenBadge', { reason: frozen.reason })}
          onClick={(e) => { e.stopPropagation(); void wakeFrozen(frozen) }}
        >{frozen.mode === 'locked' ? '🔒' : '❄️'}</button>
      </span>
    )
  return (
    <>
      {marked}
      {statuses.map(status => (
        <span className={css.visuallyHidden} key={status.label}>{status.label}</span>
      ))}
    </>
  )
}

/**
 * Hover-card body: full title, the session id directly under it, display working directory, relative time, the
 * Session's own scheduled-task section, and every relevant live status. The
 * task section sits above the status lines so they stay the card's trailing
 * status line.
 */
function SessionHoverContent({ node, cwd, now, renderSlot, t }: {
  node: SessionNode
  /** Display working directory; absent omits the line. */
  cwd: string | undefined
  now: number
  renderSlot: RowRenderSlots
  t: RowTranslate
}) {
  // On archived rows the archived line already says the session is inactive,
  // so resting statuses (idle/completed) drop; live activity and an unviewed
  // failed stop still show.
  const statuses = sessionStatuses(node, t)
    .filter(status => !(node.archived && (status.state === 'done' || status.state === 'idle')))
  return (
    <div className={css.hoverContent}>
      <div className={css.hoverTitle}>{displayTitle(node, t)}</div>
      {/* The id takes the title's line order in the metadata style: it is the
          handle for matching this session against ids seen elsewhere. */}
      <div className={css.hoverId}>{node.id}</div>
      {cwd !== undefined && <div className={css.hoverPath}>{cwd}</div>}
      {/* Same placeholder rule as the row's trailing cell: no timestamp
          before the first prompt. */}
      {!node.blank && <div className={css.hoverTime}>{hoverTimeLabel(node.updatedAt, now, t)}</div>}
      {/* hover-sessionclass-1121: the attribute-plane placeholder block
          (priority default + gray note) is gone — the plugin hover slot below
          now owns this position, e.g. the session-origin class line. */}
      {renderSlot('sidebar.session.row.hover', { sessionId: node.id })}
      {statuses.map(status => (
        <div className={css.hoverStatus} key={status.label}>
          <StateDot state={status.state} />
          <span>{status.label}</span>
        </div>
      ))}
      {/* The done receipt's 判据自证 (collab step2 §二 亮灯层, step4b 件A):
          the row dot carries the verdict; the hover card is the third channel
          that names what landed and how it proved itself. */}
      {node.deliverableReceipt !== undefined && (
        <div className={css.hoverReceipt}>
          <span className={css.hoverReceiptSummary}>{node.deliverableReceipt.summary}</span>
          {node.deliverableReceipt.evidence !== undefined && (
            <span className={css.hoverReceiptEvidence}>{node.deliverableReceipt.evidence.join(' · ')}</span>
          )}
        </div>
      )}
      {node.archived && (
        <div className={clsx(css.hoverStatus, css.hoverArchived)}>
          <IconArchiveOutlineRegular size={14} />
          <span>{t('row.archived')}</span>
        </div>
      )}
    </div>
  )
}

/**
 * One flat search result: title, Workspace context, and optional content
 * excerpt. Search navigation opens the session only; it does not address an
 * event inside the conversation. Archived rows carry a hover unarchive
 * button, because search is where the filter surfaces them for recovery.
 * @param props.result - merged local/content search row.
 * @param props.currentId - selected session id.
 * @param props.onOpen - open the selected session.
 * @param props.onUnarchive - unarchive an archived result row.
 * @param props.useSessionAccess - the browser root's Session access Hook; the restore control
 * appears only while the snapshot allows `workspace/unarchiveSession` for that Session.
 * @param props.t - Workspace-browser translation seat.
 * @param props.watchSessionJobs - keep this row's job roster current while it renders, or nothing in a composition without jobs.
 * @returns the result row.
 */
export function SearchResultItem({
  result, currentId, onOpen, onUnarchive, useSessionAccess, t, watchSessionJobs,
}: {
  result: SearchResultNode
  currentId: string | undefined
  onOpen: (id: SearchResultNode['id']) => void
  onUnarchive: (id: SearchResultNode['id']) => void
  t: RowTranslate
  /** Roster watcher for the row's Session; absent in direct-render tests and jobs-less compositions. */
  watchSessionJobs?: RowJobWatcher | undefined
} & Pick<WorkspaceBrowserProps, 'useSessionAccess'>) {
  const selected = result.id === currentId
  const canUnarchive = useSessionAccess(result.id, 'workspace/unarchiveSession')
  useEffect(() => {
    if (watchSessionJobs === undefined) return
    return watchSessionJobs(result.id)
  }, [result.id, watchSessionJobs])
  const statuses = sessionStatuses(result, t)
  const primaryStatus = statuses[0]
  const frozen = useFrozenSession(result.id)
  return (
    <div
      className={clsx(css.searchResultRow, selected && css.selected, result.archived && css.archived)}
      role="treeitem"
      aria-selected={selected}
      aria-description={result.archived ? t('toast.archivedNotOpenable') : undefined}
      onClick={() => { onOpen(result.id) }}
    >
      <span className={css.searchResultHeading}>
        {/* Like session rows, the leading slot owns every row marker; on
            archived rows it stays blank — the grayed row carries the
            archived look. */}
        <span className={css.slot}>
          {!result.archived && ownsLeadingCell(primaryStatus) && (
            <SessionStatusDots statuses={statuses} frozen={frozen} t={t} />
          )}
        </span>
        <span className={css.searchResultTitle}>{result.title || t('session.untitled')}</span>
        {result.archived && canUnarchive && (
          <span className={css.rowActions}>
            <Tooltip label={t('actions.unarchive')} side="bottom" align="end" delayMs={500} portal>
              <button
                type="button"
                className={css.iconButton}
                aria-label={t('menu.unarchiveSession')}
                onClick={(e) => { e.stopPropagation(); onUnarchive(result.id) }}
              >
                <IconUnarchiveOutlineRegular size={14} />
              </button>
            </Tooltip>
          </span>
        )}
      </span>
      <span className={css.searchResultMeta}>
        <span className={css.searchResultWorkspace}>{result.workspace || t('group.ungrouped')}</span>
        {result.snippet !== undefined && (
          <span className={css.searchResultSnippet}>{result.snippet}</span>
        )}
      </span>
    </div>
  )
}

/**
 * One top-level 32px session row: leading 16px cell (status dot, or the
 * leading seat while the row's primary state is idle), title, the owning
 * group's home label, relative time or compact pending label, and the row
 * actions menu. A row that owns a state dot
 * keeps that cell and renders no seat, so an ambient automation mark never
 * appears beside the row's own state dot. An archived row keeps the cell blank:
 * neither marker renders there, and its live status stays on the hover card.
 * The row accepts Tab focus and opens with unmodified Enter or Space; descendant controls
 * handle their own activation without opening the row.
 * @param props.node - derived session node.
 * @param props.currentId - selected session id (row highlight).
 * @param props.now - epoch ms for relative-time formatting.
 * @param props.onOpen - open a session by id.
 * @param props.onRenameRequest - open the rename dialog from a title double-click (id + current title);
 * called only after a single press on the title since the window last lost focus.
 * @param props.renderSlot - child-seat renderer for the row's action list
 * (`sidebar.workspaces.session.row.action`), its leading and trailing decorations,
 * and its hover-card section; the session menu itself rides the context-menu seat.
 * @param props.onReveal - scroll this row into view after search navigation, then acknowledge it.
 * @param props.drag - optional row-drag target wiring; blank rows, and rows whose access excludes
 * `workspace/insertSessionBefore`, cannot start a drag.
 * @param props.home - host account home for POSIX hover-path abbreviation.
 * @param props.useSessionAccess - the browser root's Session access Hook; the title double-click
 * renames only while it allows `session/rename`.
 * @param props.t - the browser root's locale seat.
 * @param props.watchSessionJobs - keep this row's job roster current while it renders, or nothing in a composition without jobs.
 * @returns the session row.
 */
export function SessionNodeItem({
  node, currentId, now, onOpen, onRenameRequest, renderSlot, renderFactorySlot, useContextMenu,
  useContextMenuTarget, onReveal, drag, home, useSessionAccess, t, watchSessionJobs, seals, sealRows,
}: {
  useContextMenu: WorkspaceBrowserProps['useContextMenu']
  renderFactorySlot: WorkspaceBrowserProps['renderFactorySlot']
  useContextMenuTarget: WorkspaceBrowserProps['useContextMenuTarget']
  node: SessionNode
  currentId: string | undefined
  now: number
  onOpen: (id: SessionNode['id']) => void
  /** Open the rename dialog from a title double-click (id + current title); see the function JSDoc for the press precondition. */
  onRenameRequest: (id: SessionNode['id'], currentTitle: string) => void
  /** Scroll this row into view after search navigation, then acknowledge it. */
  onReveal?: (() => void) | undefined
  /** Present on reorderable-list rows so every row can remain a drop target. */
  drag?: RowDragProps | undefined
  /** Host account home; POSIX home-rooted hover paths display as `~`. */
  home?: string | undefined
  /** Roster watcher for the row's Session; absent in direct-render tests and jobs-less compositions. */
  watchSessionJobs?: RowJobWatcher | undefined
  /**
   * FORK archive-seal-light-1101 → session-row-redesign-1202 face①: the C1
   * verdict snapshot the row's archivable background paints from; absent in
   * direct-render tests and compositions without the browser's inject face,
   * where no background lights.
   */
  seals?: ArchivableSnapshot | undefined
  /**
   * FORK archive-seal-light-1101: the row-side observation channel behind the
   * archivable signal; absent alongside `seals`, so the row then neither paints
   * a background nor joins the check's id set.
   */
  sealRows?: SealRowObserver | undefined
  t: RowTranslate
} & Pick<WorkspaceBrowserProps, 'useSessionAccess'> & PropsRenderSlots<
  | 'sidebar.workspaces.session.row.action'
  | 'sidebar.session.row.trailing'
  | 'sidebar.session.row.leading'
  | 'sidebar.session.row.hover'
>) {
  const { getTriggerProps } = useContextMenu()
  const row = node
  const title = displayTitle(node, t)
  const selected = node.id === currentId
  const statuses = sessionStatuses(node, t)
  const primaryStatus = statuses[0]
  const showStatus = ownsLeadingCell(primaryStatus)
  const frozen = useFrozenSession(node.id)
  // Archived rows hold their in-place grayed slot, so manual reorder cannot
  // move them. Pinned rows drag within the pinned block: the browser gates
  // their drop targets to fellow pinned rows.
  const renamable = useSessionAccess(node.id, 'session/rename')
  const reorderable = useSessionAccess(node.id, 'workspace/insertSessionBefore')
  const draggable = !row.blank && !row.archived
  const reorderDraggable = draggable && drag !== undefined && reorderable
  // The session context menu owns the open state: the hover marquee hold, the
  // row highlight, and the hover-card suppression all follow the live target
  // (upstream's useContextMenuTarget — fork's local Menu state retired with
  // the row's inline ⋯ menu, merge对账 2026-11-28).
  const menuOpen = useContextMenuTarget(target => target?.kind === 'session' && target.value.sessionId === node.id)
  const dragPreview = useRowDragPreview(css.dragPreview as string, DRAG_PREVIEW_PROPERTIES)
  const rowRef = useRef<HTMLDivElement>(null)
  const titleRef = useRef<HTMLSpanElement>(null)
  // On macOS the click that activates the window is not delivered, but the
  // next click arrives with detail 2 and fires dblclick, so rename requires a
  // detail-1 press on this title since the window last lost focus.
  const renameArmed = useRef(false)
  const disarmRename = useRef(() => { renameArmed.current = false }).current
  const marquee = useHoverMarquee(titleRef, { hold: menuOpen })
  // 层次即交互 (用户 2026-12-03): the trailing 档位按钮 ([data-fsm-tri], dsh-web
  // FsmTriStateButton) owns its hover — while the pointer rests on it the row's
  // hover card must not dwell open ("按钮 hover 不应出现会话行 tooltip"), so the
  // HoverCard reads this flag as `disabled` (its effect dismisses an open card
  // immediately). A pointerover recomputes it on every subtree crossing; re-entry
  // through row content clears it before the next enter arms the dwell.
  // 迭代 (abcd-tier-ui-1209, 用户 2026-12-09): the bright 分组章
  // ([data-attention-chip]) joins the same flag — hovering the章 must not
  // trigger the row's own hover either.
  const [triHover, setTriHover] = useState(false)
  // The 分组章's four-tier menu is portaled off-row; while it is up the row's
  // hover card stays suppressed too (same disabled slot as the context menu).
  const [tierMenuOpen, setTierMenuOpen] = useState(false)
  useEffect(() => {
    if (onReveal === undefined) return
    rowRef.current?.scrollIntoView({ block: 'nearest' })
    onReveal()
  }, [onReveal])
  // Mounted rows keep their own job roster current (ref-counted at the source);
  // unmounting releases the stream, and the status keeps the last framed job
  // count, so a sidebar re-expand repaints the spinner before the reopened
  // stream's first frame lands.
  useEffect(() => {
    if (watchSessionJobs === undefined) return
    return watchSessionJobs(node.id)
  }, [node.id, watchSessionJobs])
  // The archivable signal's mounted set (session-row-redesign-1202 face①,
  // moved out of the retired row lamp): visible non-blank non-archived
  // rows join the check's id set for as long as they render, and a running
  // flip reports in place. The row consumes only the resulting snapshot as its
  // one interface signal — no verdict judgment is imported here (§七).
  const archivableJoined = sealRows !== undefined && seals !== undefined && !row.blank && !row.archived
  useEffect(() => {
    // archivableJoined already implies sealRows is present (aliased narrowing).
    if (!archivableJoined) return
    return sealRows.watch(node.id)
  }, [archivableJoined, node.id, sealRows])
  useEffect(() => {
    if (!archivableJoined) return
    sealRows.reportRunning(node.id, row.running)
  }, [archivableJoined, node.id, row.running, sealRows])
  // The one interface signal this row paints its常态底色 from (§七): the C1
  // snapshot it already receives as a prop — DONE lights the可归档淡绿, every
  // other verdict (and a running row, whose on-screen verdict is the previous
  // turn's reading) stays unlit. This reads the signal's field; it does NOT
  // import the §六 four-tuple gate judgment (那是判定器, 另有会话在推进).
  const archivableSeal = seals?.get(node.id)
  const archivable = archivableJoined && !row.running && archivableSeal !== undefined
    && archivableSeal.verdict === 'DONE'
  // session-list-arrow-nav-1115 (A 案): the arrows only walk focus across the
  // rendered session rows of this list — selection never follows, so no
  // session is opened or loaded here; Enter/Space below open the focused row.
  // Home/End jump straight to the first/last rendered row of the same list.
  const walkFocus = (target: -1 | 1 | 'first' | 'last'): void => {
    const row = rowRef.current
    if (row === null) return
    // Both list bodies (grouped and flat) render inside a role="tree" div, so
    // the nearest one scopes the walk to this list only.
    const tree = row.closest<HTMLElement>('[role="tree"]')
    if (tree === null) return
    const rows = Array.from(tree.querySelectorAll<HTMLElement>('[data-row-key^="session:"]'))
    const index = rows.indexOf(row)
    if (index === -1) return
    if (target === 'first') {
      rows[0]?.focus()
      return
    }
    if (target === 'last') {
      rows[rows.length - 1]?.focus()
      return
    }
    // At either end the focus stays put: no wrap, no focus escape.
    rows[index + target]?.focus()
  }
  const ownRow = (
    <div
      ref={rowRef}
      data-row-key={`session:${node.id}`}
      className={clsx(
        css.sessionRow, selected && css.selected, menuOpen && css.menuOpen,
        row.archived && css.archived, archivable && css.archivable,
        drag?.marker === 'before' && css.dropBefore, drag?.marker === 'after' && css.dropAfter,
      )}
      role="treeitem"
      aria-selected={selected}
      aria-description={row.archived ? t('toast.archivedNotOpenable') : undefined}
      tabIndex={0}

      onClick={() => { onOpen(node.id) }}
      {...getTriggerProps(row.blank ? undefined : { kind: 'session', value: { sessionId: node.id, displayTitle: row.title } }, { onKeyDown: (event) => {
        if (event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' '
          && event.key !== 'ArrowUp' && event.key !== 'ArrowDown'
          && event.key !== 'Home' && event.key !== 'End') return
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        event.preventDefault()
        if (event.key === 'Enter' || event.key === ' ') {
          onOpen(node.id)
          return
        }
        if (event.key === 'Home') {
          walkFocus('first')
          return
        }
        if (event.key === 'End') {
          walkFocus('last')
          return
        }
        walkFocus(event.key === 'ArrowUp' ? -1 : 1)
      } })}
      onPointerOver={(event) => {
        setTriHover((event.target as Element | null)?.closest('[data-fsm-tri], [data-attention-chip]') !== null)
      }}
      onPointerEnter={(event) => {
        // Entering the row THROUGH the 档位按钮 or 分组章 never starts the row
        // marquee (拦在行根, HoverCard 的 dwell 同轮被 triHover disabled 掉).
        if ((event.target as Element | null)?.closest('[data-fsm-tri], [data-attention-chip]') !== null) return
        marquee.onPointerEnter(event)
      }}
      onPointerLeave={marquee.onPointerLeave}
      draggable={draggable}
      onDragStart={!draggable
        ? undefined
        : (e) => {
          e.dataTransfer.effectAllowed = reorderDraggable ? 'copyMove' : 'copy'
          e.dataTransfer.setData(SESSION_DRAG_TYPE, node.id)
          if (reorderDraggable) {
            e.dataTransfer.setData('text/plain', node.id)
            drag.start()
          }
          dragPreview.start(e)
        }}
      onDragEnd={(e) => { if (dragPreview.clear()) drag?.end(e.dataTransfer.dropEffect === 'copy') }}
      onDragOver={drag === undefined
        ? undefined
        : (e) => {
          if (!drag.active) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
          drag.hover(rowHalf(e))
        }}
      onDrop={drag === undefined
        ? undefined
        : (e) => {
          if (!drag.active) return
          e.preventDefault()
          drag.drop(rowHalf(e))
        }}
    >
      {/* Pending interaction and own or descendant activity outrank the
          finished-but-unviewed reminder, which returns after activity stops.
          Opening the session never clears it (点名不改态, collab step3 §四):
          the row-end 已阅 check records the look instead. Archived rows keep
          the slot blank — the grayed row carries the archived look — and their
          live status stays on the hover card only. */}
      <span className={css.slot}>
        {!row.archived && !row.blank && (showStatus
          ? <SessionStatusDots statuses={statuses} frozen={frozen} t={t} />
          : renderSlot('sidebar.session.row.leading', { sessionId: node.id }))}
      </span>
      <MarqueeText
        ref={titleRef}
        className={css.title}
        onMouseDown={(e) => {
          if (e.detail !== 1) return
          renameArmed.current = true
          // One shared function and options: repeated presses add one listener.
          window.addEventListener('blur', disarmRename, { once: true })
        }}
        onDoubleClick={row.blank || !renamable
          ? undefined
          : (e) => {
            e.stopPropagation()
            if (!renameArmed.current) return
            renameArmed.current = false
            onRenameRequest(node.id, row.title)
          }}
      >
        {title}
      </MarqueeText>
      {/* Blank rows have no first prompt, so neither trailing details nor
          actions for existing content are available — the time cell and the
          "..." menu stay off until the first prompt. FORK dsh-local
          (blank-row-archive-1026): the hover action strip still renders so
          the archive verb can dismiss an abandoned placeholder; each entry
          reads the owner `blank` flag for applicability. */}
      {!row.blank && (
        <>
          {/* 归宿短标 (collab step3 §6.1 一眼层三元组: 标题 + 归宿短标 +
              活跃时间): the owning group's short label between the title and
              the time, reading the group header's Workspace title source; a
              loose row falls back to the ungrouped bucket label, the same
              fallback the search result row uses. */}
          <span className={css.homeLabel}>{node.homeLabel || t('group.ungrouped')}</span>
          <span className={css.rowResting}>
            <span
              className={css.time}
              aria-hidden={primaryStatus.trailingLabel === undefined ? undefined : true}
            >
              {primaryStatus.trailingLabel ?? timeLabel(row.updatedAt, now, t)}
            </span>
          </span>
        </>
      )}
      {/* The strip's clicks stay in the strip: the trigger and every
          row.action entry act without also opening the row, so an entry's
          button needs no propagation handling of its own. */}
      <span className={css.rowActions} onClick={(e) => { e.stopPropagation() }}>
        {!row.blank && renderFactorySlot('contextMenu.button', {
          target: { kind: 'session', value: { sessionId: node.id, displayTitle: row.title } },
          label: t('actions.session.aria', { name: title }),
          className: css.iconButton,
        })}
        <span className={css.rowQuickActions}>
          {renderSlot('sidebar.workspaces.session.row.action', { sessionId: node.id, displayTitle: row.title, blank: row.blank })}
        </span>
      </span>
      {/* The trailing tri-state control (session-row-redesign-1202 face①): it
          sits OUTSIDE `.rowResting` and `.rowActions` as the row's resident
          fifth segment, so a hover — which swaps the resting time cell for the
          action strip — leaves it pinned at the flex end (title flex:1 absorbs
          the swap) instead of hiding it along with the time. Blank rows own no
          session content at all, so the seat stays off there; archived rows
          keep it (归档语义由它的 tooltip 承载, §二#3 — the seat content itself
          decides quiet absence, matching the pre-redesign trailing strip). */}
      {/* The trailing 恒双 (session-row-redesign-1202 §一 通道③ 随注改版 +
          abcd-attention-landing-1206 分期3): the bright 分组章 sits BESIDE the
          slot's dark 档位钮 as the row's resident pair — two always-on seats,
          no empty slot, no conditional third control (行尾出现第三个常驻控件 =
          打回). The chip leads so the pair reads group-first, and both stay
          pinned at the flex end through the hover swap (title flex:1 absorbs
          it). Blank rows own no session content, so the pair stays off there;
          archived rows keep it (归档语义由档位钮的 tooltip 承载). */}
      {!row.blank && (
        <span className={css.rowTrailing}>
          <AttentionTierChip sessionId={node.id} t={t} onMenuOpenChange={setTierMenuOpen} />
          {renderSlot('sidebar.session.row.trailing', { sessionId: node.id })}
        </span>
      )}
    </div>
  )
  return (
    <HoverCard
      anchor={ownRow}
      content={<SessionHoverContent
        node={node}
        cwd={row.cwd === undefined ? undefined : abbreviateHomePath(row.cwd, home)}
        now={now}
        renderSlot={renderSlot}
        t={t}
      />}
      openDelayMs={800}
      grouped
      disabled={menuOpen || tierMenuOpen || drag?.active === true || triHover}
      copyText={row.blank || row.title === '' ? undefined : `${row.title}\n${row.id}`}
      copyLabel={t('copy')}
      copiedLabel={t('hover.copied')}
    />
  )
}

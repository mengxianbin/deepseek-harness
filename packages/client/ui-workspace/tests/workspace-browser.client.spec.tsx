// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { Profiler } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { allowAllAccess, bindSnapshotSelector, makeTranslate, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionHealthReport } from '@deepseek-ai/dsh-api-session-controller/types'
import type {
  WorkspaceId, WorkspaceSnapshot, WorkspaceView,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type {
  DirectoryFlowOwnerProps, ArchivableSnapshot, WorkspaceActionRequest, WorkspaceBrowserProps,
} from '../src/client/contract/slots.ts'
import { createWorkspaceShortcutControls } from '../src/client/shortcuts.ts'
import { createWorkspaceViewStore, FLAT_SESSION_ORDER_KEY } from '../src/client/stores.ts'
import { UNGROUPED_KEY } from '../src/client/tree.ts'
import { fittedSessionWatermarkFor, WorkspaceBrowser } from '../src/client/rows/WorkspaceBrowser.tsx'
import { renderMenuButton } from './menu-button.tsx'
import rowCss from '../src/client/rows/Rows.module.css'
import { zh } from '../src/client/locales.ts'

// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

afterEach(cleanup)
const scrollIntoView = vi.fn()
beforeEach(() => {
  localStorage.clear()
  Element.prototype.scrollIntoView = scrollIntoView
  scrollIntoView.mockClear()
})

// The seat's key domain is workspace ∪ common; the stub mirrors the real
// lookup chain (namespace, then common vocabulary, then the key).
const t: WorkspaceBrowserProps['t'] = makeTranslate(zh, commonZh)

const sid = (id: string) => id as SessionId
const wid = (id: string) => id as WorkspaceId
const summary = (id: string, updatedAt: number, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id: sid(id), title: overrides.displayTitle ?? id, displayTitle: id, running: false, blank: false, updatedAt, ...overrides,
  retainedBy: overrides.retainedBy ?? {},
})
const sessionState = (
  items: readonly SessionSummary[],
  overrides: Partial<SessionListState> & { main?: SessionId } = {},
): SessionListState => {
  const { main, ...stateOverrides } = overrides
  const state: SessionListState = {
    ids: items.map(item => item.id),
    byId: Object.fromEntries(items.map(item => [item.id, item])),
    phase: 'ready',
    projectionsBySession: {},
    ...stateOverrides,
  }
  if (main === undefined) return state
  const row = state.byId[main]
  if (row === undefined) return state
  return {
    ...state,
    byId: { ...state.byId, [main]: { ...row, retainedBy: { ...row.retainedBy, mainView: 1 } } },
  }
}
const workspace = (id: string, sessionIds: string[], title = id): WorkspaceView => ({
  workspaceId: wid(id), path: `/projects/${id}`, title,
  sessionIds: sessionIds.map(sid), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
})
const workspaceState = (
  items: readonly WorkspaceView[],
  archivedSessionIds: readonly SessionId[] = [],
  pinnedSessionIds: readonly SessionId[] = [],
): WorkspaceSnapshot => ({
  items,
  archivedSessionIds,
  pinnedSessionIds,
  state: 'idle',
  phase: 'ready',
  error: null,
})
const noPendingInteraction: SessionStatusSnapshot = new Map()
function hook<T>(snapshot: T) {
  return function select<S>(selector: (state: T) => S): S { return selector(snapshot) }
}

/** jsdom lacks DragEvent — fireEvent builds no dataTransfer, which a Session row reads at drag end. */
function dragEnd(row: Element, dropEffect: DataTransfer['dropEffect'] = 'none'): void {
  fireEvent.dragEnd(row, { dataTransfer: { dropEffect } })
}

/** jsdom lacks DragEvent — the fireEvent fallback drops clientY, so pin it on the built event. */
function fireDrag(row: HTMLElement, kind: 'dragOver' | 'drop', clientY: number): void {
  const event = kind === 'dragOver' ? createEvent.dragOver(row) : createEvent.drop(row)
  Object.defineProperty(event, 'clientY', { value: clientY })
  Object.defineProperty(event, 'dataTransfer', { value: { effectAllowed: '', dropEffect: '' } })
  fireEvent(row, event)
}

function dragData(): Pick<DataTransfer, 'effectAllowed' | 'dropEffect' | 'setData' | 'setDragImage'> {
  return { effectAllowed: 'uninitialized', dropEffect: 'none', setData: vi.fn(), setDragImage: vi.fn() }
}

// The default child stub: an open directory flow shows its marker; the two
// Session row lists stay empty (their entries have their own spec). A stub
// satisfies the generic render signature only with an erased owner type.
const renderDirectoryFlowOnly: WorkspaceBrowserProps['renderSlot'] = (name: string, owner: object) =>
  name === 'sidebar.workspaces.directoryFlow' && (owner as DirectoryFlowOwnerProps).open
    ? <div data-testid="directory-flow" />
    : null

// Mounted outside a sidebar, the browser binds its list area to nothing.
const SECTION_SCROLLER = { bindScrollerRef: () => {} }

function mount(overrides: Partial<WorkspaceBrowserProps> = {}) {
  const controls = createWorkspaceShortcutControls()
  const request = createSnapshotStore<WorkspaceActionRequest | null>(null)
  const store = createWorkspaceViewStore().create()
  const props: WorkspaceBrowserProps = {
    useWorkspaceActionRequest: bindSnapshotSelector(request),
    settleWorkspaceAction: () => { request.set(null) },
    useContextMenuTarget: selector => selector(null),
    useShortcuts: select => select([]),
    useWorkspaceShortcuts: bindSnapshotSelector(controls.state),
    requestSearch: controls.search,
    requestAddWorkspace: controls.add,
    closeAddWorkspace: controls.closeAdd,
    setDirectoryBusy: controls.directoryBusy,
    requestSessionRename: controls.rename,
    wide: true,
    expandSidebar: vi.fn(),
    useSessions: hook(sessionState([])),
    useSessionStatus: hook(noPendingInteraction),
    useSessionRetainInfo: () => undefined,
    usePanelInfo,
    useContextMenu: contextMenuHook(),
    useResource,
    useWorkspaces: hook(workspaceState([])),
    ...allowAllAccess,
    useStore: bindSnapshotSelector(store),
    actions: store.actions,
    startSession: vi.fn(),
    open: vi.fn(),
    searchSessions: vi.fn(async () => ({ items: [], hasMore: false })),
    searchResultLimit: 20,
    refreshSessions: vi.fn(),
    useSectionScroller: () => SECTION_SCROLLER,
    notifyArchivedNotOpenable: vi.fn(),
    renameWorkspace: vi.fn(async () => {}),
    deleteWorkspace: vi.fn(async () => {}),
    unarchiveSession: vi.fn(async () => {}),
    insertWorkspaceBefore: vi.fn(async () => {}),
    createWorkspace: vi.fn(async () => workspace('created', [])),
    useDirectoryFlow: bindSnapshotSelector({ getSnapshot: () => true, subscribe: () => () => {} }),
    useHostInfo: selector => selector({ home: undefined, isLoopback: true }),
    watchSessionJobs: vi.fn(() => () => {}),
    // FORK archive-seal-light-1101: the row lamps read a dark snapshot and an
    // inert observer unless a case mounts them with verdicts of their own.
    useArchivable: hook(new Map() as ArchivableSnapshot),
    sealRows: { watch: vi.fn(() => () => {}), reportRunning: vi.fn() },
    renderSlot: renderDirectoryFlowOnly,
    renderFactorySlot: renderMenuButton,
    t,
    ...overrides,
  }
  const view = render(<WorkspaceBrowser {...props} />)
  return { view, props, store, controls, openDialog: (workspaceId: WorkspaceId, displayTitle: string, action: 'rename' | 'delete') => {
    const storedTitle = props.useWorkspaces(state => state.items.find(row => row.workspaceId === workspaceId)?.title ?? displayTitle)
    act(() => { request.set({ action, workspaceId, displayTitle, storedTitle }) })
  } }
}

/** Re-render with (possibly) changed props — WorkspaceBrowser has no side channel. */
function rerender(b: ReturnType<typeof mount>, overrides: Partial<WorkspaceBrowserProps>) {
  Object.assign(b.props, overrides)
  b.view.rerender(<WorkspaceBrowser {...b.props} />)
}

/**
 * The group header title element: every session row under a Workspace also
 * carries that Workspace title as its home label (collab step3 §6.1 归宿短标),
 * so a bare getByText on the title matches the header plus each visible row.
 * @param title - the Workspace or bucket title.
 * @param root - subtree to search; defaults to the whole document.
 * @returns the header's own title span.
 */
const groupHeaderTitle = (title: string, root: ParentNode = document): HTMLElement => {
  const header = Array.from(root.querySelectorAll('[class*="projectRow"]'))
    .find(row => row.querySelector('[class*="title"]')?.textContent === title)
  return header?.querySelector('[class*="title"]') as HTMLElement
}

/**
 * view-options-split-1210：总控 ⋯ 菜单取项三步入径（⋯「更多操作」→「视图选项」→ 目标项）。
 * 三处测试共用一份字面量（sonarjs no-identical-functions：三份逐字相同的局部函数会被判红）。
 */
const chooseFromToolbarMenu = (name: string): void => {
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
  fireEvent.click(screen.getByRole('menuitem', { name }))
}

describe('WorkspaceBrowser', () => {
  it.each(['workspace', 'flat', 'ungrouped'] as const)('passes the standard menu factory through the %s list', (mode) => {
    const preferences = createWorkspaceViewStore().create()
    preferences.actions.setGroupBy(mode === 'flat' ? 'flat' : 'workspace')
    preferences.actions.setGroupExpanded(mode === 'ungrouped' ? UNGROUPED_KEY : 'alpha', true)
    const renderFactorySlot = vi.fn(renderMenuButton)
    mount({
      useSessions: hook(sessionState([summary('session-one', 10)])),
      useWorkspaces: hook(workspaceState(mode === 'ungrouped' ? [] : [workspace('alpha', ['session-one'])])),
      renderFactorySlot,
    })
    expect(renderFactorySlot).toHaveBeenCalledWith('contextMenu.button', {
      target: { kind: 'session', value: { sessionId: sid('session-one'), displayTitle: 'session-one' } },
      label: '会话“session-one”的操作', className: rowCss.iconButton,
    })
    if (mode === 'workspace') {
      expect(renderFactorySlot).toHaveBeenCalledWith('contextMenu.button', {
        target: { kind: 'workspace', value: { workspaceId: wid('alpha'), path: '/projects/alpha', displayTitle: 'alpha' } },
        label: '工作区“alpha”的操作', className: rowCss.iconButton,
      })
    }
  })

  it('binds the list area as the section scroller only while the sidebar is wide', () => {
    const bindScrollerRef = vi.fn()
    const browser = mount({ useSectionScroller: () => ({ bindScrollerRef }) })
    const list = browser.view.container.querySelector<HTMLElement>('[data-sidebar-list-area]')!
    expect(bindScrollerRef).toHaveBeenLastCalledWith(list)
    rerender(browser, { wide: false })
    expect(bindScrollerRef).toHaveBeenLastCalledWith(null)
    expect(browser.view.container.querySelector('[data-sidebar-list-area]')).toBe(list)
    rerender(browser, { wide: true })
    expect(bindScrollerRef).toHaveBeenLastCalledWith(list)
    browser.view.unmount()
    expect(bindScrollerRef).toHaveBeenLastCalledWith(null)
  })

  it.each(['workspace', 'flat', 'ungrouped'] as const)('keeps %s recency independent of arrival order and saved manual positions', (mode) => {
    localStorage.clear()
    const preferences = createWorkspaceViewStore().create()
    preferences.actions.setGroupBy(mode === 'flat' ? 'flat' : 'workspace')
    const account = mode === 'ungrouped' ? UNGROUPED_KEY : 'alpha'
    preferences.actions.setGroupExpanded(account, true)
    preferences.actions.setGroupExpanded(UNGROUPED_KEY, true)
    // Saved positions still exist as pin bookkeeping, but §九① 四键 is the
    // only display formula: they must not steer the rendered order.
    localStorage.setItem('dsh.workspace.view.v5', JSON.stringify({
      ...preferences.getSnapshot(),
      sessionOrderByAccount: {
        [account]: ['older', 'newer'],
        [UNGROUPED_KEY]: ['older', 'newer'],
        [FLAT_SESSION_ORDER_KEY]: ['older', 'newer'],
      },
    }))
    const b = mount({
      useSessions: hook(sessionState([summary('newer', 100)])),
      useWorkspaces: hook(workspaceState(mode === 'ungrouped' ? [] : [workspace(account, ['older', 'newer'])])),
    })
    const names = () => screen.getAllByRole('treeitem')
      .filter(row => row.getAttribute('aria-expanded') === null)
      .map(row => row.textContent?.includes('newer') ? 'newer' : 'older')
    expect(names()).toEqual(['newer'])
    rerender(b, { useSessions: hook(sessionState([summary('older', 20), summary('newer', 100)])) })
    expect(names()).toEqual(['newer', 'older'])
    rerender(b, { useSessions: hook(sessionState([summary('older', 80), summary('newer', 100)])) })
    expect(names()).toEqual(['newer', 'older'])
    rerender(b, { useSessions: hook(sessionState([summary('older', 120), summary('newer', 100)])) })
    expect(names()).toEqual(['older', 'newer'])
    rerender(b, { useSessions: hook(sessionState([summary('older', 80), summary('newer', 100)])) })
    expect(names()).toEqual(['newer', 'older'])
    expect(b.store.getSnapshot().sessionOrderByAccount[account]).toEqual(['older', 'newer'])
    b.view.unmount()
    mount({
      useSessions: hook(sessionState([summary('older', 80), summary('newer', 100)])),
      useWorkspaces: b.props.useWorkspaces,
    })
    expect(names()).toEqual(['newer', 'older'])
  })

  it.each(['workspace', 'flat'] as const)('keeps the provisional blank first and time ties stable in %s recency', (groupBy) => {
    localStorage.clear()
    const preferences = createWorkspaceViewStore().create()
    preferences.actions.setGroupBy(groupBy)
    preferences.actions.setGroupExpanded('alpha', true)
    const b = mount({
      useSessions: hook(sessionState([
        summary('tie-b', 100), summary('blank', 1, { blank: true }), summary('tie-a', 100),
      ], { main: sid('blank') })),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['missing', 'tie-b', 'blank', 'tie-a'])])),
    })
    const rows = () => screen.getAllByRole('treeitem').filter(row => row.getAttribute('aria-expanded') === null)
    expect(rows().map(row => row.textContent)).toEqual([
      expect.stringContaining('新会话'), expect.stringContaining('tie-a'), expect.stringContaining('tie-b'),
    ])
    expect(b.store.getSnapshot().sessionOrderByAccount).toEqual({})
    rerender(b, { useSessions: hook(sessionState([
      summary('tie-b', 100), summary('blank', 1), summary('tie-a', 100),
    ], { main: sid('blank') })) })
    expect(rows().map(row => row.textContent)).toEqual([
      expect.stringContaining('tie-a'), expect.stringContaining('tie-b'), expect.stringContaining('blank'),
    ])
  })

  it('状态序：四键把完成态聚顶、运行中画转圈、静默垫底（拍板账⑧ 真实排序链接线）', () => {
    localStorage.clear()
    const preferences = createWorkspaceViewStore().create()
    preferences.actions.setGroupExpanded('alpha', true)
    localStorage.setItem('dsh.workspace.view.v5', JSON.stringify(preferences.getSnapshot()))
    const statuses = hook<SessionStatusSnapshot>(new Map([
      [sid('running-s'), { running: true, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
      [sid('completed-s'), { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
      [sid('silent-s'), { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
    ]))
    mount({
      useSessions: hook(sessionState([
        summary('running-s', 30, { running: true }),
        summary('completed-s', 10),
        summary('silent-s', 20),
      ])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['running-s', 'completed-s', 'silent-s'])])),
      useSessionStatus: statuses,
    })
    // The freshest row is running, the stalest is the unread completion: pure
    // activity order would reverse this list, so the assertion proves the
    // 状态色 primary key is what the rendered order actually reads. Four-key
    // 红>黄>绿>转圈>灰 puts the green completion first, the spinning runner
    // above it, and the gray silent row at the bottom.
    const rows = () => screen.getAllByRole('treeitem').filter(row => row.getAttribute('aria-expanded') === null)
    expect(rows().map(row => row.textContent)).toEqual([
      expect.stringContaining('completed-s'),
      expect.stringContaining('running-s'),
      expect.stringContaining('silent-s'),
    ])
  })

  it('状态序：带后台任务的完成行画转圈、压在静默灰行之上，不夹在【新完成】中间（拍板账⑧ 回合归属补全）', () => {
    localStorage.clear()
    const preferences = createWorkspaceViewStore().create()
    preferences.actions.setGroupExpanded('alpha', true)
    localStorage.setItem('dsh.workspace.view.v5', JSON.stringify(preferences.getSnapshot()))
    // busy-s 是最活跃的一行，却有后台任务在跑：行面画齿轮、键③ 必须画转圈，
    // 否则一行「正在干活」的会话会被塞进待验收的绿勾堆中间；四键里转圈
    // 又压过静默灰行，垫底的永远是没人碰的灰。
    const statuses = hook<SessionStatusSnapshot>(new Map([
      [sid('busy-s'), { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false, activeJobCount: 1 }],
      [sid('completed-s'), { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
      [sid('silent-s'), { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
    ]))
    mount({
      useSessions: hook(sessionState([
        summary('busy-s', 30),
        summary('completed-s', 20),
        summary('silent-s', 10),
      ])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['busy-s', 'completed-s', 'silent-s'])])),
      useSessionStatus: statuses,
    })
    const rows = () => screen.getAllByRole('treeitem').filter(row => row.getAttribute('aria-expanded') === null)
    expect(rows().map(row => row.textContent)).toEqual([
      expect.stringContaining('completed-s'),
      expect.stringContaining('busy-s'),
      expect.stringContaining('silent-s'),
    ])
  })

  it('moves focus into Workspace controls without selecting a Session while a main panel is active', () => {
    const panelInfo = { activePanelId: 'panel-a' as MainPanelId }
    const b = mount({
      usePanelInfo: hook(panelInfo),
      useSessions: hook(sessionState([summary('current', 1)], { main: sid('current') })),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['current'])])),
    })
    fireEvent.click(screen.getByText('alpha'))
    const current = screen.getByText('current').closest('[role="treeitem"]')
    expect(current?.getAttribute('aria-selected')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
    const input = screen.getByPlaceholderText('搜索会话名称')
    expect(document.activeElement).toBe(input)
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }))
    const add = screen.getByRole('button', { name: '添加工作区' })
    add.focus()
    fireEvent.click(add)
    expect(document.activeElement).toBe(add)
    expect(screen.getByTestId('directory-flow')).toBeTruthy()
    expect(panelInfo.activePanelId).toBe('panel-a')
    expect(b.props.open).not.toHaveBeenCalled()
    expect(b.props.startSession).not.toHaveBeenCalled()
  })

  it('workspace hover card shows a POSIX home descendant as ~', () => {
    vi.useFakeTimers()
    try {
      mount({
        useWorkspaces: hook(workspaceState([{
          ...workspace('project', []),
          path: '/home/u/Documents/project',
          title: 'Project',
        }])),
        useHostInfo: selector => selector({ home: '/home/u', isLoopback: true }),
      })
      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getByText('~/Documents/project')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['workspace', 'flat', 'ungrouped'] as const)('%s Session hover card shows the Session directory with home as ~', (mode) => {
    vi.useFakeTimers()
    try {
      localStorage.clear()
      const preferences = createWorkspaceViewStore().create()
      preferences.actions.setGroupBy(mode === 'flat' ? 'flat' : 'workspace')
      preferences.actions.setGroupExpanded(mode === 'ungrouped' ? UNGROUPED_KEY : 'alpha', true)
      localStorage.setItem('dsh.workspace.view.v5', JSON.stringify(preferences.getSnapshot()))
      mount({
        useSessions: hook(sessionState([summary('located', 1, { cwd: '/home/u/Documents/project' })])),
        useWorkspaces: hook(workspaceState(mode === 'ungrouped' ? [] : [workspace('alpha', ['located'])])),
        useHostInfo: selector => selector({ home: '/home/u', isLoopback: true }),
      })
      fireEvent.pointerEnter(screen.getByText('located').closest('[role="treeitem"]')?.parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getByText('~/Documents/project')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('prunes deleted Workspace view state only after the Workspace baseline is ready', async () => {
    localStorage.setItem('dsh.workspace.view.v5', JSON.stringify({
      groupBy: 'workspace',
      groupExpansion: { deleted: true },
      sessionOrderByAccount: { deleted: ['session'] },
    }))
    const pending = {
      ...workspaceState([]),
      phase: 'pending' as const,
      state: 'loading' as const,
    }
    const b = mount({ useWorkspaces: hook(pending) })
    expect(b.store.getSnapshot().groupExpansion).toEqual({ deleted: true })
    expect(b.store.getSnapshot().sessionOrderByAccount).toEqual({ deleted: ['session'] })

    rerender(b, { useWorkspaces: hook(workspaceState([])) })
    await waitFor(() => {
      expect(b.store.getSnapshot().groupExpansion).toEqual({})
      expect(b.store.getSnapshot().sessionOrderByAccount).toEqual({})
    })
  })

  it.each(['workspace', 'flat', 'ungrouped'] as const)('keeps the new Session first through a %s Workspace reconnect', (mode) => {
    const account = mode === 'flat' ? FLAT_SESSION_ORDER_KEY : mode === 'ungrouped' ? UNGROUPED_KEY : 'alpha'
    const old = summary('old', 10)
    const absent = summary('absent', 5)
    const blank = summary('blank', 1, { blank: true })
    const groups = (ids: string[]) => workspaceState(mode === 'ungrouped' ? [] : [workspace('alpha', ids)])
    const preferences = createWorkspaceViewStore().create()
    preferences.actions.setGroupBy(mode === 'flat' ? 'flat' : 'workspace')
    preferences.actions.setGroupExpanded(account, true)
    const b = mount({
      useSessions: hook(sessionState([old, absent])),
      useWorkspaces: hook(groups(['old', 'absent'])),
    })
    const names = () => screen.getAllByRole('treeitem')
      .filter(row => row.getAttribute('aria-expanded') === null)
      .map(row => row.textContent)
    rerender(b, {
      useSessions: hook(sessionState([old, blank], { main: blank.id })),
      useWorkspaces: hook({ ...groups(['old', 'blank']), state: 'loading' }),
    })
    expect(names()).toEqual([expect.stringContaining('新会话'), expect.stringContaining('old')])

    rerender(b, {
      useSessions: hook(sessionState([old, { ...blank, blank: false, updatedAt: 20 }], { main: blank.id })),
    })
    expect(names()).toEqual([expect.stringContaining('blank'), expect.stringContaining('old')])

    rerender(b, {
      useSessions: hook(sessionState([old, absent, { ...blank, blank: false, updatedAt: 20 }], { main: blank.id })),
      useWorkspaces: hook(groups(['old', 'absent', 'blank'])),
    })
    expect(names()).toEqual([
      expect.stringContaining('blank'), expect.stringContaining('old'), expect.stringContaining('absent'),
    ])
    rerender(b, {
      useSessions: hook(sessionState([old, { ...blank, blank: false, updatedAt: 20 }], { main: blank.id })),
      useWorkspaces: hook(groups(['old', 'blank'])),
    })
    expect(names()).toEqual([
      expect.stringContaining('blank'), expect.stringContaining('old'),
    ])
  })

  it('reveals a late blank and its first prompt while the sidebar is collapsed', () => {
    const old = summary('old', 10)
    const blank = summary('blank', 1, { blank: true })
    const b = mount({
      wide: false,
      useSessions: hook(sessionState([old])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['old', 'blank'])])),
    })
    expect(b.store.getSnapshot().sessionOrderByAccount.alpha).toBeUndefined()

    rerender(b, {
      useSessions: hook(sessionState([old, blank], { main: blank.id })),
    })
    rerender(b, {
      useSessions: hook(sessionState([old, { ...blank, blank: false, updatedAt: 20 }], { main: blank.id })),
    })
    rerender(b, { wide: true })
    expect(screen.getAllByRole('treeitem').slice(1).map(row => row.textContent)).toEqual([
      expect.stringContaining('blank'),
      expect.stringContaining('old'),
    ])
  })

  it('drops the obsolete timestamp ledger from persisted viewing state', async () => {
    localStorage.clear()
    localStorage.setItem('dsh.workspace.view.v5', JSON.stringify({
      groupBy: 'workspace',
      groupExpansion: {},
      sessionOrderByAccount: {},
      sessionUpdatedAtByAccount: { alpha: { old: 10 } },
    }))
    mount()
    await waitFor(() => {
      const persisted = JSON.parse(localStorage.getItem('dsh.workspace.view.v5') ?? '{}') as Record<string, unknown>
      expect(persisted).not.toHaveProperty('sessionUpdatedAtByAccount')
    })
  })

  it('hides archived Sessions when a persisted v5 view has no archived filter', () => {
    const key = 'dsh.workspace.view.v5'
    const previous = localStorage.getItem(key)
    try {
      localStorage.setItem(key, JSON.stringify({
        groupBy: 'workspace', groupExpansion: { alpha: true }, sessionOrderByAccount: {},
      }))
      const b = mount({
        useSessions: hook(sessionState([summary('alive', 2), summary('gone', 1)])),
        useWorkspaces: hook(workspaceState([workspace('alpha', ['alive', 'gone'])], [sid('gone')])),
      })
      expect(b.store.getSnapshot().archivedFilter).toBeUndefined()
      expect(screen.getByText('alive')).toBeTruthy()
      expect(screen.queryByText('gone')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '全部对话（显示已归档）' }))
      expect(b.store.getSnapshot().archivedFilter).toBe('show')
      expect(screen.getByText('gone')).toBeTruthy()
    } finally {
      cleanup()
      if (previous === null) localStorage.removeItem(key)
      else localStorage.setItem(key, previous)
    }
  })

  it('renders the grouped tree by default and switches to the flat list via Group by', () => {
    const sessions = sessionState([summary('alpha-s', 2), summary('beta-s', 1)])
    const b = mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s']), workspace('beta', ['beta-s'])])),
    })
    // No section title label renders in either grouping (2026-11-26).
    expect(document.querySelector('[class*="sectionLabel"]')).toBeNull()
    expect(screen.getByText('alpha')).toBeTruthy()
    // Sessions hidden while their group is folded.
    expect(screen.queryByText('alpha-s')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    expect(screen.getByText('分组方式')).toBeTruthy() // the menu heading label
    expect(screen.getAllByRole('separator')).toHaveLength(1)
    // 总控面板无 ABCD（view-options-split-1210 判据④渲染腿：tier段归区级 VO）。
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      '按工作区', '按工作区树', '单列表', '隐藏已归档', '全部对话（显示已归档）', '仅显示已归档',
    ])
    expect(screen.getByRole('menuitem', { name: '按工作区' }).querySelector('svg')).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '单列表' }).querySelector('svg')).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: '单列表' }))
    // Store-driven flip: rows flatten newest-first, headers gone — and the
    // header stays label-free.
    expect(b.store.getSnapshot().groupBy).toBe('flat')
    expect(document.querySelector('[class*="sectionLabel"]')).toBeNull()
    // Headers are gone; the flat rows keep their Workspace home labels.
    expect(document.querySelector('[class*="projectRow"]')).toBeNull()
    expect(screen.getByText('alpha-s')).toBeTruthy()
    expect(screen.getByText('beta-s')).toBeTruthy()

    // Back to workspace grouping through the same menu.
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    expect(screen.getByRole('menuitem', { name: '隐藏已归档' }).hasAttribute('disabled')).toBe(false)
    fireEvent.click(screen.getByRole('menuitem', { name: '按工作区' }))
    expect(b.store.getSnapshot().groupBy).toBe('workspace')
    expect(document.querySelector('[class*="projectRow"]')).not.toBeNull()
    expect(document.querySelector('[class*="sectionLabel"]')).toBeNull()

    // Escape closes the menu without picking.
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(b.store.getSnapshot().groupBy).toBe('workspace')
  })

  it('锚钮仅图标：DOM 无文本节点（svg + aria-label + Tooltip，abcd-1206 分期4）', () => {
    mount({
      useSessions: hook(sessionState([summary('solo', 10)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['solo'])])),
    })
    // 用户原话「只要图标 不要文本，可以有 hover 说明，这样节省 UI 水平空间」。
    const anchor = screen.getByRole('button', { name: '视图选项' })
    expect(anchor.textContent).toBe('')
    const kids = [...anchor.childNodes]
    expect(kids).toHaveLength(1)
    expect(kids[0]?.nodeType).toBe(Node.ELEMENT_NODE)
    expect((kids[0] as Element).tagName.toLowerCase()).toBe('svg')
    expect(anchor.getAttribute('aria-label')).toBe('视图选项')
    // hover 说明走 Tooltip（label = viewOptions.label）；view-options-split-1210
    // 后该锚钮 = workspace 行尾常驻钮（行⋯ 菜单不再带 view options），形态零改。
  })

  it('ABCD 过滤：选 A 只显 A 行、过滤不改组内序（正交，abcd-1206 分期4）', () => {
    const tiered = (id: string, tier: 'A' | 'B' | 'C' | 'D', updatedAt: number) =>
      summary(id, updatedAt, { projectionValues: { attentionTier: tier } })
    const b = mount({
      useSessions: hook(sessionState([
        tiered('a-hot', 'A', 10), tiered('c-new', 'C', 30),
        tiered('c-old', 'C', 10), tiered('d-deep', 'D', 20),
      ])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['a-hot', 'c-new', 'c-old', 'd-deep'])])),
    })
    fireEvent.click(screen.getByText('alpha'))
    const rowIds = () => screen.getAllByRole('treeitem')
      .filter(row => row.getAttribute('aria-expanded') === null)
      .map(row => ['a-hot', 'c-new', 'c-old', 'd-deep'].find(name => row.textContent?.includes(name)))
    // 无过滤：五层序 A ＞ C(新＞旧) ＞ D。
    expect(rowIds()).toEqual(['a-hot', 'c-new', 'c-old', 'd-deep'])

    // 打开小面板选 A（多选白名单：toggle 不关面板）——只显 A 行。
    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'A' }))
    expect(b.store.getSnapshot().tierFilter).toEqual(['A'])
    expect(rowIds()).toEqual(['a-hot'])

    // 加选 C：渲染序 = 全量序的子序列（过滤不改组内序，正交于排序）。
    fireEvent.click(screen.getByRole('menuitem', { name: 'C' }))
    expect(b.store.getSnapshot().tierFilter).toEqual(['A', 'C'])
    expect(rowIds()).toEqual(['a-hot', 'c-new', 'c-old'])

    // 取消 A：只剩 C，且 C 段新旧序不因过滤翻转。
    fireEvent.click(screen.getByRole('menuitem', { name: 'A' }))
    expect(rowIds()).toEqual(['c-new', 'c-old'])

    // 全不选 = 不过滤：四行回齐、原序保持。
    fireEvent.click(screen.getByRole('menuitem', { name: 'C' }))
    expect(b.store.getSnapshot().tierFilter).toEqual([])
    expect(rowIds()).toEqual(['a-hot', 'c-new', 'c-old', 'd-deep'])
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  // ---- view-options-split-1210 两控件拆分判据面（派发方写死，生产者不可改）----
  it('判据① 静息态：工作区行渲染 VO 锚钮且为行内最右元素（⛔ 不进 ⋯ 菜单）', () => {
    mount({
      useSessions: hook(sessionState([summary('solo', 10)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['solo'])])),
    })
    const row = document.querySelector('[class*="projectRow"]') as HTMLElement
    expect(row).toBeTruthy()
    const vo = screen.getByRole('button', { name: '视图选项' })
    // Menu 的锚包装 = 行 DOM 末位；flex 行内末位即最右元素（strip 静息
    // display:none 由 Rows.module.css 承载，静息时 VO 独占行尾）。
    expect(row.lastElementChild?.contains(vo)).toBe(true)
    // ⛔ 不进 ⋯ 菜单：锚钮不在 .rowActions 内，与它平级。
    expect(vo.closest('[class*="rowActions"]')).toBeNull()
    expect(row.querySelector('[class*="rowActions"]')).toBeTruthy()
  })

  it('判据② hover 换位：作用域 order 把 strip 钉右、VO 坐 ⋯ 左（CSS 源文本断言）', () => {
    // cwd 相对路径 = 同包既有先例（rows.client.spec.tsx:1983）：jsdom 环境里
    // import.meta.url 非 file: scheme，readFileSync(URL) 抛「The URL must be of scheme file」。
    const css = readFileSync('packages/client/ui-workspace/src/client/rows/Rows.module.css', 'utf8')
    // 静息 strip 隐藏 → VO 静息独占行尾（判据①的 CSS 腿）。
    expect(css).toMatch(/\.rowActions\s*\{[^}]*display:\s*none\s*;/)
    // .projectRow 作用域：VO order=1 < strip order=2 → hover 显形时 VO 紧贴 ⋯ 左；
    // order 规则只落 .projectRow（session/search 行 strip 布局零碰）。
    expect(css).toMatch(/\.projectRow \.rowViewOptions\s*\{[^}]*order:\s*1\s*;/)
    expect(css).toMatch(/\.projectRow \.rowActions\s*\{[^}]*order:\s*2\s*;/)
    expect(css.match(/\.rowActions\s*\{[^}]*order:/g) ?? []).toHaveLength(1)
  })

  it('判据③ 区级面板 = 仅 A/B/C/D 过滤（Group by / Filter sessions 计数 = 0）', () => {
    mount({
      useSessions: hook(sessionState([summary('solo', 10)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['solo'])])),
    })
    fireEvent.click(screen.getByRole('button', { name: '视图选项' }))
    const items = screen.getAllByRole('menuitem').map(item => item.textContent)
    expect(items).toEqual(['A', 'B', 'C', 'D'])
    const groupByArchived = ['按工作区', '按工作区树', '单列表', '隐藏已归档', '全部对话（显示已归档）', '仅显示已归档']
    expect(items.filter(text => groupByArchived.includes(text ?? ''))).toHaveLength(0)
    expect(screen.queryByText('分组方式')).toBeNull()
    expect(screen.queryByText('筛选会话')).toBeNull()
  })

  it('判据④ 总控菜单（⋯ → 视图选项）ABCD 项 = 0', () => {
    mount({
      useSessions: hook(sessionState([summary('solo', 10)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['solo'])])),
    })
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    const items = screen.getAllByRole('menuitem').map(item => item.textContent)
    expect(items).toEqual(['按工作区', '按工作区树', '单列表', '隐藏已归档', '全部对话（显示已归档）', '仅显示已归档'])
    expect(items.filter(text => ['A', 'B', 'C', 'D'].includes(text ?? ''))).toHaveLength(0)
    expect(screen.queryByText('按注意力筛选')).toBeNull()
  })

  it('判据⑤ 总控行 ⋯ 按钮在场且其菜单含 View options 入口', () => {
    mount({
      useSessions: hook(sessionState([summary('solo', 10)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['solo'])])),
    })
    const more = screen.getByRole('button', { name: '更多操作' })
    expect(more).toBeTruthy()
    expect(more.textContent).toBe('')
    fireEvent.click(more)
    expect(screen.getByRole('menuitem', { name: '视图选项' })).toBeTruthy()
    // 入口选中即就地换成总控 VO 面板（总控 view options 收进 ⋯ 菜单）。
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    expect(screen.getByText('分组方式')).toBeTruthy()
  })

  it('换序（toolbar-btn-order-1211）添加工作区钮 DOM 先于 更多操作（⋯）钮', () => {
    mount({
      useSessions: hook(sessionState([summary('solo', 10)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['solo'])])),
    })
    const add = screen.getByRole('button', { name: '添加工作区' })
    const more = screen.getByRole('button', { name: '更多操作' })
    // headerActions 簇内 add 在左：more 位于 add 之后（FOLLOWING = more 跟随）。
    expect(add.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(more.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeFalsy()
  })

  it('picking 全部对话（显示已归档） keeps existing rows and reveals archived ones in place', () => {
    mount({
      useSessions: hook(sessionState([summary('kept', 2), summary('stored', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['kept', 'stored'])], [sid('stored')])),
    })
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.getByText('kept')).toBeTruthy()
    expect(screen.queryByText('stored')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '全部对话（显示已归档）' }))
    expect(screen.getByText('kept')).toBeTruthy()
    expect(screen.getByText('stored')).toBeTruthy()
  })

  it('the archived view refetches its rows and leaving it refetches without them (row-cut)', () => {
    // The default view cuts archived rows through an explicit
    // `includeArchived: false` (explicit on the wire since the F′ flip too),
    // so show/only must ask for them and the default view must ask again
    // with the explicit cut to keep later pulls thin.
    const b = mount({
      useSessions: hook(sessionState([summary('kept', 2), summary('stored', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['kept', 'stored'])], [sid('stored')])),
    })
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '全部对话（显示已归档）' }))
    expect(b.props.refreshSessions).toHaveBeenLastCalledWith({ includeArchived: true })

    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '隐藏已归档' }))
    expect(b.props.refreshSessions).toHaveBeenLastCalledWith({ includeArchived: false })
  })

  it('the archived filters are one exclusive choice and re-picking keeps it', () => {
    const b = mount({
      useSessions: hook(sessionState([summary('kept', 2), summary('stored', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['kept', 'stored'])], [sid('stored')])),
    })
    fireEvent.click(screen.getByText('alpha'))
    const pick = chooseFromToolbarMenu

    // 仅显示已归档 hides the live rows and shows the archived one.
    pick('仅显示已归档')
    expect(b.store.getSnapshot().archivedFilter).toBe('only')
    expect(screen.queryByText('kept')).toBeNull()
    expect(screen.getByText('stored')).toBeTruthy()

    // Picking another filter replaces it: everything visible.
    pick('全部对话（显示已归档）')
    expect(b.store.getSnapshot().archivedFilter).toBe('show')
    expect(screen.getByText('kept')).toBeTruthy()
    expect(screen.getByText('stored')).toBeTruthy()

    // Re-picking the selected filter keeps it selected.
    pick('全部对话（显示已归档）')
    expect(b.store.getSnapshot().archivedFilter).toBe('show')
    expect(screen.getByText('kept')).toBeTruthy()
    expect(screen.getByText('stored')).toBeTruthy()

    // 隐藏已归档 is the explicit way back to the default hidden view.
    pick('隐藏已归档')
    expect(b.store.getSnapshot().archivedFilter).toBe('default')
    expect(screen.getByText('kept')).toBeTruthy()
    expect(screen.queryByText('stored')).toBeNull()
  })

  it('仅显示已归档 hides Workspaces without archived Sessions', () => {
    mount({
      useSessions: hook(sessionState([summary('kept', 2), summary('stored', 1)])),
      useWorkspaces: hook(workspaceState(
        [workspace('alpha', ['kept', 'stored']), workspace('beta', ['kept'])],
        [sid('stored')],
      )),
    })
    expect(screen.getByText('alpha')).toBeTruthy()
    expect(screen.getByText('beta')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '仅显示已归档' }))
    expect(screen.getByText('alpha')).toBeTruthy()
    expect(screen.queryByText('beta')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '隐藏已归档' }))
    expect(screen.getByText('beta')).toBeTruthy()
  })

  it('the empty 仅显示已归档 view names its filter and offers the way back', () => {
    const b = mount({
      useSessions: hook(sessionState([summary('kept', 2)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['kept'])])),
    })
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '仅显示已归档' }))
    expect(screen.getByText('暂无已归档会话')).toBeTruthy()
    expect(screen.queryByText('暂无会话')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '查看其他会话' }))
    expect(b.store.getSnapshot().archivedFilter).toBe('default')
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.getByText('kept')).toBeTruthy()
    expect(screen.queryByText('暂无已归档会话')).toBeNull()
  })

  it('仅显示已归档 nests tree children of hidden Workspaces under the nearest shown ancestor', () => {
    mount({
      useSessions: hook(sessionState([summary('live', 2), summary('stored', 1)])),
      useWorkspaces: hook(workspaceState(
        [
          { ...workspace('root', ['live'], 'Projects'), path: '/projects' },
          workspace('child', ['stored'], 'Child'),
        ],
        [sid('stored')],
      )),
    })
    const choose = chooseFromToolbarMenu
    choose('按工作区树')
    const parentSection = groupHeaderTitle('Projects').closest<HTMLElement>('[class*="groupSection"]')!
    expect(within(parentSection).getByText('Child')).toBeTruthy()

    // Projects keeps no archived Sessions, so Child rises to the top level.
    choose('仅显示已归档')
    expect(screen.queryByText('Projects')).toBeNull()
    expect(screen.getByText('Child')).toBeTruthy()
  })

  it('keeps the picked archived filter across remounts through the view store', () => {
    const seats = {
      useSessions: hook(sessionState([summary('kept', 2), summary('stored', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['kept', 'stored'])], [sid('stored')])),
    }
    const b = mount(seats)
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '全部对话（显示已归档）' }))
    expect(b.store.getSnapshot().archivedFilter).toBe('show')

    cleanup()
    const remounted = mount(seats)
    expect(remounted.store.getSnapshot().archivedFilter).toBe('show')
    // The persisted group expansion also survives, so the rows are already out.
    expect(screen.getByText('stored')).toBeTruthy()
  })

  it('keeps Workspaces as siblings by default and restores the selected tree grouping', () => {
    const workspaces = hook(workspaceState([
      { ...workspace('root', [], 'Projects'), path: '/projects' },
      workspace('child', ['child-session'], 'Child'),
    ]))
    const sessions = hook(sessionState([summary('child-session', 1)]))
    const b = mount({ useWorkspaces: workspaces, useSessions: sessions })
    const parentSection = () => screen.getByText('Projects').closest<HTMLElement>('[class*="groupSection"]')!
    const choose = chooseFromToolbarMenu
    expect(b.store.getSnapshot().groupBy).toBe('workspace')
    expect(screen.getByText('Child')).toBeTruthy()
    expect(within(parentSection()).queryByText('Child')).toBeNull()
    choose('按工作区树')
    expect(b.store.getSnapshot().groupBy).toBe('workspace-tree')
    expect(within(parentSection()).getByText('Child')).toBeTruthy()
    fireEvent.click(screen.getByText('Projects'))
    expect(screen.queryByText('Child')).toBeNull()
    choose('按工作区')
    expect(screen.getByText('Child')).toBeTruthy()
    expect(within(parentSection()).queryByText('Child')).toBeNull()
    choose('按工作区树')
    expect(screen.queryByText('Child')).toBeNull()
    b.view.unmount()
    const restored = mount({ useWorkspaces: workspaces, useSessions: sessions })
    expect(restored.store.getSnapshot().groupBy).toBe('workspace-tree')
    expect(screen.queryByText('Child')).toBeNull()
    fireEvent.click(screen.getByText('Projects'))
    expect(within(parentSection()).getByText('Child')).toBeTruthy()
    choose('单列表')
    expect(screen.queryByText('Projects')).toBeNull()
    expect(screen.getByText('child-session')).toBeTruthy()
  })

  it('expands a group on click and opens a session row', () => {
    const open = vi.fn()
    mount({
      useSessions: hook(sessionState([summary('alpha-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s'])])),
      open,
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByText('alpha-s'))
    expect(open).toHaveBeenCalledWith(sid('alpha-s'))
    // Collapse hides the row again (rows visible: the header owns the click).
    fireEvent.click(groupHeaderTitle('alpha'))
    expect(screen.queryByText('alpha-s')).toBeNull()
  })

  it('walks focus between session rows with the arrows, then Enter opens the focused row', () => {
    const open = vi.fn()
    mount({
      useSessions: hook(sessionState([summary('one', 3), summary('two', 2)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['one', 'two'])])),
      open,
    })
    fireEvent.click(screen.getByText('alpha'))
    const tree = document.querySelector('[role="tree"]')!
    const rows = Array.from(tree.querySelectorAll<HTMLElement>('[data-row-key^="session:"]'))
    expect(rows.map(row => row.textContent)).toEqual([
      expect.stringContaining('one'), expect.stringContaining('two'),
    ])
    const [first, second] = [rows[0]!, rows[1]!]
    first.focus()
    expect(document.activeElement).toBe(first)
    // session-list-arrow-nav-1115: the arrows move focus only — no selection
    // change, no session opened by the walk itself.
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(second)
    expect(open).not.toHaveBeenCalled()
    expect(first.getAttribute('aria-selected')).toBe('false')
    expect(second.getAttribute('aria-selected')).toBe('false')
    fireEvent.keyDown(second, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(first)
    // Enter opens the row holding focus, not the row that had it before.
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(second)
    fireEvent.keyDown(second, { key: 'Enter' })
    expect(open).toHaveBeenCalledWith(sid('two'))
  })

  it('jumps focus to the first and last session rows with Home and End', () => {
    const open = vi.fn()
    mount({
      useSessions: hook(sessionState([summary('one', 3), summary('two', 2), summary('three', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['one', 'two', 'three'])])),
      open,
    })
    fireEvent.click(screen.getByText('alpha'))
    const tree = document.querySelector('[role="tree"]')!
    const rows = Array.from(tree.querySelectorAll<HTMLElement>('[data-row-key^="session:"]'))
    expect(rows).toHaveLength(3)
    const [first, , third] = [rows[0]!, rows[1]!, rows[2]!]
    rows[1]!.focus()
    // session-list-arrow-nav-1115: Home/End move focus only — no selection
    // change, no session opened by the jump itself.
    fireEvent.keyDown(rows[1]!, { key: 'Home' })
    expect(document.activeElement).toBe(first)
    expect(open).not.toHaveBeenCalled()
    // At either end the focus stays put: no wrap, no focus escape.
    fireEvent.keyDown(first, { key: 'Home' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'End' })
    expect(document.activeElement).toBe(third)
    fireEvent.keyDown(third, { key: 'End' })
    expect(document.activeElement).toBe(third)
    expect(first.getAttribute('aria-selected')).toBe('false')
    expect(third.getAttribute('aria-selected')).toBe('false')
    // Enter still opens the row holding focus after the jump.
    fireEvent.keyDown(third, { key: 'Enter' })
    expect(open).toHaveBeenCalledWith(sid('three'))
  })

  it('a title double-click asks for the rename dialog with the row title', () => {
    const requestSessionRename = vi.fn()
    const open = vi.fn()
    const b = mount({
      useSessions: hook(sessionState([summary('alpha-s', 1, { displayTitle: 'Alpha session' })])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s'])])),
      requestSessionRename,
      open,
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.mouseDown(screen.getByText('Alpha session'), { detail: 1 })
    fireEvent.mouseDown(screen.getByText('Alpha session'), { detail: 2 })
    fireEvent.doubleClick(screen.getByText('Alpha session'))
    expect(requestSessionRename).toHaveBeenCalledWith(sid('alpha-s'), 'Alpha session')
    expect(open).not.toHaveBeenCalled()
    // The flat list threads the same request.
    act(() => { b.store.actions.setGroupBy('flat') })
    fireEvent.mouseDown(screen.getByText('Alpha session'), { detail: 1 })
    fireEvent.mouseDown(screen.getByText('Alpha session'), { detail: 2 })
    fireEvent.doubleClick(screen.getByText('Alpha session'))
    expect(requestSessionRename).toHaveBeenCalledTimes(2)
  })

  it('renders row actions inline while Session menus belong to the global overlay', () => {
    const rendered = vi.fn()
    const renderSlot: WorkspaceBrowserProps['renderSlot'] = (name: string, owner: object) => {
      rendered(name, owner)
      return null
    }
    const b = mount({
      useSessions: hook(sessionState([summary('alpha-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s'])])),
      renderSlot,
    })
    expect(rendered).not.toHaveBeenCalledWith('sidebar.workspaces.session.menu.item', expect.anything())
    fireEvent.click(screen.getByText('alpha'))
    const owner = { sessionId: sid('alpha-s'), displayTitle: 'alpha-s', blank: false }
    // The expanded row still renders no inline menu list: session menus live
    // in the context-menu overlay (merge对账 2026-11-28 — upstream's seat won).
    expect(rendered).not.toHaveBeenCalledWith('sidebar.workspaces.session.menu.item', owner)
    expect(rendered).toHaveBeenCalledWith('sidebar.workspaces.session.row.action', owner)
    rendered.mockClear()
    act(() => { b.store.actions.setGroupBy('flat') })
    expect(rendered).not.toHaveBeenCalledWith('sidebar.workspaces.session.menu.item', owner)
    expect(rendered).toHaveBeenCalledWith('sidebar.workspaces.session.row.action', owner)
  })

  it('shows five sessions by default and clears transient show-all when the Workspace collapses', () => {
    const items = Array.from({ length: 7 }, (_, index) => summary(`session-${index + 1}`, 7 - index))
    const b = mount({
      useSessions: hook(sessionState(items)),
      useWorkspaces: hook(workspaceState([workspace('alpha', items.map(item => item.id))])),
    })
    fireEvent.click(screen.getByText('alpha'))
    for (const item of items.slice(0, 5)) expect(screen.getByText(item.displayTitle)).toBeTruthy()
    expect(screen.queryByText('session-6')).toBeNull()
    expect(screen.queryByText('session-7')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '展开其余 2 个会话' }))
    expect(screen.getByText('session-6')).toBeTruthy()
    expect(screen.getByText('session-7')).toBeTruthy()
    expect(screen.getByRole('button', { name: '收起' })).toBeTruthy()

    fireEvent.click(groupHeaderTitle('alpha'))
    expect(b.store.getSnapshot().groupExpansion).toEqual({ alpha: false })
    fireEvent.click(screen.getByText('alpha'))
    expect(b.store.getSnapshot().groupExpansion).toEqual({ alpha: true })
    expect(screen.queryByText('session-6')).toBeNull()
    expect(screen.getByRole('button', { name: '展开其余 2 个会话' })).toBeTruthy()
  })

  describe('viewport-fitted session watermark (session-watermark-fit)', () => {
    let clientHeightDescriptor: PropertyDescriptor | undefined
    beforeEach(() => {
      clientHeightDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')
      vi.stubGlobal('ResizeObserver', class {
        constructor(private readonly callback: () => void) {}
        observe(): void { this.callback() }
        unobserve(): void {}
        disconnect(): void {}
      })
    })
    afterEach(() => {
      vi.unstubAllGlobals()
      if (clientHeightDescriptor !== undefined) {
        Object.defineProperty(Element.prototype, 'clientHeight', clientHeightDescriptor)
      }
    })
    const setListHeight = (height: number): void => {
      Object.defineProperty(Element.prototype, 'clientHeight', { configurable: true, get: () => height })
    }

    it('floors the watermark at the static default for no/small layouts', () => {
      expect(fittedSessionWatermarkFor(0)).toBe(5)
      expect(fittedSessionWatermarkFor(192)).toBe(5)
      // 700px - 2 rows chrome = 636 / 32 = 19.875 → 19 rows of room.
      expect(fittedSessionWatermarkFor(700)).toBe(19)
    })

    it('shows every session that has viewport room instead of folding at five', () => {
      setListHeight(700)
      const items = Array.from({ length: 17 }, (_, index) => summary(`session-${index + 1}`, 17 - index))
      mount({
        useSessions: hook(sessionState(items)),
        useWorkspaces: hook(workspaceState([workspace('alpha', items.map(item => item.id))])),
      })
      fireEvent.click(screen.getByText('alpha'))
      // 700px fits 19 rows: all 17 idle sessions render, no overflow control.
      for (const item of items) expect(screen.getByText(item.displayTitle)).toBeTruthy()
      expect(screen.queryByRole('button', { name: /展开|收起/ })).toBeNull()
    })

    it('keeps folding at the fitted watermark when the viewport genuinely runs out', () => {
      setListHeight(320)
      const items = Array.from({ length: 12 }, (_, index) => summary(`session-${index + 1}`, 12 - index))
      mount({
        useSessions: hook(sessionState(items)),
        useWorkspaces: hook(workspaceState([workspace('alpha', items.map(item => item.id))])),
      })
      fireEvent.click(screen.getByText('alpha'))
      // 320px - 2 rows chrome = 256 / 32 = 8 rows of room.
      for (const item of items.slice(0, 8)) expect(screen.getByText(item.displayTitle)).toBeTruthy()
      expect(screen.queryByText('session-9')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '展开其余 4 个会话' }))
      for (const item of items) expect(screen.getByText(item.displayTitle)).toBeTruthy()
    })
  })

  it('raises the watermark to the last attention row and keeps it after the attention ends', () => {
    const items = Array.from({ length: 12 }, (_, index) => summary(`session-${index + 1}`, 12 - index))
    const b = mount({
      useSessions: hook(sessionState(items)),
      useWorkspaces: hook(workspaceState([workspace('alpha', items.map(item => item.id))])),
    })
    const status = (id: string, value: Partial<SessionStatus>) =>
      hook<SessionStatusSnapshot>(new Map([[sid(id), {
        running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false, ...value,
      }]]))
    const titles = () => screen.getAllByRole('treeitem')
      .map(row => row.querySelector('[class*="title"]')?.textContent)
    const expectVisible = (count: number) => {
      // The title cell, not the row text: every row also carries the group's
      // home label, which repeats the header's Workspace title.
      expect(titles()).toEqual(['alpha', ...items.slice(0, count).map(item => item.displayTitle)])
    }
    fireEvent.click(screen.getByText('alpha'))
    expectVisible(5)
    // 四键: color rows already float into the window, so the raise trigger is
    // the current gray row standing deep in the tail — its display index lifts
    // the watermark without moving anything.
    rerender(b, { useSessions: hook(sessionState(items, { main: sid('session-9') })) })
    expectVisible(9)
    expect(screen.getByRole('button', { name: '展开其余 3 个会话' })).toBeTruthy()
    rerender(b, { useSessions: hook(sessionState(items)) })
    expectVisible(9)

    fireEvent.click(groupHeaderTitle('alpha'))
    fireEvent.click(screen.getByText('alpha'))
    expectVisible(5)
    rerender(b, { useSessionStatus: status('session-7', {
      pendingInteraction: { key: 'question:1', kind: 'plan-review', sessionId: sid('session-7') } as SessionPendingInteraction,
    }) })
    // queue-zone-1113 归类义 (2026-12-03 对齐四键): the awaiting-interaction row
    // stays inside its group and leads it by the color key (同档内黄 > 灰) —
    // the list reads header → the yellow row → the rows the watermark shows.
    expect(titles()).toEqual(['alpha', 'session-7', ...items.slice(0, 4).map(item => item.displayTitle)])
    // 四键 绿 ＞ 灰: the unread completion floats into the five-row window at
    // display index 1, so its attention needs no raise to stay reachable.
    rerender(b, { useSessionStatus: status('session-8', { completionUnread: true }) })
    expect(titles()).toEqual(['alpha', 'session-8', ...items.slice(0, 4).map(item => item.displayTitle)])
    rerender(b, { useSessionStatus: hook<SessionStatusSnapshot>(new Map()) })
    expectVisible(5)
    fireEvent.click(screen.getByRole('button', { name: '展开其余 7 个会话' }))
    expectVisible(10)
    fireEvent.click(screen.getByRole('button', { name: '展开其余 2 个会话' }))
    expectVisible(12)
    fireEvent.click(screen.getByRole('button', { name: '收起' }))
    expectVisible(5)
  })

  it('keeps the raised row count, not the Session, when a new Session pushes it down', () => {
    const items = Array.from({ length: 12 }, (_, index) => summary(`session-${index + 1}`, 20 - index))
    const b = mount({
      useSessions: hook(sessionState(items)),
      useWorkspaces: hook(workspaceState([workspace('alpha', items.map(item => item.id))])),
    })
    fireEvent.click(screen.getByText('alpha'))
    // 四键 keeps color rows at the top, so the raise is driven by the current
    // gray row's display index; clearing the current row ends the attention
    // but the stored watermark stays where it landed.
    rerender(b, { useSessions: hook(sessionState(items, { main: sid('session-9') })) })
    rerender(b, { useSessions: hook(sessionState(items)) })
    expect(screen.getByText('session-9')).toBeTruthy()
    const newest = summary('newest', 30)
    rerender(b, {
      useSessions: hook(sessionState([newest, ...items])),
      useWorkspaces: hook(workspaceState([workspace('alpha', [newest.id, ...items.map(item => item.id)])])),
    })
    expect(screen.getByText('session-8')).toBeTruthy()
    expect(screen.queryByText('session-9')).toBeNull()
    expect(screen.getByRole('button', { name: '展开其余 4 个会话' })).toBeTruthy()
  })

  it('stops automatic raises at 50 rows while Show more continues past them', () => {
    const items = Array.from({ length: 60 }, (_, index) => summary(`session-${index + 1}`, 60 - index))
    const b = mount({
      useSessions: hook(sessionState(items)),
      useWorkspaces: hook(workspaceState([workspace('alpha', items.map(item => item.id))])),
    })
    fireEvent.click(screen.getByText('alpha'))
    // The current row at display index 50 raises the window to exactly the
    // automatic maximum (all-gray four-key falls back to recency, so display
    // index equals arrival order here).
    rerender(b, { useSessions: hook(sessionState(items, { main: sid('session-50') })) })
    expect(screen.getByRole('button', { name: '展开其余 10 个会话' })).toBeTruthy()
    expect(screen.getByText('session-50')).toBeTruthy()
    // A current row past the automatic maximum earns no raise: the cap keeps
    // it folded while the stored watermark stays at 50.
    rerender(b, { useSessions: hook(sessionState(items, { main: sid('session-53') })) })
    expect(screen.queryByText('session-53')).toBeNull()
    expect(screen.queryByText('session-51')).toBeNull()
    expect(screen.getByText('session-50')).toBeTruthy()
    expect(screen.getByText('session-6')).toBeTruthy()
    // Show more continues past the cap: 50 + 5 lands on 55, then the final
    // partial batch folds open completely.
    fireEvent.click(screen.getByRole('button', { name: '展开其余 10 个会话' }))
    expect(screen.getByText('session-55')).toBeTruthy()
    expect(screen.queryByText('session-56')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '展开其余 5 个会话' }))
    expect(screen.getByText('session-60')).toBeTruthy()
  })

  it('covers the current session and a parent with a running child', () => {
    const items = Array.from({ length: 9 }, (_, index) => summary(`session-${index + 1}`, 9 - index))
    const child = summary('child', 0, { origin: 'subagent', running: true })
    const b = mount({
      useSessions: hook(sessionState([...items, child], {
        projectionsBySession: {
          [sid('session-7')]: {
            state: 'ready', error: null,
            values: { subagentCatalog: [{ id: child.id, mode: 'continuable', label: 'child', createdAt: 1 }] },
          },
        },
      })),
      useWorkspaces: hook(workspaceState([workspace('alpha', items.map(item => item.id))])),
    })
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.getByText('session-7')).toBeTruthy()
    expect(screen.queryByText('session-8')).toBeNull()
    expect(screen.queryByText('child')).toBeNull()
    rerender(b, { useSessions: hook(sessionState(items, { main: sid('session-8') })) })
    expect(screen.getByText('session-8')).toBeTruthy()
    expect(screen.queryByText('session-9')).toBeNull()
    expect(screen.getByRole('button', { name: '展开其余 1 个会话' })).toBeTruthy()
  })

  it.each([false, true])('expands 17 ordinary sessions five at a time and resets after the final partial batch (blank: %s)', (withBlank) => {
    const ordinary = Array.from({ length: 17 }, (_, index) => summary(`session-${index + 1}`, 17 - index))
    const blank = summary('blank', 18, { blank: true })
    const items = withBlank ? [blank, ...ordinary] : ordinary
    mount({
      useSessions: hook(sessionState(items, withBlank ? { main: blank.id } : {})),
      useWorkspaces: hook(workspaceState([workspace('alpha', items.map(item => item.id))])),
    })
    if (!withBlank) fireEvent.click(screen.getByText('alpha'))
    const expectVisible = (count: number) => {
      for (const [index, item] of ordinary.entries()) {
        expect(screen.queryByText(item.displayTitle) !== null).toBe(index < count)
      }
      expect(screen.getAllByRole('treeitem')).toHaveLength(count + 1 + Number(withBlank))
      expect(screen.queryByText('新会话') !== null).toBe(withBlank)
    }
    expectVisible(5)
    const labels: string[] = []
    for (const [remaining, visible] of [[12, 10], [7, 15], [2, 17]] as const) {
      const overflow = screen.getByRole('button', { name: `展开其余 ${remaining} 个会话` })
      labels.push(overflow.textContent ?? '')
      expect(screen.queryByRole('button', { name: '收起' })).toBeNull()
      fireEvent.click(overflow)
      expectVisible(visible)
    }
    expect(screen.queryByRole('button', { name: /展开其余/ })).toBeNull()
    const collapse = screen.getByRole('button', { name: '收起' })
    labels.push(collapse.textContent ?? '')
    expect(labels).toMatchInlineSnapshot(`
      [
        "展开其余 12 个会话",
        "展开其余 7 个会话",
        "展开其余 2 个会话",
        "收起",
      ]
    `)
    fireEvent.click(collapse)
    expectVisible(5)
    fireEvent.click(screen.getByRole('button', { name: '展开其余 12 个会话' }))
    expectVisible(10)
    expect(screen.getByRole('button', { name: '展开其余 7 个会话' })).toBeTruthy()
  })

  it('keeps each Workspace batch limit independent when another Workspace expands or collapses', () => {
    const alpha = Array.from({ length: 17 }, (_, index) => summary(`alpha-${index + 1}`, 17 - index))
    const beta = Array.from({ length: 11 }, (_, index) => summary(`beta-${index + 1}`, 11 - index))
    mount({
      useSessions: hook(sessionState([...alpha, ...beta])),
      useWorkspaces: hook(workspaceState([
        workspace('alpha', alpha.map(item => item.id)),
        workspace('beta', beta.map(item => item.id)),
      ])),
    })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByText('beta'))
    fireEvent.click(screen.getByRole('button', { name: '展开其余 12 个会话' }))
    expect(screen.getByText('alpha-10')).toBeTruthy()
    expect(screen.queryByText('alpha-11')).toBeNull()
    expect(screen.queryByText('beta-6')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '展开其余 6 个会话' }))
    expect(screen.getByText('beta-10')).toBeTruthy()
    expect(screen.queryByText('beta-11')).toBeNull()
    fireEvent.click(groupHeaderTitle('alpha'))
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.queryByText('alpha-6')).toBeNull()
    expect(screen.getByRole('button', { name: '展开其余 12 个会话' })).toBeTruthy()
    expect(screen.getByText('beta-10')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '展开其余 1 个会话' }))
    expect(screen.getByText('beta-11')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '收起' }))
    expect(screen.queryByText('beta-6')).toBeNull()
    expect(screen.getByRole('button', { name: '展开其余 6 个会话' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '展开其余 12 个会话' })).toBeTruthy()
  })

  it('keeps the blank New Session outside the five-row folding quota', () => {
    const ordinary = Array.from({ length: 6 }, (_, index) => summary(`session-${index + 1}`, 6 - index))
    const blank = summary('blank', 7, { blank: true })
    const b = mount({
      useSessions: hook(sessionState([blank, ...ordinary], { main: blank.id })),
      useWorkspaces: hook(workspaceState([workspace('alpha', [blank.id, ...ordinary.map(item => item.id)])])),
    })
    expect(screen.getByText('新会话')).toBeTruthy()
    for (const item of ordinary.slice(0, 5)) expect(screen.getByText(item.displayTitle)).toBeTruthy()
    expect(screen.queryByText('session-6')).toBeNull()
    expect(screen.getByRole('button', { name: '展开其余 1 个会话' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '展开其余 1 个会话' }))
    expect(screen.getByText('session-6')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '收起' }))
    expect(screen.queryByText('session-6')).toBeNull()

    rerender(b, {
      useSessions: hook(sessionState([{ ...blank, blank: false }, ...ordinary], { main: blank.id })),
    })
    expect(screen.getByText('blank')).toBeTruthy()
    expect(screen.queryByText('session-5')).toBeNull()
    expect(screen.getByRole('button', { name: '展开其余 2 个会话' })).toBeTruthy()
  })

  it('hides archived rows in both modes once the archive set carries them', () => {
    const b = mount({
      useSessions: hook(sessionState([summary('kept-s', 2), summary('gone-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['kept-s', 'gone-s'])])),
    })
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.getByText('gone-s')).toBeTruthy()

    // The archive-set echo hides the row in grouped and flat modes.
    rerender(b, { useWorkspaces: hook(workspaceState([workspace('alpha', ['kept-s', 'gone-s'])], [sid('gone-s')])) })
    expect(screen.queryByText('gone-s')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '单列表' }))
    expect(screen.getByText('kept-s')).toBeTruthy()
    expect(screen.queryByText('gone-s')).toBeNull()
  })

  it.each(['show', 'only'] as const)('does not open an archived row in the %s filter; it raises the not-openable notice instead', (filter) => {
    const open = vi.fn()
    const notifyArchivedNotOpenable = vi.fn()
    const b = mount({
      useSessions: hook(sessionState([summary('gone', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['gone'])], [sid('gone')])),
      open,
      notifyArchivedNotOpenable,
    })
    act(() => { b.store.actions.setArchivedFilter(filter) })
    fireEvent.click(screen.getByText('alpha'))
    fireEvent.click(screen.getByText('gone'))
    expect(open).not.toHaveBeenCalled()
    expect(notifyArchivedNotOpenable).toHaveBeenCalledOnce()
    expect(screen.getByText('gone').closest('[role="treeitem"]')?.getAttribute('aria-description'))
      .toBe('已归档对话暂时无法查看，请取消归档后查看')
  })

  it('does not open an archived search result or clear its query; it raises the not-openable notice instead', async () => {
    const open = vi.fn()
    const notifyArchivedNotOpenable = vi.fn()
    const b = mount({
      useSessions: hook(sessionState([summary('gone', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['gone'])], [sid('gone')])),
      open,
      notifyArchivedNotOpenable,
    })
    act(() => { b.store.actions.setArchivedFilter('show') })
    fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
    const input = screen.getByPlaceholderText('搜索会话名称')
    fireEvent.change(input, { target: { value: 'gone' } })
    await act(async () => { await Promise.resolve() })
    const row = within(screen.getByRole('tree', { name: '搜索结果' })).getByRole('treeitem')
    fireEvent.click(row)
    expect(open).not.toHaveBeenCalled()
    expect(notifyArchivedNotOpenable).toHaveBeenCalledOnce()
    expect(row.getAttribute('aria-description')).toBe('已归档对话暂时无法查看，请取消归档后查看')
    expect((input as HTMLInputElement).value).toBe('gone')
  })

  it('offers unarchive on archived search results only', async () => {
    const unarchiveSession = vi.fn(async () => {})
    mount({
      useSessions: hook(sessionState([summary('alive', 2), summary('gone', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alive', 'gone'])], [sid('gone')])),
      unarchiveSession,
    })
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '全部对话（显示已归档）' }))
    fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
    fireEvent.change(screen.getByPlaceholderText('搜索会话名称'), { target: { value: 'e' } })
    await act(async () => { await Promise.resolve() })
    const tree = screen.getByRole('tree', { name: '搜索结果' })
    expect(within(tree).getByText('alive')).toBeTruthy()
    expect(within(tree).getByText('gone')).toBeTruthy()
    const unarchive = within(tree).getAllByRole('button', { name: '取消归档' })
    expect(unarchive).toHaveLength(1)
    fireEvent.click(unarchive[0]!)
    expect(unarchiveSession).toHaveBeenCalledWith(sid('gone'), { source: 'native-ui' })
  })

  it('renders a fork child as a top-level row without a session twist', () => {
    const parent = summary('parent-s', 2)
    const child = { ...summary('child-s', 1), parentId: parent.id }
    mount({
      useSessions: hook(sessionState([parent, child])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['parent-s', 'child-s'])])),
    })
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.getByText('child-s')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /展开|收起/ })).toBeNull()
    expect(screen.getByText('child-s').closest('[role="treeitem"]')?.getAttribute('draggable')).toBe('true')
  })

  it('expands the target group before starting a session from its ＋', () => {
    const startSession = vi.fn()
    const b = mount({
      useSessions: hook(sessionState([summary('alpha-s', 1)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['alpha-s'])])),
      startSession,
    })
    startSession.mockImplementation(() => {
      expect(b.store.getSnapshot().groupExpansion).toEqual({ alpha: true })
    })
    expect(screen.queryByText('alpha-s')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '在“alpha”中新建会话' }))
    expect(b.store.getSnapshot().groupExpansion).toEqual({ alpha: true })
    expect(screen.getByText('alpha-s')).toBeTruthy()
    expect(startSession).toHaveBeenCalledWith(wid('alpha'))
  })

  it('auto-expands the Ungrouped bucket for a loose current session; its header has neither menu nor ＋', () => {
    mount({
      useSessions: hook(sessionState([summary('loose', 1)], { main: sid('loose') })),
      useWorkspaces: hook(workspaceState([workspace('alpha', [])])),
    })
    // The loose session's group is UNGROUPED_KEY: expanded by the effect.
    expect(screen.getByText('loose')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '工作区“未分组”的操作' })).toBeNull()
    expect(screen.queryByRole('button', { name: '在“未分组”中新建会话' })).toBeNull()
  })

  it('keeps an already-expanded group when the selection moves within it', () => {
    const first = sessionState([summary('a', 2), summary('b', 1)], { main: sid('a') })
    const b = mount({
      useSessions: hook(first),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['a', 'b'])])),
    })
    expect(screen.getByText('a')).toBeTruthy()
    // Selection hop inside the same group: the effect re-runs and leaves the
    // expansion list unchanged (no duplicate key, group still open).
    rerender(b, { useSessions: hook({ ...first, main: sid('b') }) })
    expect(screen.getByText('b')).toBeTruthy()
    fireEvent.click(groupHeaderTitle('alpha'))
    expect(screen.queryByText('b')).toBeNull()
  })

  it('shows every blank session as the localized New Session, excluded from search', () => {
    const currentBlank = summary('alpha-blank', 9, { blank: true })
    const staleBlank = summary('beta-blank', 8, { blank: true })
    const sessions = sessionState(
      [currentBlank, staleBlank],
      { main: currentBlank.id },
    )
    const b = mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([
        workspace('alpha', ['alpha-blank']), workspace('beta', ['beta-blank']),
      ])),
    })
    // Only the current blank's group is expanded on mount; the stale blank's
    // group stays folded until it becomes current.
    expect(screen.getAllByText('新会话')).toHaveLength(1)
    expect(screen.queryByText('alpha-blank')).toBeNull()
    expect(screen.queryByText('beta-blank')).toBeNull()

    rerender(b, { useSessions: hook(sessionState([currentBlank, staleBlank], { main: staleBlank.id })) })
    // Both groups are expanded now and neither blank row is hidden.
    expect(screen.getAllByText('新会话')).toHaveLength(2)
    b.store.actions.setGroupBy('flat')
    rerender(b, {})
    expect(screen.getAllByText('新会话')).toHaveLength(2)
    // Search excludes blank rows entirely — neither the canonical stored
    // title nor the localized display label participates in matching.
    fireEvent.change(screen.getByPlaceholderText('搜索会话名称'), { target: { value: 'new session' } })
    expect(screen.queryByText('新会话')).toBeNull()
    fireEvent.change(screen.getByPlaceholderText('搜索会话名称'), { target: { value: '新会话' } })
    expect(screen.queryByText('新会话')).toBeNull()
  })

  it.each(['workspace', 'flat', 'ungrouped'] as const)('keeps a new blank first across %s mode switches', (mode) => {
    localStorage.clear()
    const preferences = createWorkspaceViewStore().create()
    preferences.actions.setGroupBy(mode === 'flat' ? 'flat' : 'workspace')
    const account = mode === 'flat' ? FLAT_SESSION_ORDER_KEY : mode === 'ungrouped' ? UNGROUPED_KEY : 'alpha'
    preferences.actions.setGroupExpanded(account, true)
    const groups = (ids: string[]) => hook(workspaceState(mode === 'ungrouped' ? [] : [workspace('alpha', ids)]))
    const b = mount({
      useSessions: hook(sessionState([summary('old', 100), summary('mid', 200)])),
      useWorkspaces: groups(['old', 'mid']),
    })
    const names = () => screen.getAllByRole('treeitem').filter(row => row.getAttribute('aria-expanded') === null)
      .map(row => row.querySelector('[class*="title"]')?.textContent)
    rerender(b, {
      useSessions: hook(sessionState([
        summary('old', 100), summary('mid', 200), summary('blank', 1, { blank: true }),
      ], { main: sid('blank') })),
      useWorkspaces: groups(['old', 'mid', 'blank']),
    })
    expect(names()).toEqual(['新会话', 'mid', 'old'])
    const blank = screen.getByText('新会话').closest('[role="treeitem"]') as HTMLElement
    expect(blank.draggable).toBe(false)
    b.view.unmount()
    const restored = mount({ useSessions: b.props.useSessions, useWorkspaces: b.props.useWorkspaces })
    expect(names()).toEqual(['新会话', 'mid', 'old'])
    rerender(restored, { useSessions: hook(sessionState([
      summary('old', 100), summary('mid', 200), summary('blank', 300),
    ], { main: sid('blank') })) })
    expect(names()).toEqual(['blank', 'mid', 'old'])
    const ordinaryBlank = screen.getByText('blank').closest('[role="treeitem"]') as HTMLElement
    expect(ordinaryBlank.draggable).toBe(true)
    rerender(restored, {
      useSessions: hook(sessionState([
        summary('old', 100), summary('mid', 200), summary('blank', 300), summary('new-blank', 1, { blank: true }),
      ], { main: sid('new-blank') })),
      useWorkspaces: groups(['old', 'mid', 'blank', 'new-blank']),
    })
    expect(names()).toEqual(['新会话', 'blank', 'mid', 'old'])
  })

  it('shows local metadata matches immediately, then clears back to the grouped tree', async () => {
    vi.useFakeTimers()
    try {
      const sessions = sessionState([
        summary('needle-row', 2, { displayTitle: 'Needle row' }),
        summary('other-row', 1, { displayTitle: 'Other row' }),
      ])
      mount({
        useSessions: hook(sessions),
        useWorkspaces: hook(workspaceState([workspace('alpha', ['needle-row', 'other-row'])])),
      })
      fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
      const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话名称')
      fireEvent.change(input, { target: { value: 'needle' } })
      const resultTree = screen.getByRole('tree', { name: '搜索结果' })
      expect(screen.getByText('Needle row')).toBeTruthy()
      expect(screen.queryByText('Other row')).toBeNull()
      const status = screen.getByRole('status')
      expect(status.getAttribute('aria-label')).toBe('正在搜索会话历史…')
      // Local matches already show, so only one skeleton row trails them.
      expect(status.childElementCount).toBe(1)
      expect(resultTree.contains(status)).toBe(false)

      fireEvent.change(input, { target: { value: 'zzz' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(screen.getByText('无匹配会话')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: '清除搜索' }))
      expect(input.value).toBe('')
      expect(screen.getByRole('tree', { name: '会话' })).toBeTruthy()
      // Clicking the field row focuses the input (wide mode).
      fireEvent.click(input.parentElement as HTMLElement)
      expect(document.activeElement).toBe(input)
    } finally {
      vi.useRealTimers()
    }
  })

  it('collapses an empty search on outside click but keeps a non-empty query expanded', () => {
    mount()
    const search = screen.getByRole('button', { name: '搜索会话' })
    fireEvent.click(search)
    expect(search.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(document.body)
    expect(search.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(search)
    const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话名称')
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.click(document.body)
    expect(search.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(search)
    fireEvent.change(input, { target: { value: 'kept' } })
    fireEvent.click(document.body)
    expect(search.getAttribute('aria-expanded')).toBe('true')
    expect(input.value).toBe('kept')
  })

  it('opens a Host content hit, exits search, and reveals its hidden grouped row', async () => {
    createWorkspaceViewStore().create().actions.setGroupBy('workspace-tree')
    createWorkspaceViewStore().create().actions.setGroupExpanded('root', false)
    vi.useFakeTimers()
    try {
      const open = vi.fn()
      const searchSessions = vi.fn(async () => ({
        items: [{ sessionId: sid('body-hit'), snippet: '…the waterfall token appears here…' }],
        hasMore: true,
      }))
      const b = mount({
        useSessions: hook(sessionState([
          summary('newest-1', 6),
          summary('newest-2', 5),
          summary('newest-3', 4),
          summary('newest-4', 3),
          summary('newest-5', 2),
          summary('body-hit', 1, { displayTitle: 'Research notes' }),
        ])),
        useWorkspaces: hook(workspaceState([
          { ...workspace('root', []), path: '/projects' },
          workspace('research', [
            'newest-1', 'newest-2', 'newest-3', 'newest-4', 'newest-5', 'body-hit',
          ], 'Research Workspace'),
        ])),
        open,
        searchSessions,
      })
      const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话名称')
      fireEvent.change(input, { target: { value: 'waterfall token' } })
      expect(screen.getByRole('status', { name: '正在搜索会话历史…' })).toBeTruthy()
      expect(screen.queryByText('Research notes')).toBeNull()

      await act(async () => { await vi.advanceTimersByTimeAsync(250) })

      expect(searchSessions).toHaveBeenCalledWith('waterfall token', expect.any(AbortSignal))
      expect(screen.getByText('Research notes')).toBeTruthy()
      expect(screen.getByText('Research Workspace')).toBeTruthy()
      expect(screen.getByText('…the waterfall token appears here…')).toBeTruthy()
      expect(screen.getByText('仅显示前 20 条结果，请缩小搜索范围。')).toBeTruthy()
      fireEvent.click(screen.getByRole('treeitem'))
      expect(open).toHaveBeenCalledWith(sid('body-hit'))
      expect(input.value).toBe('')
      expect(screen.queryByRole('tree', { name: '搜索结果' })).toBeNull()
      expect(screen.getByRole('tree', { name: '会话' })).toBeTruthy()
      expect(b.store.getSnapshot().groupExpansion).toEqual({ root: true, research: true })
      const targetRow = screen.getByText('Research notes').closest('[role="treeitem"]')
      expect(targetRow).toBeTruthy()
      expect(screen.getByRole('button', { name: '收起' })).toBeTruthy()
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
      expect(scrollIntoView.mock.instances.at(-1)).toBe(targetRow)
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for authoritative Workspace membership before revealing a grouped search result', async () => {
    const sessions = sessionState([
      summary('newest-1', 6),
      summary('newest-2', 5),
      summary('newest-3', 4),
      summary('newest-4', 3),
      summary('newest-5', 2),
      summary('target', 1, { displayTitle: 'Needle session' }),
    ])
    const pending = { ...workspaceState([]), phase: 'pending' as const, state: 'loading' as const }
    const b = mount({ useSessions: hook(sessions), useWorkspaces: hook(pending) })
    const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话名称')
    fireEvent.change(input, { target: { value: 'needle' } })
    fireEvent.click(screen.getByRole('treeitem'))

    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(b.store.getSnapshot().groupExpansion).toEqual({})

    rerender(b, {
      useWorkspaces: hook(workspaceState([workspace('research', [
        'newest-1', 'newest-2', 'newest-3', 'newest-4', 'newest-5', 'target',
      ])])),
    })
    await waitFor(() => {
      expect(b.store.getSnapshot().groupExpansion).toEqual({ research: true })
      expect(screen.getByText('Needle session')).toBeTruthy()
    })
    const targetRow = screen.getByText('Needle session').closest('[role="treeitem"]')
    expect(scrollIntoView.mock.instances.at(-1)).toBe(targetRow)
    expect(screen.getByRole('button', { name: '收起' })).toBeTruthy()
  })

  it('waits for the reconnect baseline before resolving reveal membership', async () => {
    const sessions = sessionState([
      summary('newest-1', 6),
      summary('newest-2', 5),
      summary('newest-3', 4),
      summary('newest-4', 3),
      summary('newest-5', 2),
      summary('target', 1, { displayTitle: 'Needle session' }),
    ])
    const reconnecting = {
      ...workspaceState([workspace('stale', [...sessions.ids])]),
      state: 'loading' as const,
    }
    const b = mount({ useSessions: hook(sessions), useWorkspaces: hook(reconnecting) })
    const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话名称')
    fireEvent.change(input, { target: { value: 'needle' } })
    fireEvent.click(screen.getByRole('treeitem'))

    expect(b.store.getSnapshot().groupExpansion).toEqual({})
    expect(scrollIntoView).not.toHaveBeenCalled()

    rerender(b, {
      useWorkspaces: hook(workspaceState([workspace('current', [...sessions.ids])])),
    })
    await waitFor(() => {
      expect(b.store.getSnapshot().groupExpansion).toEqual({ current: true })
      expect(screen.getByText('Needle session')).toBeTruthy()
    })
    const targetRow = screen.getByText('Needle session').closest('[role="treeitem"]')
    expect(scrollIntoView.mock.instances.at(-1)).toBe(targetRow)
    expect(b.store.getSnapshot().groupExpansion).not.toHaveProperty('stale')
  })

  it('raises the watermark to a search result beyond the initial five rows', () => {
    const items = Array.from({ length: 17 }, (_, index) => summary(`session-${index + 1}`, 17 - index))
    const b = mount({
      useSessions: hook(sessionState(items)),
      useWorkspaces: hook(workspaceState([workspace('alpha', items.map(item => item.id))])),
    })
    const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话名称')
    fireEvent.change(input, { target: { value: 'session-11' } })
    fireEvent.click(screen.getByRole('treeitem'))

    expect(b.props.open).toHaveBeenCalledWith(sid('session-11'))
    expect(input.value).toBe('')
    expect(screen.getByText('session-11')).toBeTruthy()
    expect(screen.queryByText('session-12')).toBeNull()
    expect(scrollIntoView.mock.instances.at(-1)).toBe(screen.getByText('session-11').closest('[role="treeitem"]'))
    fireEvent.click(screen.getByRole('button', { name: '展开其余 6 个会话' }))
    expect(screen.getByText('session-16')).toBeTruthy()
    fireEvent.click(groupHeaderTitle('alpha'))
    fireEvent.click(screen.getByText('alpha'))
    expect(screen.queryByText('session-6')).toBeNull()
    expect(screen.getByRole('button', { name: '展开其余 12 个会话' })).toBeTruthy()
  })

  it('reveals a search result beyond the automatic 50-row limit', () => {
    const items = Array.from({ length: 60 }, (_, index) => summary(`session-${index + 1}`, 60 - index))
    mount({
      useSessions: hook(sessionState(items)),
      useWorkspaces: hook(workspaceState([workspace('alpha', items.map(item => item.id))])),
    })
    fireEvent.change(screen.getByPlaceholderText('搜索会话名称'), { target: { value: 'session-58' } })
    fireEvent.click(screen.getByRole('treeitem'))
    expect(screen.getByText('session-58')).toBeTruthy()
    expect(screen.queryByText('session-59')).toBeNull()
    expect(screen.getByRole('button', { name: '展开其余 2 个会话' })).toBeTruthy()
  })

  it('keeps the bounded group projection when the revealed result is already within it', () => {
    const sessions = sessionState([
      summary('target', 6, { displayTitle: 'Needle session' }),
      summary('second', 5),
      summary('third', 4),
      summary('fourth', 3),
      summary('fifth', 2),
      summary('hidden', 1),
    ])
    mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([workspace('research', [...sessions.ids])])),
    })
    const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话名称')
    fireEvent.change(input, { target: { value: 'needle' } })
    fireEvent.click(screen.getByRole('treeitem'))

    expect(screen.getByText('Needle session')).toBeTruthy()
    expect(screen.queryByText('hidden')).toBeNull()
    expect(screen.getByRole('button', { name: '展开其余 1 个会话' })).toBeTruthy()
    expect(scrollIntoView).toHaveBeenCalledOnce()
  })

  it('cancels a pending row reveal when a new search begins', () => {
    const sessions = sessionState([summary('target', 1, { displayTitle: 'Needle session' })])
    const pending = { ...workspaceState([]), phase: 'pending' as const, state: 'loading' as const }
    const b = mount({ useSessions: hook(sessions), useWorkspaces: hook(pending) })
    const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话名称')
    fireEvent.change(input, { target: { value: 'needle' } })
    fireEvent.click(screen.getByRole('treeitem'))

    fireEvent.change(input, { target: { value: 'another query' } })
    fireEvent.change(input, { target: { value: '' } })
    rerender(b, { useWorkspaces: hook(workspaceState([workspace('research', ['target'])])) })

    expect(b.store.getSnapshot().groupExpansion).toEqual({})
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('returns search navigation to the flat list and scrolls to the selected row', () => {
    const open = vi.fn()
    const b = mount({
      useSessions: hook(sessionState([
        summary('target', 2, { displayTitle: 'Needle session' }),
        summary('other', 1),
      ])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['target', 'other'])])),
      open,
    })
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '单列表' }))
    const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话名称')
    fireEvent.change(input, { target: { value: 'needle' } })
    fireEvent.click(screen.getByRole('treeitem'))

    expect(open).toHaveBeenCalledWith(sid('target'))
    expect(input.value).toBe('')
    expect(screen.queryByRole('tree', { name: '搜索结果' })).toBeNull()
    const targetRow = screen.getByText('Needle session').closest('[role="treeitem"]')
    expect(targetRow).toBeTruthy()
    // Flat rows keep their Workspace home labels; the grouped header is what's gone.
    expect(document.querySelector('[class*="projectRow"]')).toBeNull()
    expect(scrollIntoView.mock.instances.at(-1)).toBe(targetRow)
    expect(b.store.getSnapshot().groupExpansion).toEqual({})
  })

  it('bounds programmatic search input to a schema-valid request without splitting an astral character', async () => {
    vi.useFakeTimers()
    try {
      const searchSessions = vi.fn(async () => ({ items: [], hasMore: false }))
      mount({ searchSessions })
      const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话名称')
      expect(input.maxLength).toBe(500)
      fireEvent.change(input, { target: { value: 'y'.repeat(501) } })
      expect(input.value).toBe('y'.repeat(500))
      const expected = `prefix${'x'.repeat(493)}`
      fireEvent.change(input, {
        target: { value: `prefix\0${'x'.repeat(493)}😀tail` },
      })

      expect(input.value).toBe(expected)
      expect(input.value.length).toBe(499)
      expect(input.value).not.toContain('\0')
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(searchSessions).toHaveBeenCalledOnce()
      expect(searchSessions).toHaveBeenCalledWith(expected, expect.any(AbortSignal))
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps local matches without a warning when Host search fails', async () => {
    vi.useFakeTimers()
    try {
      const searchSessions = vi.fn(async () => { throw new Error('index unavailable') })
      mount({
        useSessions: hook(sessionState([
          summary('local-hit', 1, { displayTitle: 'Needle title' }),
        ])),
        useWorkspaces: hook(workspaceState([workspace('alpha', ['local-hit'])])),
        searchSessions,
      })
      fireEvent.change(screen.getByPlaceholderText('搜索会话名称'), {
        target: { value: 'needle' },
      })
      expect(screen.getByText('Needle title')).toBeTruthy()
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(screen.getByText('Needle title')).toBeTruthy()
      expect(screen.queryByText('内容搜索暂不可用，仅显示名称匹配。')).toBeNull()
      expect(screen.queryByText('无匹配会话')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts a superseded request and ignores its stale result', async () => {
    vi.useFakeTimers()
    try {
      let resolveFirst!: (value: {
        items: { sessionId: SessionId; snippet: string }[]
        hasMore: boolean
      }) => void
      const first = new Promise<{
        items: { sessionId: SessionId; snippet: string }[]
        hasMore: boolean
      }>((resolve) => { resolveFirst = resolve })
      const searchSessions = vi.fn((query: string, _signal: AbortSignal) => query === 'first'
        ? first
        : Promise.resolve({
          items: [{ sessionId: sid('second-hit'), snippet: 'second excerpt' }],
          hasMore: false,
        }))
      mount({
        useSessions: hook(sessionState([
          summary('first-hit', 2, { displayTitle: 'Old result' }),
          summary('second-hit', 1, { displayTitle: 'Fresh result' }),
        ])),
        searchSessions,
      })
      const input = screen.getByPlaceholderText('搜索会话名称')
      fireEvent.change(input, { target: { value: 'first' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      const firstSignal = searchSessions.mock.calls[0]?.[1] as AbortSignal
      expect(firstSignal.aborted).toBe(false)

      fireEvent.change(input, { target: { value: 'second' } })
      expect(firstSignal.aborted).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(screen.getByText('Fresh result')).toBeTruthy()

      await act(async () => {
        resolveFirst({
          items: [{ sessionId: sid('first-hit'), snippet: 'stale excerpt' }],
          hasMore: false,
        })
        await Promise.resolve()
      })
      expect(screen.queryByText('Old result')).toBeNull()
      expect(screen.getByText('Fresh result')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a rejected request after it has been superseded', async () => {
    vi.useFakeTimers()
    try {
      let rejectFirst!: (reason: Error) => void
      const first = new Promise<never>((_resolve, reject) => { rejectFirst = reject })
      const searchSessions = vi.fn((query: string) => query === 'first'
        ? first
        : Promise.resolve({ items: [], hasMore: false }))
      mount({ searchSessions })
      const input = screen.getByPlaceholderText('搜索会话名称')
      fireEvent.change(input, { target: { value: 'first' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })

      fireEvent.change(input, { target: { value: 'second' } })
      await act(async () => {
        rejectFirst(new Error('stale failure'))
        await Promise.resolve()
      })
      expect(screen.queryByText('内容搜索暂不可用，仅显示名称匹配。')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the no-sessions empty state in both modes and resolves an empty search', async () => {
    vi.useFakeTimers()
    try {
      const b = mount()
      expect(screen.getByText('暂无会话')).toBeTruthy()
      b.store.actions.setGroupBy('flat')
      rerender(b, {})
      expect(screen.getByText('暂无会话')).toBeTruthy()
      fireEvent.change(screen.getByPlaceholderText('搜索会话名称'), { target: { value: 'x' } })
      // No matches yet, so the empty list shows two skeleton rows.
      expect(screen.getByRole('status', { name: '正在搜索会话历史…' }).childElementCount).toBe(2)
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(screen.getByText('无匹配会话')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  // FORK dsh-local (f5-list-states, marker: data-list-state): the list's three
  // states — loading skeleton, true vacuum, and pull failure + retry.
  it('holds group headers and the empty placeholder back until the list lands, showing skeletons', () => {
    const b = mount({
      useSessions: hook(sessionState([], { phase: 'pending' })),
      useWorkspaces: hook(workspaceState([workspace('alpha', [sid('row')])])),
    })
    expect(document.querySelector('[data-list-state="loading"]')).toBeTruthy()
    expect(screen.getByRole('status', { name: '正在加载会话…' })).toBeTruthy()
    expect(screen.queryByText('暂无会话')).toBeNull()
    expect(screen.queryByText('alpha')).toBeNull()

    rerender(b, { useSessions: hook(sessionState([summary('row', 1)])) })
    act(() => { b.store.actions.setGroupExpanded('alpha', true) })
    expect(document.querySelector('[data-list-state="loading"]')).toBeNull()
    expect(screen.queryByText('暂无会话')).toBeNull()
    expect(screen.getByText('row')).toBeTruthy()
  })

  it('shows the skeleton while the Workspace baseline has not landed even with list rows', () => {
    mount({
      useSessions: hook(sessionState([summary('row', 1)])),
      useWorkspaces: hook({
        ...workspaceState([workspace('alpha', [sid('row')])]),
        phase: 'pending',
        state: 'loading',
      }),
    })
    expect(document.querySelector('[data-list-state="loading"]')).toBeTruthy()
    expect(screen.queryByText('row')).toBeNull()
    expect(screen.queryByText('暂无会话')).toBeNull()
  })

  it('replaces the empty list with the pull failure and retries through the injected refresh', () => {
    const b = mount({
      useSessions: hook(sessionState([], {
        phase: 'pending',
        state: 'error',
        error: new RemoteError('gateway/internal', 'list unavailable', {}),
      })),
      useWorkspaces: hook(workspaceState([])),
    })
    expect(screen.getByText('会话列表加载失败')).toBeTruthy()
    expect(screen.queryByText('暂无会话')).toBeNull()
    expect(document.querySelector('[data-list-state="loading"]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(b.props.refreshSessions).toHaveBeenCalledOnce()

    rerender(b, { useSessions: hook(sessionState([], { phase: 'pending', state: 'loading' })) })
    expect(screen.queryByText('会话列表加载失败')).toBeNull()
    expect(document.querySelector('[data-list-state="loading"]')).toBeTruthy()
  })

  it('keeps established rows visible when a later refresh fails', () => {
    mount({
      useSessions: hook(sessionState([summary('row', 1)], {
        state: 'error',
        error: new RemoteError('gateway/internal', 'list unavailable', {}),
      })),
      useWorkspaces: hook(workspaceState([workspace('alpha', [sid('row')])])),
    })
    expect(document.querySelector('[data-list-state="error"]')).toBeNull()
    expect(screen.getByText('alpha')).toBeTruthy()
  })

  it.each(['clear', 'escape', 'outside'] as const)('animates %s search dismissal without carrying spacing motion through the rail', (dismissal) => {
    vi.useFakeTimers()
    try {
      const b = mount()
      const add = screen.getByRole('button', { name: '添加工作区' })
      const header = add.closest('[class*="sectionHeader"]')!
      // jsdom observes the motion opt-in; the browser suite measures the resulting transitions.
      const motionEnabled = () => header.className.includes('searchSpacingMotion')
      expect(motionEnabled()).toBe(false)
      fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
      expect(motionEnabled()).toBe(true)
      rerender(b, { wide: false })
      expect(motionEnabled()).toBe(false)
      rerender(b, { wide: true })
      expect(motionEnabled()).toBe(false)
      const input = screen.getByPlaceholderText<HTMLInputElement>('搜索会话名称')
      if (dismissal === 'clear') {
        fireEvent.change(input, { target: { value: 'query' } })
        fireEvent.click(screen.getByRole('button', { name: '清除搜索' }))
      } else if (dismissal === 'escape') {
        fireEvent.change(input, { target: { value: 'query' } })
        fireEvent.keyDown(input, { key: 'Escape' })
      } else fireEvent.click(document.body)
      expect(motionEnabled()).toBe(true)
      expect(input.value).toBe('')
      expect(screen.getByRole('button', { name: '搜索会话' }).getAttribute('aria-expanded')).toBe('false')
      expect(screen.getByRole('button', { name: '添加工作区' })).toBe(add)
      expect(add.closest('[class*="sectionHeader"]')).toBe(header)
      rerender(b, { wide: false })
      fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
      rerender(b, { wide: true })
      expect(motionEnabled()).toBe(false)
      act(() => { vi.advanceTimersByTime(300) })
      expect(document.activeElement).toBe(screen.getByPlaceholderText('搜索会话名称'))
      expect(screen.getByRole('button', { name: '添加工作区' })).toBe(add)
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves the add button and its open directory flow across rail layout changes', () => {
    const b = mount({ wide: false })
    const add = screen.getByRole('button', { name: '添加工作区' })
    fireEvent.click(add)
    const flow = screen.getByTestId('directory-flow')
    for (const wide of [true, false, true]) {
      rerender(b, { wide })
      expect(screen.getByRole('button', { name: '添加工作区' })).toBe(add)
      expect(screen.getByTestId('directory-flow')).toBe(flow)
    }
  })

  it.each([false, true])('commits rail search intent before synchronously expanding the shell (prior search: %s)', (usedSearch) => {
    const layout = createSnapshotStore({ wide: usedSearch })
    const useLayout = bindSnapshotSelector(layout)
    const b = mount({ wide: false, expandSidebar: () => { layout.set({ wide: true }) } })
    const committedSearchStates: boolean[] = []
    function Shell() {
      return <WorkspaceBrowser {...b.props} wide={useLayout(state => state.wide)} />
    }
    b.view.rerender(<Profiler id="rail-search" onRender={() => {
      // The shell's external-store update can commit before state queued by a passive effect.
      if (screen.queryByPlaceholderText('搜索会话名称') === null) return
      committedSearchStates.push(screen.getByRole('button', { name: '搜索会话' }).getAttribute('aria-expanded') === 'true')
    }}><Shell /></Profiler>)
    if (usedSearch) {
      fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
      fireEvent.keyDown(screen.getByPlaceholderText('搜索会话名称'), { key: 'Escape' })
      act(() => { layout.set({ wide: false }) })
    }
    committedSearchStates.length = 0
    fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
    expect(committedSearchStates.length).toBeGreaterThan(0)
    expect(committedSearchStates.every(Boolean)).toBe(true)
    expect(screen.getByRole('button', { name: '搜索会话' }).getAttribute('aria-expanded')).toBe('true')
  })

  it('treats a new shortcut source with no request as idle', () => {
    const b = mount()
    fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
    fireEvent.keyDown(screen.getByPlaceholderText('搜索会话名称'), { key: 'Escape' })
    const controls = createWorkspaceShortcutControls()
    rerender(b, { useWorkspaceShortcuts: bindSnapshotSelector(controls.state), requestSearch: controls.search })
    expect(screen.getByRole('button', { name: '搜索会话' }).getAttribute('aria-expanded')).toBe('false')
    act(() => { controls.search() })
    expect(screen.getByRole('button', { name: '搜索会话' }).getAttribute('aria-expanded')).toBe('true')
  })

  it('lands keyboard focus on the selected session row when the focus shortcut fires', () => {
    localStorage.clear()
    const preferences = createWorkspaceViewStore().create()
    preferences.actions.setGroupExpanded('alpha', true)
    localStorage.setItem('dsh.workspace.view.v5', JSON.stringify(preferences.getSnapshot()))
    const b = mount({
      useSessions: hook(sessionState([summary('a', 30), summary('b', 20)], { main: sid('b') })),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['a', 'b'])])),
    })
    const selected = document.querySelector('[data-row-key="session:b"]') as HTMLElement
    expect(selected).not.toBeNull()
    expect(document.activeElement).not.toBe(selected)
    act(() => { b.controls.focusList() })
    expect(document.activeElement).toBe(selected)
    b.view.unmount()
    // Without a selected row the list still takes the keyboard: first row wins.
    const idle = mount({
      useSessions: hook(sessionState([summary('a', 30), summary('b', 20)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['a', 'b'])])),
    })
    act(() => { idle.controls.focusList() })
    expect(document.activeElement).toBe(document.querySelector('[data-row-key="session:a"]'))
    idle.view.unmount()
  })

  it('expands a collapsed sidebar before the focus request lands on its session row', () => {
    localStorage.clear()
    const preferences = createWorkspaceViewStore().create()
    preferences.actions.setGroupExpanded('alpha', true)
    localStorage.setItem('dsh.workspace.view.v5', JSON.stringify(preferences.getSnapshot()))
    const b = mount({
      wide: false,
      expandSidebar: vi.fn(),
      useSessions: hook(sessionState([summary('a', 30)], { main: sid('a') })),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['a'])])),
    })
    act(() => { b.controls.focusList() })
    expect(b.props.expandSidebar).toHaveBeenCalledTimes(1)
    expect(document.activeElement).not.toBe(document.querySelector('[data-row-key="session:a"]'))
    rerender(b, { wide: true })
    expect(document.activeElement).toBe(document.querySelector('[data-row-key="session:a"]'))
    b.view.unmount()
  })

  it('expands an inert drawer with retained wide content before focusing search', () => {
    vi.useFakeTimers()
    try {
      const expandSidebar = vi.fn(() => { b.view.container.removeAttribute('inert') })
      const b = mount({ wide: true, expandSidebar })
      b.view.container.setAttribute('inert', '')
      act(() => { b.controls.search() })
      expect(expandSidebar).toHaveBeenCalledOnce()
      act(() => { vi.advanceTimersByTime(300) })
      expect(document.activeElement).toBe(screen.getByPlaceholderText('搜索会话名称'))
    } finally {
      vi.useRealTimers()
    }
  })

  it('rail state renders icon controls that request expansion', () => {
    vi.useFakeTimers()
    try {
      const expandSidebar = vi.fn()
      const b = mount({ wide: false, expandSidebar })
      // No wide chrome in rail state.
      expect(screen.queryByText('工作区')).toBeNull()
      expect(screen.queryByPlaceholderText('搜索会话名称')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
      expect(expandSidebar).toHaveBeenCalledTimes(1)
      // The wide flip mounts the input and focuses it after the slide.
      rerender(b, { wide: true })
      const input = screen.getByPlaceholderText('搜索会话名称')
      expect(document.activeElement).not.toBe(input)
      act(() => { vi.advanceTimersByTime(300) })
      expect(document.activeElement).toBe(input)
      // Wide search button is decorative (tabIndex -1, no expand call).
      fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
      expect(expandSidebar).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the rail-opened search expanded when the initiating click reaches document', () => {
    vi.useFakeTimers()
    try {
      const b = mount({ wide: false })
      fireEvent.click(screen.getByRole('button', { name: '搜索会话' }))
      rerender(b, { wide: true })
      // In the browser the rail click keeps bubbling to document after the
      // wide flip mounted the outside-click listener, with the unmounted rail
      // button as its target — outside searchRoot. It must not dismiss the
      // search it just opened.
      fireEvent.click(document.body)
      expect(screen.getByRole('button', { name: '搜索会话' }).getAttribute('aria-expanded')).toBe('true')
      act(() => { vi.advanceTimersByTime(300) })
      expect(document.activeElement).toBe(screen.getByPlaceholderText('搜索会话名称'))
      // The gesture has settled: outside clicks dismiss the search again.
      fireEvent.click(document.body)
      expect(screen.getByRole('button', { name: '搜索会话' }).getAttribute('aria-expanded')).toBe('false')
    } finally {
      vi.useRealTimers()
    }
  })

  it('rail add-workspace raises the directory flow in place, with no menu and no expansion', () => {
    const expandSidebar = vi.fn()
    mount({ wide: false, expandSidebar, useWorkspaces: hook(workspaceState([workspace('alpha', [])])) })
    fireEvent.click(screen.getByRole('button', { name: '添加工作区' }))
    expect(expandSidebar).not.toHaveBeenCalled()
    // Adding is the header's only action, so the gesture IS that action: no
    // one-row popover, and existing workspaces stay in the tree below.
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'alpha' })).toBeNull()
    expect(screen.getByTestId('directory-flow')).toBeTruthy()
  })

  it('hides the add button when no directory-flow occupant is composed', () => {
    mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', [])])),
      useDirectoryFlow: bindSnapshotSelector({ getSnapshot: () => false, subscribe: () => () => {} }),
    })
    // Nothing to add with, so the header offers no dead button.
    expect(screen.queryByRole('button', { name: '添加工作区' })).toBeNull()
    expect(screen.getByText('alpha')).toBeTruthy()
  })

  it('uses the full expanded Workspace section when resolving a Workspace drop half', () => {
    const insertWorkspaceBefore = vi.fn(async () => {})
    const sessions = sessionState(Array.from({ length: 5 }, (_, index) => summary(`beta-${index}`, index)))
    mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([
        workspace('alpha', []),
        workspace('beta', sessions.ids),
        workspace('tail', []),
      ])),
      insertWorkspaceBefore,
    })
    fireEvent.click(screen.getByText('beta'))
    const source = screen.getByText('tail').closest('[role="treeitem"]') as HTMLElement
    let targetSection = groupHeaderTitle('beta').closest('[role="treeitem"]')?.parentElement as HTMLElement
    while (targetSection.parentElement?.getAttribute('role') !== 'tree') {
      targetSection = targetSection.parentElement as HTMLElement
    }
    targetSection.getBoundingClientRect = () => ({
      top: 100, bottom: 300, left: 0, right: 200, width: 200, height: 200, x: 0, y: 100, toJSON: () => ({}),
    })
    fireEvent.dragStart(source, { dataTransfer: dragData() })
    // y=190 is below the header row but still in the top half of the whole
    // expanded section, so the target is before beta rather than after it.
    fireDrag(targetSection, 'drop', 190)
    expect(insertWorkspaceBefore).toHaveBeenCalledWith(wid('tail'), wid('beta'))
  })

  it('draws the first Workspace insertion boundary on the scroll container', () => {
    mount({
      useWorkspaces: hook(workspaceState([
        workspace('alpha', []),
        workspace('beta', []),
      ])),
    })
    const source = screen.getByText('beta').closest('[role="treeitem"]') as HTMLElement
    let firstSection = screen.getByText('alpha').closest('[role="treeitem"]')?.parentElement as HTMLElement
    while (firstSection.parentElement?.getAttribute('role') !== 'tree') {
      firstSection = firstSection.parentElement as HTMLElement
    }
    firstSection.getBoundingClientRect = () => ({
      top: 100, bottom: 134, left: 0, right: 200, width: 200, height: 34, x: 0, y: 100, toJSON: () => ({}),
    })
    fireEvent.dragStart(source, { dataTransfer: dragData() })
    fireDrag(firstSection, 'dragOver', 105)
    expect(firstSection.parentElement?.className).toContain('listTopDropActive')
    const marker = firstSection.parentElement?.previousElementSibling
    expect(marker?.className).toContain('listTopDropIndicator')
  })

  it('accepts a document-level drop and commits the last Workspace marker on drag end', () => {
    const insertWorkspaceBefore = vi.fn(async () => {})
    mount({
      useWorkspaces: hook(workspaceState([
        workspace('alpha', []),
        workspace('beta', []),
        workspace('tail', []),
      ])),
      insertWorkspaceBefore,
    })
    const source = screen.getByText('tail').closest('[role="treeitem"]') as HTMLElement
    let target = screen.getByText('beta').closest('[role="treeitem"]')?.parentElement as HTMLElement
    while (target.parentElement?.getAttribute('role') !== 'tree') {
      target = target.parentElement as HTMLElement
    }
    target.getBoundingClientRect = () => ({
      top: 100, bottom: 134, left: 0, right: 200, width: 200, height: 34, x: 0, y: 100, toJSON: () => ({}),
    })
    fireEvent.dragStart(source, { dataTransfer: dragData() })
    fireDrag(target, 'dragOver', 105)
    const outsideDrop = createEvent.drop(document.body)
    Object.defineProperty(outsideDrop, 'dataTransfer', { value: dragData() })
    fireEvent(document.body, outsideDrop)
    expect(outsideDrop.defaultPrevented).toBe(true)
    dragEnd(source)
    expect(insertWorkspaceBefore).toHaveBeenCalledWith(wid('tail'), wid('beta'))
  })

  it('labels an unrenamed default Workspace in the reader’s language and every other title verbatim', () => {
    const renameWorkspace = vi.fn(async () => {})
    const browser = mount({
      useWorkspaces: hook(workspaceState([
        workspace('alpha', [], 'default-workspace'),
        workspace('beta', [], 'default-workspace backup'),
      ])),
      renameWorkspace,
    })
    expect(screen.getByRole('button', { name: '工作区“默认工作区”的操作' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '工作区“default-workspace backup”的操作' })).toBeTruthy()
    // The dialog edits the text on screen, and the stored title — not that
    // text — decides whether confirming saves. So confirming the untouched
    // prefill pins the localized name and the row stops following the language.
    browser.openDialog(wid('alpha'), '默认工作区', 'rename')
    expect(screen.getByLabelText<HTMLInputElement>('工作区名称').value).toBe('默认工作区')
    expect(screen.queryByRole('alert')).toBeNull()
    const confirm = screen.getByRole<HTMLButtonElement>('button', { name: '重命名' })
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)
    expect(renameWorkspace).toHaveBeenCalledWith(wid('alpha'), '默认工作区')
  })

  it('renames a workspace through the row menu dialog', async () => {
    let resolveRename!: () => void
    const renameWorkspace = vi.fn(() => new Promise<void>((resolve) => { resolveRename = resolve }))
    const browser = mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', [], 'Alpha'), workspace('beta', [], 'Beta')])),
      renameWorkspace,
    })
    browser.openDialog(wid('alpha'), 'Alpha', 'rename')
    const input = screen.getByLabelText<HTMLInputElement>('工作区名称')
    expect(input.value).toBe('Alpha')
    // Unchanged and blank names stay blocked.
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '重命名' }).disabled).toBe(true)
    fireEvent.change(input, { target: { value: '   ' } })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '重命名' }).disabled).toBe(true)
    // A duplicate of another workspace's title shows the inline conflict.
    fireEvent.change(input, { target: { value: ' Beta ' } })
    expect(screen.getByRole('alert').textContent).toBe('已存在名为“Beta”的工作区。')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '重命名' }).disabled).toBe(true)
    fireEvent.change(input, { target: { value: 'Gamma' } })
    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    expect(renameWorkspace).toHaveBeenCalledWith(wid('alpha'), 'Gamma')
    // While renaming: input disabled, close blocked, Enter ignored.
    expect(input.disabled).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()
    await act(async () => { resolveRename() })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('rename via Enter, failure surfaces the error, Cancel closes', async () => {
    const renameWorkspace = vi.fn(async () => { throw new Error('rename conflict') })
    const browser = mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', [], 'Alpha')])),
      renameWorkspace,
    })
    browser.openDialog(wid('alpha'), 'Alpha', 'rename')
    const input = screen.getByLabelText<HTMLInputElement>('工作区名称')
    // Enter with a blocked draft (unchanged) does nothing.
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(renameWorkspace).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'Renamed' } })
    fireEvent.keyDown(input, { key: 'a' })
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(renameWorkspace).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(renameWorkspace).toHaveBeenCalledWith(wid('alpha'), 'Renamed')
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('rename conflict') })
    // The dialog stays for retry; typing clears the error; Cancel closes.
    fireEvent.change(input, { target: { value: 'Renamed2' } })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('reports non-Error rename failures as text', async () => {
    const renameWorkspace = vi.fn(async () => { throw 'denied' })
    const browser = mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', [], 'Alpha')])),
      renameWorkspace,
    })
    browser.openDialog(wid('alpha'), 'Alpha', 'rename')
    fireEvent.change(screen.getByLabelText('工作区名称'), { target: { value: 'Other' } })
    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('denied') })
  })

  it('confirms Workspace deletion, explains retention, and blocks duplicate submission', async () => {
    let resolveDelete!: () => void
    const deleteWorkspace = vi.fn(() => new Promise<void>((resolve) => { resolveDelete = resolve }))
    const browser = mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', ['session'], 'Alpha')])),
      deleteWorkspace,
    })
    browser.openDialog(wid('alpha'), 'Alpha', 'delete')
    const dialog = screen.getByRole('dialog', { name: '删除工作区' })
    expect(dialog.textContent).toContain('将把“Alpha”从工作区列表中移除')
    expect(dialog.textContent).toContain('文件夹与会话记录会保留')
    expect(dialog.textContent).toContain('其会话将显示在“未分组”下')

    const confirm = screen.getByRole<HTMLButtonElement>('button', { name: '删除工作区' })
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    expect(deleteWorkspace).toHaveBeenCalledOnce()
    expect(deleteWorkspace).toHaveBeenCalledWith(wid('alpha'))
    expect(confirm.disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '取消' }).disabled).toBe(true)
    expect(screen.getByRole('status').textContent).toBe('正在删除工作区…')
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(screen.getByRole('dialog', { name: '删除工作区' })).toBeTruthy()
    await act(async () => { resolveDelete() })
    // RPC success alone does not close: the component waits until its
    // useWorkspaces projection has committed the removal, preventing a stale
    // Workspace frame from leaking into the next gesture.
    expect(screen.getByRole('dialog', { name: '删除工作区' })).toBeTruthy()
    rerender(browser, { useWorkspaces: hook(workspaceState([])) })
    expect(screen.queryByRole('dialog', { name: '删除工作区' })).toBeNull()
  })

  it('keeps the delete dialog open on failure and allows retry or cancellation', async () => {
    const deleteWorkspace = vi.fn()
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockRejectedValueOnce('denied')
    const browser = mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', [], 'Alpha')])),
      deleteWorkspace,
    })
    browser.openDialog(wid('alpha'), 'Alpha', 'delete')
    fireEvent.click(screen.getByRole('button', { name: '删除工作区' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('storage unavailable') })
    expect(screen.getByRole('dialog', { name: '删除工作区' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '删除工作区' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('denied') })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog', { name: '删除工作区' })).toBeNull()
  })

  it('Cancel, Escape, and Close dismiss deletion without calling the action', () => {
    const deleteWorkspace = vi.fn(async () => {})
    const browser = mount({
      useWorkspaces: hook(workspaceState([workspace('alpha', [], 'Alpha')])),
      deleteWorkspace,
    })
    const open = () => {
      browser.openDialog(wid('alpha'), 'Alpha', 'delete')
    }
    open()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    open()
    fireEvent.keyDown(document, { key: 'Escape' })
    open()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(deleteWorkspace).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: '删除工作区' })).toBeNull()
  })

  it('search hides drag affordances (rows are not draggable during search)', () => {
    const sessions = sessionState([summary('needle-a', 2, { displayTitle: 'Needle A' })])
    mount({
      useSessions: hook(sessions),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['needle-a'])])),
    })
    fireEvent.change(screen.getByPlaceholderText('搜索会话名称'), { target: { value: 'needle' } })
    const row = screen.getByText('Needle A').closest('[role="treeitem"]') as HTMLElement
    expect(row.hasAttribute('draggable')).toBe(false)
  })
})


describe('Workspace tree grouping', () => {
  beforeEach(() => {
    createWorkspaceViewStore().create().actions.setGroupBy('workspace-tree')
  })
  const root = { ...workspace('root', ['root-session'], 'Projects'), path: '/projects' }
  const team = workspace('team', ['team-session'], 'Team')
  const child = { ...workspace('child', ['child-session'], 'Child'), path: '/projects/team/child' }
  const section = (title: string) => groupHeaderTitle(title).closest<HTMLElement>('[class*="groupSection"]')!

  it('adopts a parent directory and preserves its existing draft without confirmation', async () => {
    const b = mount({
      useWorkspaces: hook(workspaceState([child])),
      createWorkspace: vi.fn(async () => root),
      renderSlot: ((_name: string, owner: DirectoryFlowOwnerProps) => owner.open
        ? <button onClick={() => { owner.onPicked('/projects') }}>Pick directory</button> : null) as WorkspaceBrowserProps['renderSlot'],
    })
    fireEvent.click(screen.getByRole('button', { name: '添加工作区' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pick directory' }))
    await waitFor(() => { expect(b.props.startSession).toHaveBeenCalledWith(wid('root'), { clearPreviousDraft: false }) })
    expect(b.props.createWorkspace).toHaveBeenCalledWith({ path: '/projects' })
    expect(screen.queryByRole('dialog')).toBeNull()
    rerender(b, { useWorkspaces: hook(workspaceState([child, root])) })
    expect(within(section('Projects')).getByText('Child')).toBeTruthy()
  })

  it('folding a parent Workspace resets descendant watermarks', () => {
    const rootItems = Array.from({ length: 7 }, (_, index) => summary(`root-${index + 1}`, 30 - index))
    const childItems = Array.from({ length: 7 }, (_, index) => summary(`child-${index + 1}`, 20 - index))
    mount({
      useSessions: hook(sessionState([...rootItems, ...childItems])),
      useWorkspaces: hook(workspaceState([
        { ...root, sessionIds: rootItems.map(item => item.id) },
        { ...child, sessionIds: childItems.map(item => item.id) },
      ])),
    })
    fireEvent.click(screen.getByText('Child'))
    fireEvent.click(within(section('Child')).getByRole('button', { name: '展开其余 2 个会话' }))
    fireEvent.click(within(section('Projects')).getAllByRole('button', { name: '展开其余 2 个会话' })[0]!)
    expect(screen.getByText('child-7')).toBeTruthy()
    expect(screen.getByText('root-7')).toBeTruthy()
    fireEvent.click(groupHeaderTitle('Child'))
    fireEvent.click(screen.getByText('Child'))
    expect(screen.queryByText('child-6')).toBeNull()
    expect(screen.getByText('root-7')).toBeTruthy()
    fireEvent.click(within(section('Child')).getByRole('button', { name: '展开其余 2 个会话' }))
    fireEvent.click(groupHeaderTitle('Projects'))
    fireEvent.click(screen.getByText('Projects'))
    expect(screen.queryByText('root-6')).toBeNull()
    expect(screen.queryByText('child-6')).toBeNull()
  })

  it('does not raise a nested watermark while a folded ancestor hides it', () => {
    const rootItems = [summary('root-1', 30)]
    const childItems = Array.from({ length: 8 }, (_, index) => summary(`child-${index + 1}`, 20 - index))
    const b = mount({
      useSessions: hook(sessionState([...rootItems, ...childItems])),
      useWorkspaces: hook(workspaceState([
        { ...root, sessionIds: rootItems.map(item => item.id) },
        { ...child, sessionIds: childItems.map(item => item.id) },
      ])),
    })
    fireEvent.click(screen.getByText('Child'))
    fireEvent.click(groupHeaderTitle('Projects'))
    const status = (running: boolean) => hook<SessionStatusSnapshot>(new Map([[sid('child-8'), {
      running, pendingInteraction: undefined, completionUnread: false, completionFailed: false,
    }]]))
    rerender(b, { useSessionStatus: status(true) })
    rerender(b, { useSessionStatus: status(false) })
    fireEvent.click(screen.getByText('Projects'))
    expect(screen.getByText('child-5')).toBeTruthy()
    expect(screen.queryByText('child-6')).toBeNull()
    expect(screen.queryByText('child-8')).toBeNull()
  })

  it('nests newly registered ancestors and children while retaining each Workspace session', () => {
    const b = mount({
      useSessions: hook(sessionState([summary('root-session', 1), summary('team-session', 2), summary('child-session', 3)])),
      useWorkspaces: hook(workspaceState([child, root])),
    })
    expect(within(section('Projects')).getByText('Child')).toBeTruthy()
    rerender(b, { useWorkspaces: hook(workspaceState([child, team, root])) })
    expect(groupHeaderTitle('Team', section('Projects'))).toBeTruthy()
    expect(within(section('Team')).getByText('Child')).toBeTruthy()
    expect(within(section('Team')).queryByText('root-session')).toBeNull()
    expect(within(section('Projects')).getByText('root-session')).toBeTruthy()
    expect(within(section('Team')).getByText('team-session')).toBeTruthy()
    expect(screen.getAllByText('Child')).toHaveLength(1)
    fireEvent.click(screen.getByText('Child'))
    expect(within(section('Child')).getByText('child-session')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '在“Projects”中新建会话' }))
    expect(b.props.startSession).toHaveBeenCalledWith(root.workspaceId)
    rerender(b, { useWorkspaces: hook(workspaceState([child, root])) })
    expect(screen.queryByText('Team')).toBeNull()
    expect(groupHeaderTitle('Child', section('Projects'))).toBeTruthy()
  })

  it('restores collapsed ancestors and keeps the flat view independent', () => {
    const b = mount({ useWorkspaces: hook(workspaceState([root, team, child])) })
    fireEvent.click(screen.getByText('Projects'))
    expect(screen.queryByText('Team')).toBeNull()
    b.view.unmount()
    const restored = mount({ useWorkspaces: b.props.useWorkspaces })
    expect(screen.queryByText('Child')).toBeNull()
    fireEvent.click(screen.getByText('Projects'))
    expect(screen.getByText('Child')).toBeTruthy()
    act(() => { restored.store.actions.setGroupBy('flat') })
    expect(screen.queryByText('Projects')).toBeNull()
    act(() => { restored.store.actions.setGroupBy('workspace-tree') })
    expect(screen.getByText('Child')).toBeTruthy()
  })

  it('drops after an expanded parent through its last descendant', () => {
    const outside = { ...workspace('outside', []), path: '/outside' }
    const tail = { ...workspace('tail', []), path: '/tail' }
    const b = mount({ useWorkspaces: hook(workspaceState([outside, root, team, child, tail])) })
    section('Projects').getBoundingClientRect = () => ({
      top: 0, bottom: 200, left: 0, right: 200, width: 200, height: 200,
      x: 0, y: 0, toJSON: () => ({}),
    })
    const source = screen.getByText('outside').closest('[role="treeitem"]')!
    fireEvent.dragStart(source, { dataTransfer: dragData() })
    fireDrag(section('Child'), 'dragOver', 190)
    fireDrag(section('Child'), 'drop', 190)
    dragEnd(source)
    expect(b.props.insertWorkspaceBefore).toHaveBeenCalledExactlyOnceWith(wid('outside'), wid('tail'))
  })

  it('avoids a Host reorder when only descendants separate adjacent siblings', () => {
    const outside = { ...workspace('outside', []), path: '/outside' }
    const b = mount({ useWorkspaces: hook(workspaceState([root, child, outside])) })
    section('outside').getBoundingClientRect = () => ({
      top: 0, bottom: 200, left: 0, right: 200, width: 200, height: 200,
      x: 0, y: 0, toJSON: () => ({}),
    })
    const source = screen.getByText('Projects').closest('[role="treeitem"]')!
    fireEvent.dragStart(source, { dataTransfer: dragData() })
    fireDrag(section('outside'), 'drop', 10)
    dragEnd(source)
    expect(b.props.insertWorkspaceBefore).not.toHaveBeenCalled()
  })

  it('moves a parent with its descendants while preserving their order', () => {
    const outside = { ...workspace('outside', []), path: '/outside' }
    const other = workspace('other', [])
    const b = mount({ useWorkspaces: hook(workspaceState([root, team, child, other, outside])) })
    const source = screen.getByText('Projects').closest('[role="treeitem"]')!
    fireEvent.dragStart(source, { dataTransfer: dragData() })
    fireDrag(section('outside'), 'drop', 100)
    dragEnd(source)
    expect(b.props.insertWorkspaceBefore).toHaveBeenCalledExactlyOnceWith(root.workspaceId, undefined)
    rerender(b, { useWorkspaces: hook(workspaceState([team, child, other, outside, root])) })
    // The title span, not the whole row: every group row now carries its
    // session total to the right of the label (session-count-badge-1122), so
    // textContent alone would read "Projects1" and this order check is about
    // the labels.
    expect(screen.getAllByRole('treeitem').map(row => row.querySelector('[class*="title"]')?.textContent)).toEqual([
      'outside', 'Projects', 'Team', 'Child', 'other',
    ])
    expect(within(section('Team')).getByText('Child')).toBeTruthy()
  })

  it('keeps a saved ancestor collapse and highlights the current descendant', () => {
    const b = mount({ useWorkspaces: hook(workspaceState([root, team, child])) })
    fireEvent.click(screen.getByText('Projects'))
    rerender(b, {
      useSessions: hook(sessionState([summary('child-session', 1)], { main: sid('child-session') })),
    })
    expect(screen.queryByText('Child')).toBeNull()
    expect(b.store.getSnapshot().groupExpansion.root).toBe(false)
    expect(section('Projects').querySelector('[class*="folderActive"]')).not.toBeNull()
  })

  it('reveals a search hit without persisting default-expanded ancestors', () => {
    const b = mount({
      useWorkspaces: hook(workspaceState([root, team, child])),
      useSessions: hook(sessionState([summary('child-session', 1)])),
    })
    fireEvent.change(screen.getByPlaceholderText('搜索会话名称'), { target: { value: 'child-session' } })
    fireEvent.click(screen.getByRole('treeitem'))
    expect(b.store.getSnapshot().groupExpansion).toEqual({ child: true })
    expect(screen.getByText('child-session')).toBeTruthy()
  })

  it('keeps Workspace drag within its parent and uses the next displayed sibling as anchor', () => {
    const b = mount({ useWorkspaces: hook(workspaceState([
      workspace('alpha', []), { ...workspace('outside', []), path: '/elsewhere/outside' },
      workspace('beta', []), workspace('gamma', []), root,
    ])) })
    const alpha = screen.getByText('alpha').closest('[role="treeitem"]') as HTMLElement
    const beta = screen.getByText('beta').closest('[role="treeitem"]') as HTMLElement
    const outside = screen.getByText('outside').closest('[role="treeitem"]') as HTMLElement
    fireEvent.dragStart(alpha, { dataTransfer: dragData() })
    fireDrag(beta.parentElement as HTMLElement, 'dragOver', 100)
    fireDrag(outside.parentElement as HTMLElement, 'dragOver', 100)
    fireDrag(outside.parentElement as HTMLElement, 'drop', 100)
    dragEnd(alpha)
    expect(b.props.insertWorkspaceBefore).not.toHaveBeenCalled()
    fireEvent.dragStart(beta, { dataTransfer: dragData() })
    fireDrag(alpha.parentElement as HTMLElement, 'drop', 100)
    dragEnd(beta)
    expect(b.props.insertWorkspaceBefore).not.toHaveBeenCalled()
    fireEvent.dragStart(alpha, { dataTransfer: dragData() })
    fireDrag(beta.parentElement as HTMLElement, 'drop', 100)
    dragEnd(alpha)
    expect(b.props.insertWorkspaceBefore).toHaveBeenCalledOnce()
    expect(b.props.insertWorkspaceBefore).toHaveBeenCalledWith(wid('alpha'), wid('gamma'))
  })

  it('seats the shield outside the actions cluster clip window (件C5 裁切复修1101)', () => {
    const balanced: SessionHealthReport = {
      ok: true, total: 1, counts: { running: 1, awaiting: 0, failed: 0, rest: 0 }, issues: [],
    }
    mount({ useSessionHealth: hook({ report: balanced }) })
    const shield = document.querySelector('[data-health-state]') as HTMLElement
    expect(shield).toBeTruthy()
    // The actions cluster is a fixed 60px overflow-hidden clip window sized
    // for exactly two buttons (1101 生产实测: an in-cluster third child renders
    // in the DOM and is clipped away whole). The seat therefore lives as the
    // section header's own child, right after the cluster — never inside it.
    expect(shield.closest('[class*="headerActions"]')).toBeNull()
    expect(shield.closest('[class*="sectionHeader"]')).not.toBeNull()
  })

  it('renders no 安康位 alarm line in either list body — the shield owns the alarm (2026-11-26)', () => {
    // The line was attention text only, so it is gone from both bodies even
    // while the books are broken; the shield stays the single detail surface.
    const brokenReport: SessionHealthReport = {
      ok: false,
      total: 2,
      counts: { running: 1, awaiting: 0, failed: 0, rest: 0 },
      issues: [{ invariant: 'unreadable', sessionIds: [sid('ghost')] }],
    }
    const grouped = mount({
      useSessionHealth: hook({ report: brokenReport }),
      useSessions: hook(sessionState([summary('session-7', 12)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['session-7'])])),
    })
    expect(document.querySelector('[data-row-key="queue-health"]')).toBeNull()
    expect(screen.queryByText(/安康位告警|值守告警|自动路由告警|复活机制告警/)).toBeNull()
    // The shield still opens the same difference detail the line used to show.
    const shield = document.querySelector('[data-health-state]') as HTMLElement
    expect(shield).toBeTruthy()
    fireEvent.click(shield.querySelector('button') as HTMLElement)
    const detail = document.querySelector('[data-health-detail=""]') as HTMLElement
    expect(detail).toBeTruthy()
    expect(detail.textContent).toContain('有读不到的会话')
    expect(detail.textContent).toContain('ghost')
    grouped.view.unmount()

    // The flat body never mounts it either.
    localStorage.clear()
    const preferences = createWorkspaceViewStore().create()
    preferences.actions.setGroupBy('flat')
    localStorage.setItem('dsh.workspace.view.v5', JSON.stringify(preferences.getSnapshot()))
    mount({
      useSessionHealth: hook({ report: brokenReport }),
      useSessions: hook(sessionState([summary('session-7', 12)])),
      useWorkspaces: hook(workspaceState([])),
    })
    expect(document.querySelector('[data-row-key="queue-health"]')).toBeNull()
    expect(screen.queryByText(/安康位告警|值守告警|自动路由告警|复活机制告警/)).toBeNull()
  })

  // queue-zone-1113 (2026-11-13 ruling): the global 「要我拿主意」 segment is
  // gone — no count bar, no fold, no 无待办 line, no segment tree. Queued
  // rows live banded inside their Workspace group (red first, yellow after),
  // the flat list lifts the same bands to its top, the cross-workspace counts
  // ride the group header badge, and (since 2026-11-26) no 安康位 alarm line
  // leads either body — the header shield is the single alarm surface.
  it('renders no global queue segment at all — the queued row lives in its group (queue-zone-1113)', () => {
    mount({
      useSessions: hook(sessionState([summary('session-7', 12), summary('session-8', 11)])),
      useWorkspaces: hook(workspaceState([workspace('alpha', ['session-7', 'session-8'])])),
      useSessionStatus: hook<SessionStatusSnapshot>(new Map([[sid('session-7'), {
        running: false,
        pendingInteraction: { key: 'question:1', kind: 'question', sessionId: sid('session-7') } as SessionPendingInteraction,
        completionUnread: false,
        completionFailed: false,
      }]])),
    })
    expect(document.querySelector('[data-row-key="queue"]')).toBeNull()
    expect(document.querySelector('[data-row-key="queue-toggle"]')).toBeNull()
    expect(screen.queryByRole('tree', { name: '要我拿主意' })).toBeNull()
    expect(screen.queryByText('要我拿主意')).toBeNull()
    expect(screen.queryByText('无待办')).toBeNull()
    // The queued row renders inside its Workspace group instead.
    fireEvent.click(groupHeaderTitle('alpha'))
    expect(screen.getAllByRole('treeitem').map(row => row.querySelector('[class*="title"]')?.textContent))
      .toEqual(['alpha', 'session-7', 'session-8'])
  })

  it('keeps queued rows at their four-key position — pin no longer leads a band (sort-tier-diverge-1204)', () => {
    const items = [
      summary('failed-new', 50), summary('failed-old', 45), summary('ask-new', 44), summary('ask-old', 40),
      summary('pinned-mid', 30), summary('rest-b', 20), summary('rest-a', 10),
    ]
    mount({
      useSessions: hook(sessionState(items)),
      // failed-new is pinned AND queued: queued no longer lifts (2026-12-03
      // 对齐四键) — and pin no longer fronts a band (sort-tier-diverge-1204),
      // so it shows at its four-key position like every other row.
      useWorkspaces: hook(workspaceState(
        [workspace('alpha', items.map(item => item.id))], [], ['failed-new', 'pinned-mid'].map(sid),
      )),
      useSessionStatus: hook<SessionStatusSnapshot>(new Map([
        [sid('failed-new'), { running: false, pendingInteraction: undefined, completionUnread: true, completionOutcome: 'failed', completionFailed: true }],
        [sid('failed-old'), { running: false, pendingInteraction: undefined, completionUnread: true, completionOutcome: 'failed', completionFailed: true }],
        [sid('ask-new'), {
          running: false, completionUnread: false, completionFailed: false,
          pendingInteraction: { key: 'question:1', kind: 'question', sessionId: sid('ask-new') } as SessionPendingInteraction,
        }],
        [sid('ask-old'), {
          running: false, completionUnread: false, completionFailed: false,
          pendingInteraction: { key: 'question:2', kind: 'question', sessionId: sid('ask-old') } as SessionPendingInteraction,
        }],
      ])),
    })
    fireEvent.click(groupHeaderTitle('alpha'))
    const titles = () => screen.getAllByRole('treeitem')
      .map(row => row.querySelector('[class*="title"]')?.textContent)
    // 四键序按部就班：红 → 黄 → 灰，pin 不再拉出置顶段（queued 不抬顶、pin 不越档）；
    // watermark 仍只截普通行之后的尾部。
    expect(titles()).toEqual(['alpha', 'failed-new', 'failed-old', 'ask-new', 'ask-old', 'pinned-mid'])
    fireEvent.click(screen.getByRole('button', { name: '展开其余 2 个会话' }))
    expect(titles()).toEqual([
      'alpha', 'failed-new', 'failed-old', 'ask-new', 'ask-old', 'pinned-mid', 'rest-b', 'rest-a',
    ])
    // A pinned+queued row appears exactly once (no band extraction).
    expect(titles().filter(title => title === 'failed-new')).toHaveLength(1)
  })

  it('counts stopped rows on the group header — folded groups keep the count (header-count-1213)', () => {
    const items = [summary('failed-new', 50), summary('ask-old', 40), summary('plain', 10), summary('other', 5)]
    mount({
      useSessions: hook(sessionState(items)),
      useWorkspaces: hook(workspaceState([
        workspace('alpha', ['failed-new', 'ask-old', 'plain']),
        workspace('beta', ['other']),
      ])),
      useSessionStatus: hook<SessionStatusSnapshot>(new Map([
        [sid('failed-new'), { running: false, pendingInteraction: undefined, completionUnread: true, completionOutcome: 'failed', completionFailed: true }],
        [sid('ask-old'), {
          running: false, completionUnread: false, completionFailed: false,
          pendingInteraction: { key: 'question:1', kind: 'question', sessionId: sid('ask-old') } as SessionPendingInteraction,
        }],
      ])),
    })
    // 已停轮 rides the folded header too — the count never hides behind a click.
    // alpha = 3 stopped (failed + awaiting + plain, none running), beta = 1.
    const stopped = () => screen.getByRole('img', { name: /已停轮 3/ })
    expect(stopped()).toBeTruthy()
    // Statistics are uniform: every group shows its count (zero-inclusive) and
    // the retired red/yellow channel renders nothing anywhere (全灰裁定).
    expect(screen.getAllByRole('img', { name: /已停轮 / })).toHaveLength(2)
    expect(screen.getByRole('img', { name: /已停轮 1/ })).toBeTruthy()
    expect(document.body.querySelector('[data-attention]')).toBeNull()
    fireEvent.click(groupHeaderTitle('alpha'))
    expect(stopped()).toBeTruthy()
  })

  it('keeps the flat list in its four-key order — the queue classifies but never lifts (2026-12-03 对齐四键)', () => {
    localStorage.clear()
    const preferences = createWorkspaceViewStore().create()
    preferences.actions.setGroupBy('flat')
    localStorage.setItem('dsh.workspace.view.v5', JSON.stringify(preferences.getSnapshot()))
    const items = [
      summary('rest-b', 20), summary('ask-old', 40), summary('failed-old', 45),
      summary('rest-a', 10), summary('ask-new', 55), summary('failed-new', 50),
    ]
    mount({
      useSessions: hook(sessionState(items)),
      useWorkspaces: hook(workspaceState([])),
      useSessionStatus: hook<SessionStatusSnapshot>(new Map([
        [sid('failed-new'), { running: false, pendingInteraction: undefined, completionUnread: true, completionOutcome: 'failed', completionFailed: true }],
        [sid('failed-old'), { running: false, pendingInteraction: undefined, completionUnread: true, completionOutcome: 'failed', completionFailed: true }],
        [sid('ask-new'), {
          running: false, completionUnread: false, completionFailed: false,
          pendingInteraction: { key: 'question:1', kind: 'question', sessionId: sid('ask-new') } as SessionPendingInteraction,
        }],
        [sid('ask-old'), {
          running: false, completionUnread: false, completionFailed: false,
          pendingInteraction: { key: 'question:2', kind: 'question', sessionId: sid('ask-old') } as SessionPendingInteraction,
        }],
      ])),
    })
    expect(document.querySelector('[data-row-key="queue"]')).toBeNull()
    expect(screen.queryByRole('tree', { name: '要我拿主意' })).toBeNull()
    // 四键裸排（无段可抬）：红 → 黄 → 灰按新旧 —— 这几行红黄恰好居前是键③
    // 色序的结果，不是 queue-zone-1113 的抬顶；其余行保持浏览器选定序。
    expect(screen.getAllByRole('treeitem').map(row => row.querySelector('[class*="title"]')?.textContent))
      .toEqual(['failed-new', 'failed-old', 'ask-new', 'ask-old', 'rest-b', 'rest-a'])
  })
})

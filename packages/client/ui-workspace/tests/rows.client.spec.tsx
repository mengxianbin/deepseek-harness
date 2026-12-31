// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { allowAllAccess, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { HoverCardGroup, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { RowDragProps } from '../src/client/rows/Rows.tsx'
import {
  ProjectRowItem as ProjectRowItemComponent, SearchResultItem, SessionNodeItem as SessionNodeItemComponent,
} from '../src/client/rows/Rows.tsx'
import type { AttentionTier, GroupNode, SearchResultNode, SessionNode } from '../src/client/tree.ts'
import { en, zh } from '../src/client/locales.ts'
import rowCss from '../src/client/rows/Rows.module.css'
import { renderMenuButton } from './menu-button.tsx'

// abcd-tier-ui-1209: the 分组章's write face is the Host's single writer —
// mock it at the package boundary so the stamp call itself is observable and
// no real fetch leaves the page (skeleton.client.spec 分期5 同款先例).
vi.mock('@deepseek-ai/dsh-api-session-controller/client', async importOriginal => ({
  ...(await importOriginal<typeof import('@deepseek-ai/dsh-api-session-controller/client')>()),
  setSessionAttentionTier: vi.fn(async () => true),
}))
import { setSessionAttentionTier } from '@deepseek-ai/dsh-api-session-controller/client'

afterEach(cleanup)
beforeEach(() => { vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(any-hover: hover)' })) })
afterEach(() => { vi.unstubAllGlobals() })

const t = makeTranslate(zh, commonZh) as never
const tEn = makeTranslate(en, commonEn) as never

const sid = (id: string) => id as SessionId
const wid = (id: string) => id as WorkspaceId

/** The row lists and child seats a Session row renders. */
type RowSlotName =
  | 'sidebar.workspaces.session.menu.item'
  | 'sidebar.workspaces.session.row.action'
  | 'sidebar.session.row.trailing'
  | 'sidebar.session.row.leading'
  | 'sidebar.session.row.hover'
type RowRenderSlot = PropsRenderSlots<RowSlotName>['renderSlot']
type SessionNodeItemProps = ComponentProps<typeof SessionNodeItemComponent>
type ProjectRowItemProps = ComponentProps<typeof ProjectRowItemComponent>

const renderNoRowEntries: RowRenderSlot = () => null

// Direct row specs use the real required Slot share, empty unless the case supplies entries.
/**
 * Browser double-click: the second press carries detail 2 and must not disarm.
 * @param el - the double-clicked element.
 */
function realDoubleClick(el: Element): void {
  fireEvent.mouseDown(el, { detail: 1 }); fireEvent.mouseUp(el, { detail: 1 }); fireEvent.click(el, { detail: 1 })
  fireEvent.mouseDown(el, { detail: 2 }); fireEvent.mouseUp(el, { detail: 2 }); fireEvent.click(el, { detail: 2 })
  fireEvent.doubleClick(el)
}

function SessionNodeItem({ renderSlot = renderNoRowEntries, onRenameRequest = () => {}, renderFactorySlot = renderMenuButton,
  useContextMenuTarget = select => select(null), useSessionAccess = allowAllAccess.useSessionAccess, ...props }: Omit<
    SessionNodeItemProps, 'renderSlot' | 'onRenameRequest' | 'renderFactorySlot' | 'useContextMenuTarget' | 'useSessionAccess' | 'useContextMenu'
  > & Partial<Pick<SessionNodeItemProps, 'renderSlot' | 'onRenameRequest' | 'renderFactorySlot' | 'useContextMenuTarget' | 'useSessionAccess' | 'useContextMenu'>>) {
  return <SessionNodeItemComponent {...props} renderSlot={renderSlot} onRenameRequest={onRenameRequest}
    useContextMenu={props.useContextMenu ?? contextMenuHook()} renderFactorySlot={renderFactorySlot}
    useContextMenuTarget={useContextMenuTarget} useSessionAccess={useSessionAccess} />
}

// Direct header specs hold every access answer unless the case refuses one.
function ProjectRowItem({
  useWorkspaceAccess = allowAllAccess.useWorkspaceAccess,
  renderFactorySlot = renderMenuButton, useContextMenuTarget = select => select(null), ...props
}: Omit<ProjectRowItemProps, 'useWorkspaceAccess' | 'renderFactorySlot' | 'useContextMenuTarget' | 'useContextMenu'>
  & Partial<Pick<ProjectRowItemProps, 'useWorkspaceAccess' | 'renderFactorySlot' | 'useContextMenuTarget' | 'useContextMenu'>>) {
  return <ProjectRowItemComponent {...props} useWorkspaceAccess={useWorkspaceAccess}
    useContextMenu={props.useContextMenu ?? contextMenuHook()} renderFactorySlot={renderFactorySlot}
    useContextMenuTarget={useContextMenuTarget} />
}

/** Half detection reads the row rect; jsdom rects are all-zero by default. */
function stubRect(row: HTMLElement): void {
  row.getBoundingClientRect = () => ({
    top: 100, bottom: 134, left: 0, right: 200, width: 200, height: 34,
    x: 0, y: 100, toJSON: () => ({}),
  })
}

function dragProps(overrides: Partial<RowDragProps> = {}): RowDragProps {
  return {
    start: vi.fn(), active: false, marker: null,
    hover: vi.fn(), drop: vi.fn(), end: vi.fn(),
    ...overrides,
  }
}

/** Install the async browser clipboard and restore its prior host shape. */
function installClipboard(writeText: (text: string) => Promise<void>): () => void {
  const prior = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  })
  return () => {
    if (prior === undefined) Reflect.deleteProperty(navigator, 'clipboard')
    else Object.defineProperty(navigator, 'clipboard', prior)
  }
}

describe('Workspace and Session hover handoff', () => {
  it.each(['workspace', 'session'] as const)('shares the first %s dwell across mixed rows and resets on list exit', (first) => {
    vi.useFakeTimers()
    try {
      const workspace = (key: string): GroupNode => ({
        key, workspaceId: wid(key), cwd: `/projects/${key}`, createdAt: 0, label: key,
        sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: true, containsCurrent: false, sessions: [],
      })
      const session: SessionNode = {
        id: sid('session'), title: 'Session', blank: false, running: false,
        runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
      }
      render(<HoverCardGroup>
        <ProjectRowItem group={workspace('Workspace A')} onToggle={vi.fn()} onCreate={vi.fn()} t={t} />
        <SessionNodeItem node={session} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />
        <ProjectRowItem group={workspace('Workspace B')} onToggle={vi.fn()} onCreate={vi.fn()} t={t} />
      </HoverCardGroup>)
      const a = { anchor: screen.getByText('Workspace A'), copy: '/projects/Workspace A' }
      const b = { anchor: screen.getByText('Workspace B'), copy: '/projects/Workspace B' }
      const s = { anchor: screen.getByText('Session'), copy: 'Session\nsession' }
      // jsdom lacks PointerEvent; MouseEvent carries physical relatedTarget across row wrappers.
      const move = (from: Element, to: Element): void => {
        fireEvent(from, new MouseEvent('pointerout', { bubbles: true, relatedTarget: to }))
        fireEvent(to, new MouseEvent('pointerover', { bubbles: true, relatedTarget: from }))
      }
      const order = first === 'workspace' ? [a, s, b, a] : [s, a, b, s]
      const initial = order[0]!
      move(document.body, initial.anchor)
      act(() => { vi.advanceTimersByTime(799) })
      expect(screen.queryAllByRole('button', { name: /^复制:/ })).toHaveLength(0)
      act(() => { vi.advanceTimersByTime(1) })
      let previous = initial.anchor
      for (const current of order) {
        move(previous, current.anchor)
        expect(screen.getAllByRole('button', { name: /^复制:/ })).toHaveLength(1)
        expect(screen.getByRole('button', { name: `复制: ${current.copy}` })).toBeTruthy()
        previous = current.anchor
      }
      move(previous, document.body)
      act(() => { vi.advanceTimersByTime(300) })
      expect(screen.queryAllByRole('button', { name: /^复制:/ })).toHaveLength(0)
      move(document.body, b.anchor)
      act(() => { vi.advanceTimersByTime(799) })
      expect(screen.queryAllByRole('button', { name: /^复制:/ })).toHaveLength(0)
      act(() => { vi.advanceTimersByTime(1) })
      expect(screen.getByRole('button', { name: `复制: ${b.copy}` })).toBeTruthy()
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })
})

/** jsdom lacks DragEvent — fireEvent builds no dataTransfer, which a Session row reads at drag end. */
function dragEnd(row: Element, dropEffect: DataTransfer['dropEffect'] = 'none'): void {
  fireEvent.dragEnd(row, { dataTransfer: { dropEffect } })
}

const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn(), setDragImage: vi.fn() }

/** jsdom lacks DragEvent — the fireEvent fallback drops clientY, so pin it on the built event. */
function fireDrag(row: HTMLElement, kind: 'dragOver' | 'drop', clientY: number): void {
  const event = kind === 'dragOver' ? createEvent.dragOver(row) : createEvent.drop(row)
  Object.defineProperty(event, 'clientY', { value: clientY })
  Object.defineProperty(event, 'dataTransfer', { value: { ...dataTransfer } })
  fireEvent(row, event)
}

describe('native row drag previews', () => {
  function fixture(kind: 'workspace' | 'session') {
    const drag = dragProps()
    const view = render(kind === 'workspace'
      ? <ProjectRowItem group={{
        key: 'workspace', workspaceId: wid('workspace'), cwd: '/workspace', createdAt: 0,
        label: 'Draggable row', sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: true, containsCurrent: false, sessions: [],
      }} onToggle={vi.fn()} onCreate={vi.fn()} drag={{ start: drag.start, end: () => { drag.end(false) } }} t={t} />
      : <SessionNodeItem node={{
        id: sid('session'), title: 'Draggable row', blank: false, running: false,
        runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
      }} currentId={undefined} now={0} onOpen={vi.fn()} drag={drag} t={t} />)
    const row = screen.getByRole('treeitem')
    stubRect(row)
    row.style.paddingInlineStart = '32px'
    const transfer = {
      effectAllowed: '', setData: vi.fn(),
      setDragImage: vi.fn<(image: HTMLElement, x: number, y: number) => void>(),
    }
    const start = () => {
      const event = createEvent.dragStart(row, { dataTransfer: transfer })
      Object.defineProperties(event, { clientX: { value: 65 }, clientY: { value: 112 } })
      fireEvent(row, event)
      return transfer.setDragImage.mock.calls.at(-1)![0]
    }
    return { ...view, row, drag, transfer, start }
  }

  it.each(['workspace', 'session'] as const)('uses an inert offscreen %s copy without changing the source row', (kind) => {
    const { row, drag, transfer, start } = fixture(kind)
    const originalStyle = row.getAttribute('style')
    dragEnd(row)
    expect(drag.end).not.toHaveBeenCalled()
    const image = start()
    expect(transfer.setDragImage).toHaveBeenCalledWith(image, 65, 12)
    expect(transfer.effectAllowed).toBe(kind === 'session' ? 'copyMove' : 'move')
    expect(transfer.setData).toHaveBeenCalledWith('text/plain', kind)
    expect(drag.start).toHaveBeenCalledOnce()
    expect(image.parentElement).toBe(document.body)
    expect(image.inert).toBe(true)
    expect(image.getAttribute('aria-hidden')).toBe('true')
    const controls = image.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [tabindex]')
    expect(controls.length).toBeGreaterThan(0)
    expect([...controls].every(control => control.tabIndex === -1)).toBe(true)
    expect(image.style.left).toBe('-200px')
    expect(image.style.width).toBe('200px')
    expect(image.style.height).toBe('34px')
    expect((image.firstElementChild as HTMLElement).style.paddingInlineStart).toBe('32px')
    expect(image.querySelector('[data-row-key]')).toBeNull()
    expect(image.textContent).toBe(row.textContent)
    expect(image.firstElementChild).not.toBe(row)
    expect(screen.getAllByRole('treeitem')).toEqual([row])
    expect(row.getAttribute('style')).toBe(originalStyle)
    expect(row.getAttribute('draggable')).toBe('true')
  })

  it.each(['workspace', 'session'] as const)('keeps %s dragging active when the browser rejects its preview', (kind) => {
    const { drag, transfer, start } = fixture(kind)
    transfer.setDragImage.mockImplementation(() => { throw new DOMException('Image unavailable') })
    const image = start()
    expect(drag.start).toHaveBeenCalledOnce()
    expect(vi.mocked(drag.start).mock.invocationCallOrder[0])
      .toBeLessThan(transfer.setDragImage.mock.invocationCallOrder[0]!)
    expect(image.isConnected).toBe(false)
    dragEnd(screen.getByRole('treeitem'))
    expect(drag.end).toHaveBeenCalledOnce()
  })

  it('finishes a Session drag when the source becomes archived before drag end', () => {
    const { row, drag, start, rerender } = fixture('session')
    const image = start()
    rerender(<SessionNodeItem node={{
      id: sid('session'), title: 'Draggable row', blank: false, running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: true,
    }} currentId={undefined} now={0} onOpen={vi.fn()} drag={drag} t={t} />)
    expect(row.getAttribute('draggable')).toBe('false')
    dragEnd(row)
    expect(image.isConnected).toBe(false)
    expect(drag.end).toHaveBeenCalledOnce()
  })

  it.each(['workspace', 'session'] as const)('removes %s previews on replacement, drag end, and unmount', (kind) => {
    const { row, drag, start, unmount } = fixture(kind)
    const first = start()
    const second = start()
    expect(first.isConnected).toBe(false)
    expect(second.isConnected).toBe(true)
    dragEnd(row)
    expect(second.isConnected).toBe(false)
    expect(drag.end).toHaveBeenCalledOnce()
    const third = start()
    unmount()
    expect(third.isConnected).toBe(false)
  })
})

describe('workspace browser rows', () => {
  it('keeps the leading status cell in the hierarchy-free flat list', () => {
    const idle: SessionNode = {
      id: sid('flat'), title: 'Flat Session', blank: false, running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
    }
    const view = render(<SessionNodeItem node={idle} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
    // The cell is the row's first element and holds nothing while the row is
    // idle without an occupant; the title, whose text sits in an inner span, follows it.
    const cell = screen.getByText('Flat Session').parentElement?.previousElementSibling
    expect(cell?.className).toMatch(/slot/)
    expect(cell?.children).toHaveLength(0)

    view.rerender(<SessionNodeItem node={{ ...idle, running: true }} currentId={undefined} now={0}
      onOpen={vi.fn()} t={t} />)
    // A row that gains a state dot keeps that dot in the same cell.
    expect(screen.getByText('Flat Session').parentElement?.previousElementSibling?.querySelector('[data-state="ongoing"]')).toBeTruthy()
  })

  it('renders the owning group home label between the title and the resting time (collab step3 三元组)', () => {
    const node: SessionNode = {
      id: sid('home-label'), title: 'Titled', blank: false, running: false,
      runningSubagentCount: 0, completed: false, updatedAt: 0, pinned: false, archived: false,
      homeLabel: 'm-note',
    }
    render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
    // MarqueeText wraps its children in the travelling inner span, so the
    // query lands there; the cell that carries the order is its root
    // (merge对账 2026-11-28).
    const title = screen.getByText('Titled').parentElement as HTMLElement
    const label = screen.getByText('m-note')
    // The 一眼层 order: title, home label, then the resting strip carrying the time.
    expect(title.nextElementSibling).toBe(label)
    expect(label.className).toContain('homeLabel')
    expect(label.nextElementSibling?.className).toContain('rowResting')
    expect(label.nextElementSibling?.querySelector('[class*="time"]')?.textContent).toBe('刚刚')
  })

  it('falls back to the ungrouped bucket label when the row owns no Workspace', () => {
    const node: SessionNode = {
      id: sid('loose'), title: 'Loose', blank: false, running: false,
      runningSubagentCount: 0, completed: false, updatedAt: 0, pinned: false, archived: false,
    }
    render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
    expect(screen.getByText('未分组').className).toContain('homeLabel')
  })

  it('renders a selected content-search row and opens only its session', () => {
    const onOpen = vi.fn()
    const result: SearchResultNode = {
      id: sid('result'),
      title: 'Result title',
      workspace: 'Workspace context',
      running: true,
      runningSubagentCount: 0,
      completed: false, failed: false,
      archived: false,
      snippet: 'matching message excerpt',
    }
    render(<SearchResultItem result={result} currentId={result.id} onOpen={onOpen}
      onUnarchive={vi.fn()} useSessionAccess={allowAllAccess.useSessionAccess} t={t} />)
    const row = screen.getByRole('treeitem')
    expect(row.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('Workspace context')).toBeTruthy()
    expect(screen.getByText('matching message excerpt')).toBeTruthy()
    expect(row.querySelector('[data-state="ongoing"]')).toBeTruthy()
    expect(screen.getByText('进行中')).toBeTruthy()
    expect(row.hasAttribute('draggable')).toBe(false)
    fireEvent.click(row)
    expect(onOpen).toHaveBeenCalledWith(result.id)
  })

  it('withholds the search-result restore control while the Session access excludes unarchiving', () => {
    const result: SearchResultNode = {
      id: sid('archived-result'), title: 'Archived', workspace: 'Project',
      running: false, runningSubagentCount: 0, completed: false, failed: false, archived: true,
    }
    const denied = vi.fn(() => false)
    const view = render(<SearchResultItem result={result} currentId={undefined}
      onOpen={vi.fn()} onUnarchive={vi.fn()} useSessionAccess={denied} t={t} />)
    expect(denied).toHaveBeenCalledWith(result.id, 'workspace/unarchiveSession')
    expect(view.queryByRole('button', { name: zh['menu.unarchiveSession'] })).toBeNull()
    cleanup()
    // The allowed answer renders the same verb.
    const allowed = vi.fn(() => true)
    const restored = render(<SearchResultItem result={result} currentId={undefined}
      onOpen={vi.fn()} onUnarchive={vi.fn()} useSessionAccess={allowed} t={t} />)
    expect(restored.getByRole('button', { name: zh['menu.unarchiveSession'] })).toBeTruthy()
  })

  it.each([
    ['approval', '等待审批'],
    ['plan-review', '计划待审'],
    ['question', '等待回答'],
  ] as const)('shows %s ahead of running in search results', (pendingInteraction, label) => {
    // New口径 (B″, ask-nopass-lamp-1126): the question case here carries no
    // `pendingQuestionContinued`, i.e. its card is `open` (in flight) or its
    // state is unreadable — the user is truly waited on, so it still leads.
    const result: SearchResultNode = {
      id: sid(pendingInteraction), title: 'Needs input', workspace: 'Project',
      pendingInteraction, running: true, runningSubagentCount: 0, completed: false, failed: false, archived: false,
    }
    render(<SearchResultItem result={result} currentId={undefined}
      onOpen={vi.fn()} onUnarchive={vi.fn()} useSessionAccess={allowAllAccess.useSessionAccess} t={t} />)
    const row = screen.getByRole('treeitem')
    expect(row.querySelector('[data-state="warning"]')).toBeTruthy()
    expect(row.querySelector('[data-state="ongoing"]')).toBeNull()
    expect(screen.getByText(label)).toBeTruthy()
  })

  it('spins past running in search results when every question card is continued (B″ 灯改真)', () => {
    const result: SearchResultNode = {
      id: sid('question-leftover'), title: 'Needs input', workspace: 'Project',
      pendingInteraction: 'question', pendingQuestionContinued: true,
      running: true, runningSubagentCount: 0, completed: false, failed: false, archived: false,
    }
    render(<SearchResultItem result={result} currentId={undefined}
      onOpen={vi.fn()} onUnarchive={vi.fn()} useSessionAccess={allowAllAccess.useSessionAccess} t={t} />)
    const row = screen.getByRole('treeitem')
    expect(row.querySelector('[data-state="ongoing"]')).toBeTruthy()
    expect(row.querySelector('[data-state="warning"]')).toBeNull()
    expect(screen.queryByText('等待回答')).toBeNull()
  })

  it('renders an active Workspace and keeps its create action separate from toggling', () => {
    const onToggle = vi.fn()
    const onCreate = vi.fn()
    const group: GroupNode = {
      key: 'project', workspaceId: wid('project'), cwd: '/projects/project', createdAt: 0, label: 'Project',
      sessionCount: 1, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: true, containsCurrent: true, sessions: [],
    }
    render(<ProjectRowItem group={group} onToggle={onToggle} onCreate={onCreate} t={t}
      newShortcut={{ id: 'session.new' as never, label: 'New', aliases: [], binding: null,
        keys: ['Ctrl', 'N'], aria: 'Control+N', modified: true, conflicts: [], issue: null }} />)

    expect(screen.getByRole('treeitem').getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('button', { name: '在“Project”中新建会话' }).getAttribute('aria-keyshortcuts')).toBe('Control+N')
    expect(screen.getByRole('button', { name: '在“Project”中新建会话' }).querySelector('svg')?.getAttribute('width')).toBe('14')
    fireEvent.click(screen.getByRole('button', { name: '在“Project”中新建会话' }))
    expect(onCreate).toHaveBeenCalledOnce()
    expect(onToggle).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Project'))
    expect(onToggle).toHaveBeenCalledOnce()
  })

  it('view-options-split-1210：工作区行尾 VO 锚钮 + 区级面板仅 A/B/C/D；未分组桶不渲染', () => {
    const onTierToggle = vi.fn()
    // 显式元素类型：裸 new Set() 推成 Set<unknown> 撞 ProjectRowViewOptions（tsc TS2322，typecheck 腿实测）。
    const viewOptions = { tierFilter: new Set<AttentionTier>(), onTierToggle }
    const group: GroupNode = {
      key: 'project', workspaceId: wid('project'), cwd: '/projects/project', createdAt: 0, label: 'Project',
      sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: true, containsCurrent: false, sessions: [],
    }
    const view = render(<ProjectRowItem group={group} onToggle={vi.fn()} onCreate={vi.fn()} t={t} viewOptions={viewOptions} />)
    const row = screen.getByRole('treeitem')
    const vo = screen.getByRole('button', { name: '视图选项' })
    // 静息 DOM 末位 = 行最右元素（flex 行内末位）；⛔ 不进 ⋯ 菜单（与 .rowActions 平级）。
    expect(row.lastElementChild?.contains(vo)).toBe(true)
    expect(vo.closest('[class*="rowActions"]')).toBeNull()
    expect(row.querySelector('[class*="rowActions"]')).toBeTruthy()
    // 区级面板 = 仅 A/B/C/D 过滤（Group by / Filter sessions 计数 = 0），toggle 接线到座位。
    fireEvent.click(vo)
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['A', 'B', 'C', 'D'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'B' }))
    expect(onTierToggle).toHaveBeenCalledWith('B')
    // 未分组桶（无 workspaceId）不渲染 VO——座位在场也不出。
    view.rerender(<ProjectRowItem group={{ ...group, workspaceId: undefined, cwd: undefined, createdAt: undefined, label: 'ungrouped' }}
      onToggle={vi.fn()} onCreate={vi.fn()} t={t} viewOptions={viewOptions} />)
    expect(screen.queryByRole('button', { name: '视图选项' })).toBeNull()
  })

  it('shows the stopped count beside the total as plain grey statistics, definition spelled (header-count-1213)', () => {
    const group = (sessionCount: number, stoppedCount: number): GroupNode => ({
      key: 'project', workspaceId: wid('project'), cwd: '/projects/project', createdAt: 0, label: 'Project',
      sessionCount, queuedRed: 0, queuedYellow: 0, stoppedCount, expanded: true, containsCurrent: false, sessions: [],
    })
    const view = render(<ProjectRowItem group={group(5, 3)} onToggle={vi.fn()} onCreate={vi.fn()} t={t} />)
    const stopped = screen.getByRole('img', { name: /已停轮 3/ })
    // 消歧判据 1: accessible name and hover title come from ONE key and spell
    // the full-set definition — including the "not the yellow lamps" denial —
    // so the number has exactly one reading.
    expect(stopped.getAttribute('title')).toBe(stopped.getAttribute('aria-label'))
    expect(stopped.getAttribute('aria-label')).toContain('含完成、失败、空闲、等人')
    expect(stopped.getAttribute('aria-label')).toContain('运行中 = 全部 − 已停轮')
    // 全灰 + 退役自证: the red/yellow channel is gone from the header entirely
    // (统计位零颜色), and the glyph is the circled pause — circle + double bar,
    // never the bare bars that read as "11".
    expect(view.container.querySelector('[data-attention]')).toBeNull()
    expect(stopped.className).toContain('stoppedCount')
    expect(stopped.querySelector('svg circle')).toBeTruthy()
    expect(stopped.querySelectorAll('svg line')).toHaveLength(2)
    // Zero stays on show — a group with nothing waiting says so, like the total.
    view.rerender(<ProjectRowItem group={group(5, 0)} onToggle={vi.fn()} onCreate={vi.fn()} t={t} />)
    expect(screen.getByRole('img', { name: /已停轮 0/ })).toBeTruthy()
    // The total keeps its own reading, led by the flat-list glyph.
    const total = screen.getByRole('img', { name: '5 个会话' })
    expect(total.querySelector('svg')).toBeTruthy()
  })

  it('A 组头已停轮计数全量数字（fmtN 不截断，header-count-1213 取代红黄徽标）', () => {
    // 全量恒显口径由总数继承到已停轮：大数逐位落地，无 99+ / 1.2k 式截断；
    // 红黄徽标随 header-count-1213 退役（统计位零颜色）。
    const group: GroupNode = {
      key: 'project', workspaceId: wid('project'), cwd: '/projects/project', createdAt: 0, label: 'Project',
      sessionCount: 12345, queuedRed: 1234, queuedYellow: 5678, stoppedCount: 1234, expanded: true, containsCurrent: false, sessions: [],
    }
    render(<ProjectRowItem group={group} onToggle={vi.fn()} onCreate={vi.fn()} t={t} />)
    const stopped = screen.getByRole('img', { name: /已停轮 1234/ })
    expect(stopped.textContent).toContain('1234')
    // 会话总数同口径全量（同一 fmtN 无截断约定）。
    expect(screen.getByRole('img', { name: '12345 个会话' })).toBeTruthy()
  })

  it('shows the session total left of the stopped count, glyph-led, zeros kept visible (header-count-1213)', () => {
    const group = (sessionCount: number, stoppedCount: number): GroupNode => ({
      key: 'project', workspaceId: wid('project'), cwd: '/projects/project', createdAt: 0, label: 'Project',
      sessionCount, queuedRed: 0, queuedYellow: 0, stoppedCount, expanded: true, containsCurrent: false, sessions: [],
    })
    const view = render(<ProjectRowItem group={group(28, 17)} onToggle={vi.fn()} onCreate={vi.fn()} t={t} />)
    const total = screen.getByRole('img', { name: '28 个会话' })
    const stopped = screen.getByRole('img', { name: /已停轮 17/ })
    // DOM order is visual order: the total rides left of the stopped count,
    // its accessible name spelled from the existing sessions.count keys.
    const siblings = [...(total.parentElement?.children ?? [])]
    expect(siblings.indexOf(total)).toBeGreaterThan(-1)
    expect(siblings.indexOf(total)).toBeLessThan(siblings.indexOf(stopped))
    // Both counts are glyph-led (flat list / circled pause) — the 7px dot is gone.
    expect(total.querySelector('svg')).toBeTruthy()
    expect(stopped.querySelector('svg')).toBeTruthy()
    // Both zeros stay on show — an empty group's zeros are information.
    view.rerender(<ProjectRowItem group={group(0, 0)} onToggle={vi.fn()} onCreate={vi.fn()} t={t} />)
    expect(screen.getByRole('img', { name: '0 个会话' })).toBeTruthy()
    expect(screen.getByRole('img', { name: /已停轮 0/ })).toBeTruthy()
  })

  it('renders and opens a selected running Session row', () => {
    const node: SessionNode = {
      id: sid('session'), title: 'Session', blank: false, running: true,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
    }
    const onOpen = vi.fn()
    render(
      <SessionNodeItem node={node} currentId={node.id} now={0} onOpen={onOpen} t={t} />,
    )

    const row = screen.getByRole('treeitem')
    expect(row.getAttribute('aria-selected')).toBe('true')
    expect(row.hasAttribute('aria-expanded')).toBe(false)
    expect(screen.queryByRole('button', { name: /展开|收起/ })).toBeNull()
    fireEvent.click(row)
    expect(onOpen).toHaveBeenCalledWith(node.id)
  })

  it('keeps a row.action entry click in the strip, so a plain button does not open the row', () => {
    const node: SessionNode = {
      id: sid('session'), title: 'Session', blank: false, running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
    }
    const onOpen = vi.fn()
    const pluginAction = vi.fn()
    const renderSlot: RowRenderSlot = (name: RowSlotName) => (name === 'sidebar.workspaces.session.row.action'
      ? <button type="button" onClick={pluginAction}>plugin</button>
      : null)
    render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={onOpen} renderSlot={renderSlot} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: 'plugin' }))
    expect(pluginAction).toHaveBeenCalledOnce()
    expect(onOpen).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('treeitem'))
    expect(onOpen).toHaveBeenCalledWith(node.id)
  })

  it('marquees a clipped session title at a constant speed while the row is hovered', () => {
    const node: SessionNode = {
      id: sid('clipped'), title: 'A Session Title Long Enough To Be Clipped (1)', blank: false,
      running: false, runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0,
      pinned: false, archived: false,
    }
    render(
      <SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />,
    )
    const row = screen.getByRole('treeitem')
    // The title text sits in the span that travels; its parent clips it.
    const title = screen.getByText(node.title).parentElement as HTMLElement
    // jsdom lays out nothing: the title's clipped geometry is stated outright.
    const geometry = (scrollWidth: number, clientWidth: number): void => {
      Object.defineProperty(title, 'scrollWidth', { value: scrollWidth, configurable: true })
      Object.defineProperty(title, 'clientWidth', { value: clientWidth, configurable: true })
    }
    const marquee = (): (string | undefined)[] =>
      [title.dataset.marquee, title.style.getPropertyValue('--dsh-marquee-range'), title.style.getPropertyValue('--dsh-marquee-duration')]

    geometry(320, 180)
    const touch = new Event('pointerover', { bubbles: true })
    Object.defineProperty(touch, 'pointerType', { value: 'touch' })
    fireEvent(row, touch)
    expect(marquee()).toEqual([undefined, '', ''])
    // Constant 30px/s: the stylesheet travels the 140px overflow in 4667ms.
    fireEvent.pointerEnter(row)
    expect(marquee()).toEqual(['', '140px', '4667ms'])
    // Leaving returns the title to its start in one step.
    fireEvent.pointerLeave(row)
    expect(marquee()).toEqual([undefined, '', ''])

    // A title that fits has nothing to travel: hovering leaves it at rest.
    geometry(180, 180)
    fireEvent.pointerEnter(row)
    expect(marquee()).toEqual([undefined, '', ''])
    fireEvent.pointerLeave(row)

    // Overflow at the 8px jitter threshold also stays put.
    geometry(188, 180)
    fireEvent.pointerEnter(row)
    expect(marquee()).toEqual([undefined, '', ''])
    fireEvent.pointerLeave(row)

    // One pixel past the threshold travels its 9px extent.
    geometry(189, 180)
    fireEvent.pointerEnter(row)
    expect(marquee()).toEqual(['', '9px', '300ms'])
  })

  it('keeps a title marqueed while its context menu owns the hover highlight', () => {
    const node: SessionNode = { id: sid('context-crawl'), title: 'A long Session title', blank: false,
      running: false, runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false }
    const props = { node, currentId: undefined, now: 0, onOpen: vi.fn(), t }
    const view = render(<SessionNodeItem {...props} />)
    const row = screen.getByRole('treeitem')
    const title = screen.getByText(node.title).parentElement as HTMLElement
    Object.defineProperty(title, 'scrollWidth', { value: 400, configurable: true })
    Object.defineProperty(title, 'clientWidth', { value: 160, configurable: true })
    fireEvent.pointerEnter(row)
    expect(title.style.getPropertyValue('--dsh-marquee-range')).toBe('240px')
    view.rerender(<SessionNodeItem {...props} useContextMenuTarget={select => select({ kind: 'session',
      value: { sessionId: node.id, displayTitle: node.title } })} />)
    fireEvent.pointerLeave(row)
    expect(title.hasAttribute('data-marquee')).toBe(true)
    view.rerender(<SessionNodeItem {...props} />)
    expect(title.hasAttribute('data-marquee')).toBe(false)
  })

  it('shows the green unread dot only on an unread session (live activity wins the slot)', () => {
    const renderRow = (over: Partial<SessionNode>) => render(
      <SessionNodeItem
        node={{
          id: sid('s1'), title: 'One', blank: false, running: false,
          runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false, ...over,
        }}
        currentId={undefined} now={0} onOpen={vi.fn()} t={t}
      />,
    )
    const stateDot = (view: ReturnType<typeof renderRow>) =>
      view.container.querySelector('[data-state]')
    // No completion reminder, not running: no state dot at all.
    const plain = renderRow({})
    expect(stateDot(plain)).toBeNull()
    plain.unmount()
    const done = renderRow({ completed: true })
    expect(done.container.querySelector('[data-state="done"]')).not.toBeNull()
    done.unmount()
    // A failed stop still unviewed: the red error dot, not the done dot.
    const failed = renderRow({ completed: true, completionOutcome: 'failed' })
    expect(failed.container.querySelector('[data-state="error"]')).not.toBeNull()
    expect(failed.container.querySelector('[data-state="done"]')).toBeNull()
    expect(screen.getByText('上轮失败')).toBeTruthy()
    failed.unmount()
    // Running wins the slot: the animated ongoing dot, no done dot.
    const running = renderRow({ completed: true, running: true })
    expect(running.container.querySelector('[data-state="ongoing"]')).not.toBeNull()
    expect(running.container.querySelector('[data-state="done"]')).toBeNull()
    running.unmount()
    // Descendant activity also wins until the last running descendant stops.
    const delegated = renderRow({ completed: true, failed: false, runningSubagentCount: 1 })
    expect(delegated.container.querySelector('[data-state="ongoing"]')).not.toBeNull()
    expect(delegated.container.querySelector('[data-state="done"]')).toBeNull()
  })

  /** Row constructor for the status-wiring cases; every base field stays explicit. */
  const statusRow = (over: Partial<SessionNode> = {}): SessionNode => ({
    id: sid('s1'), title: 'One', blank: false, running: false,
    runningSubagentCount: 0, completed: false, updatedAt: 0, pinned: false, archived: false, ...over,
  })
  const renderStatusRow = (over: Partial<SessionNode>, translate = t) => render(
    <SessionNodeItem node={statusRow(over)} currentId={undefined} now={0} onOpen={vi.fn()} t={translate} />,
  )

  it('wears the gray ring with its numeric badge when live background jobs are the only activity (五态定稿 §二)', () => {
    const view = renderStatusRow({ activeJobCount: 2 })
    const row = screen.getByRole('treeitem')
    const cell = row.firstElementChild
    // The gear + superscript sub-form merged into the ongoing ring's badge:
    // one number = running subagents + live jobs.
    expect(cell?.querySelector('[data-state="ongoing"]')).toBeTruthy()
    expect(cell?.querySelector('[data-busy-count="2"]')?.textContent).toBe('2')
    // The count's full sentence is the row's screen-reader label.
    expect(screen.getByText('2 个后台任务运行中')).toBeTruthy()
    expect(cell?.querySelector('[data-status-glyph]')).toBeNull()
    view.unmount()
  })

  it('sums running subagents and live jobs on one badge, and shows none at zero', () => {
    const both = renderStatusRow({ running: true, runningSubagentCount: 2, activeJobCount: 3 })
    const cell = screen.getByRole('treeitem').firstElementChild
    expect(cell?.querySelector('[data-busy-count="5"]')?.textContent).toBe('5')
    both.unmount()

    // The main turn alone is not a discrete entity: no subagent, no job → no badge.
    const plain = renderStatusRow({ running: true })
    expect(screen.getByRole('treeitem').firstElementChild?.querySelector('[data-busy-count]')).toBeNull()
    plain.unmount()
  })

  it('ranks the wake-up glyph over the unread completion, and rings the last-known state when confirmation drops', () => {
    const wake = renderStatusRow({ completed: true, pendingWakeup: true })
    expect(screen.getByRole('treeitem').querySelector('[data-status-glyph="wakeup"]')).not.toBeNull()
    expect(screen.getByRole('treeitem').querySelector('[data-state="done"]')).toBeNull()
    expect(screen.getByText('待唤醒')).toBeTruthy()
    wake.unmount()

    // 未知不吞已知 (collab step3 §5.1, q5): an unreadable confirmation rings
    // the last-known state instead of replacing it — a confirmed-nothing row
    // keeps its idle dot inside the dashed ring.
    const stale = renderStatusRow({ statusStale: true })
    const staleRow = screen.getByRole('treeitem')
    expect(staleRow.querySelector('[data-state="idle"]')).not.toBeNull()
    expect(staleRow.querySelector('[data-stale-kind="connection"]')).not.toBeNull()
    expect(staleRow.querySelector('[data-state="stale"]')).toBeNull()
    expect(screen.getByText('连接中断：显示为最后已知态（空闲），不可信')).toBeTruthy()
    stale.unmount()

    // A known signal stays painted under the ring.
    const known = renderStatusRow({ completed: true, statusStale: true })
    expect(screen.getByRole('treeitem').querySelector('[data-state="done"]')).not.toBeNull()
    expect(screen.getByRole('treeitem').querySelector('[data-stale-kind="connection"]')).not.toBeNull()
    known.unmount()

    // The heartbeat variant names the interruption's age (第三通道, 件C4).
    const beat = renderStatusRow({ running: true, heartbeatStale: true, heartbeatStaleSeconds: 45 })
    expect(screen.getByRole('treeitem').querySelector('[data-stale-kind="heartbeat"]')).not.toBeNull()
    expect(screen.getByText('心跳中断 45s：显示为最后已知态（进行中），不可信')).toBeTruthy()
    beat.unmount()
  })

  it('embeds the glyph in the enlarged dot: ✓ for the pass, ✕ for the failed stop, and no top-right badge (五态定稿 §二)', () => {
    const pass = renderStatusRow({ completed: true })
    let row = screen.getByRole('treeitem')
    const doneDot = row.querySelector('[data-state="done"]')
    expect(doneDot).not.toBeNull()
    expect(doneDot?.textContent).toBe('✓')
    // The retired statusMark mini-badge channel renders nothing at all.
    expect(row.querySelector('[data-status-mark]')).toBeNull()
    pass.unmount()

    const failed = renderStatusRow({ completed: true, completionOutcome: 'failed' })
    row = screen.getByRole('treeitem')
    const errorDot = row.querySelector('[data-state="error"]')
    expect(errorDot).not.toBeNull()
    // Red uses ✕, not the bang: the bang belongs to the yellow awaiting dot.
    expect(errorDot?.textContent).toBe('✕')
    expect(row.querySelector('[data-status-mark]')).toBeNull()
    expect(screen.getByText('上轮失败')).toBeTruthy()
    failed.unmount()

    // The yellow awaiting dot carries the bang inside the dot.
    const pending = renderStatusRow({ pendingInteraction: 'approval' })
    row = screen.getByRole('treeitem')
    const warnDot = row.querySelector('[data-state="warning"]')
    expect(warnDot).not.toBeNull()
    expect(warnDot?.textContent).toBe('!')
    expect(row.querySelector('[data-status-mark]')).toBeNull()
    pending.unmount()

    // A queued wake-up rides secondary; the glyph stays on the primary cell.
    const wakeup = renderStatusRow({ completed: true, completionOutcome: 'failed', pendingWakeup: true })
    row = screen.getByRole('treeitem')
    expect(row.querySelector('[data-state="error"]')?.textContent).toBe('✕')
    expect(screen.getByText('待唤醒')).toBeTruthy()
    wakeup.unmount()
  })

  it('names a shutdown-cut stop 停机打断 instead of 上轮失败 (聚合红·子原因入详情)', () => {
    const cut = renderStatusRow({ completed: true, completionOutcome: 'failed', completionInterrupted: true })
    expect(screen.getByText('停机打断')).toBeTruthy()
    expect(screen.queryByText('上轮失败')).toBeNull()
    // 黄只归 ASK（statusdot-amber-revert-1231）：被打断落红座，不占 warning 黄座。
    const cutRow = screen.getByRole('treeitem')
    expect(cutRow.querySelector('[data-state="error"]')).not.toBeNull()
    expect(cutRow.querySelector('[data-state="warning"]')).toBeNull()
    cut.unmount()

    // An ordinary turn failure keeps its own wording and the red face.
    const failed = renderStatusRow({ completed: true, completionOutcome: 'failed' })
    expect(screen.getByText('上轮失败')).toBeTruthy()
    const failedRow = screen.getByRole('treeitem')
    expect(failedRow.querySelector('[data-state="error"]')).not.toBeNull()
    expect(failedRow.querySelector('[data-state="warning"]')).toBeNull()
    failed.unmount()
  })

  it('names a deliberate stop 主动中止 without lighting the red face (缺口 H·主动中止不入红)', () => {
    // Nothing failed here: the dot stays idle. The sub-reason rides the detail
    // channel only (红点不带子原因), and a resting idle row owns no leading
    // cell at all — so the row names the stop on its hover card, never at rest.
    vi.useFakeTimers()
    try {
      const stopped = renderStatusRow({ deliberateStop: true })
      const row = screen.getByRole('treeitem')
      expect(row.querySelector('[data-state="error"]')).toBeNull()
      expect(screen.queryByText('主动中止（父发起）')).toBeNull()
      fireEvent.pointerEnter(row.parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getByText('主动中止（父发起）')).toBeTruthy()
      stopped.unmount()
    } finally {
      vi.useRealTimers()
    }

    // The parent's aggregate composition is the second hover-only line: the
    // fold's构成 stays visible instead of vanishing into a plain green.
    const parent = renderStatusRow({ completed: true, childComposition: { done: 1, stopped: 1, failed: 0 } })
    expect(screen.getByRole('treeitem').querySelector('[data-state="done"]')).not.toBeNull()
    expect(screen.getByText('子行结局：1 完成 · 1 主动中止 · 0 失败')).toBeTruthy()
    parent.unmount()

    // A running row drops both: the busy tier already says the stop was superseded.
    const running = renderStatusRow({ running: true, deliberateStop: true, childComposition: { done: 0, stopped: 1, failed: 0 } })
    expect(screen.queryByText('主动中止（父发起）')).toBeNull()
    expect(screen.queryByText('子行结局：0 完成 · 1 主动中止 · 0 失败')).toBeNull()
    running.unmount()

    // No deliberate stop, no composition line — a plain row stays as it was.
    const plain = renderStatusRow({ completed: true })
    expect(screen.queryByText('主动中止（父发起）')).toBeNull()
    expect(screen.queryByText(/子行结局/)).toBeNull()
    plain.unmount()
  })

  it('keeps the done dot lit whatever the read mark, with no row-end check (点名不改态, q4-readmark + 已阅视觉退役 1202)', () => {
    const marked = renderStatusRow({ completed: true, readMarked: true })
    let row = screen.getByRole('treeitem')
    // The signal dot keeps its cell; opening the row never clears it.
    expect(row.querySelector('[data-state="done"]')).not.toBeNull()
    // session-row-redesign-1202 ②#1: the row-end ✓ visual retired — the
    // readMark data field still flows (completionUnread / acknowledge
    // untouched), it just paints nothing on the row anymore.
    expect(screen.queryByLabelText('已读')).toBeNull()
    marked.unmount()

    const fresh = renderStatusRow({ completed: true })
    row = screen.getByRole('treeitem')
    expect(row.querySelector('[data-state="done"]')).not.toBeNull()
    expect(screen.queryByLabelText('已读')).toBeNull()
    fresh.unmount()
  })

  it('carries the done receipt’s 判据自证 on the hover card (件A, step2 §二)', () => {
    vi.useFakeTimers()
    try {
      const receipt = renderStatusRow({
        completed: true,
        deliverableReceipt: { verdict: 'pass', summary: 'commit 1a2b3c4; gates green', evidence: ['1a2b3c4', 'build:lib'] },
      })
      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getByText('commit 1a2b3c4; gates green')).toBeTruthy()
      expect(screen.getByText('1a2b3c4 · build:lib')).toBeTruthy()
      receipt.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps background jobs behind live activity and descendant activity', () => {
    const runningFirst = renderStatusRow({ running: true, activeJobCount: 3 })
    const row = screen.getByRole('treeitem')
    expect(row.firstElementChild?.querySelector('[data-state="ongoing"]')).not.toBeNull()
    expect(row.firstElementChild?.querySelector('[data-status-glyph]')).toBeNull()
    expect(screen.getByText('3 个后台任务运行中')).toBeTruthy()
    runningFirst.unmount()

    const subagentsFirst = renderStatusRow({ runningSubagentCount: 1, activeJobCount: 3 })
    expect(screen.getByRole('treeitem').firstElementChild?.querySelector('[data-status-glyph]')).toBeNull()
    expect(screen.getByText('3 个后台任务运行中')).toBeTruthy()
    subagentsFirst.unmount()
  })

  it('ranks the wake-up mark over the busy arrangements, and both ahead of the unread completion (statusdot-chain-order-1123)', () => {
    // 2026-11-23 改序: 💤 > 子代理 > 后台. The sleep mark takes the seat while
    // the losing job roster stays visible as a secondary line.
    const all = renderStatusRow({ completed: true, activeJobCount: 1, pendingWakeup: true })
    const cell = screen.getByRole('treeitem').firstElementChild
    expect(cell?.querySelector('[data-status-glyph="wakeup"]')).not.toBeNull()
    expect(cell?.querySelector('[data-state="ongoing"]')).toBeNull()
    expect(cell?.querySelector('[data-state="done"]')).toBeNull()
    expect(screen.getByText('待唤醒')).toBeTruthy()
    expect(screen.getByText('1 个后台任务运行中')).toBeTruthy()
    all.unmount()

    // 后台任务仍压过未查看完成（§3.8 绿点被旁路压制语义零改）。
    const jobsOverGreen = renderStatusRow({ completed: true, activeJobCount: 1 })
    const jobsCell = screen.getByRole('treeitem').firstElementChild
    expect(jobsCell?.querySelector('[data-state="ongoing"]')).not.toBeNull()
    expect(jobsCell?.querySelector('[data-busy-count="1"]')).not.toBeNull()
    expect(jobsCell?.querySelector('[data-state="done"]')).toBeNull()
    jobsOverGreen.unmount()

    const wakeOverGreen = renderStatusRow({ completed: true, pendingWakeup: true })
    expect(screen.getByRole('treeitem').firstElementChild?.querySelector('[data-status-glyph="wakeup"]')).not.toBeNull()
    wakeOverGreen.unmount()
  })

  it('puts a stopped failed turn over the busy arrangements, and 待裁 over the failure (statusdot-chain-order-1123)', () => {
    // 失败×子代理共现显红：旁路在跑绝不盖住红点。
    const failedSub = renderStatusRow({ completed: true, completionOutcome: 'failed', runningSubagentCount: 2 })
    let cell = screen.getByRole('treeitem').firstElementChild
    expect(cell?.querySelector('[data-state="error"]')).not.toBeNull()
    expect(cell?.querySelector('[data-state="ongoing"]')).toBeNull()
    // 副态半边 (#statusdot-gap-A-1029)：输家副态在悬停/朗读面仍可见。
    expect(screen.getByText('2 个子智能体运行中')).toBeTruthy()
    failedSub.unmount()

    // 失败×后台共现显红。
    const failedJob = renderStatusRow({ completed: true, completionOutcome: 'failed', activeJobCount: 1 })
    cell = screen.getByRole('treeitem').firstElementChild
    expect(cell?.querySelector('[data-state="error"]')).not.toBeNull()
    expect(cell?.querySelector('[data-state="ongoing"]')).toBeNull()
    expect(screen.getByText('1 个后台任务运行中')).toBeTruthy()
    failedJob.unmount()

    // 💤×旁路共现显 💤，旁路计数降为副态。
    const wakeBusy = renderStatusRow({ pendingWakeup: true, runningSubagentCount: 1, activeJobCount: 2 })
    cell = screen.getByRole('treeitem').firstElementChild
    expect(cell?.querySelector('[data-status-glyph="wakeup"]')).not.toBeNull()
    expect(cell?.querySelector('[data-state="ongoing"]')).toBeNull()
    expect(screen.getByText('待唤醒')).toBeTruthy()
    expect(screen.getByText('1 个子智能体运行中')).toBeTruthy()
    expect(screen.getByText('2 个后台任务运行中')).toBeTruthy()
    wakeBusy.unmount()

    // 在跑显转圈：失败分支带 `!running` 闸，自身在跑的重跑仍戴灰环。
    const reRun = renderStatusRow({ completed: true, completionOutcome: 'failed', running: true })
    cell = screen.getByRole('treeitem').firstElementChild
    expect(cell?.querySelector('[data-state="ongoing"]')).not.toBeNull()
    expect(cell?.querySelector('[data-state="error"]')).toBeNull()
    reRun.unmount()

    // 待裁压失败：待裁 ⟹ 开轮，黄点当仁不让，红点与旁路全降副态/缺席。
    const pendingFailed = renderStatusRow({
      pendingInteraction: 'question', completed: true, completionOutcome: 'failed', runningSubagentCount: 1,
    })
    cell = screen.getByRole('treeitem').firstElementChild
    expect(cell?.querySelector('[data-state="warning"]')).not.toBeNull()
    expect(cell?.querySelector('[data-state="error"]')).toBeNull()
    expect(cell?.querySelector('[data-state="ongoing"]')).toBeNull()
    expect(screen.getByText('等待回答')).toBeTruthy()
    expect(screen.getByText('1 个子智能体运行中')).toBeTruthy()
    pendingFailed.unmount()
  })

  it('shows a clean completed row carrying a live background job as work, never as error (假红·行面腿 statusdot-falsered-1214)', () => {
    // The 2026-12-14 incident shape at the row face: durable clean + job
    // alive must read as the ongoing gear with its count, and the ✕ stays
    // out. The falseness itself is refuted upstream in ui-session (its
    // fixtures live in ui-session.client.spec.ts); this pins the half the
    // user actually saw — 红灯 must not appear over running background work
    // when no failure fact exists.
    const clean = renderStatusRow({ completed: true, activeJobCount: 1 })
    const cell = screen.getByRole('treeitem').firstElementChild
    expect(cell?.querySelector('[data-state="error"]')).toBeNull()
    expect(cell?.querySelector('[data-state="ongoing"]')).not.toBeNull()
    expect(cell?.querySelector('[data-busy-count="1"]')).not.toBeNull()
    expect(screen.getByText('1 个后台任务运行中')).toBeTruthy()
    clean.unmount()
  })

  it('labels the completed reminder New completion in English', () => {
    const view = renderStatusRow({ completed: true }, tEn)
    expect(screen.getByText('New completion')).toBeTruthy()
    view.unmount()
  })

  it('shows descendant activity without describing an idle parent as running', () => {
    vi.useFakeTimers()
    try {
      const node: SessionNode = {
        id: sid('owner'), title: 'Delegating', blank: false, running: false,
        runningSubagentCount: 2, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
      }
      render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
      const row = screen.getByRole('treeitem')
      expect(row.querySelector('[data-state="ongoing"]')).not.toBeNull()
      expect(screen.getByText('2 个子智能体运行中')).toBeTruthy()
      expect(screen.queryByText('进行中')).toBeNull()

      fireEvent.pointerEnter(row.parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getAllByText('2 个子智能体运行中')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps descendant activity secondary while the parent is running', () => {
    vi.useFakeTimers()
    try {
      const node: SessionNode = {
        id: sid('owner'), title: 'Delegating', blank: false, running: true,
        runningSubagentCount: 1, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
      }
      render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
      const row = screen.getByRole('treeitem')
      expect(row.querySelectorAll('[data-state="ongoing"]')).toHaveLength(1)
      expect(screen.getByText('进行中')).toBeTruthy()
      expect(screen.getByText('1 个子智能体运行中')).toBeTruthy()

      fireEvent.pointerEnter(row.parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getAllByText('进行中')).toHaveLength(2)
      expect(screen.getAllByText('1 个子智能体运行中')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps child activity as a secondary status while user attention is primary', () => {
    const node: SessionNode = {
      id: sid('owner'), title: 'Needs input', blank: false, pendingInteraction: 'question',
      running: false, runningSubagentCount: 1, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
    }
    render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
    const row = screen.getByRole('treeitem')
    expect(row.querySelector('[data-state="warning"]')).not.toBeNull()
    expect(row.querySelector('[data-state="ongoing"]')).toBeNull()
    expect(screen.getByText('等待回答')).toBeTruthy()
    expect(screen.getByText('1 个子智能体运行中')).toBeTruthy()
  })

  it('shows the green unread dot on an unread search result row', () => {
    render(<SearchResultItem
      result={{
        id: sid('result'), title: 'Done', workspace: 'Workspace', running: false,
        runningSubagentCount: 0, completed: true, failed: false, archived: false,
      }}
      currentId={undefined} onOpen={vi.fn()} onUnarchive={vi.fn()}
      useSessionAccess={allowAllAccess.useSessionAccess} t={t}
    />)
    expect(screen.getByRole('treeitem').querySelector('[data-state="done"]')).not.toBeNull()
  })

  it('shows the jobs badge on a search result row and keeps its roster while shown', () => {
    const release = vi.fn()
    const watchSessionJobs = vi.fn(() => release)
    const view = render(<SearchResultItem
      result={{
        id: sid('result-jobs'), title: 'Busy', workspace: 'Workspace', running: false,
        runningSubagentCount: 0, completed: false, archived: false, activeJobCount: 1,
      }}
      currentId={undefined} onOpen={vi.fn()} onUnarchive={vi.fn()}
      useSessionAccess={allowAllAccess.useSessionAccess}
      watchSessionJobs={watchSessionJobs} t={t}
    />)
    expect(screen.getByRole('treeitem').querySelector('[data-busy-count="1"]')).not.toBeNull()
    expect(screen.getByText('1 个后台任务运行中')).toBeTruthy()
    expect(watchSessionJobs).toHaveBeenCalledWith(sid('result-jobs'))
    view.unmount()
    expect(release).toHaveBeenCalledOnce()
  })

  it('workspace row menu opens on the ellipsis, renames, and shows the danger delete row', () => {
    const openMenu = vi.fn()
    const renderFactorySlot = vi.fn(renderMenuButton)
    const onToggle = vi.fn()
    const group: GroupNode = {
      key: 'project', workspaceId: wid('project'), cwd: '/projects/project', createdAt: 0, label: 'Project',
      sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: false, containsCurrent: false, sessions: [],
    }
    const target = { kind: 'workspace', value: { workspaceId: wid('project'), path: '/projects/project', displayTitle: 'Project' } } as const
    const view = render(<ProjectRowItem group={group} onToggle={onToggle} onCreate={vi.fn()}
      useContextMenu={contextMenuHook(openMenu)} renderFactorySlot={renderFactorySlot} t={t} />)
    fireEvent.contextMenu(screen.getByRole('treeitem'), { clientX: 36, clientY: 48 })
    expect(openMenu).toHaveBeenLastCalledWith(target, { x: 36, y: 48 })
    expect(renderFactorySlot).toHaveBeenLastCalledWith('contextMenu.button', {
      target, label: '工作区“Project”的操作', className: rowCss.iconButton,
    })
    expect(onToggle).not.toHaveBeenCalled()
    view.rerender(<ProjectRowItem group={group} onToggle={onToggle} onCreate={vi.fn()} t={t}
      useContextMenuTarget={select => select(target)} />)
    expect(screen.getByRole('treeitem').className).toContain(rowCss.menuOpen)
  })

  it('workspace row offers only the actions its Workspace access snapshot allows', () => {
    const group: GroupNode = {
      key: 'project', workspaceId: wid('project'), cwd: '/projects/project', createdAt: 0, label: 'Project',
      sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: false, containsCurrent: false, sessions: [],
    }
    const allowed = new Set<string>(['workspace/rename'])
    const useWorkspaceAccess = vi.fn((_workspaceId: WorkspaceId, endpoint: string) => allowed.has(endpoint))
    const drag = { start: vi.fn(), end: vi.fn() }
    const props = {
      group, onToggle: vi.fn(), onCreate: vi.fn(), drag, t,
    }
    const view = render(<ProjectRowItem {...props} useWorkspaceAccess={useWorkspaceAccess} />)
    expect(useWorkspaceAccess).toHaveBeenCalledWith(wid('project'), 'session/create')
    // Mutations stay gated while the menu remains available for file-manager and plugin actions.
    expect(screen.queryByRole('button', { name: '在“Project”中新建会话' })).toBeNull()
    expect(screen.getByRole('treeitem').getAttribute('draggable')).toBe('false')
    expect(screen.getByRole('button', { name: '工作区“Project”的操作' })).toBeTruthy()
    allowed.clear()
    view.rerender(<ProjectRowItem {...props} useWorkspaceAccess={useWorkspaceAccess} />)
    expect(screen.getByRole('button', { name: '工作区“Project”的操作' })).toBeTruthy()

    // Every answer allowed restores the button, the full menu, and the drag handle.
    for (const endpoint of ['session/create', 'workspace/rename', 'workspace/delete', 'workspace/insertBefore']) {
      allowed.add(endpoint)
    }
    view.rerender(<ProjectRowItem {...props} useWorkspaceAccess={useWorkspaceAccess} />)
    expect(screen.getByRole('treeitem').getAttribute('draggable')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: '在“Project”中新建会话' }))
    expect(props.onCreate).toHaveBeenCalledExactlyOnceWith(props.group.workspaceId)
  })

  it('ungrouped bucket offers no New Session and asks no access', () => {
    const group: GroupNode = {
      key: 'ungrouped', workspaceId: undefined, cwd: undefined, createdAt: undefined, label: '',
      sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: false, containsCurrent: false, sessions: [],
    }
    const useWorkspaceAccess = vi.fn(() => true)
    render(<ProjectRowItem group={group} onToggle={vi.fn()} onCreate={vi.fn()} t={t}
      useWorkspaceAccess={useWorkspaceAccess} />)
    expect(useWorkspaceAccess).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /新建会话/ })).toBeNull()
    expect(fireEvent.contextMenu(screen.getByRole('treeitem'))).toBe(true)
  })

  it('session row drags and renames from its title only while its access snapshot allows each', () => {
    const node: SessionNode = {
      id: sid('s1'), title: 'One', blank: false, running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
    }
    const drag: RowDragProps = {
      active: false, marker: null, start: vi.fn(), end: vi.fn(), hover: vi.fn(), drop: vi.fn(),
    }
    const onRenameRequest = vi.fn()
    const useSessionAccess = vi.fn((_sessionId: SessionId, _endpoint: string) => false)
    const view = render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} drag={drag}
      onRenameRequest={onRenameRequest} useSessionAccess={useSessionAccess} t={t} />)
    expect(useSessionAccess).toHaveBeenCalledWith(sid('s1'), 'session/rename')
    expect(useSessionAccess).toHaveBeenCalledWith(sid('s1'), 'workspace/insertSessionBefore')
    // Without reorder access the row still drags its Session to other drop targets, as a copy only.
    expect(screen.getByRole('treeitem').getAttribute('draggable')).toBe('true')
    const transfer = { effectAllowed: '', setData: vi.fn(), setDragImage: vi.fn() }
    fireEvent.dragStart(screen.getByRole('treeitem'), { dataTransfer: transfer })
    expect(transfer.effectAllowed).toBe('copy')
    expect(transfer.setData.mock.calls).toEqual([['application/x-dsh-session', 's1']])
    expect(drag.start).not.toHaveBeenCalled()
    dragEnd(screen.getByRole('treeitem'))
    fireEvent.doubleClick(screen.getByText('One'))
    expect(onRenameRequest).not.toHaveBeenCalled()

    view.rerender(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} drag={drag}
      onRenameRequest={onRenameRequest} useSessionAccess={() => true} t={t} />)
    expect(screen.getByRole('treeitem').getAttribute('draggable')).toBe('true')
    // A browser rename arms on the first press and fires on the double-click; the helper states both.
    realDoubleClick(screen.getByText('One'))
    expect(onRenameRequest).toHaveBeenCalledWith(sid('s1'), 'One')
  })

  it('workspace hover card shows its details and copies the full directory path', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn(async () => {})
    const restoreClipboard = installClipboard(writeText)
    try {
      const group: GroupNode = {
        key: 'project', workspaceId: wid('project'), cwd: '/projects/project', createdAt: 0, label: 'Project',
        sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: false, containsCurrent: false, sessions: [],
      }
      render(<ProjectRowItem group={group} onToggle={vi.fn()} onCreate={vi.fn()} t={t} />)
      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      // Card body: full title + cwd + absolute creation time.
      expect(screen.getAllByText('Project')).toHaveLength(2)
      expect(screen.getByText('/projects/project')).toBeTruthy()
      expect(screen.getByText(/^创建于 \d+年\d+月\d+日 /)).toBeTruthy()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '复制: /projects/project' })) })
      expect(writeText).toHaveBeenCalledWith('/projects/project')
      expect(screen.getByRole('status').textContent).toBe('已复制')
    } finally {
      restoreClipboard()
      vi.useRealTimers()
    }
  })

  it.each(['hover', 'focus'] as const)('keeps workspace details alongside the new Session tooltip on %s', (trigger) => {
    vi.useFakeTimers()
    try {
      const group: GroupNode = {
        key: 'project', workspaceId: wid('project'), cwd: '/projects/project', createdAt: 0, label: 'Project',
        sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: false, containsCurrent: false, sessions: [],
      }
      render(<ProjectRowItem group={group} onToggle={vi.fn()} onCreate={vi.fn()} t={t} />)
      const row = screen.getByRole('treeitem')
      const create = screen.getByRole('button', { name: '在“Project”中新建会话' })
      fireEvent.pointerEnter(row.parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getByText('/projects/project')).toBeTruthy()

      if (trigger === 'hover') {
        fireEvent.pointerEnter(create)
        act(() => { vi.advanceTimersByTime(500) })
      } else {
        fireEvent.keyDown(document, { key: 'Tab' })
        fireEvent.focus(create)
      }
      expect(screen.getByRole('tooltip').textContent).toBe('新会话')
      expect(screen.getByText('/projects/project')).toBeTruthy()

      if (trigger === 'hover') fireEvent.pointerLeave(create, { relatedTarget: row })
      else fireEvent.blur(create, { relatedTarget: row })
      expect(screen.queryByRole('tooltip')).toBeNull()
      expect(screen.getByText('/projects/project')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows workspace details and the tooltip when the pointer first enters its new Session action', () => {
    vi.useFakeTimers()
    try {
      const group: GroupNode = {
        key: 'project', workspaceId: wid('project'), cwd: '/projects/project', createdAt: 0, label: 'Project',
        sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: false, containsCurrent: false, sessions: [],
      }
      render(<ProjectRowItem group={group} onToggle={vi.fn()} onCreate={vi.fn()} t={t} />)
      const row = screen.getByRole('treeitem')
      const create = screen.getByRole('button', { name: '在“Project”中新建会话' })
      fireEvent.pointerEnter(row.parentElement as HTMLElement)
      fireEvent.pointerEnter(create)
      act(() => { vi.advanceTimersByTime(1000) })
      expect(screen.getByRole('tooltip').textContent).toBe('新会话')
      expect(screen.getByText('/projects/project')).toBeTruthy()

      fireEvent.pointerLeave(create, { relatedTarget: row })
      expect(screen.queryByRole('tooltip')).toBeNull()
      expect(screen.getByText('/projects/project')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('workspace hover card shows a POSIX home descendant as ~ and still copies the full path', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn(async () => {})
    const restoreClipboard = installClipboard(writeText)
    try {
      const group: GroupNode = {
        key: 'project', workspaceId: wid('project'), cwd: '/home/u/Documents/project', createdAt: 0, label: 'Project',
        sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: false, containsCurrent: false, sessions: [],
      }
      render(<ProjectRowItem group={group} home="/home/u" onToggle={vi.fn()} onCreate={vi.fn()} t={t} />)
      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getByText('~/Documents/project')).toBeTruthy()
      expect(screen.queryByText('/home/u/Documents/project')).toBeNull()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '复制: /home/u/Documents/project' })) })
      expect(writeText).toHaveBeenCalledWith('/home/u/Documents/project')
    } finally {
      restoreClipboard()
      vi.useRealTimers()
    }
  })

  it('workspace hover card without a directory omits the path and copy action', async () => {
    vi.useFakeTimers()
    try {
      const group: GroupNode = {
        key: 'project', workspaceId: wid('project'), cwd: undefined, createdAt: 0, label: 'Project',
        sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: false, containsCurrent: false, sessions: [],
      }
      render(<ProjectRowItem group={group} home="/home/u" onToggle={vi.fn()} onCreate={vi.fn()} t={t} />)
      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getAllByText('Project')).toHaveLength(2)
      expect(screen.getByText(/^创建于 \d+年\d+月\d+日 /)).toBeTruthy()
      expect(screen.queryByRole('button', { name: /^复制:/ })).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('workspace hover card leaves a Windows path verbatim', async () => {
    vi.useFakeTimers()
    try {
      const group: GroupNode = {
        key: 'project', workspaceId: wid('project'), cwd: 'C:\\Users\\u\\project', createdAt: 0, label: 'Project',
        sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: false, containsCurrent: false, sessions: [],
      }
      render(<ProjectRowItem group={group} home="C:\\Users\\u" onToggle={vi.fn()} onCreate={vi.fn()} t={t} />)
      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getByText('C:\\Users\\u\\project')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ungrouped bucket renders no workspace menu', () => {
    const group: GroupNode = {
      key: '', workspaceId: undefined, cwd: undefined, createdAt: undefined, label: 'Ungrouped',
      sessionCount: 0, queuedRed: 0, queuedYellow: 0, stoppedCount: 0, expanded: false, containsCurrent: false, sessions: [],
    }
    render(<ProjectRowItem group={group} onToggle={vi.fn()} onCreate={vi.fn()} t={t} />)
    expect(screen.queryByRole('button', { name: /工作区/ })).toBeNull()
  })

  it('blank New Session rows carry no menu, no time label, and no hover-card time', () => {
    vi.useFakeTimers()
    try {
      const node: SessionNode = {
        id: sid('s-blank'), title: 'ignored', blank: true, running: false,
        runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
      }
      const rendered = vi.fn()
      const renderSlot: RowRenderSlot = (name: RowSlotName, owner: object, opts?: object) => {
        rendered(name, owner, opts)
        return null
      }
      render(<SessionNodeItem node={node} currentId={node.id} now={0} onOpen={vi.fn()} renderSlot={renderSlot} t={t} />)
      // The placeholder has no content yet: no "..." menu (the menu list is
      // never asked), no "now" stamp. FORK dsh-local (blank-row-archive-1026):
      // the hover strip still renders so archive can dismiss the placeholder,
      // and its owner share flags the row blank.
      expect(screen.queryByRole('button', { name: /会话.*的操作/ })).toBeNull()
      expect(rendered).toHaveBeenCalledExactlyOnceWith(
        'sidebar.workspaces.session.row.action',
        { sessionId: node.id, displayTitle: 'ignored', blank: true }, undefined,
      )
      expect(screen.queryByText('刚刚')).toBeNull()
      // The hover card keeps title + status but drops the timestamp line.
      const wrapper = screen.getByRole('treeitem').parentElement as HTMLElement
      fireEvent.pointerEnter(wrapper)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getAllByText('新会话').length).toBeGreaterThanOrEqual(2)
      expect(screen.getByText('空闲')).toBeTruthy()
      expect(screen.queryByText('刚刚')).toBeNull()
      expect(screen.getByText('空闲').closest('[role="button"]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  describe('Session hover-card working directory', () => {
    const located: SessionNode = {
      id: sid('s-cwd'), title: 'Located', blank: false, running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
      cwd: '/home/u/project',
    }
    function hoverCard(node: SessionNode): void {
      render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} home="/home/u" t={t} />)
      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
    }
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it('shows a home-rooted directory as ~', () => {
      hoverCard(located)
      expect(screen.getByText('~/project')).toBeTruthy()
    })

    it('omits the line when the Host reports no directory', () => {
      const { cwd: _cwd, ...withoutCwd } = located
      hoverCard(withoutCwd)
      expect(screen.getAllByText('Located')).toHaveLength(2)
      expect(screen.queryByText(/project/)).toBeNull()
    })

    it('shows the directory on a blank New Session card', () => {
      hoverCard({ ...located, blank: true })
      expect(screen.getAllByText('新会话')).toHaveLength(2)
      expect(screen.getByText('~/project')).toBeTruthy()
    })
  })

  it('session hover card shows the session id under the title and copies title with id', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn(async () => {})
    const restoreClipboard = installClipboard(writeText)
    try {
      const node: SessionNode = {
        id: sid('s-idline'), title: 'With id', blank: false, running: false,
        runningSubagentCount: 0, completed: false, updatedAt: 0, pinned: false, archived: false,
      }
      render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      // The id line hangs directly off the card title, above every other line.
      const id = screen.getByText('s-idline')
      expect(id.previousElementSibling?.textContent).toBe('With id')
      // Clicking the card copies title and id together, one per line.
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '复制: With id\ns-idline' })) })
      expect(writeText).toHaveBeenCalledWith('With id\ns-idline')
    } finally {
      restoreClipboard()
      vi.useRealTimers()
    }
  })

  it('renders the session menu only through the context-menu seat, and blank rows own no trigger', () => {
    const onOpen = vi.fn()
    const openMenu = vi.fn()
    const renderFactorySlot = vi.fn(renderMenuButton)
    const rendered = vi.fn()
    const renderSlot: RowRenderSlot = (name: RowSlotName, owner: object, opts?: object) => {
      const hookContext = opts !== undefined && 'hookContext' in opts ? opts.hookContext : undefined
      rendered(name, owner, hookContext)
      return null
    }
    const node: SessionNode = {
      id: sid('s1'), title: 'One', blank: false, running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
    }
    render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={onOpen} renderSlot={renderSlot}
      renderFactorySlot={renderFactorySlot} t={t} />)

    // The row renders no menu list inline: the session menu lives in the
    // context-menu overlay and the row only offers its factory trigger
    // (merge对账 2026-11-28 — fork's inline ⋯ Menu retired with the upstream system).
    expect(rendered).not.toHaveBeenCalledWith('sidebar.workspaces.session.menu.item', expect.anything())
    expect(rendered).toHaveBeenCalledWith(
      'sidebar.workspaces.session.row.action', { sessionId: node.id, displayTitle: 'One', blank: false }, undefined,
    )
    expect(renderFactorySlot).toHaveBeenLastCalledWith('contextMenu.button', {
      target: { kind: 'session', value: { sessionId: node.id, displayTitle: 'One' } },
      label: '会话“One”的操作', className: rowCss.iconButton,
    })
    expect(onOpen).not.toHaveBeenCalled()
    cleanup()
    openMenu.mockClear()
    renderFactorySlot.mockClear()
    render(<SessionNodeItem node={{ ...node, blank: true }} currentId={sid('other')} now={0} onOpen={onOpen}
      useContextMenu={contextMenuHook(openMenu)} renderFactorySlot={renderFactorySlot} t={t} />)
    fireEvent.contextMenu(screen.getByRole('treeitem'))
    expect(openMenu).not.toHaveBeenCalled()
    expect(renderFactorySlot).not.toHaveBeenCalled()
  })

  it('renders the row action list inside the actions area after the menu trigger', () => {
    const onOpen = vi.fn()
    const onQuick = vi.fn()
    const renderSlot: RowRenderSlot = (name: RowSlotName) => name === 'sidebar.workspaces.session.row.action'
      ? (
        <button type="button" aria-label="Quick action" onClick={(e) => { e.stopPropagation(); onQuick() }} />
      )
      : null
    const node: SessionNode = {
      id: sid('s1'), title: 'One', blank: false, running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
    }
    render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={onOpen} renderSlot={renderSlot} t={t} />)
    const trigger = screen.getByRole('button', { name: '会话“One”的操作' })
    const quick = screen.getByRole('button', { name: 'Quick action' })
    const actionsArea = trigger.closest('[class*="rowActions"]')
    expect(actionsArea).not.toBeNull()
    expect(actionsArea?.contains(quick)).toBe(true)
    expect(trigger.compareDocumentPosition(quick) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(quick)
    expect(onQuick).toHaveBeenCalledOnce()
    expect(onOpen).not.toHaveBeenCalled()
  })

  it.each([400, 800])('keeps the preview available when hovering More at %dms', (dwell) => {
    vi.useFakeTimers()
    try {
      const node: SessionNode = {
        id: sid('more-hover'), title: 'More hover', blank: false, running: false,
        runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
      }
      render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
      const row = screen.getByRole('treeitem')
      const title = screen.getByText('More hover')
      const more = screen.getByRole('button', { name: '会话“More hover”的操作' })
      fireEvent.pointerEnter(row)
      act(() => { vi.advanceTimersByTime(dwell) })
      fireEvent(title, new MouseEvent('pointerout', { bubbles: true, relatedTarget: more }))
      fireEvent(more, new MouseEvent('pointerover', { bubbles: true, relatedTarget: title }))
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getByRole('button', { name: '复制: More hover\nmore-hover' })).toBeTruthy()
      fireEvent.click(more)
      expect(screen.queryByRole('button', { name: '复制: More hover\nmore-hover' })).toBeNull()
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  it.each([0, 400, 800])('keeps card dwell independent of the action tooltip (%dms)', (dwell) => {
    vi.useFakeTimers()
    try {
      const node: SessionNode = {
        id: sid('action-hover'), title: 'Action hover', blank: false, running: false,
        runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
      }
      const renderSlot: RowRenderSlot = (name: RowSlotName) => name === 'sidebar.workspaces.session.row.action'
        ? <Tooltip label="Archive" delayMs={500}><button type="button" aria-label="Archive" /></Tooltip>
        : null
      const { rerender } = render(<SessionNodeItem node={node} currentId={undefined} now={0}
        onOpen={vi.fn()} renderSlot={renderSlot} t={t} />)
      const row = screen.getByRole('treeitem')
      const title = screen.getByText('Action hover')
      const archive = screen.getByRole('button', { name: 'Archive' })
      const card = () => screen.queryByRole('button', { name: '复制: Action hover\naction-hover' })
      fireEvent.pointerEnter(row)
      act(() => { vi.advanceTimersByTime(dwell) })
      if (dwell === 800) expect(card()).not.toBeNull()

      fireEvent(title, new MouseEvent('pointerout', { bubbles: true, relatedTarget: archive }))
      fireEvent(archive, new MouseEvent('pointerover', { bubbles: true, relatedTarget: title }))
      if (dwell === 800) expect(card()).not.toBeNull()
      act(() => { vi.advanceTimersByTime(499) })
      expect(screen.queryByRole('tooltip')).toBeNull()
      if (dwell === 0) expect(card()).toBeNull()
      else expect(card()).not.toBeNull()
      act(() => { vi.advanceTimersByTime(1) })
      expect(screen.getByRole('tooltip').textContent).toBe('Archive')
      if (dwell === 0) expect(card()).toBeNull()
      else expect(card()).not.toBeNull()
      act(() => { vi.advanceTimersByTime(300) })
      expect(card()).not.toBeNull()

      fireEvent(archive, new MouseEvent('pointerout', { bubbles: true, relatedTarget: title }))
      fireEvent(title, new MouseEvent('pointerover', { bubbles: true, relatedTarget: archive }))
      rerender(<SessionNodeItem node={{ ...node, running: true }} currentId={undefined} now={0}
        onOpen={vi.fn()} renderSlot={renderSlot} t={t} />)
      act(() => { vi.advanceTimersByTime(1000) })
      expect(screen.queryByRole('tooltip')).toBeNull()
      expect(card()).not.toBeNull()

      fireEvent.pointerLeave(row, { relatedTarget: document.body })
      act(() => { vi.advanceTimersByTime(300) })
      fireEvent.pointerEnter(row, { relatedTarget: document.body })
      act(() => { vi.advanceTimersByTime(799) })
      expect(card()).toBeNull()
      act(() => { vi.advanceTimersByTime(1) })
      expect(card()).not.toBeNull()
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  it('shows the hover card after the dwell and suppresses it while the row menu is open', () => {
    vi.useFakeTimers()
    try {
      const node: SessionNode = {
        id: sid('s1'), title: 'Hovered', blank: false, running: true,
        runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
      }
      const view = render(<SessionNodeItem node={node} currentId={undefined} now={60_000} onOpen={vi.fn()} t={t} />)
      const wrapper = screen.getByRole('treeitem').parentElement as HTMLElement
      fireEvent.pointerEnter(wrapper)
      act(() => { vi.advanceTimersByTime(800) })
      // Card body: full title + relative time + running status.
      expect(screen.getAllByText('Hovered')).toHaveLength(2)
      expect(screen.getByText('1分钟前')).toBeTruthy()
      expect(screen.getAllByText('进行中')).toHaveLength(2)
      fireEvent.pointerLeave(wrapper)
      // Menu open (disabled=true) suppresses the card for the same hover.
      view.rerender(<SessionNodeItem node={node} currentId={undefined} now={60_000} onOpen={vi.fn()} t={t}
        useContextMenuTarget={select => select({ kind: 'session', value: { sessionId: node.id, displayTitle: node.title } })} />)
      fireEvent.pointerEnter(wrapper)
      act(() => { vi.advanceTimersByTime(1000) })
      expect(screen.queryByText('1分钟前')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['approval', '等待审批', '待审批'],
    ['plan-review', '计划待审', '计划待审'],
    ['question', '等待回答', '待回答'],
  ] as const)('shows %s as warning and replaces the row time', (pendingInteraction, label, compactLabel) => {
    vi.useFakeTimers()
    try {
      const node: SessionNode = {
        id: sid(pendingInteraction), title: 'Needs input', blank: false,
        pendingInteraction, running: true, runningSubagentCount: 0, completed: false, failed: false,
        updatedAt: 0, pinned: false, archived: false,
      }
      const view = render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
      const row = screen.getByRole('treeitem')
      const title = screen.getByText('Needs input').parentElement as HTMLElement
      expect(row.querySelector('[data-state="warning"]')).toBeTruthy()
      expect(row.querySelector('[data-state="ongoing"]')).toBeNull()
      expect(row.textContent).toContain(label)
      // The compact label replaces the time inside the resting strip, which now
      // follows the row's home label (title → home label → time).
      expect(title.nextElementSibling?.nextElementSibling?.querySelector('[class*="time"]')?.textContent)
        .toBe(compactLabel)
      expect(row.querySelector('[class*="time"]')?.getAttribute('aria-hidden')).toBe('true')
      expect(row.textContent).not.toContain('刚刚')

      view.rerender(<SessionNodeItem node={{ ...node, running: false }} currentId={undefined} now={0}
        onOpen={vi.fn()} t={t} />)
      expect(screen.getByRole('treeitem').querySelector('[data-state="warning"]')).toBeTruthy()

      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getAllByText(label).length).toBeGreaterThanOrEqual(2)
      expect(screen.getByText('刚刚')).toBeTruthy()
      expect(document.querySelectorAll('[data-state="warning"]')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows only the running spinner while a running row holds continued question cards (B″ 灯改真)', () => {
    const node: SessionNode = {
      id: sid('question-leftover'), title: 'Working', blank: false,
      pendingInteraction: 'question', pendingQuestionContinued: true,
      running: true, runningSubagentCount: 0, completed: false, failed: false,
      updatedAt: 0, pinned: false, archived: false,
    }
    render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
    const row = screen.getByRole('treeitem')
    expect(row.querySelector('[data-state="ongoing"]')).toBeTruthy()
    expect(row.querySelector('[data-state="warning"]')).toBeNull()
    expect(screen.queryByText('等待回答')).toBeNull()
    expect(screen.queryByText('待回答')).toBeNull()
    // The row time still shows: only a leading warning seat replaces it, so
    // its presence pins that no 等人 seat took the leading cell.
    expect(row.textContent).toContain('刚刚')
  })

  it('keeps the 等人 seat for a stopped row holding continued question cards', () => {
    const node: SessionNode = {
      id: sid('question-idle'), title: 'Waiting', blank: false,
      pendingInteraction: 'question', pendingQuestionContinued: true,
      running: false, runningSubagentCount: 0, completed: false, failed: false,
      updatedAt: 0, pinned: false, archived: false,
    }
    render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
    const row = screen.getByRole('treeitem')
    expect(row.querySelector('[data-state="warning"]')).toBeTruthy()
    expect(screen.getByText('等待回答')).toBeTruthy()
  })

  it.each([
    ['approval', 'Approval'],
    ['plan-review', 'Plan review'],
    ['question', 'Answer'],
  ] as const)('uses the compact English %s row label', (pendingInteraction, compactLabel) => {
    const node: SessionNode = {
      id: sid(pendingInteraction), title: 'Needs input', blank: false,
      pendingInteraction, running: false, runningSubagentCount: 0, completed: false, failed: false,
      updatedAt: 0, pinned: false, archived: false,
    }
    render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={tEn} />)
    const row = screen.getByRole('treeitem')
    expect(row.querySelector('[class*="time"]')?.textContent).toBe(compactLabel)
    expect(screen.getByText(compactLabel).getAttribute('aria-hidden')).toBe('true')
    expect(row.textContent).not.toContain('now')
  })

  it('idle hover card shows the Idle status line', () => {
    vi.useFakeTimers()
    try {
      const node: SessionNode = {
        id: sid('s1'), title: 'Quiet', blank: false, running: false,
        runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
      }
      render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getByText('空闲').parentElement?.querySelector('[data-state="idle"]')).not.toBeNull()
      expect(screen.getAllByText('刚刚')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('completed hover card shows the New completion status line', () => {
    vi.useFakeTimers()
    try {
      const node: SessionNode = {
        id: sid('s1'), title: 'Done', blank: false, running: false,
        runningSubagentCount: 0, completed: true, failed: false, updatedAt: 0, pinned: false, archived: false,
      }
      render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      // Row's visually-hidden reminder label plus the hover card's status line.
      expect(screen.getAllByText('有新完成')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('archived hover card replaces the resting status with the archived line but keeps live activity', () => {
    vi.useFakeTimers()
    try {
      const node: SessionNode = {
        id: sid('s1'), title: 'Stored', blank: false, running: false,
        runningSubagentCount: 0, completed: true, failed: false, updatedAt: 0, pinned: false, archived: true,
      }
      const { rerender } = render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      // Row indicator label plus the hover card's archived line; the idle
      // resting status would restate the same inactivity and stays out.
      expect(screen.getAllByText('已归档')).toHaveLength(1)
      expect(screen.queryByText('空闲')).toBeNull()
      expect(screen.queryByText('未读')).toBeNull()

      // Live activity on an archived session still shows beside the line.
      rerender(<SessionNodeItem node={{ ...node, running: true }} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
      expect(screen.getAllByText('进行中').length).toBeGreaterThan(0)
      expect(screen.getAllByText('已归档')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('draggable row wires start/end and gates hover/drop on an active same-group drag', () => {
    const node: SessionNode = {
      id: sid('s1'), title: 'Drag me', blank: false, running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
    }
    const inactive = dragProps()
    const { rerender } = render(
      <SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} drag={inactive} t={t} />,
    )
    const row = screen.getByRole('treeitem')
    stubRect(row)
    expect(row.getAttribute('draggable')).toBe('true')
    fireEvent.dragStart(row, { dataTransfer })
    expect(inactive.start).toHaveBeenCalledOnce()
    // Inactive drag: hover and drop are rejected.
    fireEvent.dragOver(row, { dataTransfer })
    fireEvent.drop(row, { dataTransfer })
    expect(inactive.hover).not.toHaveBeenCalled()
    expect(inactive.drop).not.toHaveBeenCalled()
    dragEnd(row)
    expect(inactive.end).toHaveBeenCalledExactlyOnceWith(false)
    // A copy accepted by another drop target tells the owner to discard the marker.
    fireEvent.dragStart(row, { dataTransfer })
    dragEnd(row, 'copy')
    expect(inactive.end).toHaveBeenLastCalledWith(true)

    const active = dragProps({ active: true, marker: 'before' })
    rerender(
      <SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} drag={active} t={t} />,
    )
    stubRect(screen.getByRole('treeitem'))
    // Top half hovers/drops 'before'; bottom half 'after' (row mid = 117).
    fireDrag(screen.getByRole('treeitem'), 'dragOver', 105)
    expect(active.hover).toHaveBeenCalledWith('before')
    fireDrag(screen.getByRole('treeitem'), 'dragOver', 130)
    expect(active.hover).toHaveBeenCalledWith('after')
    fireDrag(screen.getByRole('treeitem'), 'drop', 130)
    expect(active.drop).toHaveBeenCalledWith('after')

    const after = dragProps({ active: true, marker: 'after' })
    rerender(
      <SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} drag={after} t={t} />,
    )
    expect(screen.getByRole('treeitem').className).toMatch(/dropAfter/)
  })

  it('keeps a pinned row draggable with no row-end pin marker (置顶标记随 1202 面①退役)', () => {
    const node: SessionNode = {
      id: sid('s1'), title: 'Pinned', blank: false, running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: true, archived: false,
    }
    const view = render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()}
      drag={dragProps()} t={t} />)
    const row = screen.getByRole('treeitem')
    // Reorderable within the pinned block; the browser gates the targets.
    expect(row.getAttribute('draggable')).toBe('true')
    // The row-end 📌 marker retired with session-row-redesign-1202 face①:
    // the pin verb keeps only its context-menu seat, the row paints no marker.
    expect(screen.queryByRole('img', { name: '已置顶' })).toBeNull()

    view.rerender(<SessionNodeItem node={{ ...node, pinned: false }} currentId={undefined} now={0} onOpen={vi.fn()}
      drag={dragProps()} t={t} />)
    expect(screen.queryByRole('img', { name: '已置顶' })).toBeNull()
  })

  it.each(['blank', 'archived'] as const)('ignores child drag end on a %s Session row', (state) => {
    const drag = dragProps({ active: true, marker: 'before' })
    render(<SessionNodeItem node={{
      id: sid('not-draggable'), title: 'Not draggable', blank: state === 'blank', running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: state === 'archived',
    }} currentId={undefined} now={0} onOpen={vi.fn()} drag={drag} t={t} />)
    const row = screen.getByRole('treeitem')
    expect(row.getAttribute('draggable')).toBe('false')
    dragEnd(row.firstElementChild!)
    dragEnd(row)
    expect(drag.end).not.toHaveBeenCalled()
  })

  it('marks an archived row and blocks dragging it', () => {
    const node: SessionNode = {
      id: sid('s1'), title: 'Stored', blank: false, running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: true, archived: true,
    }
    render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()}
      drag={dragProps()} t={t} />)
    const row = screen.getByRole('treeitem')
    expect(row.className).toMatch(/archived/)
    expect(row.getAttribute('draggable')).toBe('false')
    // No leading marker: the grayed row alone carries the archived look, and
    // the pin marker stays off an archived row.
    expect(screen.queryByRole('img', { name: '已归档' })).toBeNull()
    expect(screen.queryByRole('img', { name: '已置顶' })).toBeNull()
    expect(row.getAttribute('aria-description')).toBe('已归档对话暂时无法查看，请取消归档后查看')
  })

  it('double-clicking the title asks for the rename dialog with the current title, but not on a blank row', () => {
    const onRenameRequest = vi.fn()
    const onOpen = vi.fn()
    const node: SessionNode = {
      id: sid('s1'), title: 'Named', blank: false, running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
    }
    const view = render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={onOpen}
      onRenameRequest={onRenameRequest} t={t} />)
    realDoubleClick(screen.getByText('Named'))
    expect(onRenameRequest).toHaveBeenCalledWith(node.id, 'Named')
    expect(onOpen).toHaveBeenCalledWith(node.id)

    // A blank placeholder has no content to rename: double-click is inert.
    view.rerender(<SessionNodeItem node={{ ...node, blank: true }} currentId={undefined} now={0}
      onOpen={onOpen} onRenameRequest={onRenameRequest} t={t} />)
    realDoubleClick(screen.getByText('新会话'))
    expect(onRenameRequest).toHaveBeenCalledOnce()
  })

  it('does not rename when the first click of the pair only activated the window', () => {
    const onRenameRequest = vi.fn()
    const onOpen = vi.fn()
    const node: SessionNode = {
      id: sid('s1'), title: 'Named', blank: false, running: false,
      runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
    }
    render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={onOpen}
      onRenameRequest={onRenameRequest} t={t} />)
    const title = screen.getByText('Named')
    // macOS delivers only the second press of a window-activating pair.
    fireEvent.mouseDown(title, { detail: 2 })
    fireEvent.click(title, { detail: 2 })
    fireEvent.doubleClick(title)
    expect(onOpen).toHaveBeenCalledWith(node.id)
    expect(onRenameRequest).not.toHaveBeenCalled()

    // A press seen before the window lost focus does not arm the next pair.
    fireEvent.mouseDown(title, { detail: 1 })
    fireEvent.blur(window)
    fireEvent.mouseDown(title, { detail: 2 })
    fireEvent.doubleClick(title)
    expect(onRenameRequest).not.toHaveBeenCalled()

    // One armed press renames once.
    realDoubleClick(title)
    fireEvent.mouseDown(title, { detail: 2 })
    fireEvent.doubleClick(title)
    expect(onRenameRequest).toHaveBeenCalledOnce()
  })

  it('flags an archived content-search result', () => {
    const result: SearchResultNode = {
      id: sid('result'), title: 'Old result', workspace: 'Workspace context',
      running: false, runningSubagentCount: 0, completed: false, failed: false, archived: true,
    }
    render(<SearchResultItem result={result} currentId={undefined}
      onOpen={vi.fn()} onUnarchive={vi.fn()} useSessionAccess={allowAllAccess.useSessionAccess} t={t} />)
    const row = screen.getByRole('treeitem')
    expect(row.className).toMatch(/archived/)
    // No leading marker: the grayed row alone carries the archived look.
    expect(screen.queryByRole('img', { name: '已归档' })).toBeNull()
  })
})

describe('session row decoration seats', () => {
  /**
   * Stand-in occupant: the real one lives in ui-schedule, which this package
   * must not import. The share's owner type covers every key it declares, so
   * the spy takes a bare object and reads the row seats' Session identity from
   * it; a key without one renders nothing.
   */
  function seatSpy(): RowRenderSlot {
    return vi.fn((key: RowSlotName, owner: object) => {
      if (!('sessionId' in owner) || typeof owner.sessionId !== 'string') return null
      return <span key={key} data-seat={key} data-owner={owner.sessionId} />
    })
  }

  const idle: SessionNode = {
    id: sid('idle'), title: 'Idle Session', blank: false, running: false,
    runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
  }

  function renderRow(node: SessionNode, renderSlot: RowRenderSlot) {
    return render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()}
      renderSlot={renderSlot} t={t} />)
  }

  it.each([false, true])('offers a resident trailing seat after the action strip on archived=%s rows', (archived) => {
    const renderSlot = seatSpy()
    const view = renderRow({ ...idle, archived, pinned: !archived }, renderSlot)
    const icon = view.container.querySelector('[data-seat="sidebar.session.row.trailing"]')!
    expect(renderSlot).toHaveBeenCalledWith('sidebar.session.row.trailing', { sessionId: idle.id })
    // The seat rides its own fifth segment: a sibling AFTER the action strip
    // and outside the hover-swapped `.rowResting`, so a hover that hides the
    // time strip never hides it (换内容不挪列).
    expect(icon.parentElement?.className).toContain('rowTrailing')
    expect(icon.parentElement?.previousElementSibling?.className).toContain('rowActions')
    // The time stays in the resting strip ahead of the swap pair…
    expect(view.container.querySelector('[class*="rowResting"] [class*="time"]')?.textContent).toBe('刚刚')
    // …and no row-end pin marker follows the seat anymore (retired, face①).
    expect(screen.queryByRole('img', { name: '已置顶' })).toBeNull()
    view.rerender(<SessionNodeItem node={{ ...idle, blank: true }} currentId={undefined} now={0}
      onOpen={vi.fn()} renderSlot={renderSlot} t={t} />)
    expect(view.container.querySelector('[data-seat="sidebar.session.row.trailing"]')).toBeNull()
  })

  it('holds the resting row to a constant segment list with one resident trailing seat (五段恒定, session-row-redesign-1202 ②)', () => {
    const renderSlot = seatSpy()
    const SEGMENTS = ['slot', 'title', 'homeLabel', 'rowResting', 'rowActions', 'rowTrailing']
    const segmentsOf = (container: HTMLElement): string[] => {
      const row = container.querySelector('[role="treeitem"]')!
      return [...row.children].map((child) => {
        const cls = child.className
        return SEGMENTS.find(name => cls.includes(name)) ?? cls
      })
    }
    // The resting row is always: leading cell · title · home · time strip ·
    // action strip · resident trailing seat. The retired riders (✓ read mark,
    // 📌 pin marker, archive lamp, preview banner) used to graft conditional
    // children onto the strip — flipping every one of those flags must leave
    // the segment list byte-identical.
    const view = renderRow(idle, renderSlot)
    expect(segmentsOf(view.container)).toEqual(SEGMENTS)
    view.rerender(<SessionNodeItem node={{ ...idle, readMarked: true, pinned: true }}
      currentId={undefined} now={0} onOpen={vi.fn()} renderSlot={renderSlot} t={t} />)
    expect(segmentsOf(view.container)).toEqual(SEGMENTS)
    view.rerender(<SessionNodeItem node={{ ...idle, readMarked: true, pinned: true, archived: true }}
      currentId={undefined} now={0} onOpen={vi.fn()} renderSlot={renderSlot} t={t} />)
    expect(segmentsOf(view.container)).toEqual(SEGMENTS)
    // The resting strip's only child is the time cell — no empty or half-empty
    // conditional slot survives inside the swap pair.
    const resting = view.container.querySelector('[class*="rowResting"]')!
    expect(resting.children).toHaveLength(1)
    expect(String(resting.firstElementChild?.className)).toContain('time')
    // The seat lives in the trailing segment, never inside the swapped pair…
    const seat = view.container.querySelector('[data-seat="sidebar.session.row.trailing"]')!
    expect(seat.parentElement?.className).toContain('rowTrailing')
    expect(seat.closest('[class*="rowResting"]')).toBeNull()
    expect(seat.closest('[class*="rowActions"]')).toBeNull()
    // …and a blank placeholder drops the content segments outright rather
    // than rendering any of them empty (无空槽: absent, not blank-boxed).
    view.rerender(<SessionNodeItem node={{ ...idle, blank: true }} currentId={undefined} now={0}
      onOpen={vi.fn()} renderSlot={renderSlot} t={t} />)
    expect(segmentsOf(view.container)).toEqual(['slot', 'title', 'rowActions'])
    expect(view.container.querySelector('[class*="rowResting"]')).toBeNull()
    expect(view.container.querySelector('[class*="rowTrailing"]')).toBeNull()
  })

  it('静息行尾 = 分组章 + 档位钮两常驻（无空槽无条件位，abcd-1206 分期3）', () => {
    const renderSlot = seatSpy()
    const view = renderRow(idle, renderSlot)
    const pair = () => [...(view.container.querySelector('[class*="rowTrailing"]')?.children ?? [])]
    // 恒双 = 亮分组章（ABCD 色章, data-tier）+ 暗档位钮（trailing seat 槽位）：
    // 静息行上恰好两员、次序章在前钮在后。章经 Menu 的 inline-flex 根落位
    // （hero 同款结构），断言穿透根查章本体。
    const chipOf = (member: Element | undefined): HTMLElement | null =>
      member?.querySelector<HTMLElement>('[data-attention-chip]') ?? null
    expect(pair()).toHaveLength(2)
    expect(chipOf(pair()[0])?.getAttribute('data-tier')).toMatch(/^[ABCD]$/)
    // 分组章 = 可点 button（abcd-tier-ui-1209 迭代前是 role="img" 纯 span，选不了档）。
    expect(chipOf(pair()[0])?.tagName).toBe('BUTTON')
    expect(pair()[1]?.getAttribute('data-seat')).toBe('sidebar.session.row.trailing')
    // 无条件位：翻遍行旗（归档/置顶/已读/失败/运行中）恒是这两员——
    // 行尾出现第三个常驻控件或任一员条件性消失 = 打回。
    // 元素逐个按 SessionNode 上下文类型检查（联合数组会把字面量 `true` 拓宽成 boolean）。
    const flagFlips: readonly SessionNode[] = [
      { ...idle, archived: true },
      { ...idle, pinned: true },
      { ...idle, readMarked: true },
      { ...idle, failed: true },
      { ...idle, running: true },
    ]
    for (const node of flagFlips) {
      view.rerender(<SessionNodeItem node={node} currentId={undefined} now={0}
        onOpen={vi.fn()} renderSlot={renderSlot} t={t} />)
      expect(pair()).toHaveLength(2)
      expect(chipOf(pair()[0])?.getAttribute('data-tier')).toMatch(/^[ABCD]$/)
      expect(pair()[1]?.getAttribute('data-seat')).toBe('sidebar.session.row.trailing')
    }
    // 空行整段不渲染（无空槽 = absent，不是空盒；与五段恒定断言同口径）。
    view.rerender(<SessionNodeItem node={{ ...idle, blank: true }} currentId={undefined} now={0}
      onOpen={vi.fn()} renderSlot={renderSlot} t={t} />)
    expect(view.container.querySelector('[class*="rowTrailing"]')).toBeNull()
  })

  it('分组章可点选档（abcd-tier-ui-1209：四档菜单 + 单写者 + 不开行）', () => {
    vi.mocked(setSessionAttentionTier).mockClear()
    vi.mocked(setSessionAttentionTier).mockResolvedValue(true)
    const renderSlot = seatSpy()
    const onOpen = vi.fn()
    const view = render(<SessionNodeItem node={idle} currentId={undefined} now={0}
      onOpen={onOpen} renderSlot={renderSlot} t={t} />)
    const chip = view.container.querySelector<HTMLButtonElement>('[data-attention-chip]')!
    expect(chip.tagName).toBe('BUTTON')
    expect(chip.getAttribute('aria-haspopup')).toBe('menu')
    expect(chip.getAttribute('aria-expanded')).toBe('false')
    expect(chip.getAttribute('data-tier')).toBe('C')
    fireEvent.click(chip)
    // 开四档菜单（档名 = 视图选项面板同款字母 label 口径）。
    expect(chip.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /^B$/ })).toBeTruthy()
    // 点章只开菜单：行的 onOpen 不被冒泡触发。
    expect(onOpen).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitem', { name: /^B$/ }))
    // 单写者：唯一一次写 = setSessionAttentionTier(id, 'B')（无 refresh 源 → 第三参 undefined）。
    expect(vi.mocked(setSessionAttentionTier)).toHaveBeenCalledExactlyOnceWith(idle.id, 'B', { source: 'ui-workspace/row-chip' })
    expect(view.container.querySelector('[role="menu"]')).toBeNull()
    expect(chip.getAttribute('aria-expanded')).toBe('false')
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('分组章 hover 不触发行 hover（abcd-tier-ui-1209：卡拦在章上、回行内容照常开）', () => {
    vi.useFakeTimers()
    try {
      const renderSlot = seatSpy()
      const view = render(<HoverCardGroup>
        <SessionNodeItem node={idle} currentId={undefined} now={0} onOpen={vi.fn()} renderSlot={renderSlot} t={t} />
      </HoverCardGroup>)
      const chip = view.container.querySelector('[data-attention-chip]')!
      const row = view.container.querySelector('[data-row-key^="session:"]')!
      // jsdom lacks PointerEvent; MouseEvent carries physical relatedTarget（同上方 dwell 用例）。
      const move = (from: Element, to: Element): void => {
        fireEvent(from, new MouseEvent('pointerout', { bubbles: true, relatedTarget: to }))
        fireEvent(to, new MouseEvent('pointerover', { bubbles: true, relatedTarget: from }))
      }
      // 悬停分组章满 800ms：行 hover 卡不开（triHover 拦截）。
      move(document.body, chip)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.queryAllByRole('button', { name: /^复制:/ })).toHaveLength(0)
      // 回行内容先清拦截旗（行内 pointerover，不涉 crossing），离行再进 ——
      // enter 此刻 disabled=false 才武装 dwell（HoverCard arm 在 onPointerEnter
      // 首行 `if (disabled) return`；2026-12-03 机制注：clears before the next
      // enter）。拦截只作用于章，不误伤行。
      move(chip, row)
      move(row, document.body)
      move(document.body, row)
      act(() => { vi.advanceTimersByTime(800) })
      expect(screen.getAllByRole('button', { name: /^复制:/ })).toHaveLength(1)
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  it('分组章 hover 拦截同源扩展（CSS :has ×4 + 菜单开钉行条 + JS closest ×2，abcd-tier-ui-1209）', () => {
    // jsdom 不级联样式表：直读源文本（行高 32px 用例同款先例）。
    const css = readFileSync('packages/client/ui-workspace/src/client/rows/Rows.module.css', 'utf8')
    // 行 hover 四条规则都同时排开档位钮与分组章。
    expect(css.match(/:not\(:has\(\[data-fsm-tri\]:hover, \[data-attention-chip\]:hover\)\)/g)).toHaveLength(4)
    // 分组章菜单开（aria-expanded）时行条钉住 = managed-menu 同款通道（strip / resting / title 恰 3 条）。
    expect(css.match(/\.sessionRow:has\(\[data-attention-chip\]\[aria-expanded='true'\]\)/g)).toHaveLength(3)
    // JS 侧 pointerover / pointerenter 同源扩展（拦 marquee + hover 卡）。
    const src = readFileSync('packages/client/ui-workspace/src/client/rows/Rows.tsx', 'utf8')
    expect(src.match(/closest\('\[data-fsm-tri\], \[data-attention-chip\]'\)/g)).toHaveLength(2)
  })

  it('行高 32px 零变（分组章自持尺寸、不改行高，abcd-1206 分期3）', () => {
    // jsdom 不级联样式表：直读 Rows.module.css 源文本 —— 行高规则仍是 32px
    // （零变），分组章带自己的高度（chip 自持）而非借行高撑位。
    // jsdom 下 import.meta.url 非 file scheme，按仓根相对路径读（vitest cwd = 仓根；
    // 同 alert-inbox-badge.client.spec.tsx 先例）.
    const css = readFileSync('packages/client/ui-workspace/src/client/rows/Rows.module.css', 'utf8')
    const rowBlocks = [...css.matchAll(/\.sessionRow\s*\{[^}]*\}/g)].map(match => match[0])
    expect(rowBlocks.some(block => /height:\s*32px/.test(block))).toBe(true)
    const chipBlocks = [...css.matchAll(/\.tierChip\s*\{[^}]*\}/g)].map(match => match[0])
    expect(chipBlocks).toHaveLength(1)
    expect(/height:\s*\d+px/.test(chipBlocks[0]!)).toBe(true)
  })

  it('opens a focused row with Enter or Space without handling its action buttons', () => {
    const onOpen = vi.fn()
    render(<SessionNodeItem node={idle} currentId={undefined} now={0} onOpen={onOpen} t={t} />)
    const row = screen.getByRole('treeitem')
    expect(row.tabIndex).toBe(0)
    fireEvent.keyDown(row, { key: 'ArrowDown' })
    expect(onOpen).not.toHaveBeenCalled()
    fireEvent.keyDown(row, { key: 'Enter' })
    fireEvent.keyDown(row, { key: ' ' })
    expect(onOpen.mock.calls).toEqual([[idle.id], [idle.id]])
    fireEvent.keyDown(screen.getByRole('button', { name: '会话“Idle Session”的操作' }), { key: 'Enter' })
    expect(onOpen).toHaveBeenCalledTimes(2)
  })

  it.each(['Enter', ' '])('leaves modified %j available to global shortcuts', (key) => {
    const onOpen = vi.fn()
    render(<SessionNodeItem node={idle} currentId={undefined} now={0} onOpen={onOpen} t={t} />)
    const row = screen.getByRole('treeitem')
    for (const modifiers of [
      { altKey: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true },
      { ctrlKey: true, altKey: true, shiftKey: true },
    ]) {
      expect(fireEvent.keyDown(row, { key, ...modifiers })).toBe(true)
    }
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('walks focus along the rows with ArrowUp/ArrowDown without opening or selecting', () => {
    const onOpen = vi.fn()
    const nodes = (['a', 'b', 'c'] as const).map((key): SessionNode => (
      { ...idle, id: sid(key), title: `Row ${key}` }
    ))
    render(
      <div role="tree" aria-label="sessions">
        {nodes.map(node => (
          <SessionNodeItem key={node.id} node={node} currentId={undefined} now={0} onOpen={onOpen} t={t} />
        ))}
      </div>,
    )
    const rows = screen.getAllByRole('treeitem')
    const [first, second, third] = [rows[0]!, rows[1]!, rows[2]!]
    first.focus()
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(second)
    fireEvent.keyDown(second, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(third)
    // The ends hold: focus neither wraps nor escapes the list. Key events land
    // on the focused row, the way a real keyboard delivers them.
    fireEvent.keyDown(third, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(third)
    fireEvent.keyDown(third, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(second)
    fireEvent.keyDown(second, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(first)
    // A 案: focus walked, the session never opened, selection never followed.
    expect(onOpen).not.toHaveBeenCalled()
    expect(screen.getAllByRole('treeitem').map(row => row.getAttribute('aria-selected')))
      .toEqual(['false', 'false', 'false'])
    // Arrows with a modifier stay available to the global shortcuts registry.
    expect(fireEvent.keyDown(first, { key: 'ArrowDown', ctrlKey: true })).toBe(true)
    expect(document.activeElement).toBe(first)
  })

  it('jumps focus to the ends of the row list with Home/End without opening or selecting', () => {
    const onOpen = vi.fn()
    const nodes = (['a', 'b', 'c'] as const).map((key): SessionNode => (
      { ...idle, id: sid(key), title: `Row ${key}` }
    ))
    render(
      <div role="tree" aria-label="sessions">
        {nodes.map(node => (
          <SessionNodeItem key={node.id} node={node} currentId={undefined} now={0} onOpen={onOpen} t={t} />
        ))}
      </div>,
    )
    const rows = screen.getAllByRole('treeitem')
    const [first, , third] = [rows[0]!, rows[1]!, rows[2]!]
    rows[1]!.focus()
    fireEvent.keyDown(rows[1]!, { key: 'Home' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'End' })
    expect(document.activeElement).toBe(third)
    // The ends hold: focus neither wraps nor escapes the list.
    fireEvent.keyDown(third, { key: 'End' })
    expect(document.activeElement).toBe(third)
    fireEvent.keyDown(first, { key: 'Home' })
    expect(document.activeElement).toBe(first)
    // The jump moves focus only: nothing opened, selection never followed.
    expect(onOpen).not.toHaveBeenCalled()
    expect(screen.getAllByRole('treeitem').map(row => row.getAttribute('aria-selected')))
      .toEqual(['false', 'false', 'false'])
    // Home/End with a modifier stay available to the global shortcuts registry.
    expect(fireEvent.keyDown(first, { key: 'Home', ctrlKey: true })).toBe(true)
    expect(document.activeElement).toBe(first)
  })

  it('offers the leading seat only while the row is idle, and no state dot beside it', () => {
    const renderSlot = seatSpy()
    const view = renderRow(idle, renderSlot)
    const row = screen.getByRole('treeitem')
    expect(row.querySelector('[data-seat="sidebar.session.row.leading"]')).toBeTruthy()
    expect(renderSlot).toHaveBeenCalledWith('sidebar.session.row.leading', { sessionId: idle.id })
    // Priority replacement: the idle row shows the clock seat INSTEAD of a dot.
    expect(row.querySelector('[data-state]')).toBeNull()
    // The seat sits in the leading 16px cell, before the clipped title: the
    // cell is the row's first element, the title follows the cell, then the
    // home label (collab step3 三元组) and the resting strip carrying the time.
    const assertPlacement = (): void => {
      const cell = screen.getByRole('treeitem')
        .querySelector('[data-seat="sidebar.session.row.leading"]')?.parentElement
      expect(cell?.previousElementSibling ?? null).toBeNull()
      expect(cell?.nextElementSibling?.textContent).toBe('Idle Session')
      expect(cell?.nextElementSibling?.nextElementSibling?.className).toContain('homeLabel')
      expect(cell?.nextElementSibling?.nextElementSibling?.nextElementSibling
        ?.querySelector('[class*="time"]')?.textContent).toBe('刚刚')
    }
    assertPlacement()
    // Rerender through the same row: the seat stays leading without the flat
    // list's own props, because the component has no view-specific branch.
    view.rerender(<SessionNodeItem node={idle} currentId={undefined} now={0} onOpen={vi.fn()}
      renderSlot={renderSlot} t={t} />)
    assertPlacement()
  })

  it.each<[string, SessionNode, string]>([
    ['an unviewed completion (new message)', { ...idle, completed: true }, 'done'],
    ['an unviewed failed stop', { ...idle, completed: true, completionOutcome: 'failed' as const }, 'error'],
    ['live activity', { ...idle, running: true }, 'ongoing'],
    ['a pending approval', { ...idle, pendingInteraction: 'approval' as const }, 'warning'],
    ['a running subagent', { ...idle, runningSubagentCount: 2 }, 'ongoing'],
  ])('replaces the leading seat with the %s dot', (_label, node, state) => {
    const renderSlot = seatSpy()
    renderRow(node, renderSlot)
    const row = screen.getByRole('treeitem')
    // The dot occupies the same leading cell the idle row gave the seat.
    const dotCell = row.firstElementChild
    expect(dotCell?.querySelector(`[data-state="${state}"]`)).toBeTruthy()
    expect(row.querySelector('[data-seat="sidebar.session.row.leading"]')).toBeNull()
    expect(renderSlot).not.toHaveBeenCalledWith('sidebar.session.row.leading', expect.anything())
  })

  it('replaces the seat with the wake-up glyph even though the row itself is idle', () => {
    const renderSlot = seatSpy()
    renderRow({ ...idle, pendingWakeup: true }, renderSlot)
    const row = screen.getByRole('treeitem')
    expect(row.firstElementChild?.querySelector('[data-status-glyph="wakeup"]')).toBeTruthy()
    expect(row.querySelector('[data-state]')).toBeNull()
    expect(row.querySelector('[data-seat="sidebar.session.row.leading"]')).toBeNull()
    expect(renderSlot).not.toHaveBeenCalledWith('sidebar.session.row.leading', expect.anything())
  })

  it('keeps the ringed last-known dot in the leading cell instead of offering the seat', () => {
    const renderSlot = seatSpy()
    renderRow({ ...idle, statusStale: true }, renderSlot)
    const row = screen.getByRole('treeitem')
    // 未知不吞已知 (q5): even the confirmed-nothing dot holds the cell while
    // ringed — the unreadable overlays, never vacates, the known.
    expect(row.firstElementChild?.querySelector('[data-state="idle"]')).toBeTruthy()
    expect(row.firstElementChild?.querySelector('[data-stale-kind="connection"]')).toBeTruthy()
    expect(row.querySelector('[data-seat="sidebar.session.row.leading"]')).toBeNull()
    expect(renderSlot).not.toHaveBeenCalledWith('sidebar.session.row.leading', expect.anything())
  })

  it('keeps the row job roster current while mounted and releases it on unmount', () => {
    const release = vi.fn()
    const watchSessionJobs = vi.fn(() => release)
    const view = render(<SessionNodeItem
      node={idle} currentId={undefined} now={0} onOpen={vi.fn()}
      renderSlot={renderNoRowEntries} watchSessionJobs={watchSessionJobs} t={t}
    />)
    expect(watchSessionJobs).toHaveBeenCalledWith(idle.id)
    view.unmount()
    expect(release).toHaveBeenCalledOnce()
  })

  it.each<[string, SessionNode]>([
    ['an idle archived row', { ...idle, archived: true }],
    ['an archived row with live activity', { ...idle, archived: true, running: true }],
    ['an archived row with a pending approval', { ...idle, archived: true, pendingInteraction: 'approval' as const }],
  ])('keeps the leading cell blank on %s: no status dot and no seat', (_label, node) => {
    const renderSlot = seatSpy()
    renderRow(node, renderSlot)
    const row = screen.getByRole('treeitem')
    // The archived rule: the grayed row carries the archived look and its live
    // status stays on the hover card alone, so the cell holds neither marker.
    expect(row.querySelector('[data-state]')).toBeNull()
    expect(row.querySelector('[data-seat="sidebar.session.row.leading"]')).toBeNull()
    expect(renderSlot).not.toHaveBeenCalledWith('sidebar.session.row.leading', expect.anything())
  })

  it('never offers the seat for a provisional blank row', () => {
    const renderSlot = seatSpy()
    renderRow({ ...idle, blank: true }, renderSlot)
    expect(renderSlot).not.toHaveBeenCalledWith('sidebar.session.row.leading', expect.anything())
  })

  it('renders the schedule section between the relative time and the trailing status line', () => {
    vi.useFakeTimers()
    try {
      const renderSlot = seatSpy()
      renderRow(idle, renderSlot)
      // The row's leading seat draws first; the hover seat joins it when the
      // card opens, so the card section is selected by its data attribute.
      expect(renderSlot).toHaveBeenCalledWith('sidebar.session.row.leading', { sessionId: idle.id })
      fireEvent.pointerEnter(screen.getByRole('treeitem').parentElement as HTMLElement)
      act(() => { vi.advanceTimersByTime(800) })
      expect(renderSlot).toHaveBeenCalledWith('sidebar.session.row.hover', { sessionId: idle.id })
      const section = document.querySelector('[data-seat="sidebar.session.row.hover"]')
      expect(section).toBeTruthy()
      // hover-sessionclass-1121: the priority/attributes placeholder block is
      // gone — the hover seat follows the relative time directly, ahead of the
      // trailing status line, and neither placeholder class renders anywhere.
      expect(section?.previousElementSibling?.textContent).toBe('刚刚')
      expect(section?.nextElementSibling?.textContent).toBe('空闲')
      expect(document.querySelector('[class*="hoverAttributes"]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

it.each([['未命名', t], ['Untitled', tEn]])('labels unnamed history as %s', (label, translate) => {
  const node: SessionNode = { id: sid('unnamed'), title: '', blank: false, running: false,
    runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false }
  const onRenameRequest = vi.fn()
  render(<SessionNodeItem node={node} currentId={node.id} now={0} onOpen={vi.fn()}
    renderSlot={() => null} onRenameRequest={onRenameRequest} t={translate} />)
  expect(screen.getByText(label)).toBeTruthy()
  realDoubleClick(screen.getByText(label))
  expect(onRenameRequest).toHaveBeenCalledWith(node.id, '')
})

it.each([['未命名', t], ['Untitled', tEn]])('labels unnamed search results as %s', (label, translate) => {
  const result: SearchResultNode = { id: sid('unnamed-search'), title: '', workspace: 'Project',
    running: false, runningSubagentCount: 0, completed: false, failed: false, archived: false }
  const onOpen = vi.fn()
  render(<SearchResultItem result={result} currentId={undefined} onOpen={onOpen}
    onUnarchive={vi.fn()} useSessionAccess={allowAllAccess.useSessionAccess} t={translate} />)
  fireEvent.click(screen.getByText(label))
  expect(onOpen).toHaveBeenCalledWith(result.id)
})

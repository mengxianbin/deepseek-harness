// @vitest-environment jsdom
/**
 * managed-inventory-1130 分期④ 红窗 + 判据③ 行渲染路径断言:
 * the per-row `POST /api/dsh-session-archive/managed` side channel was retired
 * by session-row-redesign-1202 §七 face② — the row renders 档位 from the
 * `session/list` summary projections (freezeControl/sessionClass) and the
 * trailing seat that hosts FsmTriStateButton, never from a per-row fetch.
 * Red window: sever that channel (fetch rejects every managed-route call) and
 * the row must still render, with zero managed-route requests and no
 * 归档托管 loading/unreadable face anywhere in the DOM (that face is what
 * "unreadable physically gone" means at the row level).
 */
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { ComponentProps, ReactNode } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { allowAllAccess, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import { SessionNodeItem as SessionNodeItemComponent } from '../src/client/rows/Rows.tsx'
import type { SessionNode } from '../src/client/tree.ts'
import { zh } from '../src/client/locales.ts'
import { renderMenuButton } from './menu-button.tsx'

afterEach(cleanup)
beforeEach(() => { vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(any-hover: hover)' })) })
afterEach(() => { vi.unstubAllGlobals() })

const t = makeTranslate(zh, commonZh) as never
const sid = (id: string) => id as SessionId

type RowSlotName =
  | 'sidebar.workspaces.session.menu.item'
  | 'sidebar.workspaces.session.row.action'
  | 'sidebar.session.row.trailing'
  | 'sidebar.session.row.leading'
  | 'sidebar.session.row.hover'
type RowRenderSlot = PropsRenderSlots<RowSlotName>['renderSlot']

const MANAGED_ROUTE = '/api/dsh-session-archive/managed'

/** The managed side channel: every call is recorded and rejected (severed). */
function severManagedChannel(): { calls: string[] } {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn((input: unknown) => {
    const url = String(input)
    calls.push(url)
    if (url.includes(MANAGED_ROUTE)) return Promise.reject(new Error('side channel severed'))
    return Promise.resolve(new Response(null, { status: 204 }))
  }))
  return { calls }
}

/** The resident trailing seat the row-end 档位 button (FsmTriStateButton) rides. */
function trailingSeat(): RowRenderSlot {
  return vi.fn((key: RowSlotName, owner: object) => {
    if (key !== 'sidebar.session.row.trailing') return null
    if (!('sessionId' in owner) || typeof owner.sessionId !== 'string') return null
    return <span key={key} data-seat={key} data-owner={owner.sessionId} />
  })
}

type SlotlessSessionProps =
  | 'renderSlot' | 'onRenameRequest' | 'renderFactorySlot'
  | 'useContextMenuTarget' | 'useSessionAccess' | 'useContextMenu'

type NodeItemCompProps = ComponentProps<typeof SessionNodeItemComponent>

type SessionNodeItemProps = Omit<NodeItemCompProps, SlotlessSessionProps> & Partial<Pick<NodeItemCompProps, SlotlessSessionProps>>

function SessionNodeItem({ renderSlot = trailingSeat(), ...props }: SessionNodeItemProps): ReactNode {
  return <SessionNodeItemComponent {...props} renderSlot={renderSlot} onRenameRequest={props.onRenameRequest ?? (() => {})}
    useContextMenu={props.useContextMenu ?? contextMenuHook()} renderFactorySlot={props.renderFactorySlot ?? renderMenuButton}
    useContextMenuTarget={props.useContextMenuTarget ?? (select => select(null))}
    useSessionAccess={props.useSessionAccess ?? allowAllAccess.useSessionAccess} />
}

function renderRow(node: SessionNode): ReturnType<typeof render> {
  return render(<SessionNodeItem node={node} currentId={undefined} now={0} onOpen={vi.fn()} t={t} />)
}

const base: SessionNode = {
  id: sid('managed-red-window'), title: 'Red window row', blank: false, running: false,
  runningSubagentCount: 0, completed: false, failed: false, updatedAt: 0, pinned: false, archived: false,
}

describe('session row × severed managed side channel (managed-inventory-1130 分期④)', () => {
  it('renders the row and its trailing 档位 seat with zero managed-route fetches and no 归档托管 face', () => {
    const { calls } = severManagedChannel()
    const view = renderRow(base)

    // The row itself renders: treeitem + title + the resident trailing seat
    // that hosts the row-end three-state 档位 button.
    expect(screen.getByRole('treeitem')).toBeTruthy()
    expect(screen.getByText('Red window row')).toBeTruthy()
    expect(view.container.querySelector('[data-seat="sidebar.session.row.trailing"]')).toBeTruthy()

    // 判据③ 行侧逐行 POST 有界: the retired per-row channel is never dialed —
    // no row render may reach for /api/dsh-session-archive/managed.
    expect(calls.filter(url => url.includes(MANAGED_ROUTE))).toEqual([])

    // 红窗: no 归档托管 loading/unreadable face exists in the DOM, so a
    // severed channel cannot surface as a row-level failure state.
    expect(document.body.textContent ?? '').not.toMatch(/归档托管/)
  })

  it('keeps the same guarantees on an archived row (the row the retired per-row face once served)', () => {
    const { calls } = severManagedChannel()
    const view = renderRow({ ...base, archived: true })

    expect(screen.getByRole('treeitem')).toBeTruthy()
    expect(screen.getByText('Red window row')).toBeTruthy()
    expect(view.container.querySelector('[data-seat="sidebar.session.row.trailing"]')).toBeTruthy()
    expect(calls.filter(url => url.includes(MANAGED_ROUTE))).toEqual([])
    expect(document.body.textContent ?? '').not.toMatch(/归档托管/)
  })

  it('never surfaces the retired 归档托管 locale keys from the row path', () => {
    severManagedChannel()
    renderRow(base)

    // The locale table still carries the keys (kept for the archive card
    // context), but the row must not render hint/loading/unreadable/menu text.
    expect(zh['actions.managed.hint']).toContain('归档托管')
    for (const needle of ['actions.managed.loading', 'actions.managed.unknown', 'actions.managed.hint', 'actions.managed.menuTitle']) {
      const text = (zh as Record<string, string>)[needle] ?? ''
      const stripped = text.replace(/\{[a-z]+\}/g, '')
      expect(document.body.textContent ?? '').not.toContain(stripped)
    }
    expect(document.body.textContent ?? '').not.toMatch(/托管/)
  })
})

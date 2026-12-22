// @vitest-environment jsdom
/** Existing Session actions receive the captured owner and one dismissal context. */
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ComponentProps } from 'react'
import { SessionMenu } from '../src/client/session-actions/SessionMenu.tsx'
import { brandString } from '@deepseek-ai/dsh-brand'

afterEach(cleanup)
it('ignores other targets and forwards close requests from legacy Session actions', () => {
  const dismiss = vi.fn()
  const slot = vi.fn((_slot: string, _owner: unknown, _options?: { hookContext?: unknown }) => null)
  const renderSlot = slot as ComponentProps<typeof SessionMenu>['renderSlot']
  const view = render(<SessionMenu target={{ kind: 'image', value: { url: 'blob:image' } }} dismiss={dismiss} renderSlot={renderSlot} />)
  expect(slot).not.toHaveBeenCalled()
  view.rerender(<SessionMenu target={{ kind: 'session', value: { sessionId: brandString<SessionId>('captured'), displayTitle: 'Captured' } }} dismiss={dismiss} renderSlot={renderSlot} />)
  expect(slot.mock.calls[0]?.[1]).toEqual({ sessionId: 'captured', displayTitle: 'Captured' })
  const [open, setOpen] = slot.mock.calls[0]?.[2]?.hookContext as readonly [boolean, (value: boolean) => void]
  expect(open).toBe(true)
  setOpen(true)
  expect(dismiss).not.toHaveBeenCalled()
  setOpen(false)
  expect(dismiss).toHaveBeenCalledOnce()
})

it('row-perm-triaxis-1221 拆分：legacy slot 只承载被捕获的 Session，冻/解动作不走这条旧扩展位', () => {
  const dismiss = vi.fn()
  const slot = vi.fn((_slot: string, _owner: unknown, _options?: { hookContext?: unknown }) => null)
  const renderSlot = slot as ComponentProps<typeof SessionMenu>['renderSlot']
  render(
    <SessionMenu
      target={{ kind: 'session', value: { sessionId: brandString<SessionId>('captured'), displayTitle: 'Captured' } }}
      dismiss={dismiss}
      renderSlot={renderSlot}
    />,
  )
  expect(slot).toHaveBeenCalledTimes(1)
  const [slotName, owner] = slot.mock.calls[0]!
  expect(slotName).toBe('sidebar.workspaces.session.menu.item')
  // 捕获对象的键面锁死：冻结/解冻动作已迁入结构化注册表的
  // `session.freeze-action` 段（context-menus.tsx 610 区），这条旧扩展位
  // 永远拿不到它们的 payload，也永远不会渲染或执行它们。
  expect(Object.keys(owner as object).sort()).toEqual(['displayTitle', 'sessionId'])
  expect(JSON.stringify(owner)).not.toMatch(/freeze|thaw/i)
})

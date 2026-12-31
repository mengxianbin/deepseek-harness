import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { MenuRegistry } from '@deepseek-ai/dsh-client-ui-context-menu/src/client/registry.ts'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { registerSessionMenus } from '../src/client/session-actions/context-menus.tsx'
import { bindFreezeSummary, resetFrozenStore } from '../src/client/session-actions/fsm-freeze.ts'
import { en, ja, zh } from '../src/client/locales.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { provideSessionStatus } from './session-status.client.ts'

function bench() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const registry = new MenuRegistry(vi.fn())
  onTestFinished(() => { registry.dispose() })
  ctx.provide('contextMenus', { register: registry.register.bind(registry) } as never)
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  locale.register('workspace', { en, zh }); locale.setLocale('en')
  const list = createSnapshotStore<WorkspaceSnapshot>({
    items: [], pinnedSessionIds: [], archivedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  })
  ctx.provide('workspaces', { list } as never)
  const status = provideSessionStatus(ctx)
  const permissions = new Map<string, ReturnType<typeof createSnapshotStore<boolean>>>()
  const access = (action: string) => {
    let source = permissions.get(action)
    if (source === undefined) { source = createSnapshotStore(true); permissions.set(action, source) }
    return source
  }
  ctx.provide('remoteAccess', { source: (_kind: string, _id: string, action: string) => access(action) } as never)
  const actions = { pinSession: vi.fn(), unpinSession: vi.fn(), archiveSession: vi.fn(), unarchiveSession: vi.fn(),
    forkSession: vi.fn(), requestSessionRename: vi.fn(), copySessionId: vi.fn(async () => {}), markSession: vi.fn(),
    // freeze-toast-1230: 失败反馈面（此前只 console.warn = 界面零反馈）。
    notify: vi.fn() }
  const fiber = ctx.plugin({ apply: (plugin: Context) => { registerSessionMenus(plugin, actions) } })
  const target = { kind: 'session' as const, value: { sessionId: brandString<SessionId>('background'), displayTitle: 'Background' } }
  const open = () => registry.resolve(target)
  return { ctx, fiber, registry, locale, list, status, access, actions, target, open }
}

/**
 * A session-list source carrying the freeze/class projections the fsm-freeze
 * fold reads — the face `bindFreezeSummary` binds so the freeze-action
 * section can be driven into its frozen branch.
 * @param rows - sessionId → its `projectionValues`.
 * @returns the minimal `FreezeSummarySource['list']` shape.
 */
function freezeList(rows: Readonly<Record<string, Record<string, unknown>>>): {
  getSnapshot(): SessionListState
  subscribe(listener: () => void): () => void
} {
  const state: SessionListState = {
    ids: Object.keys(rows).map(id => id as SessionId),
    byId: Object.fromEntries(Object.entries(rows).map(([id, projectionValues]) => [id, {
      id: id as SessionId, displayTitle: id, running: false, blank: false, updatedAt: 0, retainedBy: {},
      projectionValues,
    }])),
    phase: 'ready',
    projectionsBySession: {},
  }
  return { getSnapshot: () => state, subscribe: () => () => {} }
}

it('preserves built-in order, groups, icons, command identities, and captured action targets', async () => {
  const b = bench()
  await b.fiber.await()
  // The new freeze entry performs a real POST when selected — stub the write
  // face so the loop below exercises it without touching a host (node env).
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) })
  vi.stubGlobal('fetch', fetchMock)
  onTestFinished(() => { vi.unstubAllGlobals() })
  const menu = b.open()
  const views = menu.source.getSnapshot()
  expect(views.map(({ id, label, icon, commandId, separatorBefore, afterContent }) =>
    [id, label, icon !== undefined, commandId, separatorBefore, afterContent])).toEqual([
    ['session.pin/pin', 'Pin session', true, undefined, undefined, undefined],
    ['session.rename/rename', 'Rename', true, 'session.rename', undefined, undefined],
    ['session.read-state/mark', 'Mark as unread', true, 'session.toggleRead', undefined, undefined],
    ['session.fork/fork', 'Fork session', true, 'session.fork', undefined, undefined],
    ['session.id/copy', 'Copy Session ID', true, undefined, true, undefined],
    ['session.archive/archive', 'Archive session', true, 'session.archive', true, true],
    // row-perm-triaxis-1221 §二.3: the action zone rides alongside the archive
    // action (610 after 600) as its own separator section — no icon, no command.
    ['session.freeze-action/freeze', 'Freeze session', false, undefined, true, true],
  ])
  menu.dispose()
  for (const id of views.map(item => item.id)) b.open().select(id)
  expect(b.actions.pinSession).toHaveBeenCalledWith('background')
  expect(b.actions.requestSessionRename).toHaveBeenCalledWith('background', 'Background')
  expect(b.actions.markSession).toHaveBeenCalledWith('background', true)
  expect(b.actions.forkSession).toHaveBeenCalledWith('background')
  expect(b.actions.copySessionId).toHaveBeenCalledWith('background')
  expect(b.actions.archiveSession).toHaveBeenCalledWith('background')
  // Selecting the freeze entry is the ONE compound write (Q1 裁定).
  const freezeCall = fetchMock.mock.calls.find(([url]) => url === '/api/session-freeze/freeze') as
    [string, { method: string; body: string }] | undefined
  expect(freezeCall).toBeDefined()
  expect(freezeCall![1].method).toBe('POST')
  expect(JSON.parse(freezeCall![1].body)).toEqual({
    taskRef: 'background',
    reason: '人工冻结（行尾「…」菜单）',
    actor: 'row-menu',
  })
  const unpin = b.open()
  b.list.set({ ...b.list.getSnapshot(), pinnedSessionIds: [b.target.value.sessionId] })
  expect(unpin.source.getSnapshot()[0]).toMatchObject({ label: 'Unpin session' })
  unpin.select('session.pin/pin')
  expect(b.actions.unpinSession).toHaveBeenCalledWith('background')
  const restore = b.open()
  b.list.set({ ...b.list.getSnapshot(), archivedSessionIds: [b.target.value.sessionId] })
  expect(restore.source.getSnapshot().some(item => item.id === 'session.pin/pin')).toBe(false)
  const archive = restore.source.getSnapshot().at(-1)!
  expect(archive).toMatchObject({ label: 'Unarchive session' })
  expect(archive.commandId).toBeUndefined()
  restore.select(archive.id)
  expect(b.actions.unarchiveSession).toHaveBeenCalledWith('background')
})

it('reacts to permission and locale updates, prevents withdrawn actions, and disposes subscriptions', async () => {
  const b = bench()
  await b.fiber.await()
  const menu = b.open()
  b.access('session/rename').set(false)
  b.access('session/fork').set(false)
  b.access('workspace/archiveSession').set(false)
  b.access('workspace/pinSession').set(false)
  b.access('sessionStatus/mark').set(false)
  expect(menu.source.getSnapshot().map(item => item.id)).toEqual(['session.id/copy', 'session.freeze-action/freeze'])
  menu.select('session.rename/rename')
  expect(b.actions.requestSessionRename).not.toHaveBeenCalled()
  b.locale.setLocale('zh')
  expect(menu.source.getSnapshot()[0]?.label).toBe('复制 Session ID')
  b.access('session/rename').set(true)
  expect(menu.source.getSnapshot()[0]?.label).toBe('重命名')
  await b.fiber.dispose()
  expect(menu.source.getSnapshot()).toEqual([])
  b.access('session/rename').set(false)
  b.list.set({ ...b.list.getSnapshot(), pinnedSessionIds: [] })
  menu.select('session.id/copy')
  expect(b.actions.copySessionId).not.toHaveBeenCalled()
  expect(menu.source.getSnapshot()).toEqual([])
  menu.dispose()
})

it('updates reading labels and availability while retaining the captured Session', async () => {
  const b = bench()
  await b.fiber.await()
  const menu = b.open()
  const action = () => menu.source.getSnapshot().find(item => item.id === 'session.read-state/mark')
  b.status.readingReady.set(false)
  expect(action()).toMatchObject({ label: 'Mark as unread', disabled: true, icon: { key: 'workspace.markUnread' } })
  menu.select('session.read-state/mark')
  expect(b.actions.markSession).not.toHaveBeenCalled()

  b.status.readingReady.set(true)
  b.status.setUnread(b.target.value.sessionId, true)
  expect(action()).toMatchObject({ label: 'Mark as read', disabled: false, icon: { key: 'workspace.markRead' } })
  menu.select('session.read-state/mark')
  expect(b.actions.markSession).toHaveBeenCalledExactlyOnceWith(b.target.value.sessionId, false)

  const archivedMenu = b.open()
  b.list.set({ ...b.list.getSnapshot(), archivedSessionIds: [b.target.value.sessionId] })
  expect(archivedMenu.source.getSnapshot().some(item => item.id === 'session.read-state/mark')).toBe(false)
  archivedMenu.select('session.read-state/mark')
  expect(b.actions.markSession).toHaveBeenCalledOnce()
  b.list.set({ ...b.list.getSnapshot(), archivedSessionIds: [] })
  expect(archivedMenu.source.getSnapshot().some(item => item.id === 'session.read-state/mark')).toBe(true)
  archivedMenu.dispose()

  const restricted = b.open()
  b.access('sessionStatus/mark').set(false)
  expect(restricted.source.getSnapshot().some(item => item.id === 'session.read-state/mark')).toBe(false)
  restricted.select('session.read-state/mark')
  expect(b.actions.markSession).toHaveBeenCalledOnce()
  restricted.dispose()
})

it('freeze-action 段：未冻给冻结、已冻给解冻、归档行不给 —— 现态驱动 + 独立分隔区（row-perm-triaxis-1221 §二.3）', async () => {
  const b = bench()
  await b.fiber.await()
  resetFrozenStore()
  onTestFinished(() => { resetFrozenStore() })
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, woke: true }) })
  vi.stubGlobal('fetch', fetchMock)
  onTestFinished(() => { vi.unstubAllGlobals() })

  // ① 未冻 → 冻结项：独立分隔区（separatorBefore + afterContent），无 icon / commandId。
  const live = b.open()
  const freezeView = live.source.getSnapshot().find(item => item.id === 'session.freeze-action/freeze')
  expect(freezeView).toBeDefined()
  expect([freezeView!.label, freezeView!.icon, freezeView!.commandId, freezeView!.separatorBefore, freezeView!.afterContent])
    .toEqual(['Freeze session', undefined, undefined, true, true])
  live.select('session.freeze-action/freeze')
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const freezeCall = fetchMock.mock.calls[0] as [string, { method: string; body: string }]
  expect(freezeCall[0]).toBe('/api/session-freeze/freeze')
  // ONE compound write: route key + reason + the actor naming this menu face.
  expect(JSON.parse(freezeCall[1].body)).toEqual({
    taskRef: 'background',
    reason: '人工冻结（行尾「…」菜单）',
    actor: 'row-menu',
  })

  // ② 冻结失败 → console.warn 响亮 + row-toast 反馈（freeze-toast-1230），run 不抛不 reject。
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  fetchMock.mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: 'already frozen' }) })
  b.open().select('session.freeze-action/freeze')
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(warn).toHaveBeenCalledWith('[ui-workspace] menu freeze failed: already frozen')
  expect(b.actions.notify).toHaveBeenCalledWith({ kind: 'freezeActionFailed', message: 'already frozen' })
  warn.mockRestore()
  fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) })

  // ③ 冻结态经 getSnapshot/subscribe 注入：同一 occurrence 翻转成解冻项。
  const flipping = b.open()
  expect(flipping.source.getSnapshot().some(item => item.id === 'session.freeze-action/freeze')).toBe(true)
  bindFreezeSummary({
    list: freezeList({
      background: {
        freezeControl: 'human',
        sessionClass: 'human',
        frozen: { mode: 'frozen', reason: '排队位：等待开工核验' },
      },
    }),
  })
  expect(flipping.source.getSnapshot().some(item => item.id === 'session.freeze-action/freeze')).toBe(false)
  const thawView = flipping.source.getSnapshot().find(item => item.id === 'session.freeze-action/thaw')
  expect(thawView).toBeDefined()
  expect([thawView!.label, thawView!.icon, thawView!.commandId, thawView!.separatorBefore, thawView!.afterContent])
    .toEqual(['Thaw session', undefined, undefined, true, true])
  // 三语标签随 locale 切换（observe 骑 ctx.locale）。
  b.locale.setLocale('zh')
  expect(flipping.source.getSnapshot().find(item => item.id === 'session.freeze-action/thaw')?.label)
    .toBe('解冻会话')
  b.locale.setLocale('en')
  flipping.select('session.freeze-action/thaw')
  const wakeCall = fetchMock.mock.calls.find(([url]) => url === '/api/session-freeze/wake') as
    [string, { method: string; body: string }] | undefined
  expect(wakeCall).toBeDefined()
  // 解冻走 wake 路由，trigger 跟随冻结 reason 的既有轴（排队位 → quota-free）。
  expect(JSON.parse(wakeCall![1].body)).toEqual({ taskRef: 'background', trigger: 'quota-free' })

  // ④ 归档行 → 该段零项（归档行无活轮可冻）。
  b.list.set({ ...b.list.getSnapshot(), archivedSessionIds: [b.target.value.sessionId] })
  expect(b.open().source.getSnapshot().some(item => item.id.startsWith('session.freeze-action/'))).toBe(false)
})

it('locale 三语键齐备：menu.freezeSession / menu.thawSession（row-perm-triaxis-1221 动作区标签）', () => {
  expect(zh['menu.freezeSession']).toBe('冻结会话')
  expect(zh['menu.thawSession']).toBe('解冻会话')
  expect(en['menu.freezeSession']).toBe('Freeze session')
  expect(en['menu.thawSession']).toBe('Thaw session')
  expect(ja['menu.freezeSession']).toBe('セッションを凍結')
  expect(ja['menu.thawSession']).toBe('セッションを解凍')
  // freeze-toast-1230: 失败提示键三语齐备（八语全量 = locales.ts，此处抽验三语）。
  expect(zh['toast.freezeActionFailed']).toBe('冻结/解冻失败：{message}')
  expect(en['toast.freezeActionFailed']).toBe('Freeze/thaw failed: {message}')
  expect(ja['toast.freezeActionFailed']).toBe('フローズン/解凍に失敗しました: {message}')
})

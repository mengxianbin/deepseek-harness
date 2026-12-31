/** Structured Session actions over the workspace owner's existing callbacks. */
import type { Context } from '@deepseek-ai/cordis'
import type { RemoteEndpoint } from '@deepseek-ai/dsh-api-remote-access/client'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { MenuContribution, ContextMenuTargetMap } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type {
  ArchiveSessionInjected, ForkSessionInjected, PinSessionInjected, RenameSessionInjected, RowToast, SessionIdInjected,
} from '../contract/slots.ts'
import { frozenSnapshot, freezeSession, subscribeFrozen, wakeFrozen } from './fsm-freeze.ts'

type Actions = Omit<PinSessionInjected & ArchiveSessionInjected, 'hooks'>
  & ForkSessionInjected & RenameSessionInjected & SessionIdInjected
  & {
    readonly markSession: (sessionId: SessionId, unread: boolean) => void
    /** freeze-toast-1230: 冻结/解冻失败的界面反馈（此前只 console.warn = 零反馈）。 */
    readonly notify: (toast: RowToast) => void
  }

/**
 * Register built-in actions while retaining the legacy Slot for external components.
 * @param ctx - workspace plugin context owning menus, access, membership, and locale.
 * @param actions - shared row and dialog callbacks; execution always uses the captured Session.
 */
export function registerSessionMenus(ctx: Context, actions: Actions): void {
  const t = ctx.locale.bind('workspace')
  const register = (
    id: string,
    order: number,
    endpoints: readonly RemoteEndpoint[],
    resolve: MenuContribution<'session'>['resolve'],
    sources: readonly ObservableSnapshot<unknown>[] = [],
  ): void => {
    ctx.effect(() => ctx.contextMenus.register({
      id: `session.${id}`, target: 'session', order,
      observe: ({ sessionId }) => [
        ctx.workspaces.list, ctx.locale, ...sources,
        ...endpoints.map(action => ctx.remoteAccess.source('session', sessionId, action)),
      ],
      resolve,
    }), `ui-workspace: ${id} menu`)
  }
  const allowed = (target: ContextMenuTargetMap['session'], action: RemoteEndpoint): boolean =>
    ctx.remoteAccess.source('session', target.sessionId, action).getSnapshot()
  const archived = (target: ContextMenuTargetMap['session']): boolean =>
    ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(target.sessionId)
  register('pin', 100, ['workspace/pinSession', 'workspace/unpinSession'], (target) => {
    const pinned = ctx.workspaces.list.getSnapshot().pinnedSessionIds.includes(target.sessionId)
    if (archived(target) || !allowed(target, pinned ? 'workspace/unpinSession' : 'workspace/pinSession')) return []
    return [{
      id: 'pin', label: t(pinned ? 'menu.unpinSession' : 'menu.pinSession'), icon: { key: pinned ? 'workspace.unpin' : 'workspace.pin' },
      run: () => { (pinned ? actions.unpinSession : actions.pinSession)(target.sessionId) },
    }]
  })
  register('rename', 200, ['session/rename'], target => allowed(target, 'session/rename') ? [{
    id: 'rename', label: t('rename'), icon: { key: 'workspace.rename' }, commandId: 'session.rename' as ShortcutCommandId,
    run: () => { actions.requestSessionRename(target.sessionId, target.displayTitle) },
  }] : [])
  register('read-state', 250, ['sessionStatus/mark'], (target) => {
    // Archived rows hide reminders and read as read, so they offer no reading mark.
    if (archived(target) || !allowed(target, 'sessionStatus/mark')) return []
    const status = ctx.uiSession.sessionStatus
    const unread = status.getSnapshot().get(target.sessionId)?.completionUnread === true
    return [{
      id: 'mark', label: t(unread ? 'menu.markRead' : 'menu.markUnread'),
      icon: { key: unread ? 'workspace.markRead' : 'workspace.markUnread' },
      commandId: 'session.toggleRead' as ShortcutCommandId, disabled: !status.readingReady.getSnapshot(),
      run: () => { actions.markSession(target.sessionId, !unread) },
    }]
  }, [ctx.uiSession.sessionStatus, ctx.uiSession.sessionStatus.readingReady])
  register('fork', 300, ['session/fork'], target => allowed(target, 'session/fork') ? [{
    id: 'fork', label: t('menu.fork'), icon: { key: 'workspace.fork' }, commandId: 'session.fork' as ShortcutCommandId,
    run: () => { actions.forkSession(target.sessionId) },
  }] : [])
  register('id', 450, [], target => [{
    id: 'copy', label: t('menu.sessionId'), icon: { key: 'workspace.copy' }, separatorBefore: true,
    run: () => actions.copySessionId(target.sessionId),
  }])
  register('archive', 600, ['workspace/archiveSession', 'workspace/unarchiveSession'], (target) => {
    const restoring = archived(target)
    if (!allowed(target, restoring ? 'workspace/unarchiveSession' : 'workspace/archiveSession')) return []
    return [{
      id: 'archive', label: t(restoring ? 'menu.unarchiveSession' : 'menu.archiveSession'),
      icon: { key: restoring ? 'workspace.unarchive' : 'workspace.archive' }, separatorBefore: true, afterContent: true,
      ...restoring ? {} : { commandId: 'session.archive' as ShortcutCommandId },
      run: () => { (restoring ? actions.unarchiveSession : actions.archiveSession)(target.sessionId) },
    }]
  })
  // 动作区 (row-perm-triaxis-1221 §二.3): 冻结/解冻 迁行「…」菜单的独立分隔区,
  // 与归档动作并排 — 动作写 = 复合写 (Q1 裁定: 冻/解一记同落档位+现态, 服务端
  // /api/session-freeze/{freeze,wake} 单写), 权限面板写纯在行尾档位钮侧。
  // 现态驱动互斥: 冻着 → 解冻 (wake, 解冻永可用 §6.2, 与行首角标同一写面),
  // 没冻 → 冻结. observe 骑冻结 store (全局快照): badge wake/机冻翻转后菜单
  // 重 resolve; archived 行不给 (归档行无活轮可冻).
  register('freeze-action', 610, [], (target) => {
    if (archived(target)) return []
    const frozenView = frozenSnapshot().get(target.sessionId)
    if (frozenView !== undefined) {
      return [{
        id: 'thaw', label: t('menu.thawSession'), separatorBefore: true, afterContent: true,
        run: () => {
          void wakeFrozen(frozenView).then((result) => {
            if (!result.ok) {
              console.warn(`[ui-workspace] menu thaw failed: ${result.message}`)
              actions.notify({ kind: 'freezeActionFailed', message: result.message })
            }
          })
        },
      }]
    }
    return [{
      id: 'freeze', label: t('menu.freezeSession'), separatorBefore: true, afterContent: true,
      run: () => {
        void freezeSession(target.sessionId, '人工冻结（行尾「…」菜单）').then((result) => {
          if (!result.ok) {
            console.warn(`[ui-workspace] menu freeze failed: ${result.message}`)
            actions.notify({ kind: 'freezeActionFailed', message: result.message })
          }
        })
      },
    }]
  }, [{ getSnapshot: frozenSnapshot, subscribe: subscribeFrozen }])
}

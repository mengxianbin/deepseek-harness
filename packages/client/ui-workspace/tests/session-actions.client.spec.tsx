// @vitest-environment jsdom
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
/**
 * The shipped Session row actions rendered directly with hand-built props:
 * the menu rows, hover buttons, dialogs, and global notices. Every action
 * reads its own injected hooks and calls its own injected callbacks;
 * what those callbacks do is apply.client.spec's
 * subject. The browser and the slot machinery stay out; the assembled
 * chain lives in rename-assembly.client.spec.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { GlobalStandardProps, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { allowAllAccess, bindSnapshotSelector, makeTranslate, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { registerToasts } from '../src/client/toast/register.ts'
import { ArchiveToastEntry } from '../src/client/toast/Toast.tsx'
import type { ArchiveToastEntryProps } from '../src/client/contract/toast.ts'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type {
  RowToast, RowToastState, SessionArchiveConfirmInjected, SessionArchiveConfirmRequest,
  SessionRenameDialogInjected, SessionRenameTarget,
} from '../src/client/contract/slots.ts'
import {
  ArchiveSessionRowButton, SessionArchiveConfirmDialog,
} from '../src/client/session-actions/ArchiveSession.tsx'
import { SessionRenameDialog } from '../src/client/session-actions/RenameSession.tsx'
import type { SealCriterion, SealReadings } from '../src/client/session-actions/seal.ts'
import { RowActionToast } from '../src/client/session-actions/RowActionToast.tsx'
import { createWorkspaceViewStore } from '../src/client/stores.ts'
import { en, zh } from '../src/client/locales.ts'

afterEach(cleanup)

// The seat's key domain is workspace ∪ common; the stub mirrors the real
// lookup chain (namespace, then common vocabulary, then the key).
const t: PropsLocale<'workspace'>['t'] = makeTranslate(zh, commonZh)
const tEn: PropsLocale<'workspace'>['t'] = makeTranslate(en, commonEn)

const sid = (id: string) => id as SessionId
/** Selector hook over one fixed snapshot: how the renderer binds a standard or injected `hooks` source. */
function hook<T>(snapshot: T) {
  return function select<S>(selector: (state: T) => S): S { return selector(snapshot) }
}
/** The Set an injected membership hook selects from. */
const idSet = (...ids: string[]): ReadonlySet<SessionId> => new Set(ids.map(sid))

/** The row every action is rendered for: its owner share as the browser passes it. */
const ROW = { sessionId: sid('one'), displayTitle: 'Session title', blank: false }
const one: SessionSummary = {
  id: ROW.sessionId, displayTitle: ROW.displayTitle, running: false, blank: false, updatedAt: 1, retainedBy: {},
}
const sessions: SessionListState = {
  ids: [one.id], byId: { [one.id]: one }, phase: 'ready', projectionsBySession: {},
}
// The Workspace snapshot lists no pins or archives: an action's membership
// arrives through its injected Set hooks, never through this seat.
const workspaces: WorkspaceSnapshot = {
  items: [{
    workspaceId: 'alpha' as WorkspaceId, path: '/projects/alpha', title: 'alpha', sessionIds: [one.id],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }],
  archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
}
const noStatus: SessionStatusSnapshot = new Map()
// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

/** The global standard seat every root-scope entry receives. */
const standard: GlobalStandardProps = {
  useSessions: hook(sessions),
  useSessionStatus: hook(noStatus),
  useSessionRetainInfo: () => undefined,
  usePanelInfo,
  useContextMenu: contextMenuHook(), useResource,
  useWorkspaces: hook(workspaces),
  ...allowAllAccess,
}

type ActionRowProps = PropsRuntime<'sidebar.workspaces.session.row.action'> & PropsLocale<'workspace'>
type OverlayProps = PropsRuntime<'shell.overlay'> & PropsLocale<'workspace'>

/** Owner share, standard seat, and locale seat of one hover button. */
const actionRow: ActionRowProps = { ...ROW, t, ...standard }

/** Standard and locale seats of a `shell.overlay` entry (no owner share). */
const overlay: OverlayProps = { t, ...standard }

/** Position of a mock's `nth` call in the global call sequence (a call that never happened sorts last). */
function callOrder(fn: { mock: { invocationCallOrder: readonly number[] } }, nth = 0): number {
  return fn.mock.invocationCallOrder[nth] ?? Number.POSITIVE_INFINITY
}

describe('archive action', () => {
  const archiveShare = (archived: readonly string[] = []) => ({
    useArchived: hook(idSet(...archived)), archiveSession: vi.fn(), unarchiveSession: vi.fn(),
  })

  it('offers no archive button without access but checks restore separately', () => {
    const useSessionAccess = vi.fn((_id: SessionId, endpoint: string) => endpoint !== 'workspace/archiveSession')
    const button = render(<ArchiveSessionRowButton {...actionRow} {...archiveShare()} useSessionAccess={useSessionAccess} />)
    expect(button.container.innerHTML).toBe('')
    button.unmount()
    const archived = render(<ArchiveSessionRowButton {...actionRow} {...archiveShare(['one'])} useSessionAccess={useSessionAccess} />)
    expect(useSessionAccess).toHaveBeenLastCalledWith(sid('one'), 'workspace/unarchiveSession')
    expect(archived.getByRole('button')).toBeTruthy()
  })

  it('row button archives and restores', () => {
    const archive = archiveShare()
    const view = render(<ArchiveSessionRowButton {...actionRow} {...archive} />)
    fireEvent.click(screen.getByRole('button', { name: '归档会话' }))
    expect(archive.archiveSession).toHaveBeenCalledWith(sid('one'))
    view.rerender(<ArchiveSessionRowButton {...actionRow} {...archive} useArchived={hook(idSet('one'))} />)
    fireEvent.click(screen.getByRole('button', { name: '取消归档' }))
    expect(archive.unarchiveSession).toHaveBeenCalledWith(sid('one'))
    expect(archive.archiveSession).toHaveBeenCalledOnce()
  })

  it('row button still archives a blank placeholder row (FORK blank-row-archive-1026)', () => {
    const archive = archiveShare()
    render(<ArchiveSessionRowButton {...actionRow} {...archive} blank />)
    fireEvent.click(screen.getByRole('button', { name: '归档会话' }))
    expect(archive.archiveSession).toHaveBeenCalledWith(sid('one'))
  })
})

describe('SessionRenameDialog', () => {
  /** The dialog over a test-owned request source; settling clears the request the way apply does. */
  function renameDialog(renameSession: SessionRenameDialogInjected['renameSession']) {
    const request = createSnapshotStore<SessionRenameTarget | null>(null)
    const settleSessionRename = vi.fn(() => { request.set(null) })
    render(
      <SessionRenameDialog
        {...overlay}
        useRenameRequest={bindSnapshotSelector(request)}
        settleSessionRename={settleSessionRename}
        renameSession={renameSession}
      />,
    )
    const ask = (sessionId: string, currentTitle: string): void => {
      act(() => { request.set({ sessionId: sid(sessionId), currentTitle }) })
    }
    return { settleSessionRename, ask }
  }

  it('renders nothing until a rename is requested', () => {
    renameDialog(vi.fn(async () => {}))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.textContent).toBe('')
  })

  it('restores composer focus and selection after cancelling and accepting a rename', async () => {
    const renameSession = vi.fn(async () => {})
    const { ask } = renameDialog(renameSession)
    render(<textarea aria-label="Composer" defaultValue="Keep this draft" />)
    const composer = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Composer' })
    composer.focus()
    composer.setSelectionRange(5, 9)

    ask('one', 'Session title')
    const firstInput = screen.getByLabelText<HTMLInputElement>('会话名称')
    expect(document.activeElement).toBe(firstInput)
    expect([firstInput.selectionStart, firstInput.selectionEnd]).toEqual([0, 'Session title'.length])
    fireEvent.keyDown(firstInput, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(composer)
    expect([composer.selectionStart, composer.selectionEnd]).toEqual([5, 9])
    expect(renameSession).not.toHaveBeenCalled()

    ask('one', 'Session title')
    const secondInput = screen.getByLabelText<HTMLInputElement>('会话名称')
    expect(document.activeElement).toBe(secondInput)
    fireEvent.change(secondInput, { target: { value: 'Renamed session' } })
    await act(async () => { fireEvent.keyDown(secondInput, { key: 'Enter' }) })
    expect(renameSession).toHaveBeenCalledWith(sid('one'), 'Renamed session')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(composer)
    expect(composer.value).toBe('Keep this draft')
    expect([composer.selectionStart, composer.selectionEnd]).toEqual([5, 9])
  })

  it('seeds the draft from the request, renames with the trimmed title, and settles on acceptance', async () => {
    const pending = Promise.withResolvers<undefined>()
    const renameSession = vi.fn(() => pending.promise)
    const { settleSessionRename, ask } = renameDialog(renameSession)
    ask('one', '旧标题')
    expect(screen.getByRole('dialog', { name: '重命名会话' })).toBeTruthy()
    const input = screen.getByLabelText<HTMLInputElement>('会话名称')
    expect(input.value).toBe('旧标题')
    // Confirming the current title is allowed (that gesture pins an automatic
    // title); a blank draft is not, by button or by Enter.
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '重命名' }).disabled).toBe(false)
    fireEvent.change(input, { target: { value: '   ' } })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '重命名' }).disabled).toBe(true)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(renameSession).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '  新标题  ' } })
    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    expect(renameSession).toHaveBeenCalledWith(sid('one'), '新标题')
    // While the Host call is pending the input locks and closing is blocked.
    expect(input.disabled).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(settleSessionRename).not.toHaveBeenCalled()
    await act(async () => { pending.resolve(undefined) })
    expect(settleSessionRename).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Enter confirms only outside an IME composition', () => {
    const renameSession = vi.fn(async () => {})
    const { ask } = renameDialog(renameSession)
    ask('one', 'Old')
    const input = screen.getByLabelText<HTMLInputElement>('会话名称')
    fireEvent.change(input, { target: { value: 'New' } })
    // Enter that commits a composition must not submit.
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(renameSession).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'a' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(renameSession).toHaveBeenCalledWith(sid('one'), 'New')
  })

  it('keeps the dialog open with the rejection surfaced, clears it on edit, and reports a non-Error reason as text', async () => {
    const renameSession = vi.fn<SessionRenameDialogInjected['renameSession']>()
      .mockRejectedValueOnce(new Error('title write failed'))
      .mockRejectedValueOnce('denied')
    const { settleSessionRename, ask } = renameDialog(renameSession)
    ask('one', 'Old')
    const input = screen.getByLabelText<HTMLInputElement>('会话名称')
    fireEvent.change(input, { target: { value: 'New' } })
    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('title write failed') })
    expect(input.disabled).toBe(false)
    expect(settleSessionRename).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'Newer' } })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('denied') })
    expect(screen.getByRole('dialog', { name: '重命名会话' })).toBeTruthy()
  })

  it('Cancel, Escape, and Close settle without renaming; a request for another Session starts a fresh draft', () => {
    const renameSession = vi.fn(async () => {})
    const { settleSessionRename, ask } = renameDialog(renameSession)
    ask('one', 'Old')
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: 'Draft' } })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(settleSessionRename).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
    ask('one', 'Old')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(settleSessionRename).toHaveBeenCalledTimes(2)
    ask('one', 'Old')
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(settleSessionRename).toHaveBeenCalledTimes(3)
    expect(renameSession).not.toHaveBeenCalled()

    ask('one', 'First')
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: 'Edited' } })
    ask('two', 'Second')
    expect(screen.getByLabelText<HTMLInputElement>('会话名称').value).toBe('Second')
  })
})

describe('SessionArchiveConfirmDialog', () => {
  /** The dialog over a test-owned request source; settling clears the request the way apply does. */
  function archiveDialog(stopAndArchiveSession: SessionArchiveConfirmInjected['stopAndArchiveSession'], translate = t) {
    const request = createSnapshotStore<SessionArchiveConfirmRequest | null>(null)
    const settleSessionArchive = vi.fn(() => { request.set(null) })
    render(
      <SessionArchiveConfirmDialog
        {...overlay}
        t={translate}
        useArchiveRequest={bindSnapshotSelector(request)}
        settleSessionArchive={settleSessionArchive}
        stopAndArchiveSession={stopAndArchiveSession}
      />,
    )
    const ask = (
      activity: SessionArchiveConfirmRequest['activity'],
      seal?: SessionArchiveConfirmRequest['seal'],
    ): void => {
      act(() => {
        request.set({
          sessionId: sid('one'), displayTitle: 'Busy session', activity,
          // FORK archive-seal-gate-ui-1028: a seal request rides the same store.
          ...(seal === undefined ? {} : { seal }),
        })
      })
    }
    return { settleSessionArchive, ask }
  }

  it('renders nothing until a confirmation is requested', () => {
    archiveDialog(vi.fn(async () => {}))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('names the session and lists every reported family with its items, then stops and archives on confirm', async () => {
    const pending = Promise.withResolvers<undefined>()
    const stopAndArchiveSession = vi.fn(() => pending.promise)
    const { settleSessionArchive, ask } = archiveDialog(stopAndArchiveSession)
    ask([
      { kind: 'turn' },
      { kind: 'subagent', items: [{ id: 'child-1', label: 'reviewer' }, { id: 'child-2' }] },
      { kind: 'job', items: [{ id: 'bash-1', label: 'pnpm run build' }] },
      { kind: 'schedule', items: [{ id: 'schedule-1', label: 'check the build' }] },
    ])
    const dialog = screen.getByRole('dialog', { name: '停止并归档此会话？' })
    expect(dialog.textContent).toContain('“Busy session”仍有正在进行的工作')
    const lines = [...screen.getByRole('list', { name: '将被停止的工作' }).querySelectorAll('li')].map(li => li.textContent)
    expect(lines).toEqual([
      '进行中的回合',
      '2 个运行中的子智能体：reviewer、child-2',
      '1 个后台任务：pnpm run build',
      '1 条定时提醒：check the build',
    ])
    fireEvent.click(screen.getByRole('button', { name: '停止并归档' }))
    expect(stopAndArchiveSession).toHaveBeenCalledWith(sid('one'))
    // While the Host call is pending, closing is blocked and the status shows.
    expect(screen.getByRole('status').textContent).toBe('正在停止并归档…')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(settleSessionArchive).not.toHaveBeenCalled()
    await act(async () => { pending.resolve(undefined) })
    expect(settleSessionArchive).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('collapses a multi-line command label to one clipped line and keeps the full text on the hover title', () => {
    const command = `pwsh -NoProfile -File D:\\tech\\m-note\\scripts\\job-market\\round-orchestrate.ps1 -Resume 20261009T102039 -From S0.5\n${'Start-Sleep 20; $file = Get-ChildItem $jdir\n'.repeat(40)}`
    const { ask } = archiveDialog(vi.fn(async () => {}))
    ask([{ kind: 'job', items: [{ id: 'pwsh-763', label: '  \n\t ' }, { id: 'pwsh-762', label: command }] }])
    const rows = [...screen.getByRole('list', { name: '将被停止的工作' }).querySelectorAll('li')]
    expect(rows).toHaveLength(1)
    const text = rows[0]!.textContent ?? ''
    // One clipped line: no raw newline survives, and the long name ends at the cap with an ellipsis.
    expect(text).not.toContain('\n')
    expect(text.endsWith('…')).toBe(true)
    expect(text.length).toBeLessThanOrEqual('1 个后台任务：'.length + 'pwsh-763、'.length + 96)
    // The unclipped command stays on the hover title, whitespace-collapsed; a blank label falls back to the id.
    expect(rows[0]!.getAttribute('title')).toBe(
      `pwsh-763、${command.replace(/\s+/g, ' ').trim()}`,
    )
  })

  it('keeps the dialog open with a rejection surfaced, and Cancel settles without archiving', async () => {
    const stopAndArchiveSession = vi.fn<SessionArchiveConfirmInjected['stopAndArchiveSession']>()
      .mockRejectedValueOnce(new Error('stop exploded'))
    const { settleSessionArchive, ask } = archiveDialog(stopAndArchiveSession)
    ask([{ kind: 'turn' }])
    fireEvent.click(screen.getByRole('button', { name: '停止并归档' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('stop exploded') })
    expect(settleSessionArchive).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(settleSessionArchive).toHaveBeenCalledOnce()
    expect(stopAndArchiveSession).toHaveBeenCalledOnce()
  })

  it('ignores Escape while the Host call is pending and reports a non-Error reason as text', async () => {
    const pending = Promise.withResolvers<undefined>()
    const stopAndArchiveSession = vi.fn<SessionArchiveConfirmInjected['stopAndArchiveSession']>()
      .mockReturnValueOnce(pending.promise)
    const { settleSessionArchive, ask } = archiveDialog(stopAndArchiveSession)
    ask([{ kind: 'turn' }])
    fireEvent.click(screen.getByRole('button', { name: '停止并归档' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(settleSessionArchive).not.toHaveBeenCalled()
    await act(async () => { pending.reject('plain failure') })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('plain failure') })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(settleSessionArchive).toHaveBeenCalledOnce()
  })

  it('describes a family merged by another provider with the generic line', () => {
    const { ask } = archiveDialog(vi.fn(async () => {}))
    ask([{ kind: 'probe', items: [{ id: 'probe-1' }] }])
    const lines = [...screen.getByRole('list', { name: '将被停止的工作' }).querySelectorAll('li')].map(li => li.textContent)
    expect(lines).toEqual(['1 项其他工作（probe）'])
  })

  it('selects the singular or plural English line by item count', () => {
    const { ask } = archiveDialog(vi.fn(async () => {}), tEn)
    ask([
      { kind: 'subagent', items: [{ id: 'child-1', label: 'reviewer' }] },
      { kind: 'job', items: [{ id: 'bash-1' }, { id: 'bash-2' }] },
      { kind: 'schedule', items: [{ id: 'schedule-1', label: 'check the build' }, { id: 'schedule-2', label: 'stand-up' }] },
      { kind: 'probe', items: [{ id: 'probe-1' }] },
    ])
    const lines = [...screen.getByRole('list', { name: 'Work that will be stopped' }).querySelectorAll('li')].map(li => li.textContent)
    expect(lines).toEqual([
      '1 running subagent: reviewer',
      '2 background jobs: bash-1, bash-2',
      '2 scheduled reminders: check the build, stand-up',
      '1 other item of work (probe)',
    ])
  })

  // FORK archive-seal-gate-ui-1028: the seal tiers' dialog surface — red
  // runs the seal copy, the 30-day countdown line, and the optional reason;
  // stale (raised through the refusal path) keeps the plain copy.
  it('red: seal copy, 30-day countdown line, status wording, and an empty reason submits as-is', async () => {
    const stopAndArchiveSession = vi.fn(async () => {})
    const { settleSessionArchive, ask } = archiveDialog(stopAndArchiveSession)
    ask([], { verdict: 'UNSEALED', detail: 'sentinel-pending' })
    const dialog = screen.getByRole('dialog', { name: '归档未收口的会话？' })
    expect(dialog.textContent).toContain('尚未收口')
    expect(dialog.textContent).toContain('30 天倒计时')
    expect(dialog.textContent).toContain('撤销归档即解除')
    expect(screen.getByText('save 尚未完成：收口哨兵仍在等待')).toBeTruthy()
    // No reported work: no (empty) roster row.
    expect(screen.queryByRole('list', { name: '将被停止的工作' })).toBeNull()
    const input = screen.getByLabelText<HTMLInputElement>('强制归档原因（可选）')
    expect(input.value).toBe('')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '强制归档' }).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '强制归档' }))
    expect(stopAndArchiveSession).toHaveBeenCalledWith(sid('one'), { seal: { verdict: 'UNSEALED', detail: 'sentinel-pending' } })
    expect(screen.getByRole('status').textContent).toBe('正在归档…')
    await waitFor(() => { expect(settleSessionArchive).toHaveBeenCalledOnce() })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // archive-dialog-detail-1230: the red confirmation leads with one plain
  // headline over the four-dim list — 「主干一句 + 清单列出原因，每原因换行」.
  it('red: the headline and the four-dim list carry the unmet conditions (archive-dialog-detail-1230)', async () => {
    const stopAndArchiveSession = vi.fn(async () => {})
    const { ask } = archiveDialog(stopAndArchiveSession)
    const readings: SealReadings = {
      contract: { state: 'pass', source: 'GET /api/session.query?ids=', note: 'alive-binding' },
      e8: { state: 'fail', source: 'board row (taskRef)', note: 'task-not-done' },
      pushed: { state: 'unreadable', source: 'scripts/git/save-status.py (repos= cell)', note: 'no-save-line' },
      debt: { state: 'pass', source: 'scripts/dsh/debt-scan.py --json', note: 'count-0' },
    }
    ask([], { verdict: 'UNSEALED', detail: '4t-red-e8', readings })
    const dialog = screen.getByRole('dialog', { name: '归档未收口的会话？' })
    expect(screen.getByText('会话交接未完成')).toBeTruthy()
    const list = screen.getByRole('list', { name: '归档条件（四维）' })
    const lines = [...list.querySelectorAll('li')].map(li => li.textContent)
    expect(lines).toHaveLength(4)
    expect(lines[0]).toContain('绑定（会话 ↔ 任务）')
    expect(lines[0]).toContain('通过')
    expect(lines[1]).toContain('验收（板行收口）')
    expect(lines[1]).toContain('未满足')
    expect(lines[1]).toContain('任务板行还没到收口态（[x]/[-]）')
    expect(lines[2]).toContain('读不出')
    expect(lines[2]).toContain('这一维读不出来，按读不出拦截')
    expect(lines[3]).toContain('欠账（收口扫描）')
    expect(list.textContent).toContain('✓')
    expect(list.textContent).toContain('✕')
    expect(list.textContent).toContain('⚠')
    // The legacy status line yields to the list; the countdown copy stays.
    expect(screen.queryByText('会话未收口')).toBeNull()
    expect(dialog.textContent).toContain('30 天倒计时')
    // The machine note rides the row title for the audit trail.
    expect(list.querySelector('li:nth-child(2)')?.getAttribute('title')).toBe('task-not-done')
  })

  it('red: a typed reason travels trimmed, and an UNKNOWN verdict takes the same surface', async () => {
    const stopAndArchiveSession = vi.fn(async () => {})
    const { ask } = archiveDialog(stopAndArchiveSession)
    ask([], { verdict: 'UNKNOWN' })
    expect(screen.getByRole('dialog', { name: '归档未收口的会话？' })).toBeTruthy()
    expect(screen.getByText('无法判定收口状态')).toBeTruthy()
    const input = screen.getByLabelText<HTMLInputElement>('强制归档原因（可选）')
    fireEvent.change(input, { target: { value: '  板行已 [x]、转录未收口  ' } })
    fireEvent.click(screen.getByRole('button', { name: '强制归档' }))
    expect(stopAndArchiveSession).toHaveBeenCalledWith(sid('one'), {
      seal: { verdict: 'UNKNOWN' }, reason: '板行已 [x]、转录未收口',
    })
  })

  it('gate-timeout: the confirmation names the timeout and keeps the reason surface', async () => {
    const stopAndArchiveSession = vi.fn(async () => {})
    const { ask } = archiveDialog(stopAndArchiveSession)
    ask([], { verdict: 'UNKNOWN', detail: 'gate-timeout' })
    expect(screen.getByRole('dialog', { name: '归档未收口的会话？' })).toBeTruthy()
    // The timeout line outranks the generic UNKNOWN copy — the operator must
    // see WHY the state is unknown (audit-time wording is in the report text).
    expect(screen.getByText('收口检查超时，状态未知——可强制归档并填写理由')).toBeTruthy()
    expect(screen.queryByText('无法判定收口状态')).toBeNull()
    const input = screen.getByLabelText<HTMLInputElement>('强制归档原因（可选）')
    fireEvent.change(input, { target: { value: '  15s 门超时，人工确认强归  ' } })
    fireEvent.click(screen.getByRole('button', { name: '强制归档' }))
    expect(stopAndArchiveSession).toHaveBeenCalledWith(sid('one'), {
      seal: { verdict: 'UNKNOWN', detail: 'gate-timeout' }, reason: '15s 门超时，人工确认强归',
    })
  })

  it('stale: keeps the stop-and-archive copy, shows the N line, and offers no reason field', () => {
    const stopAndArchiveSession = vi.fn(async () => {})
    const { ask } = archiveDialog(stopAndArchiveSession)
    ask([], { verdict: 'UNSEALED', detail: 'sentinel-stale', followUpCount: 4 })
    expect(screen.getByRole('dialog', { name: '停止并归档此会话？' })).toBeTruthy()
    expect(screen.getByText('上次 save 已 DONE、其后续聊 4 条')).toBeTruthy()
    expect(screen.queryByLabelText('强制归档原因（可选）')).toBeNull()
    // The countdown line belongs to the force window, not the refusal copy.
    expect(screen.queryByText(/30 天倒计时/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '停止并归档' }))
    expect(stopAndArchiveSession).toHaveBeenCalledWith(sid('one'), {
      seal: { verdict: 'UNSEALED', detail: 'sentinel-stale', followUpCount: 4 },
    })
  })

  it('keeps the running-work roster beside the seal line when the Host reported one', () => {
    const stopAndArchiveSession = vi.fn(async () => {})
    const { ask } = archiveDialog(stopAndArchiveSession)
    ask([{ kind: 'turn' }], { verdict: 'UNSEALED', detail: 'save-tail-no-sentinel' })
    expect(screen.getByText('末次 save 未写入收口哨兵')).toBeTruthy()
    expect(screen.getByRole('list', { name: '将被停止的工作' })).toBeTruthy()
    expect(screen.getByText('进行中的回合')).toBeTruthy()
  })

  it.each([
    ['save-trace-no-sentinel', '有 save 痕迹但无收口哨兵'],
    ['missing', '会话未收口'],
  ] as const)('renders the status line for the %s detail arm', (detail, line) => {
    const stopAndArchiveSession = vi.fn(async () => {})
    const { ask } = archiveDialog(stopAndArchiveSession)
    ask([], detail === 'missing' ? { verdict: 'UNSEALED' } : { verdict: 'UNSEALED', detail })
    expect(screen.getByText(line)).toBeTruthy()
  })

  // archive-seal-criteria-1205: the rule tool's table — a machine verdict line
  // over one row per dimension, failing dimensions open and the rest folded.
  // Ids are opaque server tokens (new dimension ids arrive with the gate contract).
  const criteria: readonly SealCriterion[] = [
    { id: 'dim-1', name: '① 转录可解', expected: '会话转录可 zstd 解码且事件数 > 0', actual: '解码成功 · 1 284 事件', state: 'pass' },
    { id: 'dim-2', name: '③ 背书行形态与复算（一票否决）', expected: '背书行七格齐全且每个 hash 可达', actual: 'hash 5e9ab13 不在任一关联仓', state: 'fail' },
    { id: 'dim-3', name: '⑤ 纪元档', expected: '末次写入 ≥ 哨兵纪元', actual: '豁免不适用', state: 'na' },
  ]

  it('criteria: the machine token chip, the tally, and the failing dimension open by default', () => {
    const { ask } = archiveDialog(vi.fn(async () => {}))
    ask([], { verdict: 'UNSEALED', detail: 'no-endorsement', criteria })
    const dialog = screen.getByRole('dialog', { name: '归档未收口的会话？' })
    expect(screen.getByText('UNSEALED · no-endorsement')).toBeTruthy()
    expect(screen.getByText('判定来自规则判定工具 seal-check：3 维判据 · 1 通过 / 1 不通过 / 0 读不出（不通过或读不出即拦截） · 不适用 1')).toBeTruthy()
    expect(screen.getByRole('group', { name: '非法归档判据' })).toBeTruthy()
    // The failing dimension carries its expected and actual lines and is not a toggle.
    expect(dialog.textContent).toContain('背书行七格齐全且每个 hash 可达')
    expect(dialog.textContent).toContain('hash 5e9ab13 不在任一关联仓')
    expect(screen.queryByRole('button', { name: /背书行形态/ })).toBeNull()
    // Only the failing dimension is open: one pair of 预期/现状 on screen.
    expect(screen.getAllByText('预期')).toHaveLength(1)
    expect(screen.getAllByText('现状')).toHaveLength(1)
    expect(screen.queryByText('解码成功 · 1 284 事件')).toBeNull()
    expect(screen.queryByText('豁免不适用')).toBeNull()
    expect(screen.getByText('通过')).toBeTruthy()
    expect(screen.getByText('不通过')).toBeTruthy()
    expect(screen.getByText('不适用')).toBeTruthy()
  })

  it('criteria: a folded dimension opens on a row click and folds again', () => {
    const { ask } = archiveDialog(vi.fn(async () => {}))
    ask([], { verdict: 'UNSEALED', detail: 'no-endorsement', criteria })
    const row = screen.getByRole<HTMLButtonElement>('button', { name: /① 转录可解/ })
    expect(row.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getAllByText('预期')).toHaveLength(1)

    fireEvent.click(row)
    expect(row.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('解码成功 · 1 284 事件')).toBeTruthy()
    expect(screen.getAllByText('预期')).toHaveLength(2)
    expect(screen.getByText('收起 ▴').textContent).toBe('收起 ▴')

    fireEvent.click(row)
    expect(row.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('解码成功 · 1 284 事件')).toBeNull()
    expect(screen.getAllByText('预期')).toHaveLength(1)
  })

  it('criteria absent: the single seal status line stays (backward compatible)', () => {
    const { ask } = archiveDialog(vi.fn(async () => {}))
    ask([], { verdict: 'UNSEALED', detail: 'no-endorsement' })
    expect(screen.getByText('save 背书复算未通过：背书行缺失或声明 hash 核验失败')).toBeTruthy()
    expect(screen.queryByRole('group', { name: '非法归档判据' })).toBeNull()
    expect(screen.queryByText('UNSEALED · no-endorsement')).toBeNull()
    expect(screen.queryByText('判定来自规则判定工具 seal-check：3 维判据 · 1 通过 / 1 不通过 / 0 读不出（不通过或读不出即拦截） · 不适用 1')).toBeNull()
  })

  // archive-seal-criteria-1205 × handoff-standard-twolevel-1205: the reader's
  // fail-closed `unreadable` is a fourth state — its own tag, open by default,
  // and counted in the tally instead of hiding behind pass/fail.
  it('criteria: an unreadable dimension opens by default and the tally counts it', () => {
    const { ask } = archiveDialog(vi.fn(async () => {}))
    // Flat (no `layer`) shape: the seal tool's own table. A layered table is
    // the grouped test below's subject.
    const table: readonly SealCriterion[] = [
      { id: 's4', name: 'S4 转录可读', expected: '转录存在且多帧可解码', actual: '读不出：decode --check 退出码 65', state: 'unreadable' },
      { id: 'q1', name: 'Q1 落点在场', expected: '行随注最新 hash 在场', actual: '读不出：板行 ENOENT', state: 'unreadable' },
      { id: 's2', name: 'S2 ctx 未提交清零', expected: 'git status --porcelain 为空', actual: '0 脏行', state: 'pass' },
    ]
    ask([], { verdict: 'UNKNOWN', criteria: table })
    expect(screen.getByText('判定来自规则判定工具 seal-check：3 维判据 · 1 通过 / 0 不通过 / 2 读不出（不通过或读不出即拦截）')).toBeTruthy()
    // Both blocking readings carry their expected/actual lines without a click…
    expect(screen.queryByRole('button', { name: /S4 转录可读/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Q1 落点在场/ })).toBeNull()
    expect(screen.getByText('读不出：decode --check 退出码 65')).toBeTruthy()
    expect(screen.getByText('读不出：板行 ENOENT')).toBeTruthy()
    expect(screen.getAllByText('读不出')).toHaveLength(2)
    // …while the passing dimension stays folded behind its one line.
    const passRow = screen.getByRole<HTMLButtonElement>('button', { name: /S2 ctx 未提交清零/ })
    expect(passRow.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('0 脏行')).toBeNull()
    fireEvent.click(passRow)
    expect(passRow.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('0 脏行')).toBeTruthy()
  })

  // archive-handoff-gate-brief-1205 §⑦: a layered table renders the two-level
  // program — session constants, then one block per anchored line with its six
  // questions in fixed order (an unreported question stays visible), sources
  // chips under each question, and line → question two-level folding.
  it('criteria: a layered table groups by the two-level program and counts every question', () => {
    const refA = 'content/tech/ai/dsh/tasks.md#alpha-1206'
    const refB = 'content/tech/ai/dsh/tasks.md#beta-1206'
    const refC = 'content/tech/ai/dsh/tasks.md#gamma-1206'
    const row = (
      question: string, layer: NonNullable<SealCriterion['layer']>, name: string, state: SealCriterion['state'],
      sources: string[], expected: string, actual: string, lineRef?: string,
    ): SealCriterion => ({
      id: question, layer, question, name, state, sources, expected, actual,
      ...(lineRef === undefined ? {} : { lineRef }),
    })
    const session = [
      row('s1', 'session', 'S1 五清', 'fail', ['handoff-check'], '离场五清', '账清=fail', undefined),
      row('s2', 'session', 'S2 ctx 清零', 'pass', ['handoff-check'], '未提交 = 0', 'porcelain 空', undefined),
      row('s3', 'session', 'S3 交接块在场', 'pass', ['grep-presence'], '交接块在场', 'A 段在场', undefined),
      row('s4', 'session', 'S4 转录可读', 'unreadable', ['handoff-check'], '可解码', '读不出：decode 65', undefined),
    ]
    // Line A arrives out of question order (q4 first) and carries a failure
    // plus an empty source list — the two cases a flat list would hide.
    const lineA = [
      row('q4', 'line', 'Q4 还欠什么', 'fail', ['debt', 'handoff-check'], '欠账 = 0', 'count = 3', refA),
      row('q1', 'line', 'Q1 在哪', 'pass', ['bindings', 'fsm'], '落点在场', 'hash 7fc754ce', refA),
      row('q2', 'line', 'Q2 做到哪', 'pass', ['e8', 'pushed'], 'done ∧ 入仓', 'state=done · repos=1/1', refA),
      row('q3', 'line', 'Q3 为什么', 'pass', ['grep-presence'], '判据源在场', '行随注命中', refA),
      row('q5', 'line', 'Q5 下一步', 'pass', ['handoff-check'], '当前段可定位', '分期 2/4', refA),
      row('q6', 'line', 'Q6 能不能信', 'unreadable', [], '门禁读数在场', '读不出：debt-scan 挂', refA),
    ]
    // Line B stops at q5: q6 never arrived, and the row must still show it.
    const lineB = ['q1', 'q2', 'q3', 'q4', 'q5'].map(question =>
      row(question, 'line', `Q${question.slice(1)} 在位`, 'pass', ['handoff-check'], '预期', '实际', refB))
    const lineC = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'].map(question =>
      row(question, 'line', `Q${question.slice(1)} 绿`, 'pass', ['bindings'], '预期', '实际', refC))
    const table = [...session, ...lineA, ...lineB, ...lineC]
    const { ask } = archiveDialog(vi.fn(async () => {}))
    ask([], { verdict: 'UNSEALED', detail: 'no-endorsement', criteria: table })

    // Layer one: the session block and one header per anchored line, each with
    // its own tally, so the operator can count the dimensions per block.
    const sessionGroup = screen.getByRole('group', { name: '会话级（常数项）' })
    expect(screen.getByText('4 项 · 2 通过 / 1 不通过 / 1 读不出')).toBeTruthy()
    expect(sessionGroup.textContent).toContain('账清=fail')
    expect(screen.queryByText('porcelain 空')).toBeNull()   // pass row folded
    expect(screen.getByRole('button', { name: /alpha-1206/ }).getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('button', { name: /beta-1206/ }).getAttribute('aria-expanded')).toBe('true')
    // A line with every question present and nothing blocking folds to one line.
    expect(screen.getByRole('button', { name: /gamma-1206/ }).getAttribute('aria-expanded')).toBe('false')

    // Layer two: fixed question order, payload order notwithstanding.
    const groupA = screen.getByRole('group', { name: refA })
    const order = ['Q1 在哪', 'Q2 做到哪', 'Q3 为什么', 'Q4 还欠什么', 'Q5 下一步', 'Q6 能不能信']
    const text = groupA.textContent ?? ''
    const marks = order.map(name => text.indexOf(name))
    expect(marks.every(index => index >= 0)).toBe(true)
    expect(marks).toEqual([...marks].sort((left, right) => left - right))
    expect(screen.getAllByText('6 项 · 4 通过 / 1 不通过 / 1 读不出')).toHaveLength(1)

    // Layer three: the sources a failing question read — the demoted four-member
    // tuple rides here, expanded by default because the row blocks.
    expect(screen.getByText('debt')).toBeTruthy()
    expect(screen.getAllByText('handoff-check').length).toBeGreaterThan(0)

    // An unreported question renders as its own unreadable row, not a gap, and
    // the line's tally counts that empty slot (6 items, 1 unreadable).
    expect(screen.getAllByText('该问未报出')).toHaveLength(1)
    expect(screen.getByText('q6')).toBeTruthy()
    expect(screen.getByText('6 项 · 5 通过 / 0 不通过 / 1 读不出')).toBeTruthy()

    // Opening a passing question reveals its sources — the empty list that makes
    // an under-counted question visible instead of silent.
    const lineBq4 = screen.getByRole<HTMLButtonElement>('button', { name: /Q4 在位/ })
    expect(lineBq4.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(lineBq4)
    expect(lineBq4.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('未列数据源')).toBeTruthy()

    // Line → question: folding a passing question opens its readings.
    const folded = screen.getByRole<HTMLButtonElement>('button', { name: /beta-1206/ })
      .parentElement!.querySelectorAll('button')[1]!
    expect(folded.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(folded)
    expect(folded.getAttribute('aria-expanded')).toBe('true')
    // And the whole green line opens on its header click.
    const lineCHeader = screen.getByRole('button', { name: /gamma-1206/ })
    expect(lineCHeader.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(lineCHeader)
    expect(lineCHeader.getAttribute('aria-expanded')).toBe('true')
    const groupC = screen.getByRole('group', { name: refC })
    expect(groupC.textContent).toContain('Q6 绿')
  })

  it('criteria: the reason field is an auto-growing textarea that keeps every typed line', () => {
    const { ask } = archiveDialog(vi.fn(async () => {}))
    ask([], { verdict: 'UNSEALED', detail: 'sentinel-pending', criteria })
    const field = screen.getByLabelText<HTMLTextAreaElement>('强制归档原因（可选）')
    expect(field.tagName).toBe('TEXTAREA')
    const typed = '背书复算失败的 5e9ab13 是 git 探针超时误判\n30 天内补跑 python scripts/git/save-status.py 回填后撤销归档。'
    fireEvent.change(field, { target: { value: typed } })
    expect(field.value).toBe(typed)
    // The field sizes itself from its scroll height; jsdom reports 0 for an
    // un-laid-out element, so the grow leaves the inline height untouched.
    expect(field.style.height).toBe('')
  })
})

// A provider outside this package may merge its own family into the kind map;
// the dialog must describe it without knowing its copy.
declare module '@deepseek-ai/dsh-workspace/types' {
  interface SessionActivityKindMap {
    probe: true
  }
}

function ToastFrame({ renderSlot }: PropsRenderSlots<'shell.overlay'>) {
  return renderSlot('shell.overlay', {})
}

describe('RowActionToast', () => {
  it('adds the archive filter action when the display mapping supplies no actions', () => {
    const instance = createWorkspaceViewStore().create()
    const dismissToast = vi.fn()
    const showArchived = vi.fn()
    const filter = { label: 'Show archived', onClick: showArchived }
    const renderFactorySlot = vi.fn<ArchiveToastEntryProps['renderFactorySlot']>(() => null)
    render(<ArchiveToastEntry {...standard} kind="archived" sessionId={ROW.sessionId} seq={1}
      t={t} useStore={bindSnapshotSelector(instance.store)} actions={instance.actions}
      dismissToast={dismissToast} renderFactorySlot={renderFactorySlot}
      display={() => ({ text: 'Archived', tone: 'success' })} filterAction={() => filter} />)
    expect(renderFactorySlot).toHaveBeenCalledWith('workspace.toast.content', {
      text: 'Archived', tone: 'success', actions: [filter], seq: 1, onDone: dismissToast,
    })
  })

  /** The notice surface over a test-owned notice source; dismissal clears the notice the way apply does. */
  async function toastSurface(
    viewState: { archivedFilter?: 'default' | 'show' | 'only' } = { archivedFilter: 'default' },
    translate = t,
  ) {
    const toast = createSnapshotStore<RowToastState | null>(null)
    const instance = createWorkspaceViewStore().create()
    // A v5 snapshot hydrates without the filter key; mirror it by dropping the
    // fresh store's default rather than writing an explicit undefined.
    const state = { ...instance.store.getSnapshot() }
    if (viewState.archivedFilter === undefined) delete state.archivedFilter
    else state.archivedFilter = viewState.archivedFilter
    const view = createSnapshotStore(state)
    const dismissToast = vi.fn(() => { toast.set(null) })
    const undoArchive = vi.fn()
    const showArchived = vi.fn()
    const openForkSource = vi.fn()
    const continueSealedArchive = vi.fn()
    const retrySealedArchive = vi.fn()
    const runtime = await SlotTestRuntime.create()
    onTestFinished(() => runtime.dispose())
    const locale = new LocaleRuntime(runtime.ctx)
    locale.setLocale(translate === tEn ? 'en' : 'zh')
    locale.register('workspace', { en, zh })
    runtime.ctx.provide('locale', locale)
    runtime.slots.installLocale(locale)
    await runtime.root.declare({ 'shell.overlay': { kind: 'list', scope: 'root' } }, ToastFrame)
    registerToasts(runtime.ctx, {
      ...createWorkspaceViewStore(),
      create: () => ({
        ...instance, store: view,
        getSnapshot: () => view.getSnapshot(),
        subscribe: listener => view.subscribe(listener),
      }),
    }, {
      undoArchive, showArchived, openForkSource, continueSealedArchive, retrySealedArchive,
    })
    runtime.slots.register({
      name: 'shell.overlay', id: 'workspace.row-toast',
      children: { 'workspace.toast': { kind: 'keyed', scope: 'root' } },
      inject: () => ({ hooks: { toast }, dismissToast }),
    }, RowActionToast)
    runtime.renderRoot()
    let seq = 0
    const notify = (notice: RowToast): void => {
      act(() => { toast.set({ ...notice, seq: ++seq }) })
    }
    return { dismissToast, undoArchive, showArchived, openForkSource, continueSealedArchive, retrySealedArchive, notify, locale, view }
  }

  it('updates locale and archive actions without restarting the same notice', async () => {
    const { notify, locale, view, dismissToast } = await toastSurface()
    vi.useFakeTimers()
    try {
      notify({ kind: 'archived', sessionId: sid('one') })
      const alert = screen.getByRole('alert')
      act(() => { vi.advanceTimersByTime(3000) })
      act(() => { locale.setLocale('en'); view.set({ ...view.getSnapshot(), archivedFilter: 'show' }) })
      expect(screen.getByRole('alert')).toBe(alert)
      expect(alert.textContent).toContain('Session archived')
      expect(screen.queryByRole('button', { name: 'filter archived sessions' })).toBeNull()
      act(() => { vi.advanceTimersByTime(3999) })
      expect(dismissToast).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(1) })
      expect(dismissToast).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders nothing without a notice', async () => {
    await toastSurface()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(document.body.textContent).toBe('')
  })

  it.each([
    ['zh', t, '请先打开原会话完成迁移，再创建分支', '打开原会话'],
    ['en', tEn, 'Open the original session to complete migration before creating a branch.', 'Open original session'],
  ] as const)('keeps the %s fork notice after menu unmount and opens only on its action', async (_locale, translate, message, action) => {
    const { dismissToast, openForkSource, notify } = await toastSurface(undefined, translate)
    const forkSession = vi.fn((sessionId: SessionId) => { notify({ kind: 'forkRequiresOpen', sessionId }) })
    forkSession(ROW.sessionId)

    expect(screen.queryByRole('menuitem')).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain(message)
    expect(openForkSource).not.toHaveBeenCalled()
    expect(forkSession).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: action }))
    expect(dismissToast).toHaveBeenCalledOnce()
    expect(openForkSource).toHaveBeenCalledExactlyOnceWith(sid('one'))
    expect(callOrder(dismissToast)).toBeLessThan(callOrder(openForkSource))
    expect(forkSession).toHaveBeenCalledOnce()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([t, tEn])('reports an unknown reading write outcome', async (translate) => {
    const { notify } = await toastSurface(undefined, translate)
    notify({ kind: 'readingFailed' })
    expect(screen.getByRole('alert').textContent).toBe(translate('toast.readingFailed'))
  })

  it.each([t, tEn])('reports clipboard success and failure through the global toast', async (translate) => {
    const { notify } = await toastSurface(undefined, translate)
    notify({ kind: 'sessionIdCopied' })
    expect(screen.getByRole('alert').textContent).toBe(translate('toast.sessionIdCopied'))
    notify({ kind: 'sessionIdCopyFailed' })
    expect(screen.getByRole('alert').textContent).toBe(translate('toast.sessionIdCopyFailed'))
  })

  it.each([t, tEn])('replaces other notices with plain shortcut fork failures and only keeps the latest', async (translate) => {
    const { dismissToast, notify } = await toastSurface(undefined, translate)
    vi.useFakeTimers()
    try {
      notify({ kind: 'archived', sessionId: sid('one') })
      act(() => { vi.advanceTimersByTime(1000) })
      notify({ kind: 'shortcutForkFailed', reason: 'unavailable' })
      const first = screen.getByRole('alert')
      expect(first.textContent).toBe(translate('shortcut.noCompletedTurn'))
      expect(first.querySelector('svg')).toBeNull()
      expect(first.querySelector('button')).toBeNull()
      act(() => { vi.advanceTimersByTime(3000) })
      expect(screen.getByRole('alert')).toBe(first)
      notify({ kind: 'shortcutForkFailed', reason: 'failed' })
      const retry = screen.getByRole('alert')
      expect(retry).not.toBe(first)
      expect(retry.textContent).toBe(translate('shortcut.forkFailed'))
      expect(retry.querySelector('svg')).toBeNull()
      act(() => { vi.advanceTimersByTime(3999) })
      expect(screen.getAllByRole('alert')).toEqual([retry])
      expect(dismissToast).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(1) })
      expect(dismissToast).toHaveBeenCalledOnce()
      expect(screen.queryByRole('alert')).toBeNull()

      notify({ kind: 'shortcutForkFailed', reason: 'failed' })
      act(() => { vi.advanceTimersByTime(1000) })
      notify({ kind: 'sessionIdCopied' })
      const latest = screen.getByRole('alert')
      expect(latest.textContent).toBe(translate('toast.sessionIdCopied'))
      act(() => { vi.advanceTimersByTime(3000) })
      expect(screen.getAllByRole('alert')).toEqual([latest])
      expect(dismissToast).toHaveBeenCalledOnce()
      act(() => { vi.advanceTimersByTime(1000) })
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('the stopped-and-archived notice offers the same undo and filter actions under its own wording', async () => {
    const { dismissToast, undoArchive, showArchived, notify } = await toastSurface()
    notify({ kind: 'stoppedAndArchived', sessionId: sid('one') })
    expect(screen.getByRole('alert').textContent).toBe('已停止并归档，可撤销或筛选已归档会话')
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    expect(undoArchive).toHaveBeenCalledWith(sid('one'))
    expect(callOrder(dismissToast)).toBeLessThan(callOrder(undoArchive))

    notify({ kind: 'stoppedAndArchived', sessionId: sid('two') })
    fireEvent.click(screen.getByRole('button', { name: '筛选已归档会话' }))
    expect(dismissToast).toHaveBeenCalledTimes(2)
    expect(showArchived).toHaveBeenCalledOnce()
    expect(callOrder(dismissToast, 1)).toBeLessThan(callOrder(showArchived))
    expect(undoArchive).toHaveBeenCalledOnce()
    expect(screen.queryByRole('alert')).toBeNull()
  })


  it.each(['archived', 'stoppedAndArchived'] as const)('renders a %s follow-up in the same toast with undo', async (kind) => {
    const { notify, undoArchive } = await toastSurface()
    notify({ kind, sessionId: sid('one'), message: '已归档，工作树将被清理', tone: 'success' })
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.getByRole('alert').textContent).toContain('已归档，工作树将被清理')
    notify({ kind, sessionId: sid('one'), message: '已归档，工作树清理失败', tone: 'warning' })
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    expect(undoArchive).toHaveBeenCalledWith(sid('one'))
  })

  it('the archived notice takes itself down, then undoes the archive or shows the archived rows', async () => {
    const { dismissToast, undoArchive, showArchived, notify } = await toastSurface()
    notify({ kind: 'archived', sessionId: sid('one') })
    expect(screen.getByRole('alert').textContent).toBe('会话已归档，可撤销或筛选已归档会话')
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    expect(dismissToast).toHaveBeenCalledOnce()
    expect(undoArchive).toHaveBeenCalledWith(sid('one'))
    expect(callOrder(dismissToast)).toBeLessThan(callOrder(undoArchive))
    expect(showArchived).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()

    notify({ kind: 'archived', sessionId: sid('two') })
    fireEvent.click(screen.getByRole('button', { name: '筛选已归档会话' }))
    expect(dismissToast).toHaveBeenCalledTimes(2)
    expect(showArchived).toHaveBeenCalledOnce()
    expect(callOrder(dismissToast, 1)).toBeLessThan(callOrder(showArchived))
    expect(undoArchive).toHaveBeenCalledOnce()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('treats a view without a persisted filter as the hidden default and keeps the filter action', async () => {
    const { notify } = await toastSurface({})
    notify({ kind: 'archived', sessionId: sid('one') })
    expect(screen.getByRole('alert').textContent).toBe('会话已归档，可撤销或筛选已归档会话')
  })

  it.each(['show', 'only'] as const)('omits the filter action while the %s filter already shows archived rows', async (archivedFilter) => {
    const { notify } = await toastSurface({ archivedFilter })
    notify({ kind: 'archived', sessionId: sid('one') })
    expect(screen.getByRole('alert').textContent).toBe('会话已归档，可撤销')
    expect(screen.queryByRole('button', { name: '筛选已归档会话' })).toBeNull()
    expect(screen.getByRole('button', { name: '撤销' })).toBeTruthy()
  })

  it.each([
    ['pinFailed', '置顶失败，请稍后重试'],
    ['unpinFailed', '取消置顶失败，请稍后重试'],
    ['archivedNotOpenable', '已归档对话暂时无法查看，请取消归档后查看'],
    ['defaultWorkspaceFailed', '无法创建默认工作区，请通过“选择工作区”选择文件夹'],
  ] as const)('shows the %s warning and takes it down when its hold ends', async (kind, text) => {
    const { dismissToast, notify } = await toastSurface()
    vi.useFakeTimers()
    try {
      notify({ kind })
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toBe(text)
      expect(alert.querySelector('button')).toBeNull()
      act(() => { vi.advanceTimersByTime(4000) })
      expect(dismissToast).toHaveBeenCalledOnce()
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a refused creation with the Host reason and holds it as long as the archived notice', async () => {
    const { dismissToast, notify } = await toastSurface()
    vi.useFakeTimers()
    try {
      notify({ kind: 'createFailed', message: 'agent-preset/invalid: agent-presets: preset "broken" failed to mount' })
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toBe('新建会话失败：agent-preset/invalid: agent-presets: preset "broken" failed to mount')
      expect(alert.querySelector('button')).toBeNull()
      act(() => { vi.advanceTimersByTime(4000) })
      expect(dismissToast).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(3000) })
      expect(dismissToast).toHaveBeenCalledOnce()
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('the archived notice holds longer than a plain notice, and a repeat restarts its hold', async () => {
    const { dismissToast, notify } = await toastSurface()
    vi.useFakeTimers()
    try {
      notify({ kind: 'archived', sessionId: sid('one') })
      act(() => { vi.advanceTimersByTime(4000) })
      expect(screen.getByRole('alert')).toBeTruthy()
      notify({ kind: 'archived', sessionId: sid('two') })
      act(() => { vi.advanceTimersByTime(6999) })
      expect(dismissToast).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(1) })
      expect(dismissToast).toHaveBeenCalledOnce()
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('the stale line notice offers the one-click continue (FORK archive-seal-gate-ui-1028)', async () => {
    const { dismissToast, continueSealedArchive, notify } = await toastSurface()
    notify({ kind: 'sealStale', sessionId: sid('one'), followUpCount: 3 })
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('上次 save 已 DONE、其后续聊 3 条')
    expect(alert.textContent).toContain('继续归档')
    fireEvent.click(screen.getByRole('button', { name: '继续归档' }))
    expect(dismissToast).toHaveBeenCalledOnce()
    expect(continueSealedArchive).toHaveBeenCalledExactlyOnceWith(sid('one'), 3)
    expect(callOrder(dismissToast)).toBeLessThan(callOrder(continueSealedArchive))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

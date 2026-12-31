import { describe, expect, it } from 'vitest'
import type {
  AttentionTier, SessionListState, SessionProjectionMap, SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionProjectionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  type ArchivedFilter, type FourKeyFacts, type RestingState, type SortTier,
  archiveManagedOf, attentionTierOf, compareFourKeyRows, compareRestingRows, deriveFlat, deriveGroups, deriveQueue, deriveSearchResults,
  orderByRecency,
  orderByResting, owningGroupKey, owningParentFolder,
  pinCurrentBlank, reconcileManualOrder, restingStateOf, sessionMemberIds, sessionSearchIndex, sortColorOf, visibleSessionIds,
  workspaceLabel,
  UNGROUPED_KEY,
} from '../src/client/tree.ts'
import { createWorkspaceViewStore } from '../src/client/stores.ts'

type SearchArgs = Parameters<typeof deriveSearchResults>
/** Sidebar search as the component runs it: build the list's index, then search it. */
function searchResults(
  sessions: SearchArgs[0], workspaces: SearchArgs[1], query: string, archivedIds: SearchArgs[3],
  archivedFilter: SearchArgs[4], statuses: SearchArgs[5], content: SearchArgs[6], limit: number,
): ReturnType<typeof deriveSearchResults> {
  const index = sessionSearchIndex(sessions, workspaces, archivedIds, archivedFilter)
  return deriveSearchResults(sessions, workspaces, query, archivedIds, archivedFilter, statuses, content, limit, index)
}

const sid = (id: string) => id as SessionId
const wid = (id: string) => id as WorkspaceId
const summary = (id: string, updatedAt: number, cwd?: string): SessionSummary => ({
  id: sid(id), title: id, displayTitle: id, running: false, blank: false,
  updatedAt, ...(cwd === undefined ? {} : { cwd }), retainedBy: {},
})
const list = (...items: SessionSummary[]): SessionListState => ({
  ids: items.map(item => item.id),
  byId: Object.fromEntries(items.map(item => [item.id, item])),
  phase: 'ready', projectionsBySession: {},
})
const catalog = (...ids: string[]): SessionProjectionSnapshot => ({
  values: { subagentCatalog: ids.map(id => ({
    id: sid(id), mode: 'continuable', label: id,
    createdAt: 1,
  })) },
  state: 'ready',
  error: null,
})
const withMain = (state: SessionListState, id: SessionId): SessionListState => ({
  ...state,
  byId: {
    ...state.byId,
    [id]: { ...state.byId[id]!, retainedBy: { ...state.byId[id]!.retainedBy, mainView: 1 } },
  },
})
/**
 * Row facts handed to `compareRestingRows`: 置顶 / 状态序档位 / 最后活跃时间.
 * @param pinned - global pin membership.
 * @param state - 回合归属 tier.
 * @param updatedAt - last activity timestamp.
 * @returns the fact record the comparator ranks.
 */
const restingFacts = (pinned: boolean, state: RestingState, updatedAt: number) => ({ pinned, state, updatedAt })
/**
 * One published UI status carrying only the facts the 状态序 mapping reads.
 * @param overrides - facts to lift off the defaults.
 * @returns the status record.
 */
const statusRow = (overrides: Partial<SessionStatus>): SessionStatus => ({
  running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false, ...overrides,
})
/** One list row plus the status published for it. */
type StateOrderFixture = { summary: SessionSummary; status: SessionStatus }
/**
 * Build a `SessionListState` and the matching status snapshot for 状态序 cases.
 * @param rows - one entry per row, newest activity last unless pinned says otherwise.
 * @returns both halves `orderByResting` needs.
 */
function stateOrderFixture(rows: readonly StateOrderFixture[]): {
  list: SessionListState
  statuses: SessionStatusSnapshot
} {
  return {
    list: list(...rows.map(row => row.summary)),
    statuses: new Map(rows.map(row => [row.summary.id, row.status])),
  }
}

/**
 * Projection values one shipped Host publishes for a Session. The `forkLineage` key belongs to the
 * Liveshare package, which this program does not name, so the values are built through the open key
 * space the wire allows.
 */
const projectionValues = (values: Record<string, JsonValue>): Readonly<Partial<SessionProjectionMap>> => values
/**
 * One list where the named Session carries the branch facts the Host publishes for this reader.
 * @param items - list rows.
 * @param branchId - Session the facts belong to.
 * @param lineage - the branch fields that case exercises; `origin` is always a fork.
 * @returns the list with that Session's `forkLineage` projection value.
 */
const branchedList = (
  items: readonly SessionSummary[],
  branchId: SessionId,
  lineage: { readonly sourceSessionId: SessionId; readonly workspaceReadOnly?: boolean },
): SessionListState => {
  const base = list(...items)
  return {
    ...base,
    byId: {
      ...base.byId,
      [branchId]: {
        ...base.byId[branchId]!,
        projectionValues: projectionValues({
          forkLineage: { origin: 'fork', authoredByViewer: true, workspaceReadOnly: true, ...lineage },
        }),
      },
    },
  }
}
const workspace = (id: string, sessionIds: string[], title = id): WorkspaceView => ({
  workspaceId: wid(id), path: `/projects/${id}`, title,
  sessionIds: sessionIds.map(sid), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
})
const view = (expandedGroups: readonly string[] = [], ungroupedOrder?: readonly string[]) => ({
  expandedGroups,
  ...(ungroupedOrder === undefined ? {} : { ungroupedOrder }),
})
const noArchive: readonly SessionId[] = []
const noAttention: SessionStatusSnapshot = new Map()
const status = (
  pendingInteraction: SessionPendingInteraction | undefined,
  overrides: Partial<SessionStatus> = {},
): SessionStatus => ({ running: undefined, pendingInteraction, completionUnread: false, completionFailed: false, ...overrides })
const archived = (...ids: string[]): readonly SessionId[] => ids.map(sid)
const rowState = (options: {
  pinned?: readonly string[]
  archived?: readonly string[]
  archivedFilter?: ArchivedFilter
} = {}) => ({
  pinnedSessionIds: (options.pinned ?? []).map(sid),
  archivedSessionIds: (options.archived ?? []).map(sid),
  archivedFilter: options.archivedFilter ?? 'default' as const,
})
const noRows = rowState()

describe('owningGroupKey', () => {
  it('returns the owning Workspace id or the Ungrouped key', () => {
    const workspaces = [workspace('first', ['owned'])]
    expect(owningGroupKey(workspaces, sid('owned'))).toBe('first')
    expect(owningGroupKey(workspaces, sid('loose'))).toBe(UNGROUPED_KEY)
  })
})

describe('Session ordering', () => {
  it.each(['workspace', 'ungrouped', 'flat'] as const)('keeps the current New Session before pins in %s', (mode) => {
    const sessions = withMain(list(
      summary('pin', 30),
      summary('ordinary', 20),
      { ...summary('blank', 0), blank: true },
    ), sid('blank'))
    const order = pinCurrentBlank(sessions.ids, sid('blank'))
    const state = rowState({ pinned: ['pin'] })
    const rows = mode === 'flat'
      ? deriveFlat(sessions, order, state, noAttention)
      : deriveGroups(
        sessions,
        mode === 'workspace' ? [workspace('alpha', order)] : [],
        state,
        noAttention,
        view([mode === 'workspace' ? 'alpha' : UNGROUPED_KEY], order),
      )[0]!.sessions
    expect(rows.map(row => row.id)).toEqual([sid('blank'), sid('pin'), sid('ordinary')])
  })

  it('orders known members by recency with a stable identity tie-break', () => {
    const summaries = list(summary('tie-b', 20), summary('older', 10), summary('tie-a', 20)).byId
    expect(orderByRecency(
      [sid('unknown'), sid('tie-b'), sid('older'), sid('tie-a')],
      summaries,
    )).toEqual([sid('tie-a'), sid('tie-b'), sid('older')])
  })

  it('keeps the supplied recency order untouched — the pin array no longer reorders rows (sort-tier-diverge-1204)', () => {
    const sessions = list(summary('stale-pin', 10), summary('fresh-pin', 30), summary('plain', 20))
    const state = {
      ...noRows,
      pinnedSessionIds: [
        sid('stale-pin'),
        sid('fresh-pin'),
      ],
    }
    const order = orderByRecency(sessions.ids, sessions.byId)
    // 置顶分区退役: deriveFlat no longer fronts a pinned band — the caller's
    // (four-key / recency) order is the only order; pin flags still ride along.
    expect(deriveFlat(sessions, order, state, noAttention).map(row => [row.id, row.pinned]))
      .toEqual([[sid('fresh-pin'), true], [sid('plain'), false], [sid('stale-pin'), true]])
  })

  it('reconciles retained manual slots and appends newly known members by recency', () => {
    const summaries = list(summary('kept', 1), summary('newer', 30), summary('older', 20)).byId
    expect(reconcileManualOrder(
      [sid('saved-without-summary'), sid('kept'), sid('newer'), sid('older'), sid('new-without-summary')],
      ['departed', 'saved-without-summary', 'kept'],
      summaries,
    )).toEqual([
      sid('saved-without-summary'), sid('kept'), sid('newer'), sid('older'),
    ])
  })

  it('supplements only missing account members with pins first and archives last', () => {
    const sessions = list(
      summary('saved-archive', 80), summary('saved-plain', 1), summary('saved-pin', 2),
      summary('pin-a', 5), summary('pin-b', 6), summary('new-plain', 100),
      summary('archive-newer', 90), summary('archive-older', 10), summary('both', 50),
      summary('outside', 200),
    )
    const members = [...sessions.ids.filter(id => id !== 'outside'), sid('pending-pin')]
    const saved = ['saved-archive', 'saved-plain', 'saved-pin']
    const state = rowState({
      pinned: ['outside', 'pin-b', 'saved-pin', 'both', 'pin-a', 'pending-pin'],
      archived: ['archive-older', 'saved-archive', 'both', 'archive-newer'],
    })
    const complete = reconcileManualOrder(members, saved, sessions.byId, state)
    expect(complete).toEqual([
      'pin-b', 'pin-a', 'saved-archive', 'saved-plain', 'saved-pin', 'new-plain',
      'archive-newer', 'both', 'archive-older',
    ])
    expect(reconcileManualOrder(members, complete, sessions.byId, state)).toEqual(complete)
    expect(saved).toEqual(['saved-archive', 'saved-plain', 'saved-pin'])
  })

  it('appends new forks by recency while preserving saved positions', () => {
    const sessions = list(
      summary('source', 1), summary('other', 2),
      { ...summary('older-fork', 3), parentId: sid('source') },
      { ...summary('newer-fork', 4), parentId: sid('source') },
    )
    const order = reconcileManualOrder(sessions.ids, ['other', 'source'], sessions.byId)
    expect(order).toEqual(['other', 'source', 'newer-fork', 'older-fork'])
    expect(reconcileManualOrder(sessions.ids, ['source', 'other', 'older-fork', 'newer-fork'], sessions.byId))
      .toEqual(['source', 'other', 'older-fork', 'newer-fork'])
  })

  it('orders unsaved nested forks by recency regardless of historical sources', () => {
    const sessions = list(
      summary('source', 1), summary('other', 2),
      { ...summary('parent', 4), parentId: sid('source') },
      { ...summary('child', 3), parentId: sid('parent') },
    )
    expect(reconcileManualOrder(sessions.ids, ['source', 'other'], sessions.byId))
      .toEqual(['source', 'other', 'parent', 'child'])
  })

  it('appends forks with absent or self-referencing parents without duplicating rows', () => {
    const sessions = list(
      summary('source', 1),
      { ...summary('orphan', 3), parentId: sid('absent') },
      { ...summary('self', 2), parentId: sid('self') },
    )
    expect(reconcileManualOrder(sessions.ids, ['source'], sessions.byId))
      .toEqual(['source', 'orphan', 'self'])
  })

  it.each(['workspace', 'ungrouped', 'flat'] as const)('keeps forks of pinned sources in the ordinary %s section', (mode) => {
    const sessions = list(
      summary('source', 1), summary('other-pin', 2), summary('ordinary', 3),
      { ...summary('fork', 4), parentId: sid('source') },
    )
    const state = rowState({ pinned: ['source', 'other-pin'] })
    const order = reconcileManualOrder(sessions.ids, ['source', 'other-pin', 'ordinary'], sessions.byId, state)
    const rows = mode === 'flat'
      ? deriveFlat(sessions, order, state, noAttention)
      : deriveGroups(
        sessions, mode === 'workspace' ? [workspace('alpha', order)] : [], state, noAttention,
        view([mode === 'workspace' ? 'alpha' : UNGROUPED_KEY], order),
      )[0]!.sessions
    expect(rows.map(row => row.id)).toEqual(['source', 'other-pin', 'ordinary', 'fork'])
  })

  it('keeps archive filtering out of complete flat membership', () => {
    const sessions = list(summary('plain', 1), summary('archived', 2))
    const members = sessionMemberIds(sessions)
    expect(members).toEqual(['plain', 'archived'])
    expect(deriveFlat(sessions, members, rowState({ archived: ['archived'] }), noAttention).map(row => row.id))
      .toEqual(['plain'])
    expect(deriveFlat(sessions, members, rowState({ archived: ['archived'], archivedFilter: 'only' }), noAttention)
      .map(row => row.id)).toEqual(['archived'])
    expect(members).toEqual(['plain', 'archived'])
  })

  it('pins only the selected blank without changing the base order', () => {
    expect(pinCurrentBlank([sid('newer'), sid('blank'), sid('older')], sid('blank')))
      .toEqual([sid('blank'), sid('newer'), sid('older')])
    expect(pinCurrentBlank([sid('newer'), sid('older')], undefined))
      .toEqual([sid('newer'), sid('older')])
  })
})

describe('deriveGroups', () => {
  it('keeps caller-supplied Workspace and sessionIds order', () => {
    const sessions = list(summary('newer', 20), summary('older', 10))
    const workspaces = [workspace('first', ['older', 'newer']), workspace('empty', [])]
    const groups = deriveGroups(sessions, workspaces, noRows, noAttention, view(['first']))
    expect(groups.map(group => group.key)).toEqual(['first', 'empty'])
    expect(groups[0]!.sessions.map(session => session.id)).toEqual([sid('older'), sid('newer')])
  })

  it('键① 沉底（组面）：冻结的失败行留在组尾、未冻红行按四键居首（design §一, 2026-12-03 对齐四键）', () => {
    const sessions = list(
      summary('failed-live', 30), summary('rest', 10), summary('failed-frozen', 45),
    )
    const attention: SessionStatusSnapshot = new Map([
      [sid('failed-live'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
      [sid('failed-frozen'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
    ])
    const queue = deriveQueue(sessions, attention, [])
    const groups = deriveGroups(
      sessions,
      [workspace('proj', ['failed-live', 'rest', 'failed-frozen'])],
      noRows,
      attention,
      view(['proj']),
      queue.queued,
      // 键① 沉底的排序已上移 orderByResting（WorkspaceBrowser 接线），deriveGroups 只保序分组（sort-tier-diverge-1204）
    )
    expect(groups[0]!.sessions.map(session => session.id)).toEqual([
      sid('failed-live'), // 未冻红行：四键同段色序居首（红 > 灰）
      sid('rest'),
      sid('failed-frozen'), // 已冻红行：键① 沉组尾（处置压过一切，队列已不抬顶）
    ])
  })

  it('projects pending-interaction state into grouped and flat rows', () => {
    const awaiting = { ...summary('awaiting', 10), running: true }
    const sessions = list(awaiting)
    const attention: SessionStatusSnapshot = new Map([[
      awaiting.id,
      status({ key: 'question:1', kind: 'plan-review', sessionId: awaiting.id } as SessionPendingInteraction, { running: true }),
    ]])
    const grouped = deriveGroups(
      sessions, [workspace('project', ['awaiting'])], noRows, attention, view(['project']),
    )
    expect(grouped[0]!.sessions[0]).toMatchObject({ pendingInteraction: 'plan-review', running: true })
    expect(deriveFlat(sessions, visibleSessionIds(sessions, noArchive, 'default'), noRows, attention)[0])
      .toMatchObject({ pendingInteraction: 'plan-review', running: true })
  })

  it.each(['approval', 'question'] as const)(
    'projects the %s pending-interaction kind',
    (kind) => {
      const awaiting = summary(kind, 10)
      const attention: SessionStatusSnapshot = new Map([[
        awaiting.id,
        status({ key: `${kind}:1`, kind, sessionId: awaiting.id } as SessionPendingInteraction),
      ]])

      expect(deriveFlat(list(awaiting), [awaiting.id], noRows, attention)[0]?.pendingInteraction).toBe(kind)
    },
  )

  it('puts only real unaccounted Sessions in the trailing Ungrouped group', () => {
    const sessions = list(summary('owned', 1, '/projects/first'), summary('loose', 9, '/other'))
    const groups = deriveGroups(
      sessions, [workspace('first', ['owned'])], noRows, noAttention, view([UNGROUPED_KEY]),
    )
    expect(groups.map(group => group.key)).toEqual(['first', UNGROUPED_KEY])
    expect(groups[1]!.sessions.map(session => session.id)).toEqual([sid('loose')])
  })

  it('applies stored Ungrouped order and appends new loose Sessions by recency', () => {
    const sessions = list(summary('one', 3), summary('two', 2), summary('new', 4))
    const groups = deriveGroups(
      sessions,
      [],
      noRows,
      noAttention,
      view([UNGROUPED_KEY], ['two', 'stale', 'two']),
    )
    expect(groups[0]!.sessions.map(session => session.id)).toEqual([
      sid('two'), sid('new'), sid('one'),
    ])
  })

  it('shows every blank session in its Workspace count and tree, blanks leading', () => {
    const currentBlank = { ...summary('current-blank', 5), blank: true, retainedBy: { mainView: 1 } }
    const staleBlank = { ...summary('stale-blank', 4), blank: true }
    const real = summary('shown', 3)
    const sessions = list(real, currentBlank, staleBlank)
    const groups = deriveGroups(
      sessions, [workspace('first', ['shown', 'current-blank', 'stale-blank'])],
      noRows, noAttention, view(['first']),
    )
    expect(groups[0]!.sessions.map(session => session.id)).toEqual([currentBlank.id, staleBlank.id, real.id])
    const blankNode = groups[0]!.sessions.find(session => session.id === currentBlank.id)!
    // The stored placeholder title stays canonical; the renderer swaps in
    // the localized New Session label via the blank flag.
    expect(blankNode.title).toBe('')
    expect(blankNode.blank).toBe(true)
    expect(groups[0]!.sessions.find(session => session.id === real.id)!.blank).toBe(false)
    expect(groups[0]!.sessionCount).toBe(3)
    // A non-current blank stray surfaces in the expanded Ungrouped bucket.
    const strayGroups = deriveGroups(
      list({ ...summary('stray', 2), blank: true }),
      [workspace('first', [])], noRows, noAttention, view([UNGROUPED_KEY]),
    )
    expect(strayGroups.map(group => group.key)).toEqual(['first', UNGROUPED_KEY])
    expect(strayGroups[1]!.sessions.map(session => session.blank)).toEqual([true])
  })

  it('projects the completion reminder and its outcome into session and search rows (absent = false)', () => {
    const done = summary('done', 3)
    const plain = summary('plain', 2)
    const sessions = list(done, plain)
    const statuses: SessionStatusSnapshot = new Map(
      [[done.id, status(undefined, { completionUnread: true, completionOutcome: 'failed' })]],
    )
    const groups = deriveGroups(
      sessions, [workspace('first', ['done', 'plain'])], noRows, statuses, view(['first']),
    )
    const doneNode = groups[0]!.sessions.find(session => session.id === done.id)!
    const plainNode = groups[0]!.sessions.find(session => session.id === plain.id)!
    expect(doneNode.completed).toBe(true)
    expect(doneNode.completionOutcome).toBe('failed')
    expect(plainNode.completed).toBe(false)
    expect(plainNode.completionOutcome).toBeUndefined()
    const flatNode = deriveFlat(
      sessions, visibleSessionIds(sessions, noArchive, 'default'), noRows, statuses,
    ).find(node => node.id === done.id)!
    expect(flatNode.completed).toBe(true)
    expect(flatNode.completionOutcome).toBe('failed')
    const search = searchResults(
      sessions, [workspace('first', ['done', 'plain'])], 'done', noArchive, 'default',
      statuses, { items: [], hasMore: false }, 10,
    )
    expect(search.items[0]?.completed).toBe(true)
    expect(search.items[0]?.completionOutcome).toBe('failed')
  })

  it('projects the job count, wake-up mark, and stale flag into session and search rows (absent = omitted)', () => {
    const busy = summary('busy', 3)
    const plain = summary('plain', 2)
    const sessions = list(busy, plain)
    const statuses: SessionStatusSnapshot = new Map([
      [busy.id, status(undefined, { activeJobCount: 2, pendingWakeup: true, statusStale: true })],
      [plain.id, status(undefined, { statusStale: true })],
    ])
    const groups = deriveGroups(
      sessions, [workspace('first', ['busy', 'plain'])], noRows, statuses, view(['first']),
    )
    const busyNode = groups[0]!.sessions.find(session => session.id === busy.id)!
    const plainNode = groups[0]!.sessions.find(session => session.id === plain.id)!
    expect(busyNode).toMatchObject({ activeJobCount: 2, pendingWakeup: true, statusStale: true })
    expect(plainNode.activeJobCount).toBeUndefined()
    expect(plainNode.pendingWakeup).toBeUndefined()
    expect(plainNode.statusStale).toBe(true)
    const flatNode = deriveFlat(
      sessions, visibleSessionIds(sessions, noArchive, 'default'), noRows, statuses,
    ).find(node => node.id === busy.id)!
    expect(flatNode).toMatchObject({ activeJobCount: 2, pendingWakeup: true, statusStale: true })
    const search = searchResults(
      sessions, [workspace('first', ['busy', 'plain'])], 'busy', noArchive, 'default',
      statuses, { items: [], hasMore: false }, 10,
    )
    expect(search.items[0]).toMatchObject({ activeJobCount: 2, pendingWakeup: true, statusStale: true })
  })

  it.each([true, false])('shows failed completion only while unread=%s in session and search rows', (unread) => {
    const failed = summary('failed', 3)
    const sessions = list(failed)
    const statuses: SessionStatusSnapshot = new Map([[failed.id, status(undefined, {
      completionUnread: unread, completionFailed: unread,
    })]])
    const rows = deriveFlat(sessions, visibleSessionIds(sessions, noArchive, 'default'), noRows, statuses)
    expect(rows[0]).toMatchObject({ completed: unread, failed: unread })
    const search = searchResults(sessions, [], 'failed', noArchive, 'default', statuses, { items: [], hasMore: false }, 10)
    expect(search.items[0]).toMatchObject({ completed: unread, failed: unread })
  })

  it('hides subagent-origin sessions and reads direct running counts from catalogs', () => {
    const parent = summary('parent', 1)
    const subagent = {
      ...summary('subagent', 3), parentId: parent.id, origin: 'subagent' as const, running: true,
    }
    const grandchild = {
      ...summary('grandchild', 4), parentId: subagent.id, origin: 'subagent' as const, running: true,
    }
    const fork = { ...summary('fork', 2), parentId: subagent.id }
    const forkChild = {
      ...summary('fork-child', 5), parentId: fork.id, origin: 'subagent' as const, running: true,
    }
    const sessions = {
      ...withMain(list(parent, fork, subagent, grandchild, forkChild), subagent.id),
      projectionsBySession: {
        [parent.id]: catalog(
          'subagent',
          'inactive-child',
        ),
        [fork.id]: catalog('fork-child'),
        [subagent.id]: catalog('grandchild'),
      },
    }
    const groups = deriveGroups(
      sessions,
      [workspace('first', ['parent', 'fork', 'subagent', 'grandchild', 'fork-child'])],
      noRows,
      noAttention,
      view(['first']),
    )

    expect(groups[0]!.sessions.map(node => node.id)).toEqual([parent.id, fork.id])
    expect(groups[0]!.sessionCount).toBe(2)
    expect(groups[0]!.sessions[0]).toMatchObject({ running: false, runningSubagentCount: 1 })
    expect(groups[0]!.sessions[1]).toMatchObject({ running: false, runningSubagentCount: 1 })
    expect(deriveFlat(sessions, visibleSessionIds(sessions, noArchive, 'default'), noRows, noAttention)
      .map(node => [node.id, node.runningSubagentCount])).toEqual([
      [parent.id, 1], [fork.id, 1],
    ])
    expect(searchResults(
      sessions, [workspace('first', ['parent', 'fork'])], 'parent', noArchive, 'default',
      noAttention, { items: [], hasMore: false }, 10,
    ).items[0]).toMatchObject({ id: parent.id, runningSubagentCount: 1 })
  })

  it('uses current child status only for members of the direct parent catalog', () => {
    const parent = summary('parent', 1)
    const child = { ...summary('child', 2), running: false }
    const stopped = { ...summary('stopped', 3), running: true }
    const unrelated = { ...summary('unrelated', 4), parentId: parent.id, running: true }
    const sessions = {
      ...list(parent, child, stopped, unrelated),
      projectionsBySession: {
        [parent.id]: catalog('child', 'stopped'),
      },
    }
    const statuses = new Map<SessionId, SessionStatus>([
      [child.id, status(undefined, { running: true })],
      [stopped.id, status(undefined, { running: false })],
      [unrelated.id, status(undefined, { running: true })],
    ])
    const counts = (snapshot: SessionStatusSnapshot) => [
      deriveGroups(sessions, [workspace('first', ['parent'])], noRows, snapshot, view(['first']))[0]!.sessions[0]!.runningSubagentCount,
      deriveFlat(sessions, [parent.id], noRows, snapshot)[0]!.runningSubagentCount,
      searchResults(sessions, [], 'parent', noArchive, 'default', snapshot, { items: [], hasMore: false }, 10).items[0]!.runningSubagentCount,
    ]
    expect(counts(statuses)).toEqual([1, 1, 1])
    statuses.set(child.id, status(undefined, { running: false }))
    expect(counts(statuses)).toEqual([0, 0, 0])
  })

  it('ignores fork lineage and sorts every ungrouped session as a top-level row', () => {
    const parent = summary('parent', 1)
    const oldChild = { ...summary('old-child', 10), parentId: parent.id }
    const newChild = { ...summary('new-child', 20), parentId: parent.id }
    const tieB = { ...summary('tie-b', 20), parentId: parent.id }
    const tieA = { ...summary('tie-a', 20), parentId: parent.id }
    const self = { ...summary('self', 2), parentId: sid('self') }
    const orphan = { ...summary('orphan', 3), parentId: sid('missing') }
    const cycleA = { ...summary('cycle-a', 4), parentId: sid('cycle-b') }
    const cycleB = { ...summary('cycle-b', 5), parentId: sid('cycle-a') }
    const groups = deriveGroups(
      list(parent, oldChild, newChild, tieB, tieA, self, orphan, cycleA, cycleB),
      [],
      noRows,
      noAttention,
      { expandedGroups: [UNGROUPED_KEY] },
    )

    expect(groups).toHaveLength(1)
    expect(groups[0]!.sessions.map(node => node.id)).toEqual([
      newChild.id, tieA.id, tieB.id, oldChild.id,
      cycleB.id, cycleA.id, orphan.id, self.id, parent.id,
    ])

    // Equal timestamps use ids as a deterministic tiebreak in either input order.
    expect(deriveGroups(
      list(summary('tie-a', 1), summary('tie-b', 1)), [], noRows, noAttention, view([UNGROUPED_KEY]),
    )[0]!
      .sessions.map(node => node.id)).toEqual([sid('tie-a'), sid('tie-b')])
  })

  it('tolerates Workspace membership arriving before its Session summary', () => {
    const partial: SessionListState = {
      ...list(),
      ids: [sid('present')],
      byId: { [sid('present')]: summary('present', 1) },
    }
    const groups = deriveGroups(
      partial, [workspace('project', ['missing', 'present'])], noRows, noAttention, view(['project']),
    )
    expect(groups[0]!.sessions.map(node => node.id)).toEqual([sid('present')])
  })

  it('hides archived sessions from workspace groups and Ungrouped', () => {
    const kept = summary('kept', 1, '/projects/first')
    const gone = summary('gone', 2, '/projects/first')
    const looseGone = summary('loose-gone', 3, '/other')
    const sessions = list(kept, gone, looseGone)
    const groups = deriveGroups(
      sessions, [workspace('first', ['kept', 'gone'])], rowState({ archived: ['gone', 'loose-gone'] }),
      noAttention, view(['first', UNGROUPED_KEY]),
    )
    // The archived member drops from its group AND the archived stray never
    // surfaces an Ungrouped bucket; counts follow the visible rows.
    expect(groups.map(group => group.key)).toEqual(['first'])
    expect(groups[0]!.sessions.map(node => node.id)).toEqual([kept.id])
    expect(groups[0]!.sessionCount).toBe(1)
  })

  it('counts each Workspace group on its own for the header total (session-count-badge-1122)', () => {
    // Per-workspace counting: every group reports only its own visible members,
    // never a cross-workspace total — the badge reads this number as given.
    const sessions = list(summary('a1', 4), summary('a2', 3), summary('b1', 2), summary('loose', 1))
    const groups = deriveGroups(
      sessions,
      [workspace('first', ['a1', 'a2']), workspace('second', ['b1'])],
      noRows, noAttention, view(['first', 'second', UNGROUPED_KEY]),
    )
    expect(groups.map(group => [group.key, group.sessionCount])).toEqual([
      ['first', 2], ['second', 1], [UNGROUPED_KEY, 1],
    ])
  })

  it('keeps the supplied order with no pinned band — the four-key order is the only order (sort-tier-diverge-1204)', () => {
    const sessions = list(summary('a', 4), summary('b', 3), summary('c', 2), summary('d', 1))
    const groups = deriveGroups(
      sessions, [workspace('first', ['a', 'c', 'b', 'd'])],
      rowState({ pinned: ['c', 'b'] }),
      noAttention, view(['first']),
    )
    // 置顶分区退役 (sort-tier-diverge-1204): pinned rows keep their caller
    // (four-key) position instead of jumping into a leading band — the old
    // band cut across 档位, so an unpinned 人解 row sank under a pinned 托管 row.
    expect(groups[0]!.sessions.map(node => [node.id, node.pinned])).toEqual([
      [sid('a'), false],
      [sid('c'), true],
      [sid('b'), true],
      [sid('d'), false],
    ])
  })

  it('keeps shown archived rows in place and never sections an archived pin', () => {
    const sessions = list(summary('top', 3), summary('mid', 2), summary('low', 1))
    const groups = deriveGroups(
      sessions, [workspace('first', ['top', 'mid', 'low'])],
      rowState({ pinned: ['mid'], archived: ['mid'], archivedFilter: 'show' }),
      noAttention, view(['first']),
    )
    expect(groups[0]!.sessions.map(node => [node.id, node.pinned, node.archived])).toEqual([
      [sid('top'), false, false],
      [sid('mid'), false, true],
      [sid('low'), false, false],
    ])
  })

  it('drops Workspaces without visible members under the only filter', () => {
    const sessions = list(summary('stored', 2), summary('live', 1))
    const groups = deriveGroups(
      sessions, [workspace('full', ['stored', 'live']), workspace('empty', ['live'])],
      rowState({ archived: ['stored'], archivedFilter: 'only' }),
      noAttention, view(['full', 'empty']),
    )
    expect(groups.map(group => group.key)).toEqual(['full'])
    expect(groups[0]!.sessions.map(node => node.id)).toEqual([sid('stored')])
  })

  it.each(['default', 'show'] as const)('keeps memberless Workspaces under the %s filter', (archivedFilter) => {
    const sessions = list(summary('stored', 1))
    const groups = deriveGroups(
      sessions, [workspace('empty', ['stored'])],
      rowState({ archived: ['stored'], archivedFilter }),
      noAttention, view(['empty']),
    )
    expect(groups.map(group => [group.key, group.sessionCount])).toEqual([
      ['empty', archivedFilter === 'show' ? 1 : 0],
    ])
  })

  it('marks selected Workspace and Ungrouped sessions without relying on an Intent', () => {
    const owned = summary('owned', 1)
    const loose = summary('loose', 2)
    const ws = workspace('project', ['owned'])
    const ownedGroups = deriveGroups(
      withMain(list(owned, loose), owned.id), [ws], noRows, noAttention, view(),
    )
    expect(ownedGroups.find(group => group.key === 'project')!.containsCurrent).toBe(true)
    const looseGroups = deriveGroups(
      withMain(list(owned, loose), loose.id), [ws], noRows, noAttention, view(),
    )
    expect(looseGroups.find(group => group.key === UNGROUPED_KEY)!.containsCurrent).toBe(true)
  })
})

describe('deriveFlat', () => {
  it('renders ordinary forks in the supplied order regardless of timestamps', () => {
    const parent = summary('parent', 10)
    const child = { ...summary('child', 30), parentId: parent.id }
    const tieB = summary('tie-b', 20)
    const tieA = summary('tie-a', 20)
    const rows = deriveFlat(list(parent, child, tieB, tieA), [parent.id, tieA.id, child.id, tieB.id], noRows, noAttention)
    expect(rows.map(row => row.id)).toEqual([parent.id, tieA.id, child.id, tieB.id])
  })

  it('hides subagent-origin rows but keeps ordinary forks', () => {
    const parent = summary('parent', 1)
    const fork = { ...summary('fork', 2), parentId: parent.id }
    const subagent = { ...summary('subagent', 3), parentId: parent.id, origin: 'subagent' as const }
    const ids = visibleSessionIds(withMain(list(parent, fork, subagent), subagent.id), noArchive, 'default')
    expect(ids).toEqual([parent.id, fork.id])
  })

  it('tolerates ids whose summary has not landed yet', () => {
    const partial: SessionListState = { ...list(summary('present', 1)), ids: [sid('ghost'), sid('present')] }
    expect(visibleSessionIds(partial, noArchive, 'default')).toEqual([sid('present')])
  })

  it('leaves plugin-owned lineage interpretation to row slots in both list modes', () => {
    const source = summary('shared', 1)
    const child = summary('my-branch', 2)
    const branched = branchedList([source, child], child.id, { sourceSessionId: source.id })
    const rows = deriveFlat(branched, [source.id, child.id], noRows, noAttention)
    expect(rows.every(row => !('fork' in row))).toBe(true)
    const groups = deriveGroups(branched, [workspace('first', ['shared', 'my-branch'])],
      noRows, noAttention, view(['first']))
    expect(groups[0]!.sessions.every(row => !('fork' in row))).toBe(true)
  })

  // FORK dsh-local (d70e823397): every blank stays listed (only the search
  // excludes them), so this carries the local name and expectation over the
  // base/upstream "only the current blank" wording.
  it('shows every blank session in flat order with empty canonical titles', () => {
    const currentBlank = { ...summary('current-blank', 9), blank: true, retainedBy: { mainView: 1 } }
    const staleBlank = { ...summary('stale-blank', 8), blank: true }
    const sessions = list(currentBlank, summary('real', 1), staleBlank)
    const rows = deriveFlat(sessions, visibleSessionIds(sessions, noArchive, 'default'), noRows, noAttention)
    expect(rows.map(row => row.id)).toEqual([currentBlank.id, staleBlank.id, sid('real')])
    expect(rows.map(row => row.title)).toEqual(['', '', 'real'])
    expect(rows.map(row => row.blank)).toEqual([true, true, false])
  })

  it('hides archived sessions in flat mode', () => {
    const kept = summary('kept', 1)
    const gone = summary('gone', 2)
    expect(visibleSessionIds(list(kept, gone), archived('gone'), 'default')).toEqual([kept.id])
  })

  it('keeps archived sessions visible while the view shows them', () => {
    const kept = summary('kept', 1)
    const gone = summary('gone', 2)
    expect(visibleSessionIds(list(kept, gone), archived('gone'), 'show')).toEqual([kept.id, gone.id])
  })

  it('restricts the view to archived sessions under the only filter', () => {
    const kept = summary('kept', 1)
    const gone = summary('gone', 2)
    expect(visibleSessionIds(list(kept, gone), archived('gone'), 'only')).toEqual([gone.id])
  })

  it('keeps the flat list in the supplied order — pin flags survive, the pinned band does not (sort-tier-diverge-1204)', () => {
    const sessions = list(summary('a', 2), summary('b', 2), summary('c', 2), summary('d', 3))
    const rows = deriveFlat(
      sessions, [sid('b'), sid('a'), sid('c'), sid('d')], rowState({ pinned: ['c'] }), noAttention,
    )
    // The old band would have fronted c (a single pinned row) above b/a.
    expect(rows.map(row => [row.id, row.pinned])).toEqual([
      [sid('b'), false], [sid('a'), false], [sid('c'), true], [sid('d'), false],
    ])
  })
})

describe('deriveSearchResults archive filtering', () => {
  it('archived sessions never match — not by title and not via a backend content hit', () => {
    const hit = summary('hit', 2)
    hit.title = hit.displayTitle = 'Needle row'
    const gone = summary('gone', 1)
    gone.title = gone.displayTitle = 'Needle archived'
    const result = searchResults(
      list(hit, gone),
      [],
      'needle',
      archived('gone'),
      'default',
      noAttention,
      { items: [{ sessionId: gone.id, snippet: 'needle body' }], hasMore: false },
      10,
    )
    expect(result.items.map(item => item.id)).toEqual([hit.id])
  })

  it('matches archived sessions and flags them while the view shows them', () => {
    const gone = summary('gone', 1)
    gone.title = gone.displayTitle = 'Needle archived'
    const result = searchResults(
      list(gone), [], 'needle', archived('gone'), 'show', noAttention, { items: [], hasMore: false }, 10,
    )
    expect(result.items.map(item => [item.id, item.archived])).toEqual([[gone.id, true]])
  })

  it('matches only archived sessions under the only filter', () => {
    const hit = summary('hit', 2)
    hit.title = hit.displayTitle = 'Needle row'
    const gone = summary('gone', 1)
    gone.title = gone.displayTitle = 'Needle archived'
    const result = searchResults(
      list(hit, gone), [], 'needle', archived('gone'), 'only', noAttention, { items: [], hasMore: false }, 10,
    )
    expect(result.items.map(item => [item.id, item.archived])).toEqual([[gone.id, true]])
  })
})

describe('deriveSearchResults branch marks', () => {
  it('carries the same branch facts a matching row shows in the list', () => {
    const source = summary('shared', 1)
    source.title = source.displayTitle = 'Needle source'
    const branch = summary('my-branch', 2)
    branch.title = branch.displayTitle = 'Needle branch'
    const result = searchResults(
      branchedList([source, branch], branch.id, { sourceSessionId: source.id }),
      [workspace('first', ['shared', 'my-branch'])],
      'needle',
      noArchive,
      'default',
      noAttention,
      { items: [], hasMore: false },
      10,
    )
    expect(result.items.every(item => !('fork' in item))).toBe(true)
  })
})

describe('deriveSearchResults', () => {
  it('updates the previous index to the same results as a fresh one', () => {
    const first = { ...summary('first', 1), title: 'Weekly sync notes' }
    const second = { ...summary('second', 2), title: 'Sync dashboard' }
    const before = list(first, second)
    const previous = sessionSearchIndex(before, [], noArchive, 'default')
    previous.search('sync')
    // A republish rebuilds every summary object; one title changes and one Session is new.
    const after = list({ ...first, title: 'Weekly planning' }, { ...second }, { ...summary('third', 3), title: 'Sync retro' })
    const updated = sessionSearchIndex(after, [], noArchive, 'default', previous)
    const fresh = sessionSearchIndex(after, [], noArchive, 'default')
    for (const query of ['sync', 'wkpl', 'retro']) {
      expect(updated.search(query).map(row => row.id)).toEqual(fresh.search(query).map(row => row.id))
    }
    expect(updated.search('sync').map(row => row.id)).toEqual([sid('third'), sid('second')])
  })

  it('merges local title/Workspace matches before ranked content hits and enriches duplicates', () => {
    const titleHit = summary('title-hit', 30, '/projects/a')
    titleHit.title = titleHit.displayTitle = 'Needle title'
    const workspaceHit = summary('workspace-hit', 20, '/projects/b')
    workspaceHit.title = workspaceHit.displayTitle = 'Ordinary title'
    const contentHit = summary('content-hit', 10, '/projects/c')
    const sessions = list(titleHit, workspaceHit, contentHit)
    const result = searchResults(
      sessions,
      [
        workspace('a', ['title-hit'], 'Alpha'),
        workspace('b', ['workspace-hit'], 'Needle Workspace'),
        workspace('duplicate-owner', ['title-hit'], 'Ignored duplicate owner'),
      ],
      ' NEEDLE ',
      noArchive,
      'default',
      new Map([[titleHit.id, status({
        key: 'question:1', kind: 'plan-review', sessionId: titleHit.id,
      } as SessionPendingInteraction)]]),
      {
        items: [
          { sessionId: contentHit.id, snippet: 'body needle excerpt' },
          { sessionId: contentHit.id, snippet: 'ignored duplicate excerpt' },
          { sessionId: titleHit.id, snippet: 'title session body excerpt' },
          { sessionId: sid('unknown'), snippet: 'not in session.list' },
        ],
        hasMore: false,
      },
      10,
    )

    expect(result).toEqual({
      items: [
        {
          id: titleHit.id,
          title: 'Needle title',
          workspace: 'Alpha',
          running: false,
          runningSubagentCount: 0,
          pendingInteraction: 'plan-review',
          completed: false, failed: false,
          archived: false,
          snippet: 'title session body excerpt',
        },
        {
          id: workspaceHit.id,
          title: 'Ordinary title',
          workspace: 'Needle Workspace',
          running: false,
          runningSubagentCount: 0,
          completed: false, failed: false,
          archived: false,
        },
        {
          id: contentHit.id,
          title: 'content-hit',
          workspace: 'c',
          running: false,
          runningSubagentCount: 0,
          completed: false, failed: false,
          archived: false,
          snippet: 'body needle excerpt',
        },
      ],
      hasMore: false,
    })
  })

  it('matches Session id substrings case-insensitively', () => {
    const idHit = summary('3f9a2c71-session', 2)
    idHit.title = idHit.displayTitle = 'Ordinary title'
    const other = summary('b7e0d4aa-session', 1)
    other.title = other.displayTitle = 'Another title'
    const result = searchResults(
      list(idHit, other), [], '9A2C71', noArchive, 'default', noAttention, { items: [], hasMore: false }, 10,
    )
    expect(result.items.map(item => [item.id, item.title])).toEqual([[idHit.id, 'Ordinary title']])
  })

  it('excludes blank sessions from search regardless of query or content hits', () => {
    const currentBlank = { ...summary('opaque-current', 5), blank: true }
    const staleBlank = { ...summary('new session stale', 4), blank: true }
    const sessions = list(currentBlank, staleBlank)
    // Blank placeholders never match — not their localized-display title, not
    // their id, and not even a backend content hit naming them.
    const result = searchResults(
      sessions,
      [workspace('first', ['opaque-current', 'new session stale'])],
      'new session',
      noArchive,
      'default',
      noAttention,
      {
        items: [
          { sessionId: staleBlank.id, snippet: 'stale body' },
          { sessionId: currentBlank.id, snippet: 'current body' },
        ],
        hasMore: false,
      },
      10,
    )
    expect(result.items).toEqual([])
  })

  it('uses the supplied cap and preserves either local overflow or backend hasMore', () => {
    const rows = Array.from({ length: 5 }, (_, index) => {
      const item = summary(`s-${String(index).padStart(2, '0')}`, index)
      item.title = item.displayTitle = `Needle ${String(index)}`
      return item
    })
    const overflow = searchResults(
      list(...rows),
      [],
      'needle',
      noArchive,
      'default',
      noAttention,
      { items: [], hasMore: false },
      3,
    )
    expect(overflow.items).toHaveLength(3)
    expect(overflow.hasMore).toBe(true)

    const backendMore = searchResults(
      list(summary('body', 1)),
      [],
      'needle',
      noArchive,
      'default',
      noAttention,
      { items: [{ sessionId: sid('body'), snippet: 'needle' }], hasMore: true },
      3,
    )
    expect(backendMore.items).toHaveLength(1)
    expect(backendMore.hasMore).toBe(true)
    expect(searchResults(list(), [], '  ', noArchive, 'default', noAttention, { items: [], hasMore: true }, 3))
      .toEqual({ items: [], hasMore: false })
  })
})

describe('createWorkspaceViewStore', () => {
  it('stores view preferences (grouping, expansion, archived filter)', () => {
    const store = createWorkspaceViewStore().create()
    expect(store.getSnapshot().groupBy).toBe('workspace')
    // session-row-redesign-1202 §九①: no order-by mode remains — the list
    // always ranks by the four-key formula, so the snapshot carries none.
    expect(store.getSnapshot()).not.toHaveProperty('orderBy')
    store.actions.setGroupBy('flat')
    store.actions.setGroupExpanded('alpha', true)
    store.actions.setArchivedFilter('show')
    expect(store.getSnapshot().groupBy).toBe('flat')
    expect(store.getSnapshot()).toMatchObject({
      groupExpansion: { alpha: true },
      archivedFilter: 'show',
      sessionOrderByAccount: {},
    })
  })

  it('saves Pin positions into every account the pin fronts', () => {
    const store = createWorkspaceViewStore().create()
    store.actions.pinSessionOrder('old', ['alpha'], {
      members: {
        alpha: [sid('new'), sid('archive'), sid('old')],
        beta: [sid('other-archive')],
      },
      summaries: list(summary('new', 3), summary('old', 2), summary('archive', 1), summary('other-archive', 0)).byId,
      rowState: rowState({ archived: ['archive', 'other-archive'] }),
    })
    expect(store.getSnapshot().sessionOrderByAccount)
      .toEqual({ alpha: ['old', 'new', 'archive'], beta: ['other-archive'] })
  })

  it('uses current saved positions when a Pin source carries an earlier order', () => {
    const store = createWorkspaceViewStore().create()
    const source = {
      members: { alpha: [sid('a'), sid('b'), sid('c')] },
      summaries: list(summary('a', 3), summary('b', 2), summary('c', 1)).byId,
      rowState: noRows,
    }
    // The first pin establishes the saved order the second one reconciles against.
    store.actions.pinSessionOrder('b', ['alpha'], source)
    expect(store.getSnapshot().sessionOrderByAccount.alpha).toEqual(['b', 'a', 'c'])
    store.actions.pinSessionOrder('c', ['alpha'], source)
    expect(store.getSnapshot().sessionOrderByAccount.alpha).toEqual(['c', 'b', 'a'])
  })

  it('removes view state outside the retained Workspace key set', () => {
    const store = createWorkspaceViewStore().create()
    store.actions.setGroupExpanded('', true)
    store.actions.setGroupExpanded('alpha', true)
    store.actions.setGroupExpanded('deleted', true)
    store.actions.pinSessionOrder('alpha-session', ['alpha'], {
      members: { alpha: [sid('alpha-session')], deleted: [sid('deleted-session')] },
      summaries: list(summary('alpha-session', 2), summary('deleted-session', 1)).byId,
      rowState: noRows,
    })
    store.actions.pinSessionOrder('deleted-session', ['deleted'], {
      members: { alpha: [sid('alpha-session')], deleted: [sid('deleted-session')] },
      summaries: list(summary('alpha-session', 2), summary('deleted-session', 1)).byId,
      rowState: noRows,
    })

    store.actions.retainAccountKeys(['', 'alpha'])

    const snapshot = store.getSnapshot()
    expect(snapshot.groupExpansion).toEqual({ '': true, alpha: true })
    expect(snapshot.sessionOrderByAccount).toEqual({ alpha: ['alpha-session'] })
  })

  // queue-zone-1113: the queue segment's fold (FORK queue-collapse-1112) is
  // gone with the segment — no `queueCollapsed` view state remains to persist.
})

describe('workspaceLabel', () => {
  it('uses the Ungrouped fallback and extracts POSIX and Windows basenames', () => {
    expect(workspaceLabel(undefined)).toBe('')
    expect(workspaceLabel('')).toBe('')
    expect(workspaceLabel('/projects/demo/')).toBe('demo')
    expect(workspaceLabel('C:\\projects\\demo\\')).toBe('demo')
    expect(workspaceLabel('/')).toBe('/')
  })
})

describe('parent folder membership', () => {
  it.each([
    ['/git/app', ['/git'], '/git'],
    ['/git', ['/git/'], undefined],
    ['/git-other/app', ['/git'], undefined],
    ['/git/team/app', ['/git', '/git/team'], '/git/team'],
    ['/git/team/app', ['/git/team', '/git'], '/git/team'],
    ['/git/app', ['/'], '/'],
    ['/git/app', [], undefined],
    [String.raw`C:\git\app`, ['C:/git/'], 'C:/git/'],
    [String.raw`\\server\share\app`, [String.raw`\\server\share`], String.raw`\\server\share`],
    [String.raw`/git/a\b`, ['/git/a'], undefined],
    ['/Git/app', ['/git'], undefined],
  ])('groups %s under its nearest registered ancestor', (path, parents, expected) => {
    expect(owningParentFolder(path, parents)).toBe(expected)
  })
})

it('leaves unnamed history titles empty for locale-owned row labels', () => {
  const item = summary('unnamed', 1, '/work/Default workspace')
  delete item.title
  item.displayTitle = 'Default workspace'
  const sessions = list(item)
  expect(deriveFlat(sessions, [item.id], noRows, noAttention)[0]?.title).toBe('')
})

it('marks a question row only when every active card is continued (B″ 灯改真 供给腿)', () => {
  const cards = (state: string): SessionProjectionSnapshot => ({
    values: projectionValues({
      userQuestions: { active: [{ callId: 'c1', questions: [], state }], settled: [] },
    }),
    state: 'ready',
    error: null,
  })
  const base = list(summary('all-continued', 30), summary('one-open', 20), summary('unreadable', 10))
  const withCards: SessionListState = {
    ...base,
    projectionsBySession: {
      [sid('all-continued')]: cards('continued'),
      [sid('one-open')]: cards('open'),
      // `unreadable` carries the question status but no projection block: the
      // flag stays off, so the row keeps the awaiting presentation (未知不吞已知).
    },
  }
  const statuses: SessionStatusSnapshot = new Map([
    [sid('all-continued'), status({ key: 'question:1', kind: 'question', sessionId: sid('all-continued') } as SessionPendingInteraction)],
    [sid('one-open'), status({ key: 'question:2', kind: 'question', sessionId: sid('one-open') } as SessionPendingInteraction)],
    [sid('unreadable'), status({ key: 'question:3', kind: 'question', sessionId: sid('unreadable') } as SessionPendingInteraction)],
  ])
  const flags = new Map(deriveFlat(withCards, base.ids, noRows, statuses)
    .map(node => [node.id, node.pendingQuestionContinued ?? false]))
  expect(flags.get(sid('all-continued'))).toBe(true)
  expect(flags.get(sid('one-open'))).toBe(false)
  expect(flags.get(sid('unreadable'))).toBe(false)
})

describe('deriveQueue (classification only since queue-zone-1113 — no segment renders these tiers)', () => {
  it('leads P0 awaiting-interaction over P1 unread failed stops, each by recency', () => {
    const sessions = list(
      summary('failed-old', 10), summary('failed-new', 20),
      summary('ask-old', 5), summary('ask-new', 8),
      summary('resting', 30),
    )
    const statuses: SessionStatusSnapshot = new Map([
      [sid('failed-old'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
      [sid('failed-new'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
      [sid('ask-old'), status({ key: 'question:1', kind: 'question', sessionId: sid('ask-old') } as SessionPendingInteraction)],
      [sid('ask-new'), status({ key: 'question:2', kind: 'question', sessionId: sid('ask-new') } as SessionPendingInteraction)],
      [sid('resting'), status(undefined)],
    ])
    const queue = deriveQueue(sessions, statuses, [])
    expect(queue.tiers.map(tier => tier.tier)).toEqual(['p0', 'p1'])
    expect(queue.tiers[0]!.sessions.map(node => node.id)).toEqual([sid('ask-new'), sid('ask-old')])
    expect(queue.tiers[1]!.sessions.map(node => node.id)).toEqual([sid('failed-new'), sid('failed-old')])
    expect(queue.queued).toEqual(new Map([
      [sid('ask-old'), 'p0'], [sid('ask-new'), 'p0'], [sid('failed-old'), 'p1'], [sid('failed-new'), 'p1'],
    ]))
  })

  it('skips archived and blank rows, and a clean completion never queues', () => {
    const blankRow = { ...summary('blank', 40), blank: true }
    const sessions = list(
      blankRow, summary('archived-ask', 30), summary('clean', 20), summary('ask', 10),
    )
    const statuses: SessionStatusSnapshot = new Map([
      [sid('archived-ask'), status({ key: 'question:1', kind: 'question', sessionId: sid('archived-ask') } as SessionPendingInteraction)],
      [sid('clean'), status(undefined, { completionUnread: true, completionOutcome: 'completed' })],
      [sid('ask'), status({ key: 'question:2', kind: 'question', sessionId: sid('ask') } as SessionPendingInteraction)],
    ])
    const queue = deriveQueue(sessions, statuses, [sid('archived-ask')])
    expect(queue.tiers.map(tier => tier.tier)).toEqual(['p0'])
    expect(queue.tiers[0]!.sessions.map(node => node.id)).toEqual([sid('ask')])
    expect(queue.queued).toEqual(new Map([[sid('ask'), 'p0']]))
  })

  it('skips subagent-origin rows in every tier while ordinary rows still queue', () => {
    const subagentAsk = {
      ...summary('subagent-ask', 40), parentId: sid('parent'), origin: 'subagent' as const,
    }
    const subagentFailed = {
      ...summary('subagent-failed', 35), parentId: sid('parent'), origin: 'subagent' as const,
    }
    const sessions = list(
      subagentAsk, subagentFailed, summary('ask', 30), summary('failed', 20), summary('resting', 10),
    )
    const statuses: SessionStatusSnapshot = new Map([
      [sid('subagent-ask'), status({ key: 'question:1', kind: 'question', sessionId: sid('subagent-ask') } as SessionPendingInteraction)],
      [sid('subagent-failed'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
      [sid('ask'), status({ key: 'question:2', kind: 'question', sessionId: sid('ask') } as SessionPendingInteraction)],
      [sid('failed'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
      [sid('resting'), status(undefined)],
    ])
    const queue = deriveQueue(sessions, statuses, [])
    expect(queue.tiers.map(tier => tier.tier)).toEqual(['p0', 'p1'])
    expect(queue.tiers[0]!.sessions.map(node => node.id)).toEqual([sid('ask')])
    expect(queue.tiers[1]!.sessions.map(node => node.id)).toEqual([sid('failed')])
    expect(queue.queued).toEqual(new Map([[sid('ask'), 'p0'], [sid('failed'), 'p1']]))
  })

  it('keeps a re-running failed row out of P1 while P0 keeps its awaiting row (2026-10-31 在跑出队裁定)', () => {
    const sessions = list(
      summary('running-failed', 30), summary('stopped-failed', 20), summary('running-ask', 10),
    )
    const statuses: SessionStatusSnapshot = new Map([
      [sid('running-failed'), status(undefined, { running: true, completionUnread: true, completionOutcome: 'failed' })],
      [sid('stopped-failed'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
      [sid('running-ask'), status(
        { key: 'question:1', kind: 'question', sessionId: sid('running-ask') } as SessionPendingInteraction,
        { running: true },
      )],
    ])
    const queue = deriveQueue(sessions, statuses, [])
    expect(queue.tiers.map(tier => tier.tier)).toEqual(['p0', 'p1'])
    expect(queue.tiers[0]!.sessions.map(node => node.id)).toEqual([sid('running-ask')])
    expect(queue.tiers[1]!.sessions.map(node => node.id)).toEqual([sid('stopped-failed')])
    expect(queue.queued).toEqual(new Map([[sid('running-ask'), 'p0'], [sid('stopped-failed'), 'p1']]))
  })

  it('a shutdown-cut stop files P1 red beside an ordinary failed stop; only pendingInteraction rides P0 (黄只归 ASK·statusdot-amber-revert-1231)', () => {
    const sessions = list(summary('cut', 30), summary('failed', 20), summary('ask', 10))
    const statuses: SessionStatusSnapshot = new Map([
      [sid('cut'), status(undefined, { completionUnread: true, completionOutcome: 'failed', completionInterrupted: true })],
      [sid('failed'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
      [sid('ask'), status({ key: 'question:1', kind: 'question', sessionId: sid('ask') } as SessionPendingInteraction)],
    ])
    const queue = deriveQueue(sessions, statuses, [])
    expect(queue.tiers.map(tier => tier.tier)).toEqual(['p0', 'p1'])
    // 黄带只归 ASK（待答）；被打断与真失败都落红带（打断恒红，不进 p0）。
    expect(queue.tiers[0]!.sessions.map(node => node.id)).toEqual([sid('ask')])
    expect(queue.tiers[1]!.sessions.map(node => node.id)).toEqual([sid('cut'), sid('failed')])
    expect(queue.queued.get(sid('ask'))).toBe('p0')
    expect(queue.queued.get(sid('cut'))).toBe('p1')
    expect(queue.queued.get(sid('failed'))).toBe('p1')
  })

  it('keeps a failed row with a live subagent queued red (header count) and out of the running tier (statusdot-chain-order-1123 读数一致)', () => {
    // 「停轮失败 + 子代理在跑」一个构造三个读数面：行面显红（rows用例）、
    // 队列 P1 与组头红徽标（本用例）、回合归属档不沉运行中（本用例）。
    const parent = summary('parent', 40)
    const sessions: SessionListState = {
      ...list(parent),
      projectionsBySession: { [parent.id]: catalog('child') },
    }
    const statuses: SessionStatusSnapshot = new Map([
      [parent.id, status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
      [sid('child'), status(undefined, { running: true })],
    ])
    const queue = deriveQueue(sessions, statuses, [])
    expect(queue.tiers.map(tier => tier.tier)).toEqual(['p1'])
    expect(queue.tiers[0]!.sessions.map(node => node.id)).toEqual([sid('parent')])
    const group = deriveGroups(
      sessions, [workspace('project', ['parent'])], noRows, statuses, view(['project']), queue.queued,
    )[0]!
    expect(group.queuedRed).toBe(1)
    expect(group.queuedYellow).toBe(0)
    expect(restingStateOf(parent, statuses.get(parent.id), 1)).toBe('completed')
  })

  it('keeps queued rows inside their group with no lift — the queued map only feeds the header badge (2026-12-03 对齐四键)', () => {
    const sessions = list(
      summary('resting-new', 50), summary('pinned-old', 10),
      summary('failed-old', 30), summary('ask-new', 40), summary('failed-new', 45), summary('ask-old', 20),
    )
    const statuses: SessionStatusSnapshot = new Map([
      [sid('failed-old'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
      [sid('failed-new'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
      [sid('ask-new'), status({ key: 'question:1', kind: 'question', sessionId: sid('ask-new') } as SessionPendingInteraction)],
      [sid('ask-old'), status({ key: 'question:2', kind: 'question', sessionId: sid('ask-old') } as SessionPendingInteraction)],
      [sid('resting-new'), status(undefined)],
      [sid('pinned-old'), status(undefined)],
    ])
    const members = ['resting-new', 'pinned-old', 'failed-old', 'ask-new', 'failed-new', 'ask-old']
    const queue = deriveQueue(sessions, statuses, [])
    // 2026-12-03 队列段对齐四键 (ask `four-key-adoption`): queued rows never
    // leave the caller's four-key order — and pin no longer leads a band
    // (sort-tier-diverge-1204); failed-new shows once, at its supplied
    // position (no red band, no pin band).
    const rows = rowState({ pinned: ['pinned-old', 'failed-new'] })
    const group = deriveGroups(
      sessions, [workspace('project', members)], rows, statuses, view(['project']), queue.queued,
    )[0]!
    // Nothing is extracted: the count still holds every visible member, and
    // the queued map still reports each tier for the header badge (red first).
    expect(group.sessionCount).toBe(6)
    expect([group.queuedRed, group.queuedYellow]).toEqual([2, 2])
    expect(group.sessions.map(node => node.id)).toEqual([
      sid('resting-new'), sid('pinned-old'), sid('failed-old'),
      sid('ask-new'), sid('failed-new'), sid('ask-old'),
    ])
    // A folded group keeps its counts for the badge while showing no rows.
    const folded = deriveGroups(
      sessions, [workspace('project', members)], rows, statuses, view([]), queue.queued,
    )[0]!
    expect([folded.queuedRed, folded.queuedYellow]).toEqual([2, 2])
    expect(folded.sessions).toEqual([])
  })

  it('tallies resting members for the header — the running tier, busy rows included, folded groups keep it (header-count-1213)', () => {
    const sessions: SessionListState = {
      ...list(
        summary('running-now', 50), summary('stopped-failed', 45),
        summary('stopped-ask', 40), summary('stopped-rest', 10),
        summary('busy-subagent', 30), summary('busy-job', 20),
        { ...summary('busy-child', 29), parentId: sid('busy-subagent'), origin: 'subagent' as const, running: true },
      ),
      projectionsBySession: { [sid('busy-subagent')]: catalog('busy-child') },
    }
    const statuses: SessionStatusSnapshot = new Map([
      [sid('running-now'), status(undefined, { running: true })],
      [sid('stopped-failed'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
      [sid('stopped-ask'), status({ key: 'question:1', kind: 'question', sessionId: sid('stopped-ask') } as SessionPendingInteraction)],
      [sid('stopped-rest'), status(undefined)],
      // 已停轮口径 (busy 修正 2026-12-16): an own turn that is stopped but still
      // carries a live subagent or background job draws the spinner and sorts
      // under 运行中, so it must not be tallied as stopped — reading only
      // `!running` counted both rows and made the header outnumber the rows
      // that read as stopped (m-note folder: 4 shown vs 3 read).
      [sid('busy-subagent'), status(undefined)],
      [sid('busy-job'), status(undefined, { activeJobCount: 1 })],
    ])
    const members = ['running-now', 'stopped-failed', 'stopped-ask', 'stopped-rest', 'busy-subagent', 'busy-job']
    const group = deriveGroups(
      sessions, [workspace('project', members)], noRows, statuses, view(['project']), new Map(),
    )[0]!
    // 已停轮口径 = resting tier ≠ running（完成 / 失败 / 等人 / 空闲同类计入，
    // 自身在跑与旁路在跑都不计）: 6 members, 1 running + 2 busy → stoppedCount 3;
    // running = total − stopped.
    expect(group.sessionCount).toBe(6)
    expect(group.stoppedCount).toBe(3)
    expect(group.sessions.find(node => node.id === sid('busy-subagent')))
      .toMatchObject({ running: false, runningSubagentCount: 1 })
    // Folded: tallied from the UNFILTERED members, so the folded header
    // carries the count too (it never hides behind a click).
    const folded = deriveGroups(
      sessions, [workspace('project', members)], noRows, statuses, view([]), new Map(),
    )[0]!
    expect(folded.stoppedCount).toBe(3)
    expect(folded.sessions).toEqual([])
  })

  it('leaves a group without queued rows in its ordinary order and reports zero bands', () => {
    const sessions = list(summary('b', 2), summary('a', 1))
    const groups = deriveGroups(
      sessions, [workspace('project', ['b', 'a'])], noRows, noAttention, view(['project']), new Map(),
    )
    expect([groups[0]!.queuedRed, groups[0]!.queuedYellow]).toEqual([0, 0])
    expect(groups[0]!.sessions.map(node => node.id)).toEqual([sid('b'), sid('a')])
  })
})

describe('队列段抬顶退役（2026-12-03 对齐四键 · ask four-key-adoption「没有【红黄压过档位】的案例了吧？」）', () => {
  it('未冻排队红行不越档位：四键排完后队列只计数不挪位，冻结仍沉底（截图 12 行 · 行1 归位本档段首）', () => {
    const sessions = list(
      summary('thaw-green', 49), summary('thaw-gray', 1),
      summary('failed-red', 1440), summary('rest-gray', 1),
    )
    const statuses: SessionStatusSnapshot = new Map([
      [sid('thaw-green'), status(undefined, { completionUnread: true })],
      [sid('thaw-gray'), status(undefined)],
      [sid('failed-red'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
      [sid('rest-gray'), status(undefined)],
    ])
    const tiers = new Map<string, SortTier>([
      [sid('thaw-green'), 'human'],
      [sid('thaw-gray'), 'human'],
      [sid('failed-red'), 'auto'],
      [sid('rest-gray'), 'auto'],
    ])
    const queue = deriveQueue(sessions, statuses, [])
    // 排队判据同源：红状态行就是 p1（组头红徽标的那个 1）。
    expect(queue.queued.get(sid('failed-red'))).toBe('p1')
    // 四键序：人解段（绿 > 灰）在前，托管段红灯只在本档段首 —— 不得抬到人解之上。
    const ordered = orderByResting(sessions.ids, sessions, statuses, undefined, tiers)
    expect(ordered).toEqual([sid('thaw-green'), sid('thaw-gray'), sid('failed-red'), sid('rest-gray')])
    const groups = deriveGroups(
      sessions, [workspace('project', ordered)], noRows, statuses, view(['project']), queue.queued,
    )
    expect(groups[0]!.sessions.map(node => node.id)).toEqual([
      sid('thaw-green'), sid('thaw-gray'), sid('failed-red'), sid('rest-gray'),
    ])
    // 计数通道照旧：红徽标仍然数出这一条排队红行。
    expect([groups[0]!.queuedRed, groups[0]!.queuedYellow]).toEqual([1, 0])
    // 键① 连续性：已冻的排队红行沉到四键队尾（红灯照亮、位置沉底），队列依旧只计数。
    const frozenOrdered = orderByResting(sessions.ids, sessions, statuses, new Set([sid('failed-red')]), tiers)
    expect(frozenOrdered).toEqual([sid('thaw-green'), sid('thaw-gray'), sid('rest-gray'), sid('failed-red')])
    const frozenGroups = deriveGroups(
      sessions, [workspace('project', frozenOrdered)], noRows, statuses, view(['project']), queue.queued,
    )
    expect(frozenGroups[0]!.sessions.map(node => node.id)).toEqual([
      sid('thaw-green'), sid('thaw-gray'), sid('rest-gray'), sid('failed-red'),
    ])
  })
})

describe('home label (collab step3 §6.1 归宿短标)', () => {
  it('reads the group header Workspace title on grouped rows and leaves the loose bucket unlabeled', () => {
    const sessions = list(summary('member', 2), summary('loose', 1))
    const groups = deriveGroups(
      sessions, [workspace('alpha', ['member'], 'm-note')], noRows, noAttention, view(['alpha', UNGROUPED_KEY]),
    )
    expect(groups.map(group => group.label)).toEqual(['m-note', ''])
    expect(groups[0]!.sessions.map(node => node.homeLabel)).toEqual(['m-note'])
    expect(groups[1]!.sessions.map(node => node.homeLabel)).toEqual([undefined])
  })

  it('labels flat rows and queued rows from the same Workspace title map', () => {
    const sessions = list(summary('member', 2), summary('loose', 1))
    const workspaces = [workspace('alpha', ['member', 'ask', 'failed'], 'm-note')]
    expect(deriveFlat(sessions, sessions.ids, noRows, noAttention, workspaces).map(node => node.homeLabel))
      .toEqual(['m-note', undefined])
    // A composition without the Workspace baseline keeps its rows unlabeled.
    expect(deriveFlat(sessions, sessions.ids, noRows, noAttention).map(node => node.homeLabel))
      .toEqual([undefined, undefined])

    const queued = list(summary('ask', 20), summary('failed', 10))
    const statuses: SessionStatusSnapshot = new Map([
      [sid('ask'), status({ key: 'question:1', kind: 'question', sessionId: sid('ask') } as SessionPendingInteraction)],
      [sid('failed'), status(undefined, { completionUnread: true, completionOutcome: 'failed' })],
    ])
    const queue = deriveQueue(queued, statuses, [], workspaces)
    expect(queue.tiers.flatMap(tier => tier.sessions).map(node => [node.id, node.homeLabel])).toEqual([
      [sid('ask'), 'm-note'], [sid('failed'), 'm-note'],
    ])
  })
})

describe('compareRestingRows (collab step3 §6.2, q6-attr)', () => {
  it('leads pinned rows, then the more recently active', () => {
    const pinnedOld = restingFacts(true, 'silent', 1)
    const plainNew = restingFacts(false, 'silent', 10)
    expect(compareRestingRows(pinnedOld, plainNew)).toBeLessThan(0)
    expect(compareRestingRows(plainNew, pinnedOld)).toBeGreaterThan(0)
    expect(compareRestingRows(restingFacts(false, 'silent', 10), restingFacts(false, 'silent', 2))).toBeLessThan(0)
  })
})

describe('状态序 compareRestingRows（拍板账⑧：已完成 > 静默 > 运行中）', () => {
  it('状态序：已完成行排在运行中行之前', () => {
    expect(compareRestingRows(restingFacts(false, 'completed', 1), restingFacts(false, 'running', 100)))
      .toBeLessThan(0)
    expect(compareRestingRows(restingFacts(false, 'running', 100), restingFacts(false, 'completed', 1)))
      .toBeGreaterThan(0)
  })

  it('状态序：静默档夹在已完成与运行中之间', () => {
    expect(compareRestingRows(restingFacts(false, 'silent', 1), restingFacts(false, 'running', 100)))
      .toBeLessThan(0)
    expect(compareRestingRows(restingFacts(false, 'completed', 1), restingFacts(false, 'silent', 100)))
      .toBeLessThan(0)
  })

  it('状态序：置顶仍领先状态序（置顶过渡优先）', () => {
    expect(compareRestingRows(restingFacts(true, 'running', 1), restingFacts(false, 'completed', 100)))
      .toBeLessThan(0)
    expect(compareRestingRows(restingFacts(false, 'completed', 100), restingFacts(true, 'running', 1)))
      .toBeGreaterThan(0)
  })

  it('状态序：同档按最后活跃时间 tiebreak', () => {
    expect(compareRestingRows(restingFacts(false, 'completed', 10), restingFacts(false, 'completed', 5)))
      .toBeLessThan(0)
    expect(compareRestingRows(restingFacts(false, 'running', 10), restingFacts(false, 'running', 5)))
      .toBeLessThan(0)
    expect(compareRestingRows(restingFacts(false, 'silent', 5), restingFacts(false, 'silent', 10)))
      .toBeGreaterThan(0)
  })
})

describe('状态序 restingStateOf（绿点完成态=已完成 / running=运行中 / 其余静默）', () => {
  it('状态序：在跑优先，即使耐久绿点还亮着', () => {
    expect(restingStateOf({ running: true }, statusRow({ running: true, completionUnread: true })))
      .toBe('running')
    expect(restingStateOf({ running: true }, undefined)).toBe('running')
  })

  it('状态序：耐久绿点读已完成，非运行中行读静默', () => {
    expect(restingStateOf({ running: false }, statusRow({ completionUnread: true }))).toBe('completed')
    expect(restingStateOf({ running: false }, undefined)).toBe('silent')
    expect(restingStateOf({ running: false }, statusRow({}))).toBe('silent')
  })

  it('状态序：状态缺省时回落 Host 列表行的 running 基线', () => {
    expect(restingStateOf({ running: true }, statusRow({ running: undefined }))).toBe('running')
  })

  it('状态序：子代理 / 后台任务在跑即归运行中，即使耐久绿点亮着（与行面转圈、齿轮同源）', () => {
    expect(restingStateOf({ running: false }, statusRow({ completionUnread: true }), 1))
      .toBe('running')
    expect(restingStateOf({ running: false }, statusRow({ completionUnread: true, activeJobCount: 1 })))
      .toBe('running')
    expect(restingStateOf({ running: false }, statusRow({ activeJobCount: 2 }))).toBe('running')
    expect(restingStateOf({ running: false }, statusRow({}), 3)).toBe('running')
    // 没有活动事实时档位口径不变：绿点亮着仍是已完成。
    expect(restingStateOf({ running: false }, statusRow({ completionUnread: true }), 0))
      .toBe('completed')
  })

  it('状态序：停轮未读失败先于 busy 判——旁路在跑不沉 running 档（statusdot-chain-order-1123 镜像行面）', () => {
    // 失败×子代理 / 失败×后台：行面显红 → 归「等我处理」档，不沉运行中。
    expect(restingStateOf({ running: false }, statusRow({ completionUnread: true, completionOutcome: 'failed' }), 2))
      .toBe('completed')
    expect(restingStateOf(
      { running: false }, statusRow({ completionUnread: true, completionOutcome: 'failed', activeJobCount: 1 }),
    )).toBe('completed')
    // `!running` 闸：自身在跑的失败未读仍读运行中（行面在跑显转圈同源）。
    expect(restingStateOf(
      { running: false }, statusRow({ running: true, completionUnread: true, completionOutcome: 'failed' }), 1,
    )).toBe('running')
    // §3.8 绿点被旁路压制语义零改：非失败的未读完成 + 旁路仍归运行中。
    expect(restingStateOf({ running: false }, statusRow({ completionUnread: true }), 1)).toBe('running')
  })
})

describe('四键 orderByResting（§九① 唯一公式：冻结 > 档位 > 状态色 > 最近更新）', () => {
  it('键④ 状态色：红 > 黄 > 绿 > 转圈 > 灰，同色按活跃时间新在前', () => {
    const fixture = stateOrderFixture([
      { summary: summary('gray-old', 10), status: statusRow({}) },
      { summary: summary('spinning', 100), status: statusRow({ running: true }) },
      { summary: summary('green', 50), status: statusRow({ completionUnread: true }) },
      {
        summary: summary('yellow-new', 5),
        status: statusRow({ pendingInteraction: { key: 'a:1', kind: 'approval', sessionId: sid('yellow-new') } as SessionPendingInteraction }),
      },
      { summary: summary('red', 1), status: statusRow({ completionUnread: true, completionOutcome: 'failed' }) },
      { summary: summary('gray-new', 200), status: statusRow({}) },
    ])
    expect(orderByResting(
      [sid('gray-old'), sid('spinning'), sid('green'), sid('yellow-new'), sid('red'), sid('gray-new')],
      fixture.list,
      fixture.statuses,
    )).toEqual([sid('red'), sid('yellow-new'), sid('green'), sid('spinning'), sid('gray-new'), sid('gray-old')])
  })

  it('键① 冻结态：已冻行沉底——红灯也压不过未冻行（「有的红灯黄灯，我也想先冻结」）', () => {
    const fixture = stateOrderFixture([
      { summary: summary('frozen-red', 999), status: statusRow({ completionUnread: true, completionOutcome: 'failed' }) },
      { summary: summary('live-gray', 1), status: statusRow({}) },
    ])
    expect(orderByResting(
      [sid('frozen-red'), sid('live-gray')],
      fixture.list,
      fixture.statuses,
      new Set([sid('frozen-red')]),
    )).toEqual([sid('live-gray'), sid('frozen-red')])
  })

  it('无状态快照时退化为纯活跃度序（全体灰），未知成员等待其摘要', () => {
    const fixture = stateOrderFixture([
      { summary: summary('older', 20), status: statusRow({}) },
      { summary: summary('newer', 100), status: statusRow({}) },
    ])
    expect(orderByResting(
      [sid('older'), sid('newer'), sid('missing')],
      fixture.list,
      fixture.statuses,
    )).toEqual([sid('newer'), sid('older')])
  })

  it('带后台任务的完成行画转圈、沉在灰行之上，不夹在【新完成】中间', () => {
    const fixture = stateOrderFixture([
      { summary: summary('done-new', 500), status: statusRow({ completionUnread: true }) },
      { summary: summary('busy-job', 400), status: statusRow({ completionUnread: true, activeJobCount: 1 }) },
      { summary: summary('done-old', 300), status: statusRow({ completionUnread: true }) },
      { summary: summary('silent', 100), status: statusRow({}) },
    ])
    expect(orderByResting(
      [sid('busy-job'), sid('done-new'), sid('done-old'), sid('silent')],
      fixture.list,
      fixture.statuses,
    )).toEqual([sid('done-new'), sid('done-old'), sid('busy-job'), sid('silent')])
  })

  it('子代理在跑的完成行画转圈、沉在绿行之下（行面转圈 ≠ 新完成）', () => {
    const parent = summary('parent', 400)
    const child = { ...summary('child', 100), parentId: parent.id, running: true }
    const done = summary('done', 500)
    const sessions: SessionListState = {
      ...list(parent, child, done),
      projectionsBySession: { [parent.id]: catalog('child') },
    }
    const statuses = new Map<SessionId, SessionStatus>([
      [parent.id, statusRow({ completionUnread: true })],
      [child.id, statusRow({ running: true })],
      [done.id, statusRow({ completionUnread: true })],
    ])
    expect(orderByResting([sid('parent'), sid('child'), sid('done')], sessions, statuses))
      .toEqual([sid('done'), sid('parent'), sid('child')])
  })

  it('键③ 权限（冻结轴二值）：人解 ＞ 托管未冻 ＞ 人冻 —— freezeControl 快照接线（row-perm-triaxis-1221 二值化）', () => {
    const fixture = stateOrderFixture([
      { summary: summary('auto', 100), status: statusRow({}) },
      { summary: summary('thaw', 100), status: statusRow({}) },
      { summary: summary('freeze', 100), status: statusRow({}) },
    ])
    // 二值 SortTier ('human' | 'auto'): 人解/人冻的差别不在权限冻结轴里，而在
    // 键② `frozen` —— 'freeze' 必须真的已冻，才被键② 沉底（本夹具唯一已冻行）。
    const tiers = new Map<string, SortTier>([
      [sid('auto'), 'auto'],
      [sid('thaw'), 'human'],
      [sid('freeze'), 'human'],
    ])
    expect(orderByResting(
      [sid('freeze'), sid('auto'), sid('thaw')],
      fixture.list,
      fixture.statuses,
      new Set([sid('freeze')]),
      tiers,
    )).toEqual([sid('thaw'), sid('auto'), sid('freeze')])
    // 快照缺席 = schema 默认 'auto'：全体同档 → 同色同时间按 Session id 决胜
    // （向后兼容：不传 tiers 时四键其余三键行为逐字节不变）。
    expect(orderByResting(
      [sid('freeze'), sid('auto'), sid('thaw')],
      fixture.list,
      fixture.statuses,
    )).toEqual([sid('auto'), sid('freeze'), sid('thaw')])
  })
})

describe('截图回放（2026-12-03 用户截图 · m-note 组 10 行 → 四键唯一公式，数据级自验）', () => {
  it('人解行头、绿先于灰按新旧、三行已冻红行沉底不进红段（「排序没好」报障数据跑真管线）', () => {
    // 截图事实 (m-note 组 ●10, 2026-12-03): 行1-3 ⊗红·1d·🔒(人冻档)、行4 ✓6min、
    // 行5 ✓17min·☀(人解档, 选中)、行6 ○16min、行7 ○17min、行8 ●19min·⚙、
    // 行9 ○18min·⚙、行10 ○18min·⚙ — 旧行序恰是报障序 (冻结红行压顶、灰区乱序)。
    const NOW = 10_000_000
    const min = (m: number) => NOW - m * 60_000
    const fixture = stateOrderFixture([
      { summary: summary('r01', min(1440)), status: statusRow({ completionUnread: true, completionOutcome: 'failed' }) },
      { summary: summary('r02', min(1440)), status: statusRow({ completionUnread: true, completionOutcome: 'failed' }) },
      { summary: summary('r03', min(1440)), status: statusRow({ completionUnread: true, completionOutcome: 'failed' }) },
      { summary: summary('r04', min(6)), status: statusRow({ completionUnread: true }) },
      { summary: summary('r05', min(17)), status: statusRow({ completionUnread: true }) },
      { summary: summary('r06', min(16)), status: statusRow({}) },
      { summary: summary('r07', min(17)), status: statusRow({}) },
      { summary: summary('r08', min(19)), status: statusRow({}) },
      { summary: summary('r09', min(18)), status: statusRow({}) },
      { summary: summary('r10', min(18)), status: statusRow({}) },
    ])
    const frozen = new Set<string>(['r01', 'r02', 'r03'])
    const tiers = new Map<string, SortTier>([
      ['r01', 'human'], ['r02', 'human'], ['r03', 'human'], // 行1-3 人冻（human + 已冻 → 键② 沉底）
      ['r05', 'human'], // 行5 人解（human + 未冻 → 键③ 权限双非居首）
      // 其余 = schema 默认 auto (行4 无钮无记录、行8-10 按钮 = ⚙)
    ])
    // WorkspaceBrowser 接线 (L1093): 四键先排 memberIds, 排好的序再进组。
    const screenshotOrder = ['r01', 'r02', 'r03', 'r04', 'r05', 'r06', 'r07', 'r08', 'r09', 'r10']
    const ordered = orderByResting(screenshotOrder.map(sid), fixture.list, fixture.statuses, frozen, tiers)
    // 队列面同源: 三行停轮未读失败本要进红段抬顶 (queue-zone-1113)。
    const queue = deriveQueue(fixture.list, fixture.statuses, [])
    expect(queue.queued.get(sid('r01'))).toBe('p1')
    const groups = deriveGroups(
      fixture.list,
      [workspace('mnote', ordered)],
      noRows,
      fixture.statuses,
      view(['mnote']),
      queue.queued,
      // frozen 形参已随 sort-tier-diverge-1204 移除：键① 沉底由上游 orderByResting 完成，此处只保序分组
    )
    expect(groups[0]!.sessions.map(session => session.id)).toEqual([
      sid('r05'), // 键③ 权限双非抬顶 (截图行5)
      sid('r04'), // 键④ 状态色绿区先于灰区 (截图行4)
      sid('r06'), sid('r07'), sid('r09'), sid('r10'), sid('r08'), // 灰区键⑤ 新→旧 (截图行6,7,9,10,8)
      sid('r01'), sid('r02'), sid('r03'), // 键② 已冻沉底 + 红段不抬已冻行 (截图行1-3)
    ])
  })
})

describe('sortColorOf（键④ 状态色 = 行面状态点同源映射，镜像 sessionBaseStatuses）', () => {

  const color = (
    summary_: SessionSummary,
    status_: SessionStatus | undefined,
    runningSubagents = 0,
    list_ = list(summary_),
  ) => sortColorOf(list_, summary_, status_, runningSubagents)

  it('等人 = 黄，停轮未读失败 = 红（即使旁路在跑）', () => {
    expect(color(
      summary('ask', 1),
      status({ key: 'a:1', kind: 'approval', sessionId: sid('ask') } as SessionPendingInteraction),
    )).toBe('yellow')
    expect(color(
      summary('failed', 1),
      statusRow({ completionUnread: true, completionOutcome: 'failed', activeJobCount: 2 }),
    )).toBe('red')
  })

  it('被打断 = 红，黄座不为打断留（黄只归 ASK·statusdot-amber-revert-1231）', () => {
    expect(color(
      summary('cut', 1),
      statusRow({ completionUnread: true, completionOutcome: 'failed', completionInterrupted: true, activeJobCount: 2 }),
    )).toBe('red')
    // 反例：真失败（无 completionInterrupted）同红——打断不因旁路在跑降黄。
    expect(color(
      summary('failed', 1),
      statusRow({ completionUnread: true, completionOutcome: 'failed' }),
    )).toBe('red')
  })

  it('B″ 灯改真：在跑且问题卡全部 continued = 转圈，不亮黄灯', () => {
    const row = summary('q', 1)
    const sessions: SessionListState = {
      ...list(row),
      projectionsBySession: {
        [row.id]: {
          values: projectionValues({
            userQuestions: { active: [{ callId: 'c1', questions: [], state: 'continued' }], settled: [] },
          }),
          state: 'ready',
          error: null,
        },
      },
    }
    expect(sortColorOf(
      sessions,
      row,
      status({ key: 'q:1', kind: 'question', sessionId: sid('q') } as SessionPendingInteraction, { running: true }),
    )).toBe('spinning')
  })

  it('在跑/子代理/后台任务 = 转圈，待唤醒 = 灰，耐久绿点 = 绿，静默 = 灰', () => {
    expect(color(summary('run', 1), statusRow({ running: true }))).toBe('spinning')
    expect(color(summary('sub', 1), statusRow({}), 1)).toBe('spinning')
    expect(color(summary('job', 1), statusRow({ activeJobCount: 1 }))).toBe('spinning')
    expect(color(summary('nap', 1), statusRow({ pendingWakeup: true }))).toBe('gray')
    expect(color(summary('done', 1), statusRow({ completionUnread: true }))).toBe('green')
    expect(color(summary('quiet', 1), statusRow({}))).toBe('gray')
  })

  it('失联虚环不改色：最后已知状态照常参与排序', () => {
    expect(color(
      summary('stale-done', 1),
      statusRow({ completionUnread: true, statusStale: true, heartbeatStale: true }),
    )).toBe('green')
  })
})

describe('四键 compareFourKeyRows（设计 §一：冻结 > 权限 > 状态色 > 最近更新，2026-12-28 权限四档）', () => {
  /**
   * Sort a shuffled fixture set with the four-key formula.
   * @param rows - row facts in any input order.
   * @returns the same rows, ranked.
   */
  const sorted = (...rows: FourKeyFacts[]): FourKeyFacts[] => [...rows].sort(compareFourKeyRows)

  // 用户三行分组第 2 行的四行（照旧成立）: 人工绿灯 > 人工灰灯 > 托管未冻结绿灯 > 托管未冻结灰灯。
  // 时间戳刻意倒挂（越该排后的越新），顺序只能来自键①~③。
  // 二值 tier (row-perm-triaxis-1221): 人解 = `human` + 未冻，人冻 = `human` + 已冻；
  // archiveManaged 按类缺省 = 人解/人冻 双非（false）、托管 双托（true）。
  const humanThawGreen: FourKeyFacts = { frozen: false, tier: 'human', archiveManaged: false, color: 'green', updatedAt: 1 }
  const humanThawGray: FourKeyFacts = { frozen: false, tier: 'human', archiveManaged: false, color: 'gray', updatedAt: 2 }
  const autoGreen: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: true, color: 'green', updatedAt: 3 }
  const autoGray: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: true, color: 'gray', updatedAt: 4 }
  // 裁定甲（2026-12-28）已冻道翻面: 人冻（双非）＞ 托管已冻（双托）—— 旧「三行分组
  // 第 3 行」park-last 序随甲选项知情作废（ask `sort-perm`）。
  const autoFrozenGray: FourKeyFacts = { frozen: true, tier: 'auto', archiveManaged: true, color: 'gray', updatedAt: 5 }
  const humanFreezeRed: FourKeyFacts = { frozen: true, tier: 'human', archiveManaged: false, color: 'red', updatedAt: 99 }
  // 四键新序: 人解灰 ＞ 托管红（权限压过状态色）。
  const autoRed: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: true, color: 'red', updatedAt: 100 }
  // 冻结沉底: 未冻的灰灯也压过已冻的红灯（键② 压过键③）。
  const frozenAutoRed: FourKeyFacts = { frozen: true, tier: 'auto', archiveManaged: true, color: 'red', updatedAt: 500 }

  it('四键：三行分组第 2 行照旧——人工绿 > 人工灰 > 托管未冻绿 > 托管未冻灰（权限 > 状态色）', () => {
    expect(sorted(autoGray, humanThawGray, autoGreen, humanThawGreen))
      .toEqual([humanThawGreen, humanThawGray, autoGreen, autoGray])
    expect(compareFourKeyRows(humanThawGreen, autoGreen)).toBeLessThan(0)
    expect(compareFourKeyRows(autoGreen, humanThawGray)).toBeGreaterThan(0)
  })

  it('四键：已冻道翻面（裁定甲 2026-12-28）——人冻（双非）＞ 托管已冻（双托），色与时间都翻不了盘', () => {
    expect(sorted(humanFreezeRed, autoFrozenGray))
      .toEqual([humanFreezeRed, autoFrozenGray])
    expect(compareFourKeyRows(humanFreezeRed, autoFrozenGray)).toBeLessThan(0)
  })

  it('四键：人解灰 ＞ 托管红（档位键压过状态色键，处置＞紧急 = ask four-key-adoption）', () => {
    expect(compareFourKeyRows(humanThawGray, autoRed)).toBeLessThan(0)
    expect(compareFourKeyRows(autoRed, humanThawGray)).toBeGreaterThan(0)
  })

  it('四键：冻结沉底——任意未冻行排在任意已冻行之前（键② 压一切，含压状态色）', () => {
    expect(compareFourKeyRows(autoGray, frozenAutoRed)).toBeLessThan(0)
    expect(compareFourKeyRows(frozenAutoRed, autoGray)).toBeGreaterThan(0)
    expect(compareFourKeyRows(humanThawGreen, humanFreezeRed)).toBeLessThan(0)
    expect(sorted(frozenAutoRed, autoRed, autoGray, humanThawGreen))
      .toEqual([humanThawGreen, autoRed, autoGray, frozenAutoRed])
  })

  it('四键：同档同冻内状态色序 红 > 黄 > 绿 > 转圈 > 灰', () => {
    const red: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: true, color: 'red', updatedAt: 1 }
    const yellow: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: true, color: 'yellow', updatedAt: 2 }
    const green: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: true, color: 'green', updatedAt: 3 }
    const spinning: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: true, color: 'spinning', updatedAt: 4 }
    const gray: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: true, color: 'gray', updatedAt: 5 }
    expect(sorted(gray, spinning, green, yellow, red)).toEqual([red, yellow, green, spinning, gray])
  })

  it('四键：同档同色同冻内最近更新新 > 旧，全等返回 0', () => {
    const newer: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: true, color: 'green', updatedAt: 100 }
    const older: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: true, color: 'green', updatedAt: 10 }
    expect(compareFourKeyRows(newer, older)).toBeLessThan(0)
    expect(compareFourKeyRows(older, newer)).toBeGreaterThan(0)
    expect(compareFourKeyRows(newer, { ...newer })).toBe(0)
  })

  it('四键（权限四档 + 键② 分道）：类缺省序 人解 ＞ 托管未冻 ＞ 人冻 ＞ 托管已冻 —— 时间与色都翻不了盘', () => {
    // 时间戳递增（越该垫底的越新）、颜色全部同为灰：顺序只能来自键②+③。
    // 类缺省 = 双非（人）/ 双托（bot）；裁定甲后已冻道翻面：人冻（双非）先于托管已冻（双托）。
    const humanThaw: FourKeyFacts = { frozen: false, tier: 'human', archiveManaged: false, color: 'gray', updatedAt: 1 }
    const autoUnfrozen: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: true, color: 'gray', updatedAt: 2 }
    const autoFrozen: FourKeyFacts = { frozen: true, tier: 'auto', archiveManaged: true, color: 'gray', updatedAt: 3 }
    const humanFrozen: FourKeyFacts = { frozen: true, tier: 'human', archiveManaged: false, color: 'gray', updatedAt: 4 }
    expect(sorted(humanFrozen, autoFrozen, autoUnfrozen, humanThaw))
      .toEqual([humanThaw, autoUnfrozen, humanFrozen, autoFrozen])
    expect(compareFourKeyRows(humanThaw, autoUnfrozen)).toBeLessThan(0) // 人解 ＞ 托管未冻
    expect(compareFourKeyRows(autoUnfrozen, humanFrozen)).toBeLessThan(0) // 托管未冻 ＞ 人冻（键② 压键③）
    expect(compareFourKeyRows(humanFrozen, autoFrozen)).toBeLessThan(0) // 人冻 ＞ 托管已冻（翻面）
  })

  it('键③ 权限四档（裁定甲 2026-12-28）：双非 ＞ A非F托 ＞ A托F非 ＞ 双托 —— A 主 F 次，跨轴次序是甲案核心', () => {
    // 同为未冻、同色同时间：顺序只能来自键③ 四档 rank = (A非 ? 0 : 2) + (F非 ? 0 : 1)。
    const shuangFei: FourKeyFacts = { frozen: false, tier: 'human', archiveManaged: false, color: 'gray', updatedAt: 1 }
    const aFeiFTuo: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: false, color: 'gray', updatedAt: 2 }
    const aTuoFFei: FourKeyFacts = { frozen: false, tier: 'human', archiveManaged: true, color: 'gray', updatedAt: 3 }
    const shuangTuo: FourKeyFacts = { frozen: false, tier: 'auto', archiveManaged: true, color: 'gray', updatedAt: 4 }
    expect(sorted(shuangTuo, aTuoFFei, aFeiFTuo, shuangFei))
      .toEqual([shuangFei, aFeiFTuo, aTuoFFei, shuangTuo])
    expect(compareFourKeyRows(aFeiFTuo, aTuoFFei)).toBeLessThan(0) // F蓝A红 ＞ F红A蓝 = 归档破同分
    expect(compareFourKeyRows(shuangFei, aFeiFTuo)).toBeLessThan(0) // 双非 ＞ A非F托
    expect(compareFourKeyRows(aTuoFFei, shuangTuo)).toBeLessThan(0) // A托F非 ＞ 双托
  })

  it('8 区矩阵（row-perm-triaxis-1221 §2 逐格一区）：未冻 4 区在前、已冻 4 区在后，区内同为四档序', () => {
    // 键② 现态 2 × 键③ 权限 4 = 8 区；时间戳按最终区序递增（越该垫底的越新）、
    // 全灰同色：区序只能来自键②+③ —— 判据 2 的逐格断言。
    const zone = (frozen: boolean, tier: SortTier, archiveManaged: boolean, updatedAt: number): FourKeyFacts =>
      ({ frozen, tier, archiveManaged, color: 'gray', updatedAt })
    const unfrozenZones: FourKeyFacts[] = [ // 未冻 4 区: 双非 → A非F托 → A托F非 → 双托
      zone(false, 'human', false, 1), zone(false, 'auto', false, 2),
      zone(false, 'human', true, 3), zone(false, 'auto', true, 4),
    ]
    const frozenZones: FourKeyFacts[] = [ // 已冻 4 区: 同序
      zone(true, 'human', false, 5), zone(true, 'auto', false, 6),
      zone(true, 'human', true, 7), zone(true, 'auto', true, 8),
    ]
    expect(sorted(...frozenZones, ...unfrozenZones)).toEqual([...unfrozenZones, ...frozenZones])
    // 逐格: 每格先于后格（跨段也成立: 末未冻区 ＞ 首已冻区 = 键② 压键③）。
    const all = [...unfrozenZones, ...frozenZones]
    for (let i = 0; i < all.length - 1; i++) {
      expect(compareFourKeyRows(all[i]!, all[i + 1]!)).toBeLessThan(0)
    }
  })
})

// ── abcd-attention-landing-1206 分期2：五层排序链（键① 注意力温度） ──
describe('ABCD 五层排序（abcd-attention-landing-1206 分期2）', () => {
  /** A list row carrying an explicit attention-tier projection (会话侧单源读面). */
  const tiered = (id: string, tier: AttentionTier, updatedAt: number): SessionSummary => ({
    ...summary(id, updatedAt),
    projectionValues: projectionValues({ attentionTier: tier }),
  })

  it('全 C 输入 → 输出只由键②③④⑤ 决定（键① 零回归夹具）', () => {
    // 键① 在全 C 输入下恒定 ⇒ 输出只由键②③④⑤（权限四档新序）决定。行集刻意覆盖
    // 各键差异：人解/托管/人冻、未冻/已冻、红/灰、时间差；投影一半缺省
    // （fail-open C）、一半显式 'C' —— 两条读路都必须落 C。
    const failed = status(undefined, { completionUnread: true, completionOutcome: 'failed' })
    const sessions = list(
      summary('z-human-thaw', 10), // 人解未冻灰（投影缺省 → fail-open C）
      tiered('y-auto-red-new', 'C', 20), // 托管未冻红（显式 C 投影）
      summary('x-auto-red-old', 15), // 托管未冻红（旧）
      summary('w-auto-frozen', 99), // 托管已冻红 —— 键② 已冻沉底（即便最新）
      summary('v-human-freeze', 40), // 人冻（human + 已冻）—— 已冻道内先于托管已冻（裁定甲翻面）
    )
    const statuses: SessionStatusSnapshot = new Map([
      [sid('z-human-thaw'), status(undefined)],
      [sid('y-auto-red-new'), failed],
      [sid('x-auto-red-old'), failed],
      [sid('w-auto-frozen'), failed],
      [sid('v-human-freeze'), status(undefined)],
    ])
    const tiers = new Map<string, SortTier>([['z-human-thaw', 'human'], ['v-human-freeze', 'human']])
    const frozenIds = new Set(['w-auto-frozen', 'v-human-freeze'])
    // 输入断言：缺省路与显式路都读成 C（fail-open 不崩、显式不漂）。
    for (const id of sessions.ids) expect(attentionTierOf(sessions.byId[id]!)).toBe('C')
    // 今日五层序（手算，独立于实现）：键② 未冻(z,y,x) ＞ 已冻(v,w)；未冻段
    // 键③ 人解(z, 双非) ＞ 托管(y,x)——本夹具投影无 managed/sessionClass →
    // 全体 A非、轴1 定档；已冻段键③ 人冻(v) ＞ 托管已冻(w)（裁定甲翻面）；
    // 同权限段同红 → 键⑤ 新＞旧：y(20) ＞ x(15)。
    expect(orderByResting(sessions.ids, sessions, statuses, frozenIds, tiers)).toEqual([
      sid('z-human-thaw'), sid('y-auto-red-new'), sid('x-auto-red-old'),
      sid('v-human-freeze'), sid('w-auto-frozen'),
    ])
  })

  it('ABCD 组内序 A＞B＞C＞D（键① 首判：四键其余全等仍按权限分）', () => {
    // 输入顺序 c,a,d,b —— 输出必须是 a,b,c,d，唯一差异就是注意力档位。
    const sessions = list(
      tiered('c-cold', 'C', 10), tiered('a-hot', 'A', 10),
      tiered('d-deep', 'D', 10), tiered('b-warm', 'B', 10),
    )
    const statuses: SessionStatusSnapshot = new Map(sessions.ids.map(id => [id, status(undefined)]))
    expect(orderByResting(sessions.ids, sessions, statuses))
      .toEqual([sid('a-hot'), sid('b-warm'), sid('c-cold'), sid('d-deep')])
  })

  it('workspace 外层：区内才比 ABCD（组间顺序照 workspace 数组，A 不越组上浮）', () => {
    const sessions = list(
      tiered('cold-d', 'D', 10),
      tiered('hot-a', 'A', 10), tiered('hot-b', 'B', 10),
      tiered('hot-c', 'C', 10), tiered('hot-d', 'D', 10),
    )
    const statuses: SessionStatusSnapshot = new Map(sessions.ids.map(id => [id, status(undefined)]))
    const workspaces = [workspace('cold', ['cold-d']), workspace('hot', ['hot-a', 'hot-b', 'hot-c', 'hot-d'])]
    // WorkspaceBrowser 同构：每组成员各自过 orderByResting；workspace 数组顺序
    // 即外层顺序 —— 冷组（D）在前，热组的 A 档不因档位上浮越组。
    const ordered = workspaces.map(ws => ({ ...ws, sessionIds: orderByResting(ws.sessionIds, sessions, statuses) }))
    const groups = deriveGroups(sessions, ordered, noRows, statuses, view(['cold', 'hot']))
    expect(groups.map(group => group.key)).toEqual(['cold', 'hot'])
    expect(groups[0]!.sessions.map(session => session.id)).toEqual([sid('cold-d')])
    expect(groups[1]!.sessions.map(session => session.id))
      .toEqual([sid('hot-a'), sid('hot-b'), sid('hot-c'), sid('hot-d')])
  })

  it('ABCD 过滤只藏行：组计数照全量、组内序不因过滤变（正交于排序）', () => {
    const sessions = list(
      tiered('a', 'A', 10), tiered('b', 'B', 10), tiered('c', 'C', 10), tiered('d', 'D', 10),
    )
    const statuses: SessionStatusSnapshot = new Map(sessions.ids.map(id => [id, status(undefined)]))
    const workspaces = [workspace('proj', ['a', 'b', 'c', 'd'])]
    const groupsOf = (tierFilter?: ReadonlySet<AttentionTier>) =>
      deriveGroups(sessions, workspaces, noRows, statuses, view(['proj']), new Map(), tierFilter)
    const all = groupsOf()
    const onlyA = groupsOf(new Set(['A']))
    const aAndC = groupsOf(new Set(['A', 'C']))
    expect(all[0]!.sessions.map(session => session.id))
      .toEqual([sid('a'), sid('b'), sid('c'), sid('d')])
    // 计数静态：过滤前后 sessionCount 都来自全量成员（拍板#5 预览「总数不随筛选变」）。
    expect(onlyA[0]!.sessionCount).toBe(all[0]!.sessionCount)
    expect(aAndC[0]!.sessionCount).toBe(all[0]!.sessionCount)
    // 过滤只藏行，渲染序 = 全量序的子序列（正交：不重排、不改计数）。
    expect(onlyA[0]!.sessions.map(session => session.id)).toEqual([sid('a')])
    expect(aAndC[0]!.sessions.map(session => session.id)).toEqual([sid('a'), sid('c')])
  })
})

// ── sort-perm-4unit-1228 分期②：键③ 归档轴读面 fail-open 夹具（判据 3） ──
describe('archiveManagedOf（键③ 归档轴，managed 投影结构读 + 类缺省 fail-open）', () => {
  const row = (values: Record<string, JsonValue>): SessionSummary => ({
    ...summary('row', 1),
    projectionValues: projectionValues(values),
  })

  it('managed 投影在场：mode 定档、压过类缺省（human→托管 / bot→非托管 的反例都认）', () => {
    expect(archiveManagedOf(row({ managed: { mode: 'managed', source: 'user', sessionType: 'human' } }))).toBe(true)
    expect(archiveManagedOf(row({ managed: { mode: 'non-managed', source: 'user', sessionType: 'bot-worker' } }))).toBe(false)
  })

  it('managed 投影缺失 → 类缺省：bot 托管 / human·unknown 非托管（与 managed-projection 缺省同向）', () => {
    expect(archiveManagedOf(row({ sessionClass: 'bot-boss' }))).toBe(true)
    expect(archiveManagedOf(row({ sessionClass: 'bot-worker' }))).toBe(true)
    expect(archiveManagedOf(row({ sessionClass: 'human' }))).toBe(false)
    expect(archiveManagedOf(row({}))).toBe(false) // unknown → 非托管（判据 3 字面）
    expect(archiveManagedOf(summary('bare', 1))).toBe(false) // 连 projectionValues 都没有
  })

  it('mode 畸形 / 投影非对象 → 回落类缺省（结构读不炸，最坏退化 = 轴1-only 排序）', () => {
    expect(archiveManagedOf(row({ managed: { mode: 'weird' }, sessionClass: 'bot-worker' }))).toBe(true)
    expect(archiveManagedOf(row({ managed: { mode: 'weird' } }))).toBe(false)
    expect(archiveManagedOf(row({ managed: 'garbage', sessionClass: 'bot-boss' }))).toBe(true)
    expect(archiveManagedOf(row({ managed: null, sessionClass: 'bot-boss' }))).toBe(true)
  })
})

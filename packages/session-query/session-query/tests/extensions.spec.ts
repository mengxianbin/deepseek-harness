/**
 * The read face of the extension area (handoff-archive-unify-1223 G1): one
 * memo, one merge point.
 *
 * `session/extensions` events are folded once into a process-wide memo — by
 * the write face when it appends, by `foldExtensions` on a cold read — and the
 * narrow route renders `header.extensions ∪ memo` everywhere: the row, and the
 * `?meta.<key>` filter that selects it. A memo miss (a fold that was never
 * asked for, refused, or ran out of budget) answers from the header's
 * create-time values only, which is the pre-G1 read: stale, never invented.
 *
 * The meta filter folds only the online set (not archived, plus a
 * running-but-archived session): archived-dead rows decide from the header —
 * exact for create-once keys (`taskRef`, session-ext-area-design-1217) — while
 * ids/list keep folding every row they render for keys written after create
 * (session-query-fold-timeout-1224).
 */

import { beforeEach, describe, expect, it } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, {
  SESSION_FORMAT_VERSION,
  SessionSeq,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  SESSION_QUERY_EXTENSIONS_FOLD_BUDGET,
  foldExtensionsFromEvents,
  hasExtensionsMemo,
  markExtensionsAbsent,
  readExtensions,
  rememberExtensions,
  rememberSidecarExtensions,
  resetExtensionsMemo,
} from '../src/extensions.ts'
import {
  SESSION_QUERY_IDS_MAX,
  makeSessionQueryHandler,
  type SessionQueryRow,
  type SessionQueryRouteFaces,
} from '../src/routes.ts'
import { TestSessionQueryEngine } from './test-service.ts'

beforeEach(() => {
  resetExtensionsMemo()
})

function header(id: string, extensions?: Record<string, string>): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: brandString<SessionId>(id),
    createdAt: 1,
    isSeeded: false,
    ...(extensions === undefined ? {} : { extensions }),
  }
}

function event<K extends SessionEvent['type']>(type: K, seq: number, data: unknown): SessionEvent {
  return { type, seq: SessionSeq(seq), time: seq + 1, data } as SessionEvent
}

describe('extension fold', () => {
  it('reads the newest snapshot backwards and stops there', () => {
    const events: SessionEvent[] = [
      event('session/extensions', 1, { extensions: { handoffState: '{"v":1}' } }),
      event('turn/start', 2, { turn: 1 }),
      event('session/extensions', 3, { extensions: { handoffState: '{"v":2}' } }),
    ]

    expect(foldExtensionsFromEvents(events)).toEqual({
      seq: 3,
      extensions: { handoffState: '{"v":2}' },
    })
  })

  it('reports no fold for a log without the event', () => {
    expect(foldExtensionsFromEvents([event('turn/start', 0, { turn: 0 })])).toBeUndefined()
    expect(foldExtensionsFromEvents([])).toBeUndefined()
  })

  it('refuses a payload that breaks the shape contract instead of widening into no state', () => {
    const corrupt = [event('session/extensions', 0, { extensions: { tooLong: 'x'.repeat(501) } })]

    expect(() => foldExtensionsFromEvents(corrupt)).toThrow(/500/)
  })
})

describe('extension memo', () => {
  it('answers a folded session from the memo and unions header keys', () => {
    rememberExtensions(brandString<SessionId>('memo-a'), { handoffState: 'v' }, 4)

    expect(readExtensions(header('memo-a', { taskRef: 'anchor' }))).toEqual({
      taskRef: 'anchor',
      handoffState: 'v',
    })
    // A header the memo has never seen keeps the pre-G1 read.
    expect(readExtensions(header('memo-unknown', { taskRef: 'anchor' }))).toEqual({ taskRef: 'anchor' })
    expect(readExtensions(header('memo-none'))).toEqual({})
  })

  it('never lets an older observation roll a newer snapshot back', () => {
    const id = brandString<SessionId>('memo-monotonic')
    rememberExtensions(id, { handoffState: 'newer' }, 9)
    rememberExtensions(id, { handoffState: 'stale' }, 3)

    expect(readExtensions(header('memo-monotonic'))).toEqual({ handoffState: 'newer' })
  })

  it('records a scanned absence without downgrading a folded row', () => {
    const id = brandString<SessionId>('memo-absent')
    markExtensionsAbsent(id)
    expect(hasExtensionsMemo(id)).toBe(true)
    expect(readExtensions(header('memo-absent', { taskRef: 'anchor' }))).toEqual({ taskRef: 'anchor' })

    markExtensionsAbsent(id)
    rememberExtensions(id, { handoffState: 'v' }, 2)
    markExtensionsAbsent(id)
    expect(readExtensions(header('memo-absent'))).toEqual({ handoffState: 'v' })
  })

  it('lets a sidecar row outrank every fold and answer like one', () => {
    // Fold first, then the sidecar write lands: the newer carrier displaces it.
    const written = brandString<SessionId>('memo-sidecar-written')
    rememberExtensions(written, { handoffState: 'fold' }, 5)
    rememberSidecarExtensions(written, { handoffState: 'sidecar' })
    expect(readExtensions(header('memo-sidecar-written', { taskRef: 'anchor' }))).toEqual({
      taskRef: 'anchor',
      handoffState: 'sidecar',
    })

    // After cutover no event is appended, so a stale fold — even from a much
    // newer event seq — must never roll the sidecar row back, and a completed
    // scan must never downgrade it to absent either.
    const established = brandString<SessionId>('memo-sidecar-established')
    rememberSidecarExtensions(established, { handoffState: 'sidecar' })
    rememberExtensions(established, { handoffState: 'stale' }, 999)
    markExtensionsAbsent(established)
    expect(readExtensions(header('memo-sidecar-established'))).toEqual({ handoffState: 'sidecar' })

    // A later sidecar write wins outright (whole-area replacement).
    rememberSidecarExtensions(established, { handoffState: 'newer' })
    expect(readExtensions(header('memo-sidecar-established'))).toEqual({ handoffState: 'newer' })
  })
})

describe('foldExtensions on the query service', () => {
  async function harness(): Promise<{ ctx: Context; engine: SessionQueryEngine }> {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TestSessionQueryEngine)
    return { ctx, engine: ctx.sessionQuery }
  }

  it('folds each id once and stops at the budget', async () => {
    const { ctx, engine } = await harness()
    const ids = [1, 2, 3].map((index) => {
      const session = ctx.sessions.create(brandString<SessionId>(`fold-budget-${String(index)}`), {
        meta: { cwd: '/proj' },
      })
      session.append('session/extensions', { extensions: { handoffState: String(index) } }, { ignorable: true })
      return session.id
    })

    expect(await engine.foldExtensions(ids, { budget: 1 })).toBe(1)
    expect(readExtensions(header(ids[0] as string))).toEqual({ handoffState: '1' })
    expect(hasExtensionsMemo(ids[1] as SessionId)).toBe(false)

    expect(await engine.foldExtensions(ids, { budget: 2 })).toBe(2)
    expect(readExtensions(header(ids[1] as string))).toEqual({ handoffState: '2' })
    expect(readExtensions(header(ids[2] as string))).toEqual({ handoffState: '3' })

    // Everything is memoized now: another pass reads nothing.
    expect(await engine.foldExtensions(ids)).toBe(0)
  })

  it('memoizes a scanned absence so the log is never read twice', async () => {
    const { ctx, engine } = await harness()
    const session = ctx.sessions.create(brandString<SessionId>('fold-absent'), { meta: { cwd: '/proj' } })
    session.append('turn/start', { turn: 0 })

    expect(await engine.foldExtensions([session.id])).toBe(1)
    expect(await engine.foldExtensions([session.id])).toBe(0)
    expect(readExtensions(header(session.id))).toEqual({})
  })

  it('rejects a negative budget rather than folding an unbounded slice', async () => {
    const { engine } = await harness()

    await expect(engine.foldExtensions([], { budget: -1 })).rejects.toThrow(/budget/)
  })
})

/** Forged request carrying only what the handler and its fence read. */
function request(url: string): IncomingMessage {
  return {
    method: 'GET',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
    url,
  } as unknown as IncomingMessage
}

/** Response stand-in capturing the writeHead/end pair the handler owns. */
function response(): { res: ServerResponse; status: () => number; body: () => string } {
  let status = 0
  let body = ''
  let ended = false
  const res = {
    writeHead(value: number): void { status = value },
    end(value = ''): void { body = String(value); ended = true },
    on(): void {},
    get writableEnded(): boolean { return ended },
  } as unknown as ServerResponse
  return { res, status: () => status, body: () => body }
}

/** Run one request through the handler and return its rows. */
async function rows(
  faces: SessionQueryRouteFaces,
  url: string,
): Promise<{ status: number; rows: SessionQueryRow[] }> {
  const handler = makeSessionQueryHandler(() => faces)
  const { res, status, body } = response()
  await handler(request(url), res)
  const payload = JSON.parse(body()) as { ok: boolean; rows?: SessionQueryRow[]; error?: string }
  return { status: status(), rows: payload.rows ?? [] }
}

/** Faces over fixture headers that record every fold request the handler makes. */
function makeFaces(options: {
  readonly headers: readonly SessionHeader[]
  readonly archived?: readonly string[]
  readonly running?: readonly string[]
  readonly fold?: (sessionIds: readonly SessionId[], budget: number) => Promise<number>
}): { faces: SessionQueryRouteFaces; budgets: number[] } {
  const budgets: number[] = []
  const byId = new Map(options.headers.map(value => [value.id, value]))
  const archived = (options.archived ?? []).map(value => brandString<SessionId>(value))
  const running = new Set((options.running ?? []).map(value => brandString<SessionId>(value)))
  const faces: SessionQueryRouteFaces = {
    listSessions: (_signal, opts) => Promise.resolve(
      options.headers
        .filter(header => !opts.excludeSessionIds.has(header.id))
        .map(value => ({ header: value })),
    ),
    headerById: id => byId.get(id),
    allHeaders: () => options.headers.values(),
    archivedSessionIds: () => archived,
    isRunning: id => running.has(id),
    foldExtensions: async (sessionIds, budget) => {
      budgets.push(budget)
      return await options.fold?.(sessionIds, budget) ?? 0
    },
  }
  return { faces, budgets }
}

describe('narrow route extension column', () => {
  it('renders the folded snapshot the row never had in its header', async () => {
    const id = brandString<SessionId>('route-folded')
    rememberExtensions(id, { handoffState: '{"fly":0}' }, 7)
    const { faces } = makeFaces({ headers: [header('route-folded', { taskRef: 'anchor' })] })

    const { status, rows: answer } = await rows(faces, '/api/session.query')

    expect(status).toBe(200)
    expect(answer).toHaveLength(1)
    expect(answer[0]?.extensions).toEqual({ taskRef: 'anchor', handoffState: '{"fly":0}' })
  })

  it('filters ?meta. on the same merged view the row renders', async () => {
    const id = brandString<SessionId>('route-meta')
    rememberExtensions(id, { handoffState: '{"fly":0}' }, 7)
    const { faces } = makeFaces({
      headers: [header('route-meta', { taskRef: 'anchor' }), header('route-other')],
    })

    const matched = await rows(faces, '/api/session.query?meta.handoffState={"fly":0}')
    const missed = await rows(faces, '/api/session.query?meta.handoffState=nope')

    expect(matched.rows.map(row => row.id)).toEqual([id])
    expect(missed.rows).toEqual([])
  })

  it('meta mode folds only the online set — archived-dead rows decide from the header', async () => {
    const seen: SessionId[][] = []
    const { faces } = makeFaces({
      headers: [
        header('meta-online', { taskRef: 'tasks.md#anchor' }),
        header('meta-archived', { taskRef: 'tasks.md#anchor' }),
        header('meta-running-archived', { taskRef: 'tasks.md#anchor' }),
        header('meta-other', { taskRef: 'tasks.md#other' }),
      ],
      archived: ['meta-archived', 'meta-running-archived'],
      running: ['meta-running-archived'],
      fold: async (sessionIds) => { seen.push([...sessionIds]); return sessionIds.length },
    })

    const { rows: answer } = await rows(
      faces,
      `/api/session.query?meta.taskRef=${encodeURIComponent('tasks.md#anchor')}`,
    )

    // Every bound row still matches — the archived-dead row from its header
    // alone — while the fold received only the online set (the default
    // mode's exclusion), never the archived corpus (session-query-fold-timeout-1224).
    expect(answer.map(row => row.id)).toEqual(['meta-online', 'meta-archived', 'meta-running-archived'])
    expect(seen).toEqual([[
      brandString<SessionId>('meta-online'),
      brandString<SessionId>('meta-running-archived'),
      brandString<SessionId>('meta-other'),
    ]])
  })

  it('ids mode still folds archived ids — the post-create-key read path', async () => {
    const seen: SessionId[][] = []
    const { faces } = makeFaces({
      headers: [header('session-ids-archived', { taskRef: 'tasks.md#anchor' })],
      archived: ['session-ids-archived'],
      fold: async (sessionIds) => { seen.push([...sessionIds]); return sessionIds.length },
    })

    const { status } = await rows(faces, '/api/session.query?ids=session-ids-archived')

    // A non-`session-` id is refused by the whitelist before the fold runs,
    // so a red here points at the pattern, not at the fold contract.
    expect(status).toBe(200)
    expect(seen).toEqual([[brandString<SessionId>('session-ids-archived')]])
  })

  it('folds exactly the ids it renders, inside the list budget', async () => {
    const headers = [header('route-budget-a'), header('route-budget-b')]
    const seen: SessionId[][] = []
    const { faces, budgets } = makeFaces({
      headers,
      fold: async (sessionIds) => { seen.push([...sessionIds]); return sessionIds.length },
    })

    await rows(faces, '/api/session.query')

    expect(seen).toEqual([headers.map(value => value.id)])
    expect(budgets).toEqual([SESSION_QUERY_EXTENSIONS_FOLD_BUDGET])
  })

  it('caps the by-id fold at the ids limit', async () => {
    const { faces, budgets } = makeFaces({ headers: [header('session-route-ids')], fold: async () => 1 })

    await rows(faces, '/api/session.query?ids=session-route-ids')

    expect(budgets).toEqual([SESSION_QUERY_IDS_MAX])
  })

  it('renders an id lookup through the same merged view', async () => {
    const id = brandString<SessionId>('session-route-ids')
    rememberExtensions(id, { handoffState: '{"fly":1}' }, 7)
    const { faces } = makeFaces({ headers: [header('session-route-ids', { taskRef: 'anchor' })] })

    const { rows: answer } = await rows(faces, '/api/session.query?ids=session-route-ids')

    expect(answer[0]?.extensions).toEqual({ taskRef: 'anchor', handoffState: '{"fly":1}' })
  })

  it('falls back to the header when the fold establishes nothing', async () => {
    // The fold face is mounted but answers without memoring anything — a
    // refused or failed fold — and a deployment with no fold face at all
    // behaves identically: the row shows the header's create-time values.
    const { faces } = makeFaces({ headers: [header('route-fallback', { taskRef: 'anchor' })], fold: async () => 0 })
    const withoutFold: SessionQueryRouteFaces = { ...faces }
    delete withoutFold.foldExtensions

    const folded = await rows(faces, '/api/session.query')
    const plain = await rows(withoutFold, '/api/session.query')

    expect(folded.rows[0]?.extensions).toEqual({ taskRef: 'anchor' })
    expect(plain.rows[0]?.extensions).toEqual({ taskRef: 'anchor' })
  })
})

/**
 * `session.updateExtensions` (handoff-archive-unify-1223 G1; carrier reroute
 * ext-migration-audit-1226 B): merge-only writes into a Session's extension
 * area, committed to the per-session sidecar state file (`state.json`) and
 * established back by the query face — no `session/extensions` event is
 * appended (先立后破, never both carriers for one area).
 *
 * Three contracts the write face owes, one each block: merge semantics (only
 * the carried keys move — every other key of the area survives, deletion is
 * not expressible), durability (the state file reaches disk and a second,
 * cold context reads it back after the read memo is cleared, which is the
 * "restart" case), and the shape gate (the header's own bounds, refused as a
 * request error, never relaxed for the write path).
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SESSION_STATE_VERSION } from '@deepseek-ai/dsh-session-persistence'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
  type AgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { readExtensions, resetExtensionsMemo } from '@deepseek-ai/dsh-session-query'
import {
  makeSessionQueryHandler,
  resolveSessionQueryRouteFaces,
} from '@deepseek-ai/dsh-session-query/src/routes.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createSessionTestRemote,
  installSessionReadTestServices,
  type TestSessionRemote,
} from './test-remote.ts'

const sid = (id: string): SessionId => id as SessionId

const ownedContexts = new Set<Context>()
const ownedRoots = new Set<string>()

afterEach(async () => {
  vi.restoreAllMocks()
  resetExtensionsMemo()
  await Promise.all([...ownedContexts].map(ctx => ctx.fiber.dispose()))
  ownedContexts.clear()
  await Promise.all([...ownedRoots].map(root => rm(root, { recursive: true, force: true })))
  ownedRoots.clear()
})

/** Controller harness over JSONL persistence: extension writes land in the
 * sidecar state file (ext-migration-audit-1226 B), so the write face needs a
 * persistence service to resolve a session's directory — sessions here are
 * live-but-unmaterialized, which the stateDirectory live-header fallback
 * resolves. */
async function harness(): Promise<{ ctx: Context; remote: TestSessionRemote; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-update-ext-'))
  ownedRoots.add(root)
  const ctx = new Context()
  ownedContexts.add(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root })
  const remote = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
    cwd: '/proj',
  })
  return { ctx, remote, root }
}

/** Controller harness over JSONL persistence, for the durability assertions.
 *
 * Sessions reach disk only through the production loop's write handle (the
 * loop is the persistence acquisition point), so this harness mounts the real
 * AgentLoop over the JSONL backend instead of a bare store: an append made by
 * the write face is then routed into the stored log exactly as it is in the
 * host, and the "restart" leg can re-read it from storage.
 */
async function persistedHarness(): Promise<{
  ctx: Context
  remote: TestSessionRemote
  root: string
  loop: AgentLoopTestHarness
}> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-update-ext-'))
  ownedRoots.add(root)
  const ctx = new Context()
  ownedContexts.add(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root })
  const loop = await mountAgentLoopTestHarness(ctx)
  ctx.llm.registerAdapter(['mock'], new MockAdapter([textResponse('stored reply')]))
  const remote = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
    cwd: root,
  })
  return { ctx, remote, root, loop }
}

/** Controller harness with no persistence mounted: the write face must refuse
 * rather than guess where a session's directory is (ext-migration-audit-1226 B). */
async function bareHarness(): Promise<{ ctx: Context; remote: TestSessionRemote }> {
  const ctx = new Context()
  ownedContexts.add(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  const remote = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
    cwd: '/proj',
  })
  return { ctx, remote }
}

/** One live, idle agent over a session carrying create-time extension values. */
async function liveAgent(
  ctx: Context,
  id: string,
  extensions?: Record<string, string>,
  cwd = '/proj',
): Promise<Session> {
  const session = ctx.sessions.create(sid(id), {
    meta: { cwd, ...(extensions === undefined ? {} : { extensions }) },
  })
  await ctx.agents.register({ id: session.id, session, status: 'idle', ctx } as Agent)
  return session
}

describe('sessions.updateExtensions', () => {
  it('merges only the carried keys and answers the whole area', async () => {
    const { ctx, remote } = await harness()
    const source = await liveAgent(ctx, 'session-ext-merge', { taskRef: 'content/tech/ai/dsh/tasks.md#anchor' })

    const first = await remote.updateExtensions({
      sessionId: source.id,
      extensions: { handoffState: '{"v":1}' },
    })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.value.extensions).toEqual({
      taskRef: 'content/tech/ai/dsh/tasks.md#anchor',
      handoffState: '{"v":1}',
    })

    // A second write overwrites its own key only: taskRef was never carried,
    // so it must survive, and no key is ever removed.
    const second = await remote.updateExtensions({
      sessionId: source.id,
      extensions: { handoffState: '{"v":2,"at":"later"}' },
    })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.value.extensions).toEqual({
      taskRef: 'content/tech/ai/dsh/tasks.md#anchor',
      handoffState: '{"v":2,"at":"later"}',
    })
    expect(second.value.seq).toBeGreaterThan(first.value.seq)
    expect(readExtensions(source.header)).toEqual(second.value.extensions)
  })

  it('writes the sidecar state file and seeds the read memo', async () => {
    const { ctx, remote } = await harness()
    const source = await liveAgent(ctx, 'session-ext-sidecar')

    const written = await remote.updateExtensions({ sessionId: source.id, extensions: { handoffState: 'a' } })
    expect(written.ok).toBe(true)
    if (!written.ok) return
    // The state file is the only carrier: no extension event is appended.
    expect(source.snapshotEvents().filter(event => event.type === 'session/extensions')).toHaveLength(0)
    const state = await ctx.sessionPersistence.readState(source.id)
    expect(state).toMatchObject({
      version: SESSION_STATE_VERSION,
      extensions: { handoffState: 'a' },
      rev: written.value.seq,
    })
    // The snapshot is complete, so a reader that only has the memo still
    // sees every key the area holds.
    expect(readExtensions(source.header)).toEqual({ handoffState: 'a' })
  })

  it('persists the state file and establishes it back from a cold context', async () => {
    const { ctx, remote, root, loop } = await persistedHarness()
    const agent = await loop.create(sid('session-ext-durable'), { provider: 'mock', model: 'mock' }, { cwd: root })
    const source = agent.session
    const written = await remote.updateExtensions({
      sessionId: source.id,
      extensions: { handoffState: '{"fly":0}' },
    })
    expect(written.ok).toBe(true)
    if (!written.ok) return
    await ctx.sessionPersistence.flush()

    // The stored log carries no extension event — the state file is the
    // durable carrier (⛔ 不双写, one carrier per area).
    const handle = await ctx.sessionPersistence.open(source.id, 'read')
    try {
      const stored = await handle.read()
      expect(stored.events.filter(event => event.type === 'session/extensions')).toHaveLength(0)
    } finally {
      await handle.close()
    }

    // Restart simulation: a fresh process, no live Session, empty read memo.
    resetExtensionsMemo()
    const cold = new Context()
    ownedContexts.add(cold)
    await cold.plugin(SessionStore)
    await cold.plugin(SessionProjectionRegistry)
    await cold.plugin(JsonlSessionPersistence, { root })
    await installSessionReadTestServices(cold)
    // Durability proof: a cold service reads the state file back from disk,
    // carrying the same write position the RPC answered.
    const coldState = await cold.sessionPersistence.readState(source.id)
    expect(coldState).toMatchObject({
      version: SESSION_STATE_VERSION,
      extensions: written.value.extensions,
      rev: written.value.seq,
    })
    const records = await cold.sessionQuery.listSessions()
    const record = records.find(item => item.header.id === source.id)
    expect(record).toBeDefined()
    if (record === undefined) return
    // Before the establish the row answers from the header alone (pre-G1 read):
    // the create-time area this session was born with, nothing more.
    expect(readExtensions(record.header)).toEqual({})
    // The establish carries the caller's abort signal into the sidecar read.
    await cold.sessionQuery.foldExtensions([source.id], { signal: new AbortController().signal })
    expect(readExtensions(record.header)).toEqual(written.value.extensions)
  })

  it('refuses a value beyond the shape bound as a request error', async () => {
    const { ctx, remote } = await harness()
    const source = await liveAgent(ctx, 'session-ext-long-value')

    const response = await remote.updateExtensions({
      sessionId: source.id,
      extensions: { handoffState: 'x'.repeat(501) },
    })
    expect(response.ok).toBe(false)
    if (!response.ok) {
      expect(response.error).toMatchObject({
        code: 'session/extensions-invalid',
        details: { sessionId: source.id },
      })
      expect(response.error.message).toContain('500')
    }
    expect(source.snapshotEvents().some(event => event.type === 'session/extensions')).toBe(false)
    expect(await ctx.sessionPersistence.readState(source.id)).toBeUndefined()
  })

  it('refuses an area with more entries than the shape allows', async () => {
    const { ctx, remote } = await harness()
    const source = await liveAgent(ctx, 'session-ext-too-many')
    const patch: Record<string, string> = {}
    for (let index = 0; index < 17; index += 1) patch[`k${String(index)}`] = 'v'

    const response = await remote.updateExtensions({ sessionId: source.id, extensions: patch })
    expect(response.ok).toBe(false)
    if (!response.ok) {
      expect(response.error.code).toBe('session/extensions-invalid')
      expect(response.error.message).toContain('16')
    }
  })

  it('refuses a key outside the key bound', async () => {
    const { ctx, remote } = await harness()
    const source = await liveAgent(ctx, 'session-ext-long-key')

    const response = await remote.updateExtensions({
      sessionId: source.id,
      extensions: { ['k'.repeat(65)]: 'v' },
    })
    expect(response.ok).toBe(false)
    if (!response.ok) {
      expect(response.error.code).toBe('session/extensions-invalid')
      expect(response.error.message).toContain('64')
    }
  })

  it('answers not-found for a session that does not exist', async () => {
    const { remote } = await harness()

    const response = await remote.updateExtensions({
      sessionId: brandString<SessionId>('session-ext-missing'),
      extensions: { handoffState: 'x' },
    })
    expect(response.ok).toBe(false)
    if (!response.ok) expect(response.error.code).toBe('session/not-found')
  })

  it('folds a legacy event-carried area into the sidecar on the first write', async () => {
    const { ctx, remote } = await harness()
    const source = await liveAgent(ctx, 'session-ext-legacy')
    // Pre-migration carrier: the area exists only as an appended event.
    source.append('session/extensions', { extensions: { taskRef: 'legacy-anchor', handoffState: '{"v":0}' } }, { ignorable: true })
    resetExtensionsMemo()

    const written = await remote.updateExtensions({ sessionId: source.id, extensions: { handoffState: '{"v":1}' } })
    expect(written.ok).toBe(true)
    if (!written.ok) return
    // The merge starts from the folded legacy area, not the bare header.
    expect(written.value.extensions).toEqual({ taskRef: 'legacy-anchor', handoffState: '{"v":1}' })
    const state = await ctx.sessionPersistence.readState(source.id)
    expect(state?.extensions).toEqual(written.value.extensions)
    // One carrier after cutover: the legacy event stays readable for the fold
    // fallback, but no second event was appended.
    expect(source.snapshotEvents().filter(event => event.type === 'session/extensions')).toHaveLength(1)
  })

  it('answers from the header when the state file is corrupt, without memoizing', async () => {
    const { ctx, remote, root } = await harness()
    const source = await liveAgent(ctx, 'session-ext-corrupt', { taskRef: 'anchor' })
    const written = await remote.updateExtensions({ sessionId: source.id, extensions: { handoffState: 'ok' } })
    expect(written.ok).toBe(true)
    if (!written.ok) return

    // Hand-corrupt the state file on disk.
    const entries = await readdir(root, { recursive: true })
    const file = entries.find(entry => entry.endsWith('state.json'))
    expect(file).toBeDefined()
    if (file === undefined) return
    await writeFile(join(root, file), '{ not json')

    // Fail closed to the header answer and memoize nothing — the next request
    // retries rather than trusting a poisoned row.
    resetExtensionsMemo()
    expect(await ctx.sessionQuery.foldExtensions([source.id])).toBe(0)
    expect(readExtensions(source.header)).toEqual({ taskRef: 'anchor' })
    expect(await ctx.sessionQuery.foldExtensions([source.id])).toBe(0)
    expect(readExtensions(source.header)).toEqual({ taskRef: 'anchor' })
  })

  it('refuses to write without a mounted persistence instead of guessing a directory', async () => {
    const { ctx, remote } = await bareHarness()
    const source = await liveAgent(ctx, 'session-ext-no-persistence')

    const response = await remote.updateExtensions({ sessionId: source.id, extensions: { handoffState: 'x' } })
    expect(response.ok).toBe(false)
    if (!response.ok) expect(response.error.code).toBe('gateway/internal')
  })

  it('merges over an already-established view without folding again', async () => {
    const { ctx, remote } = await harness()
    const source = await liveAgent(ctx, 'session-ext-preseeded', { taskRef: 'anchor' })
    // A prior read folded the legacy area (a scanned absence counts), so the
    // write starts from that view instead of paying the fold a second time.
    expect(await ctx.sessionQuery.foldExtensions([source.id])).toBe(1)

    const fold = vi.spyOn(ctx.sessionQuery, 'foldExtensions')
    const written = await remote.updateExtensions({ sessionId: source.id, extensions: { handoffState: 'a' } })
    expect(written.ok).toBe(true)
    if (!written.ok) return
    expect(fold).not.toHaveBeenCalled()
    expect(written.value.extensions).toEqual({ taskRef: 'anchor', handoffState: 'a' })
    expect(await ctx.sessionPersistence.readState(source.id)).toMatchObject({
      extensions: written.value.extensions,
    })
  })

  it('refuses to merge when the legacy fold cannot establish a view', async () => {
    const { ctx, remote } = await harness()
    const source = await liveAgent(ctx, 'session-ext-unavailable')

    // The fold runs but leaves no view behind (the log read failed): merging
    // from the header alone would silently drop keys, so fail closed.
    const fold = vi.spyOn(ctx.sessionQuery, 'foldExtensions').mockResolvedValue(0)
    const response = await remote.updateExtensions({ sessionId: source.id, extensions: { handoffState: 'x' } })
    expect(fold).toHaveBeenCalled()
    expect(response.ok).toBe(false)
    if (!response.ok) {
      expect(response.error.code).toBe('session/extensions-unavailable')
      expect(response.error.message).toContain('session-ext-unavailable')
    }
    expect(await ctx.sessionPersistence.readState(source.id)).toBeUndefined()
  })

  it('reports a state write failure as a gateway error', async () => {
    const { ctx, remote, root, loop } = await persistedHarness()
    const agent = await loop.create(sid('session-ext-write-failure'), { provider: 'mock', model: 'mock' }, { cwd: root })
    const source = agent.session
    vi.spyOn(ctx.sessionPersistence, 'writeState').mockRejectedValueOnce(new Error('disk full'))

    const response = await remote.updateExtensions({ sessionId: source.id, extensions: { handoffState: 'x' } })
    expect(response.ok).toBe(false)
    if (!response.ok) {
      expect(response.error.code).toBe('gateway/internal')
      expect(response.error.message).toContain('failed to record extension values')
      expect(response.error.message).toContain('disk full')
    }
    expect(await ctx.sessionPersistence.readState(source.id)).toBeUndefined()
  })

  it('renders row extensions and ?meta.taskRef= identically across the sidecar and event carriers', async () => {
    const { ctx, remote, root, loop } = await persistedHarness()
    const anchor = 'content/tech/ai/dsh/tasks.md#probe-same-value'
    const area = { taskRef: anchor, handoffState: '{"v":1}' }

    // 改后载体：写面进 sidecar，日志零 extension 事件。
    const sidecarAgent = await loop.create(sid('session-probe-sidecar'), { provider: 'mock', model: 'mock' }, { cwd: root })
    const written = await remote.updateExtensions({ sessionId: sidecarAgent.session.id, extensions: area })
    expect(written.ok).toBe(true)
    if (!written.ok) return

    // 改前载体：同一 area 只作为事件存在（无 state 文件）。
    const legacyAgent = await loop.create(sid('session-probe-legacy'), { provider: 'mock', model: 'mock' }, { cwd: root })
    legacyAgent.session.append('session/extensions', { extensions: area }, { ignorable: true })
    await ctx.sessionPersistence.flush()

    // 载体互斥自证：state 文件只在 A、extension 事件只在 B。
    expect(await ctx.sessionPersistence.readState(sidecarAgent.session.id)).toMatchObject({ extensions: area })
    expect(await ctx.sessionPersistence.readState(legacyAgent.session.id)).toBeUndefined()
    expect(legacyAgent.session.snapshotEvents().filter(event => event.type === 'session/extensions')).toHaveLength(1)
    expect(sidecarAgent.session.snapshotEvents().filter(event => event.type === 'session/extensions')).toHaveLength(0)

    // 冷读起跑：读 memo 清空，行值只能由载体本身建立。
    resetExtensionsMemo()

    const faces = resolveSessionQueryRouteFaces(ctx)
    expect(faces).toBeDefined()
    const handler = makeSessionQueryHandler(() => faces)

    // 判据② 读面同值：list 行两载体逐键相等，?meta.taskRef= 参数族命中一致。
    const list = await dispatchQuery(handler, '/api/session.query')
    expect(list.status).toBe(200)
    const mine = list.rows.filter(row => row.id === sidecarAgent.session.id || row.id === legacyAgent.session.id)
    expect(mine).toHaveLength(2)
    expect(mine[0]?.extensions).toEqual(area)
    expect(mine[1]?.extensions).toEqual(area)

    const meta = await dispatchQuery(
      handler,
      `/api/session.query?meta.taskRef=${encodeURIComponent(anchor)}`,
    )
    expect(meta.status).toBe(200)
    expect(meta.rows.map(row => row.id).sort()).toEqual(
      [sidecarAgent.session.id, legacyAgent.session.id].sort(),
    )
  })
})

/** Forged loopback request carrying only what the handler and its fence read. */
function probeRequest(url: string): IncomingMessage {
  return {
    method: 'GET',
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
    url,
  } as unknown as IncomingMessage
}

/** Run one query-route request and return its status plus rendered rows. */
async function dispatchQuery(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  url: string,
): Promise<{ status: number; rows: { id: string; extensions?: Record<string, string> }[] }> {
  let status = 0
  let body = ''
  let ended = false
  const res = {
    writeHead(value: number): void { status = value },
    end(value = ''): void { body = value; ended = true },
    on(): void {},
    get writableEnded(): boolean { return ended },
  } as unknown as ServerResponse
  await handler(probeRequest(url), res)
  const payload = JSON.parse(body) as {
    ok: boolean
    rows?: { id: string; extensions?: Record<string, string> }[]
    error?: string
  }
  if (!payload.ok) throw new Error(`query route failed: ${payload.error ?? 'unknown'}`)
  return { status, rows: payload.rows ?? [] }
}

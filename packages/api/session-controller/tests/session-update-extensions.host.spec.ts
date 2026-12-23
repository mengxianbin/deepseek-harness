/**
 * `session.updateExtensions` (handoff-archive-unify-1223 G1): merge-only
 * writes into a Session's extension area, committed as a durable
 * `session/extensions` event and folded back by the query face.
 *
 * Three contracts the write face owes, one each block: merge semantics (only
 * the carried keys move — every other key of the area survives, deletion is
 * not expressible), durability (the event reaches the stored log, and a
 * second, cold context folds it back after the read memo is cleared, which is
 * the "restart" case), and the shape gate (the header's own bounds, refused
 * as a request error, never relaxed for the write path).
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
  type AgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { readExtensions, resetExtensionsMemo } from '@deepseek-ai/dsh-session-query'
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
  resetExtensionsMemo()
  await Promise.all([...ownedContexts].map(ctx => ctx.fiber.dispose()))
  ownedContexts.clear()
  await Promise.all([...ownedRoots].map(root => rm(root, { recursive: true, force: true })))
  ownedRoots.clear()
})

/** Controller harness over an in-memory store: writes land in the log, not on disk. */
async function harness(): Promise<{ ctx: Context; remote: TestSessionRemote }> {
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

  it('commits one session/extensions event per write and seeds the read memo', async () => {
    const { ctx, remote } = await harness()
    const source = await liveAgent(ctx, 'session-ext-events')

    const written = await remote.updateExtensions({ sessionId: source.id, extensions: { handoffState: 'a' } })
    expect(written.ok).toBe(true)
    if (!written.ok) return
    const events = source.snapshotEvents().filter(event => event.type === 'session/extensions')
    expect(events).toHaveLength(1)
    expect(events[0]?.seq).toBe(written.value.seq)
    expect(events[0]?.data).toEqual({ extensions: { handoffState: 'a' } })
    // The snapshot is complete, so a reader that only has this event still
    // sees every key the area holds.
    expect(readExtensions(source.header)).toEqual({ handoffState: 'a' })
  })

  it('persists the event and folds it back from a cold context', async () => {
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

    // The stored log carries the event — the durability proof does not rely
    // on the live Session this process still holds.
    const handle = await ctx.sessionPersistence.open(source.id, 'read')
    try {
      const stored = await handle.read()
      const committed = stored.events.filter(event => event.type === 'session/extensions')
      expect(committed).toHaveLength(1)
      expect(committed[0]?.data).toEqual({ extensions: written.value.extensions })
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
    const records = await cold.sessionQuery.listSessions()
    const record = records.find(item => item.header.id === source.id)
    expect(record).toBeDefined()
    if (record === undefined) return
    // Before the fold the row answers from the header alone (pre-G1 read):
    // the create-time area this session was born with, nothing more.
    expect(readExtensions(record.header)).toEqual({})
    await cold.sessionQuery.foldExtensions([source.id])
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
})

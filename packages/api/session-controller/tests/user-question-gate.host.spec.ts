/**
 * The A+ admission gate over the REAL agent loop (ask-nopass-lamp-1126,
 * 判据①②): while the Session's `userQuestions` projection lists an
 * unsettled card, a session-send dispatch and every queued follow-up park
 * before the claim — the turn opens and closes `blocked` with NO
 * `step/start` and no model request — and the settling reply is the
 * admission that both runs and carries the parked queue with it, so the
 * gate never deadlocks the answer that lifts it.
 *
 * The card rides a test-local projection unit under the real `userQuestions`
 * key: this host package never imports the registering unit, exactly like
 * the gate's structural read. The map-keyed overload still demands the
 * client half (`wire`), so the unit declares an empty-cut view that nothing
 * in this test ever reads — contract compliance, not a data path.
 */
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreClaimDecision } from '@deepseek-ai/dsh-agent'
import { unsupportedModel, unsupportedInbox, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, SessionProjectionMap } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { createSessionTestRemote } from './test-remote.ts'
import type { TestSessionRemote } from './test-remote.ts'
import type { SessionPromptRequest, SessionRequestId } from '../src/types.ts'
import { unsettledQuestion } from '../src/user-question-gate.ts'

/** Mutable on purpose: `register` infers the projection state from
 * `stateSchema` (zod output = mutable arrays), so `init`/`apply` must
 * return that shape — a readonly twin fails the overload (TS2769). */
interface CardState {
  questions: {
    active: { callId: string; state: 'open' | 'continued' }[]
  }
}

/** The client view contract of the squatted key, read from the shared map so the registering unit stays unimported. */
type QuestionView = SessionProjectionMap['userQuestions']

/**
 * A host-only stand-in for the real unit: the gate reads only the state's
 * `questions.active` length through its structural cast, so this fold mimics
 * just the two transitions the gate depends on — a tracked `ask_user_question`
 * call opens a card, its `user-question-reply` settles it. No `wire`, so no
 * client view ever leaves this test.
 */
const cardProjection = {
  key: 'userQuestions',
  stateSchema: z.object({
    questions: z.object({
      active: z.array(z.object({ callId: z.string(), state: z.enum(['open', 'continued']) })),
    }),
  }),
  init: (): CardState => ({ questions: { active: [] } }),
  apply: (state: CardState, event): CardState => {
    if (event.type === 'tool/call' && event.data.name === 'ask_user_question') {
      return { questions: { active: [{ callId: event.data.callId, state: 'open' }] } }
    }
    if (event.type === 'user/message' && event.data.source.kind === 'user-question-reply') {
      return { questions: { active: [] } }
    }
    return state
  },
  stateVersion: 1,
  // The map-keyed overload requires the client half even for this host-only
  // stand-in: a permissive schema and the empty cut. No snapshot or summary
  // read runs in this test, so neither ever fires.
  wire: {
    viewSchema: z.custom<QuestionView>(),
    view: () => ({ active: [], settled: [] }),
  },
} satisfies ProjectionDefinition<'userQuestions', CardState>

let nextRequestId = 1
function promptRequest(payload: Omit<SessionPromptRequest, 'requestId'>): SessionPromptRequest {
  return {
    ...payload,
    requestId: `nopass-${String(nextRequestId++)}` as SessionRequestId,
  }
}

function waitForIdle(ctx: Context, sessionId: string): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent, status }) => {
      if (agent.id === sessionId && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

async function harness(script: ConstructorParameters<typeof MockAdapter>[0]): Promise<{
  ctx: Context
  remote: TestSessionRemote
  adapter: MockAdapter
}> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const remote = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
    cwd: '/tmp',
  })
  await ctx.sessionProjections.register(cardProjection)
  return { ctx, remote, adapter }
}

async function createSession(remote: TestSessionRemote): Promise<SessionId> {
  const created = await remote.create({})
  if (!created.ok) throw new Error(`create failed: ${created.error.message}`)
  return created.value.sessionId
}

/** Open one tracked ask card on the Session the way the real fold would see it. */
function openCard(session: Session, callId = 'card-1'): void {
  session.append('tool/call', {
    turn: 1,
    step: 1,
    callId: brandString<ToolCallId>(callId),
    name: 'ask_user_question',
    arguments: '{"questions":[{"id":"q1","question":"proceed?"}]}',
  })
}

const replyMessage = (callId = 'card-1') => createUserMessage({
  source: { kind: 'user-question-reply', callId: brandString<ToolCallId>(callId), outcome: 'answered' },
  content: [{ type: 'text', text: '{"answers":[{"id":"q1","selected":["yes"]}]}' }],
})

describe('A+ gate: unsettled cards hold every new round (判据①)', () => {
  it('parks a session-send dispatch with no step/start and no model request, then runs it on the settling reply (判据②)', async () => {
    const { ctx, remote, adapter } = await harness([textResponse('acknowledged'), textResponse('done')])
    const sessionId = await createSession(remote)
    const session = ctx.sessions.get(sessionId)
    expect(session).toBeDefined()
    openCard(session!)

    // ① Revive-style "continue" / nudge / session-send all land as prompts:
    // accepted into the durable inbox, but the card parks the claim.
    const idleAfterPark = waitForIdle(ctx, sessionId)
    const dispatched = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'revive-continue' }],
    }))
    expect(dispatched).toMatchObject({ ok: true, value: { accepted: true } })
    await idleAfterPark

    const parkedEvents = session!.snapshotEvents()
    expect(parkedEvents.filter(event => event.type === 'step/start')).toHaveLength(0)
    expect(parkedEvents.filter(event => event.type === 'turn/end').map(event => event.data.reason))
      .toContainEqual({ kind: 'blocked', gate: 'user-question' })
    expect(adapter.requests).toHaveLength(0)
    const agent = ctx.agents.get(sessionId)
    expect(agent?.status).toBe('idle')
    expect(unsettledQuestion(ctx, agent!)).toBe(true)
    // The park is a hold: the dispatched message still waits in the durable inbox.
    expect(agent?.inbox.nextTurn.map(message => JSON.stringify(message.content))).toEqual(
      [JSON.stringify([{ type: 'text', text: 'revive-continue' }])],
    )

    // A second dispatch while the card still holds parks the same way.
    const idleAgain = waitForIdle(ctx, sessionId)
    const nudged = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'nudge' }],
    }))
    expect(nudged).toMatchObject({ ok: true, value: { accepted: true } })
    await idleAgain
    expect(session!.snapshotEvents().filter(event => event.type === 'step/start')).toHaveLength(0)
    expect(adapter.requests).toHaveLength(0)

    // ② The settling reply itself is never gated: it opens the round, and the
    // parked dispatches ride along and follow in their own turn — no deadlock.
    const settledIdle = waitForIdle(ctx, sessionId)
    agent!.steer(replyMessage())
    await settledIdle

    expect(adapter.requests).toHaveLength(2)
    const bodies = adapter.requests.map(request => JSON.stringify(request.messages))
    expect(bodies[0]).toContain('answers')
    expect(bodies[0]).toContain('revive-continue')
    expect(bodies[1]).toContain('nudge')
    const events = session!.snapshotEvents()
    expect(events.filter(event => event.type === 'step/start')).toHaveLength(2)
    // The reply's user/message settled the card, so the hold is gone.
    expect(unsettledQuestion(ctx, agent!)).toBe(false)
  })

  it('runs an ordinary dispatch untouched when no card is open (baseline)', async () => {
    const { ctx, remote, adapter } = await harness([textResponse('plain reply')])
    const sessionId = await createSession(remote)
    const idle = waitForIdle(ctx, sessionId)
    const dispatched = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'plain dispatch' }],
    }))
    expect(dispatched).toMatchObject({ ok: true, value: { accepted: true } })
    await idle
    expect(adapter.requests).toHaveLength(1)
    expect(JSON.stringify(adapter.requests[0]!.messages)).toContain('plain dispatch')
    expect(ctx.sessions.get(sessionId)!.snapshotEvents().filter(event => event.type === 'step/start')).toHaveLength(1)
  })
})

/** A registered idle Agent double: the gate reads only its Session. */
async function liveAgent(ctx: Context, session: Session): Promise<Agent> {
  const agent: Agent = {
    id: session.id,
    options: {},
    session,
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'idle',
    ctx,
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel: () => {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  await ctx.agents.register(agent)
  return agent
}

/** Propose one claim admission for the Agent; the innermost decision opens. */
const proposed = (ctx: Context, agent: Agent, pending: readonly UserMessage[]): Promise<PreClaimDecision> => Promise.resolve(
  ctx.waterfall(
    'agent/pre-claim',
    { agent, pending, turn: 1, step: 1, signal: new AbortController().signal },
    (): PreClaimDecision => ({ kind: 'open' }),
  ),
)

describe('A+ gate: pre-claim decision matrix', () => {
  it('parks non-reply input only while a card is unsettled; replies and empty batches always open', async () => {
    // Raw store create (like the archived-gate template): the controller's
    // remote create already registers the root agent, which `liveAgent` below
    // would then collide with.
    const { ctx } = await harness([])
    const agent = await liveAgent(ctx, ctx.sessions.create(brandString<SessionId>('pre-claim-matrix')))

    const user = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const reply = createUserMessage({
      content: [{ type: 'text', text: '{}' }],
      source: { kind: 'user-question-reply', callId: brandString<ToolCallId>('card-1'), outcome: 'answered' },
    })

    // No card: everything opens.
    expect(await proposed(ctx, agent, [])).toEqual({ kind: 'open' })
    expect(await proposed(ctx, agent, [user])).toEqual({ kind: 'open' })

    // Unsettled card: ordinary input parks, an empty batch still opens, and
    // the settling reply is the one message admitted.
    openCard(agent.session)
    expect(unsettledQuestion(ctx, agent)).toBe(true)
    expect(await proposed(ctx, agent, [])).toEqual({ kind: 'open' })
    expect(await proposed(ctx, agent, [user])).toEqual({ kind: 'park', gate: 'user-question' })
    expect(await proposed(ctx, agent, [reply])).toEqual({ kind: 'open' })
    expect(await proposed(ctx, agent, [reply, user])).toEqual({ kind: 'open' })

    // The reply's user/message settles the card; the hold lifts.
    agent.session.append('user/message', reply, { surfaceOp: 'append' })
    expect(unsettledQuestion(ctx, agent)).toBe(false)
    expect(await proposed(ctx, agent, [user])).toEqual({ kind: 'open' })
  })
})

/**
 * session-send park visibility (session-send-park-visibility-1201): the
 * prompt admission receipt carries `parked: 'user-question'` while the
 * target Session still projects an unsettled ask card — the sender sees
 * "queued but held" instead of a bare `accepted` — the field is ABSENT
 * byte-for-byte otherwise, and after the settling reply claims the parked
 * message the indicator source is gone and receipts fall back to the
 * historical shape. The receipt is computed per admission from the same
 * projection read the A+ gate runs; nothing is stored, so no indicator can
 * stay lit. The gate file itself is untouched by this spec (zero-diff
 * boundary) and its own cases stay authoritative for the park semantics.
 *
 * The card rides a test-local projection unit under the real `userQuestions`
 * key, copied from user-question-gate.host.spec.ts — this host package never
 * imports the registering unit, exactly like the gate's structural read.
 */
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, SessionProjectionMap } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { createSessionTestRemote } from './test-remote.ts'
import type { TestSessionRemote } from './test-remote.ts'
import type { SessionPromptRequest, SessionRequestId } from '../src/types.ts'
import { unsettledQuestion } from '../src/user-question-gate.ts'

/** Mutable on purpose: `register` infers the projection state from `stateSchema` (zod output = mutable arrays). */
interface CardState {
  questions: {
    active: { callId: string; state: 'open' | 'continued' }[]
  }
}

/** The client view contract of the squatted key, read from the shared map so the registering unit stays unimported. */
type QuestionView = SessionProjectionMap['userQuestions']

/** Host-only stand-in for the real unit: open on a tracked ask call, settle on the reply — the two transitions the read depends on. */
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
  wire: {
    viewSchema: z.custom<QuestionView>(),
    view: () => ({ active: [], settled: [] }),
  },
} satisfies ProjectionDefinition<'userQuestions', CardState>

let nextRequestId = 1
function promptRequest(payload: Omit<SessionPromptRequest, 'requestId'>): SessionPromptRequest {
  return {
    ...payload,
    requestId: `park-${String(nextRequestId++)}` as SessionRequestId,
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

describe('session-send park visibility: the admission receipt says "queued but held" (session-send-park-visibility-1201)', () => {
  it('positive fixture: with an unsettled ask the receipt carries parked — no longer a bare accepted', async () => {
    const { ctx, remote, adapter } = await harness([])
    const sessionId = await createSession(remote)
    openCard(ctx.sessions.get(sessionId)!)
    const idleAfterPark = waitForIdle(ctx, sessionId)

    const dispatched = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'parked notification' }],
    }))
    // 读数（贴收口）: {"ok":true,"value":{"accepted":true,"parked":"user-question"}}
    console.log(`POSITIVE_RECEIPT=${JSON.stringify(dispatched)}`)
    expect(dispatched).toEqual({ ok: true, value: { accepted: true, parked: 'user-question' } })
    expect(JSON.stringify(dispatched)).toBe('{"ok":true,"value":{"accepted":true,"parked":"user-question"}}')

    // The receipt matches reality: the message parks, no step ever opens.
    await idleAfterPark
    expect(adapter.requests).toHaveLength(0)
    expect(unsettledQuestion(ctx, ctx.agents.get(sessionId)!)).toBe(true)
  })

  it('negative fixture: without a card the receipt is byte-identical to the pre-field shape (A/B)', async () => {
    const { ctx, remote, adapter } = await harness([textResponse('plain reply')])
    const sessionId = await createSession(remote)
    const idle = waitForIdle(ctx, sessionId)

    const dispatched = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'plain dispatch' }],
    }))
    // 读数（贴收口）: {"ok":true,"value":{"accepted":true}} — the exact bytes
    // the pre-change code produced; the field is absent, not undefined.
    console.log(`NEGATIVE_RECEIPT=${JSON.stringify(dispatched)}`)
    expect(dispatched).toEqual({ ok: true, value: { accepted: true } })
    expect(JSON.stringify(dispatched)).toBe('{"ok":true,"value":{"accepted":true}}')

    await idle
    expect(adapter.requests).toHaveLength(1)
    expect(JSON.stringify(adapter.requests[0]!.messages)).toContain('plain dispatch')
  })

  it('clearing fixture: the settling reply claims the parked messages and the indicator is gone', async () => {
    const { ctx, remote, adapter } = await harness([
      textResponse('reply ran'),
      textResponse('parked two ran'),
      textResponse('after settle ran'),
    ])
    const sessionId = await createSession(remote)
    const session = ctx.sessions.get(sessionId)!
    openCard(session)
    const parkIdle = waitForIdle(ctx, sessionId)

    const first = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'parked one' }],
    }))
    console.log(`CLEARING_PARK_RECEIPT=${JSON.stringify(first)}`)
    expect(first).toEqual({ ok: true, value: { accepted: true, parked: 'user-question' } })
    const second = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'parked two' }],
    }))
    expect(second).toEqual({ ok: true, value: { accepted: true, parked: 'user-question' } })
    await parkIdle
    expect(adapter.requests).toHaveLength(0)

    // Settle: the reply rides the admitted batch and carries the parked queue.
    const settledIdle = waitForIdle(ctx, sessionId)
    ctx.agents.get(sessionId)!.steer(replyMessage())
    await settledIdle

    // ① The parked messages were claimed and consumed (event sequence reading).
    const events = session.snapshotEvents()
    const fed = adapter.requests.map((request) => {
      const body = JSON.stringify(request.messages)
      return { reply: body.includes('answers'), parkedOne: body.includes('parked one'), parkedTwo: body.includes('parked two') }
    })
    console.log(`CLEARING_EVENTS=${JSON.stringify({
      stepStarts: events.filter(event => event.type === 'step/start').length,
      turnEnds: events.filter(event => event.type === 'turn/end').map(event => event.data.reason),
      requests: adapter.requests.length,
      fed,
    })}`)
    expect(adapter.requests).toHaveLength(2)
    // request1 = the settling turn: reply + the first parked message, before
    // the second was claimed. request2 = the second parked message's own turn;
    // its body also repeats the earlier history, so only the new claim counts.
    expect(fed[0]).toEqual({ reply: true, parkedOne: true, parkedTwo: false })
    expect(fed[1]!.parkedTwo).toBe(true)

    // ② The indicator source is gone: the projection no longer lists a card.
    expect(unsettledQuestion(ctx, ctx.agents.get(sessionId)!)).toBe(false)

    // ③ A fresh receipt falls back to the historical bytes — indicator absent.
    const after = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'after settle' }],
    }))
    console.log(`CLEARING_AFTER_RECEIPT=${JSON.stringify(after)}`)
    expect(after).toEqual({ ok: true, value: { accepted: true } })
    expect(JSON.stringify(after)).toBe('{"ok":true,"value":{"accepted":true}}')
    await waitForIdle(ctx, sessionId)
    expect(adapter.requests).toHaveLength(3)
  })
})

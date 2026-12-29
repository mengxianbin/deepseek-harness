/**
 * degrade-expand-1225 闸B — two rejections that used to end the turn with
 * `turn/end kind=error` must instead re-send in-band:
 *
 * B1 `repetition_truncation` — the provider cut the response off for repeating
 * itself (`Provider finish_reason: repetition_truncation`). The failure is
 * handed back to the model as a durable notice and the step re-sends, bounded;
 * every other failure code keeps the unchanged error path.
 *
 * B2 blank tool-call block — the L1 append validation still refuses the poisoned
 * row loudly (zero fallback, the row never enters the log); the refusal that
 * used to propagate into `turn/end kind=error` now also goes back to the model
 * and is counted on the existing degradation-notice channel (77af366e8b), so the
 * model resends a well-formed call. A persistent poison still falls back to the
 * unchanged error path.
 */
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { NonEmptyToolCallIdError, SessionId, type Session } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

async function harness(adapter: MockAdapter): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve() }
    })
  })
}

function turnEnd(agent: Agent) {
  return agent.session.snapshotEvents().find(event => event.type === 'turn/end')
}

function go() {
  return createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } })
}

/** Count the failures the existing degradation-notice channel listens to. */
function countErrors(ctx: Context): { read: () => number } {
  let errors = 0
  ctx.on('agent/error', () => { errors += 1 })
  return { read: () => errors }
}

function inBandNotices(agent: Agent, kind: string) {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'user/message' && event.data.source.kind === kind)
}

/**
 * Make the next `assistant/message` appends fail at the append site — the exact
 * rejection `Session.append` raises for a blank tool-call id — while every other
 * append passes through. A poisoned row never enters the log.
 */
function poisonAssistantMessages(session: Session, error: Error, times: number): void {
  const original = session.append.bind(session) as (...args: unknown[]) => unknown
  let thrown = 0
  ;(session as unknown as { append: (...args: unknown[]) => unknown }).append = (...args: unknown[]) => {
    if (args[0] === 'assistant/message' && thrown < times) {
      thrown += 1
      throw error
    }
    return original(...args)
  }
}

/** The mimo 官方 API shape: a terminal `error` finish carrying the repetition marker. */
function repetitionErrorResponse(): StreamChunk[] {
  return [
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } },
    {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: 'Provider finish_reason: repetition_truncation', code: 'PI_AI_ERROR' },
      },
    },
  ]
}

/** A tool fixture whose executions prove the model's resend actually ran. */
function registerEcho(ctx: Context): { executions: () => number } {
  let executions = 0
  ctx.tools.register(defineContentToolFixture({
    name: 'echo',
    description: 'echo back',
    parameters: { text: { type: 'string' } },
    async execute(args) {
      executions += 1
      return [{ type: 'text', text: `echo: ${args.text}` }]
    },
  }))
  return { executions: () => executions }
}

describe('B1: repetition_truncation re-sends in-band', () => {
  it('hands the truncation back to the model, which resends, and completes the turn', async () => {
    const adapter = new MockAdapter([
      repetitionErrorResponse(),
      toolCallResponse('c1', 'echo', { text: 'hi' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter)
    const echo = registerEcho(ctx)
    const agent = await ctx.agentLoop.create(SessionId('b1-repetition-resend'), { provider: 'mock', model: 'mock' })
    const errors = countErrors(ctx)

    agent.followup(go())
    await waitForIdle(ctx, agent)

    const events = agent.session.snapshotEvents()
    // In-band continuation: the step spent a second request instead of dying.
    expect(adapter.requests).toHaveLength(3)
    expect(turnEnd(agent)).toMatchObject({ data: { reason: { kind: 'completed' } } })
    expect(errors.read()).toBe(0)
    // The model read WHY it was re-prompted…
    const notices = inBandNotices(agent, 'in-band-recovery')
    expect(notices).toHaveLength(1)
    expect(JSON.stringify(notices[0])).toContain('repetition_truncation')
    // …and its resend reached execution (executions self-evidence).
    expect(echo.executions()).toBe(1)
    expect(JSON.stringify(events.filter(event => event.type === 'assistant/message'))).toContain('done')
    expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(2)
  })

  it('stops re-sending at the bound and keeps the unchanged error fallback', async () => {
    // IN_BAND_RESEND_LIMIT = 5: five notices, then the sixth failure is fatal.
    const adapter = new MockAdapter(Array.from({ length: 6 }, repetitionErrorResponse))
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('b1-repetition-bound'), { provider: 'mock', model: 'mock' })
    const errors = countErrors(ctx)

    agent.followup(go())
    await waitForIdle(ctx, agent)

    expect(adapter.requests).toHaveLength(6)
    expect(inBandNotices(agent, 'in-band-recovery')).toHaveLength(5)
    expect(turnEnd(agent)).toMatchObject({ data: { reason: { kind: 'error' } } })
    expect(errors.read()).toBe(1)
  })

  it('leaves every other provider failure on the unchanged error path', async () => {
    const adapter = new MockAdapter([[
      {
        type: 'finish',
        reason: { kind: 'error', failure: { message: 'Provider exploded', code: 'PI_AI_ERROR' } },
      },
    ]])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('b1-other-error'), { provider: 'mock', model: 'mock' })
    const errors = countErrors(ctx)

    agent.followup(go())
    await waitForIdle(ctx, agent)

    expect(adapter.requests).toHaveLength(1)
    expect(inBandNotices(agent, 'in-band-recovery')).toHaveLength(0)
    expect(turnEnd(agent)).toMatchObject({ data: { reason: { kind: 'error' } } })
    expect(errors.read()).toBe(1)
  })
})

describe('B2: rejected blank tool-call block re-sends in-band and counts', () => {
  it('refuses the poisoned row loudly, tells the model, and executes the resend', async () => {
    const adapter = new MockAdapter([
      textResponse('first'),
      textResponse('second'),
      toolCallResponse('c1', 'echo', { text: 'hi' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter)
    const echo = registerEcho(ctx)
    const agent = await ctx.agentLoop.create(SessionId('b2-blank-inband'), { provider: 'mock', model: 'mock' })
    const errors = countErrors(ctx)
    poisonAssistantMessages(agent.session, new NonEmptyToolCallIdError('injected blank tool-call id'), 2)

    agent.followup(go())
    await waitForIdle(ctx, agent)

    const events = agent.session.snapshotEvents()
    // req1 = the existing single silent re-issue, req2 = the new in-band round.
    expect(adapter.requests).toHaveLength(4)
    expect(turnEnd(agent)).toMatchObject({ data: { reason: { kind: 'completed' } } })
    // Neither poisoned attempt reached the log (L1 refusal, zero fallback).
    expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(2)
    // The in-band round is counted once on the existing agent/error channel.
    expect(errors.read()).toBe(1)
    const notices = inBandNotices(agent, 'in-band-recovery')
    expect(notices).toHaveLength(1)
    expect(JSON.stringify(notices[0])).toContain('blank tool-call id')
    // The model's resend really ran.
    expect(echo.executions()).toBe(1)
  })

  it('feeds the counted round into the existing degradation notice (77af366e8b)', async () => {
    const adapter = new MockAdapter([
      textResponse('first'),
      textResponse('second'),
      textResponse('third'),
      textResponse('done'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('b2-blank-notice'), { provider: 'mock', model: 'mock' })
    const errors = countErrors(ctx)
    poisonAssistantMessages(agent.session, new NonEmptyToolCallIdError('injected blank tool-call id'), 3)

    agent.followup(go())
    await waitForIdle(ctx, agent)
    // A second turn proves the pending notice lands at the next pre-step.
    agent.followup(go())
    await waitForIdle(ctx, agent)

    // req1 stayed silent, req2 = the counted in-band round, req3 exhausted the
    // cap and died; turn 2 re-opens on the pending notice (req4).
    expect(adapter.requests).toHaveLength(4)
    // req1 stayed silent, req2 = the counted in-band round, then fallback.
    expect(errors.read()).toBe(2)
    const notices = agent.session.snapshotEvents()
      .filter(event => event.type === 'user/message' && event.data.source.kind === 'tool-degradation')
    expect(notices).toHaveLength(1)
    expect(JSON.stringify(notices[0])).toContain('consecutive malformed tool-call')
  })

  it('stops re-sending at the bound and keeps the unchanged error fallback', async () => {
    const adapter = new MockAdapter(Array.from({ length: 3 }, (_unused, index) => textResponse(`poison-${index}`)))
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('b2-blank-bound'), { provider: 'mock', model: 'mock' })
    const errors = countErrors(ctx)
    poisonAssistantMessages(agent.session, new NonEmptyToolCallIdError('injected blank tool-call id'), Number.POSITIVE_INFINITY)

    agent.followup(go())
    await waitForIdle(ctx, agent)

    // Cap = 1 in-band round: silent re-issue, one told round, then failure.
    expect(adapter.requests).toHaveLength(3)
    expect(errors.read()).toBe(2)
    expect(turnEnd(agent)).toMatchObject({ data: { reason: { kind: 'error' } } })
    expect(agent.session.snapshotEvents().filter(event => event.type === 'assistant/message')).toHaveLength(0)
  })
})

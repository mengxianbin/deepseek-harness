/**
 * Bad model tool-calls must stay in-band: the model sees the failure and
 * resends instead of the turn dying with `turn/end kind=error`.
 *
 * Breakpoint B is a real tool-call block naming a tool that does not exist
 * (the model writing `bash` where the harness only knows `win_bash`).
 * Breakpoint C — malformed argument JSON — is pinned in
 * `llm-pi-ai/tests/completed-tool-arguments.spec.ts`.
 */
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

async function harness(adapter: MockAdapter) {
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

describe('breakpoint B: unknown tool name', () => {
  it('returns the unknown tool in-band, lets the model resend, and completes the turn', async () => {
    // First response calls `bash` — which no tool registers. The second is a
    // plain text completion, reachable only because the first turn survived.
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'bash', { command: 'ls' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'win_bash',
      description: 'the shell tool this harness actually has',
      parameters: { command: { type: 'string', required: true } },
      async execute(args) { return [{ type: 'text', text: `ran ${args.command}` }] },
    }))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('b-unknown-tool'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'list files' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const events = agent.session.snapshotEvents()
    // In-band failure: an error tool result carrying UNKNOWN_TOOL, not a throw.
    const result = events.filter(event => event.type === 'tool/result').at(-1)
    expect(result).toMatchObject({ data: { error: { code: 'UNKNOWN_TOOL' } } })
    expect(result?.type === 'tool/result' && result.data.message.isError).toBe(true)
    // The turn did not die: no error turn-end, and the model was re-prompted.
    expect(turnEnd(agent)).toMatchObject({ data: { reason: { kind: 'completed' } } })
    expect(adapter.requests).toHaveLength(2)
  })

  it('records the unknown call itself rather than dropping it', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'bash', { command: 'pwd' }),
      textResponse('done'),
    ])
    const ctx = await harness(adapter)
    ctx.tools.register(defineContentToolFixture({
      name: 'win_bash',
      description: 'the shell tool this harness actually has',
      parameters: { command: { type: 'string', required: true } },
      async execute(args) { return [{ type: 'text', text: `ran ${args.command}` }] },
    }))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('b-unknown-record'), { provider: 'mock', model: 'mock' })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'list files' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const events = agent.session.snapshotEvents()
    // The model's own call survives into history, so it can see what it got
    // wrong when it resends.
    expect(events.find(event => event.type === 'tool/call'))
      .toMatchObject({ data: { name: 'bash', arguments: '{"command":"pwd"}' } })
    // Nothing executed under the wrong name: exactly one (error) result, and
    // the second assistant message proves the model was re-prompted and
    // answered — the self-heal path, not a dead turn.
    expect(events.filter(event => event.type === 'tool/result')).toHaveLength(1)
    expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(2)
  })
})

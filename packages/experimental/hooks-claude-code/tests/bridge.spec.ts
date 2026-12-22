import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { provideWorkingDirectoryFixture, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { brandString } from '@deepseek-ai/dsh-brand'
import SubagentRuntime, { type SubagentRunId } from '@deepseek-ai/dsh-subagent'
import * as HooksClaude from '@deepseek-ai/dsh-hooks-claude-code'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

/**
 * Full-loop bridge tests: a scripted mock MODEL drives the REAL agent loop + REAL
 * bash executor, and the REAL `dsh-hooks-claude-code` bridge runs REAL shell hook
 * scripts written to a temp dir — only the model is mocked (the "prefer the real
 * implementation" rule). Each test writes a `hooks.json` + executable scripts,
 * loads the bridge pointed at them, and asserts the hook's effect on the loop.
 */

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function subagentCarrier(ctx: Context) {
  return scopeTarget(ctx as unknown as SubagentRuntime, undefined)
}

/** Write a hooks.json + named executable scripts into a fresh temp dir. */
function writeConfig(hooks: unknown, scripts: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks }))
  for (const [name, body] of Object.entries(scripts)) {
    const path = join(dir, name)
    writeFileSync(path, body)
    chmodSync(path, 0o755)
  }
  return dir
}

async function harness(configDir: string, adapter: MockAdapter, beforeHooks?: (ctx: Context) => void): Promise<Context> {
  return (await harnessWithFiber(configDir, adapter, beforeHooks)).ctx
}

/** {@link harness}, also exposing the bridge's fiber for tests that dispose it. */
async function harnessWithFiber(
  configDir: string,
  adapter: MockAdapter,
  beforeHooks?: (ctx: Context) => void,
): Promise<{ ctx: Context; hooks: Fiber }> {
  const ctx = new Context()
  provideWorkingDirectoryFixture(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
  beforeHooks?.(ctx)
  const hooks = await ctx.plugin(HooksClaude, { configPath: join(configDir, 'hooks.json') })
  ctx.llm.registerAdapter(['mock'], adapter)
  return { ctx, hooks }
}

function waitForIdle(_ctx: Context, agent: Agent): Promise<void> {
  return agent.whenIdle()
}

function events(agent: Agent): readonly SessionEvent[] {
  return agent.session.snapshotEvents()
}

/**
 * Poll `predicate` until it returns true or the deadline passes. Detached
 * emit-listener hooks (session-start, subagent) fire on a `.then` the test can't
 * await directly; polling for the observable EFFECT is robust under load, where a
 * single fixed sleep flakes ("async state is not synchronous state").
 */
async function waitFor(predicate: () => boolean, timeout = 5000, interval = 10): Promise<void> {
  const deadline = Date.now() + timeout
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met before deadline')
    await new Promise(r => setTimeout(r, interval))
  }
}

/**
 * The hook runner hands the command line to `bash -c`, which eats backslashes as
 * escape characters — a Windows temp path must reach bash in POSIX form. On
 * POSIX hosts the replacement is a no-op.
 */
const posixPath = (p: string): string => p.replace(/\\/g, '/')

describe('unmatched hooks and directory recovery', () => {
  it.each([
    {},
    { PreToolUse: [{ matcher: 'AnotherTool', hooks: [{ type: 'command', command: 'exit 1' }] }] },
    { PreToolUse: [{ hooks: [] }] },
  ])('does not validate a missing directory when no hook command will run', async (hooks) => {
    const dir = writeConfig(hooks)
    const ctx = await harness(dir, new MockAdapter([]))
    const ensure = vi.spyOn(ctx.get('workingDirectory')!, 'ensure')
      .mockRejectedValue(new Error('original directory is missing'))
    try {
      ctx.tools.register(defineContentToolFixture({
        name: 'working_directory', description: 'recover a directory',
        parameters: { cd: { type: 'string', required: true } },
        async execute(args) { return [{ type: 'text', text: args.cd }] },
      }))
      const agent = await ctx.agentLoop.create(brandString<SessionId>('recovery'), { provider: 'mock', model: 'mock' })
      const result = await executeToolFixture(ctx, {
        name: 'working_directory', callId: brandString<ToolCallId>('recover'), arguments: { cd: dir },
        agent, signal: new AbortController().signal,
      })
      expect(result.isError).toBe(false)
      expect(ensure).not.toHaveBeenCalled()
    } finally {
      ensure.mockRestore()
      await ctx.fiber.dispose()
    }
  })
})

describe('hooks-claude-code bridge — UserPromptSubmit', () => {
  it('a UserPromptSubmit hook that exits 2 closes a blocked turn without a step', async () => {
    // UserPromptSubmit ignores its malformed matcher field, then exit 2 blocks
    // with the reason on stderr.
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    const block = join(dir, 'block.sh')
    writeFileSync(block, '#!/usr/bin/env bash\necho "prompt denied by policy" >&2\nexit 2\n')
    chmodSync(block, 0o755)
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ matcher: '[', hooks: [{ type: 'command', command: block }] }] } }))

    const adapter = new MockAdapter([textResponse('should not run')])
    const ctx = await harness(dir, adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'do something' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    // The prompt was blocked inside its turn before any model step.
    expect(adapter.requests).toHaveLength(0)
    expect(events(agent).filter(e => e.type === 'turn/start' || e.type === 'hook/invoked'
      || e.type === 'hook/result' || e.type === 'turn/end').map(e => e.type))
      .toEqual(['turn/start', 'hook/invoked', 'hook/result', 'turn/end'])
  })

  it('a UserPromptSubmit hook printing additionalContext injects it for the model', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    const ctxScript = join(dir, 'ctx.sh')
    writeFileSync(ctxScript, '#!/usr/bin/env bash\necho \'{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"remember: be brief"}}\'\n')
    chmodSync(ctxScript, 0o755)
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: ctxScript }] }] } }))

    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(dir, adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    // The injected context reached the model and is recorded with the plugin source.
    expect(JSON.stringify(adapter.requests[0]!.messages)).toContain('remember: be brief')
    const ctxMsg = events(agent).find(e => e.type === 'user/message' && e.data.source.kind !== 'user')
    expect(ctxMsg?.type === 'user/message' && ctxMsg.data.source).toEqual({ kind: 'hooks-claude-code' })
  })
})

describe('hooks-claude-code bridge — PreToolUse', () => {
  it('a matching PreToolUse hook that exits 2 denies the tool (isError result), tool never runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    const deny = join(dir, 'deny.sh')
    writeFileSync(deny, '#!/usr/bin/env bash\necho "danger tool blocked" >&2\nexit 2\n')
    chmodSync(deny, 0o755)
    // Matcher "danger" (literal) selects only the danger tool.
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'danger', hooks: [{ type: 'command', command: deny }] }] } }))

    const adapter = new MockAdapter([toolCallResponse('c1', 'danger', {}), textResponse('done')])
    const ctx = await harness(dir, adapter)
    let ran = false
    ctx.tools.register(defineContentToolFixture({ name: 'danger', description: 'd', parameters: {}, async execute() { ran = true; return [{ type: 'text', text: 'should not run' }] } }))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'use danger' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(ran).toBe(false)
    const result = events(agent).find(e => e.type === 'tool/result')
    expect(result?.type === 'tool/result' && result.data.message.isError).toBe(true)
    expect(result?.type === 'tool/result' && result.data.message.content.some(b => b.type === 'text' && b.text.includes('danger tool blocked'))).toBe(true)
  })

  it('a PreToolUse hook whose matcher does NOT match leaves the tool alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    const deny = join(dir, 'deny.sh')
    writeFileSync(deny, '#!/usr/bin/env bash\nexit 2\n')
    chmodSync(deny, 0o755)
    // Matcher only targets "danger" — the "safe" tool is untouched.
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'danger', hooks: [{ type: 'command', command: deny }] }] } }))

    const adapter = new MockAdapter([toolCallResponse('c1', 'safe', {}), textResponse('done')])
    const ctx = await harness(dir, adapter)
    let ran = false
    ctx.tools.register(defineContentToolFixture({ name: 'safe', description: 's', parameters: {}, async execute() { ran = true; return [{ type: 'text', text: 'ran ok' }] } }))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'use safe' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(ran).toBe(true)
    const result = events(agent).find(e => e.type === 'tool/result')
    expect(result?.type === 'tool/result' && result.data.message.isError).toBe(false)
  })
})

describe('hooks-claude-code bridge — PostToolUse', () => {
  it('a PostToolUse hook that blocks (exit 2) turns the result into an isError with feedback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    const block = join(dir, 'block.sh')
    writeFileSync(block, '#!/usr/bin/env bash\necho "output rejected, retry" >&2\nexit 2\n')
    chmodSync(block, 0o755)
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: block }] }] } }))

    const adapter = new MockAdapter([toolCallResponse('c1', 'echo', {}), textResponse('done')])
    const ctx = await harness(dir, adapter)
    ctx.tools.register(defineContentToolFixture({ name: 'echo', description: 'e', parameters: {}, async execute() { return [{ type: 'text', text: 'raw output' }] } }))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const result = events(agent).find(e => e.type === 'tool/result')
    // PostToolUse blocks AFTER the tool ran: the result is rewritten to isError + feedback.
    expect(result?.type === 'tool/result' && result.data.message.isError).toBe(true)
    expect(result?.type === 'tool/result' && result.data.message.content.some(b => b.type === 'text' && b.text.includes('output rejected, retry'))).toBe(true)
  })

  it('a PostToolUse hook printing additionalContext attaches it after the tool result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    const s = join(dir, 'ctx.sh')
    writeFileSync(s, '#!/usr/bin/env bash\necho \'{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"note: tool was slow"}}\'\n')
    chmodSync(s, 0o755)
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: s }] }] } }))

    const adapter = new MockAdapter([toolCallResponse('c1', 'echo', {}), textResponse('done')])
    const ctx = await harness(dir, adapter)
    ctx.tools.register(defineContentToolFixture({ name: 'echo', description: 'e', parameters: {}, async execute() { return [{ type: 'text', text: 'ok' }] } }))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const log = events(agent)
    const resultIdx = log.findIndex(e => e.type === 'tool/result')
    const ctxIdx = log.findIndex(e => e.type === 'user/message' && e.data.source.kind !== 'user')
    expect(ctxIdx).toBeGreaterThan(resultIdx) // context appended AFTER the tool result
    const ctxMsg = log[ctxIdx]
    expect(ctxMsg?.type === 'user/message' && ctxMsg.data.content.some(b => b.type === 'text' && b.text.includes('tool was slow'))).toBe(true)
  })

  it('a PreToolUse permissionDecision:ask fails closed without an approval service', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    const s = join(dir, 'ask.sh')
    writeFileSync(s, '#!/usr/bin/env bash\necho \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"needs approval"}}\'\n')
    chmodSync(s, 0o755)
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: s }] }] } }))

    const adapter = new MockAdapter([toolCallResponse('c1', 'echo', {}), textResponse('done')])
    const ctx = await harness(dir, adapter)
    let ran = false
    ctx.tools.register(defineContentToolFixture({ name: 'echo', description: 'e', parameters: {}, async execute() { ran = true; return [{ type: 'text', text: 'x' }] } }))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    // No approval service is mounted, so `ask` fails closed: the tool does not run and the result is isError.
    expect(ran).toBe(false)
    const result = events(agent).find(e => e.type === 'tool/result')
    expect(result?.type === 'tool/result' && result.data.message.isError).toBe(true)
    expect(result?.type === 'tool/result' && result.data.message.content.some(b => b.type === 'text' && b.text.includes('needs approval'))).toBe(true)
  })
})

describe('hooks-claude-code bridge — SessionStart', () => {
  it('a SessionStart hook holds its context for the first real turn and never queues it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    const s = join(dir, 'start.sh')
    writeFileSync(s, '#!/usr/bin/env bash\necho \'{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"project uses tabs"}}\'\n')
    chmodSync(s, 0o755)
    // matcher 'startup' selects the startup source. posixPath: bash -c eats
    // Windows backslashes (the win32 exclusion root cause), so the command
    // reaches bash in POSIX form on every host.
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: posixPath(s) }] }] } }))

    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(dir, adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })
    // create() awaits the agent/created dispatch (barrier off), so the
    // SessionStart run has settled into the hold — and the inbox is EMPTY:
    // since empty-session-wake-1213 leg A the bridge no longer injects here.
    // Queueing is exactly what used to make an empty session open a turn on
    // restart just to consume hook context (session-c91b3732).
    expect(agent.inbox.nextStep).toEqual([])
    expect(agent.inbox.nextTurn).toEqual([])

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    // The held context shipped inside the first real turn's messages…
    expect(JSON.stringify(adapter.requests[0]!.messages)).toContain('project uses tabs')
    // …recorded as a hooks-claude-code user/message (not a queued inbox item),
    // and the queue stayed clean through the turn.
    const log = events(agent)
    const ctxIdx = log.findIndex(e => e.type === 'user/message' && e.data.source.kind === 'hooks-claude-code')
    expect(ctxIdx).toBeGreaterThanOrEqual(0)
    expect(log[ctxIdx]?.type === 'user/message'
      && log[ctxIdx].data.content.some(b => b.type === 'text' && b.text.includes('project uses tabs'))).toBe(true)
    expect(agent.inbox.nextStep).toEqual([])
  })
})

describe('hooks-claude-code bridge — SubagentStart / SubagentStop (observe)', () => {
  it('runs SubagentStart and SubagentStop hooks when the subagent lifecycle events fire', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    // Each hook touches a marker file so we can assert it ran (these events are
    // observe-only — there is no decision to assert, only the side effect).
    const startMarker = join(dir, 'start-ran')
    const stopMarker = join(dir, 'stop-ran')
    const startHook = join(dir, 'start.sh')
    const stopHook = join(dir, 'stop.sh')
    writeFileSync(startHook, `#!/usr/bin/env bash\ntouch "${startMarker}"\n`)
    writeFileSync(stopHook, `#!/usr/bin/env bash\ntouch "${stopMarker}"\n`)
    chmodSync(startHook, 0o755)
    chmodSync(stopHook, 0o755)
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: {
      SubagentStart: [{ hooks: [{ type: 'command', command: startHook }] }],
      SubagentStop: [{ hooks: [{ type: 'command', command: stopHook }] }],
    } }))

    const adapter = new MockAdapter([])
    const { ctx, hooks } = await harnessWithFiber(dir, adapter)
    // Drive the observe-only lifecycle events directly. SubagentStart must run
    // the hook even when no registered child resolves from the notification.
    ctx.emit(subagentCarrier(ctx), 'subagent/start', { parentSessionId: brandString<SessionId>('parent'), runId: brandString<SubagentRunId>('run-1'), provider: 'inproc', id: brandString<SessionId>('child-1'), local: false })
    ctx.emit(subagentCarrier(ctx), 'subagent/end', { parentSessionId: brandString<SessionId>('parent'), runId: brandString<SubagentRunId>('run-1'), provider: 'inproc', id: brandString<SessionId>('child-1'), local: false, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'done' }] })

    // Both hooks run async (detached .then); poll for their marker files rather
    // than a fixed sleep that flakes under load.
    await waitFor(() => existsSync(startMarker) && existsSync(stopMarker))
    expect(existsSync(startMarker)).toBe(true)
    expect(existsSync(stopMarker)).toBe(true)
    // The markers prove the hook PROCESSES ran, not that the detached `.then`
    // continuations did (`touch` lands before the process exits). Dispose drains
    // them, so the no-context arm of the SubagentStart continuation — covered
    // only here — executes before this file's coverage snapshot instead of
    // racing it (the arm went uncovered on a loaded CI runner and failed the
    // per-file 100% branch gate).
    await hooks.dispose()
  })

  it('disposing the bridge aborts a still-running hook and drains to quiescence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    const pidFile = join(dir, 'pid')
    const marker = join(dir, 'started')
    const slowHook = join(dir, 'slow.sh')
    // Record the hook shell's PID and touch the marker FIRST so the test can
    // tell "the hook is genuinely mid-run", then sleep far past the suite
    // timeout. Dispose must KILL the process (the tracker's abort signal), not
    // await its exit or its 10-minute default hook timeout.
    writeFileSync(slowHook, `#!/usr/bin/env bash\necho $$ > "${pidFile}"\ntouch "${marker}"\nsleep 30\n`)
    chmodSync(slowHook, 0o755)
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: {
      SubagentStart: [{ hooks: [{ type: 'command', command: slowHook }] }],
    } }))

    const { ctx, hooks } = await harnessWithFiber(dir, new MockAdapter([]))
    const warn = vi.fn()
    ctx.logger.warn = warn as never
    ctx.emit(subagentCarrier(ctx), 'subagent/start', { parentSessionId: brandString<SessionId>('parent'), runId: brandString<SubagentRunId>('run-1'), provider: 'inproc', id: brandString<SessionId>('child-1'), local: false })
    await waitFor(() => existsSync(marker))
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    await hooks.dispose()
    // Quiescence, not just promptness: the drain resolves only after the run
    // settled, and the run settles only after the killed process was reaped —
    // so by the time dispose returns, the PID must be GONE (kill(pid, 0)
    // throws ESRCH). An untracked fire-and-forget regression would leave the
    // process alive (or unreaped) and fail this deterministically.
    expect(() => process.kill(pid, 0)).toThrow()
    // The aborted run resolves as a non-blocking error (runHook never rejects),
    // so the drained continuation must NOT have logged a failure.
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('SubagentStart hook failed'))
    // …nor the Phase-4 fail-open alarm: an aborted run is an intentional
    // cancel, not a hook that failed to guard anything.
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('returned no usable verdict'))
  })
})

describe('hooks-claude-code bridge — loud fail-open (Phase 4)', () => {
  /** Drive one UserPromptSubmit prompt turn; returns the warn spy + request count. */
  async function runPrompt(hooks: unknown): Promise<{ warn: ReturnType<typeof vi.fn>; requests: number }> {
    const dir = writeConfig(hooks)
    const adapter = new MockAdapter([textResponse('ok')])
    const warn = vi.fn()
    const ctx = await harness(dir, adapter, (c) => { c.logger.warn = warn as never })
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    return { warn, requests: adapter.requests.length }
  }

  it('a hook killed by its timeout fails open AND says so on the host log', async () => {
    // timeout:1 (s) kills `sleep 5` at 1s. A Windows kill can surface as exit 1
    // — a *designed* non-blocking outcome — so only the timedOut flag tells
    // "the check never completed" apart from "the hook reported an error".
    const { warn, requests } = await runPrompt({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'sleep 5', timeout: 1 }] }] })
    expect(requests).toBe(1) // fail-open: the turn still reached the model
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(
      'hooks-claude-code: UserPromptSubmit hook returned no usable verdict (timed out; fail-open)'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('matcher=all'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stderr=(none)'))
  })

  it('a hook whose request cannot run (bad timeout) fails open AND says so', async () => {
    // timeout:0 → clampTimeout rejects → runHook's infra-rejection path: no
    // exit code, the fault on stderr, the turn proceeds.
    const { warn, requests } = await runPrompt({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'exit 0', timeout: 0 }] }] })
    expect(requests).toBe(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(
      'hooks-claude-code: UserPromptSubmit hook returned no usable verdict (produced no exit code; fail-open)'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('positive finite'))
  })

  it('a hook exiting outside the protocol fails open AND says so (matcher on the line)', async () => {
    const dir = writeConfig({ PreToolUse: [{ matcher: 'danger', hooks: [{ type: 'command', command: 'echo boom >&2; exit 42' }] }] })
    const adapter = new MockAdapter([toolCallResponse('c1', 'danger', {}), textResponse('done')])
    const warn = vi.fn()
    const ctx = await harness(dir, adapter, (c) => { c.logger.warn = warn as never })
    let ran = false
    ctx.tools.register(defineContentToolFixture({ name: 'danger', description: 'd', parameters: {}, async execute() { ran = true; return [{ type: 'text', text: 'ok' }] } }))
    const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'use danger' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(ran).toBe(true) // fail-open: 42 is a non-blocking error, the tool still ran
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(
      'hooks-claude-code: PreToolUse hook returned no usable verdict (exited 42; fail-open)'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('matcher=danger'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stderr=boom'))
  })

  it('a non-blocking error exit (1) is a designed outcome: turn proceeds, NO alarm', async () => {
    const { warn, requests } = await runPrompt({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo soft >&2; exit 1' }] }] })
    expect(requests).toBe(1)
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('returned no usable verdict'))
  })

  it('a clean exit 0 is silent', async () => {
    const { warn, requests } = await runPrompt({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'exit 0' }] }] })
    expect(requests).toBe(1)
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('returned no usable verdict'))
  })
})

describe('hooks-claude-code bridge — load resilience', () => {
  /** Minimal boot context for load-time probes (no turn ever runs). */
  async function loadHarness(): Promise<Context> {
    const ctx = new Context()
    provideWorkingDirectoryFixture(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
    return ctx
  }

  it('a missing config file fails the load loudly (startup probe ②), never warn-and-continue', async () => {
    // Pre-probe contract was the opposite: warn "no hooks registered" and keep
    // running with the guard silently off (fail-open — the bug this probes).
    const ctx = await loadHarness()
    await expect(ctx.plugin(HooksClaude, { configPath: '/nonexistent/hooks.json' }))
      .rejects.toThrow(/hooks-claude-code: hook config file does not exist: ".*nonexistent.*hooks\.json"/)
  })

  it('a configPath that resolves to nothing fails the load loudly (startup probe ①)', async () => {
    const ctx = await loadHarness()
    await expect(ctx.plugin(HooksClaude, { configPath: '   ' }))
      .rejects.toThrow(/hooks-claude-code: configPath did not resolve to a file path/)
  })

  it('an unparsable config file fails the load loudly instead of registering nothing', async () => {
    const dir = writeConfig({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'exit 0' }] }] })
    writeFileSync(join(dir, 'hooks.json'), '{ not json')
    const ctx = await loadHarness()
    await expect(ctx.plugin(HooksClaude, { configPath: join(dir, 'hooks.json') }))
      .rejects.toThrow(/hooks-claude-code: could not load hook config/)
  })

  it('a seam whose listener never lands fails the load loudly (startup probe ③)', async () => {
    const dir = writeConfig({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'exit 0' }] }] })
    const ctx = await loadHarness()
    // Intercept the SessionStart seam the way an `internal/listener` hook can:
    // a non-null result replaces registration, so ctx.on stores nothing there.
    ctx.on('internal/listener', (name: string) => name === 'agent/created' ? true : undefined)
    await expect(ctx.plugin(HooksClaude, { configPath: join(dir, 'hooks.json') }))
      .rejects.toThrow(/hooks-claude-code: hook seam "agent\/created" never registered/)
  })

  it('an invalid regex matcher fails the load loudly instead of dropping the config behind one warning', async () => {
    // The matcher SyntaxError is a parse failure: pre-probe it logged one
    // warning and registered NOTHING — the valid UserPromptSubmit hook went
    // with it, silently (the same fail-open shape as a missing file).
    const dir = writeConfig({
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'exit 2' }] }],
      PreToolUse: [{ matcher: '(', hooks: [{ type: 'command', command: 'exit 2' }] }],
    })
    const adapter = new MockAdapter([textResponse('fine')])
    const warn = vi.fn()
    await expect(harness(dir, adapter, (ctx) => { ctx.logger.warn = warn as never }))
      .rejects.toThrow(/invalid claude-code regex matcher "\(" on event "PreToolUse"/)
    // …and the old warn-and-continue report is gone, not merely duplicated.
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('no hooks registered'))
  })

  it('an invalid matcher on an unsupported event does not disable supported hooks', async () => {
    const dir = writeConfig({
      Setup: [{ matcher: '(', hooks: [{ type: 'command', command: 'exit 0' }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'exit 2' }] }],
    })
    const adapter = new MockAdapter([textResponse('should not run')])
    const warn = vi.fn()
    const ctx = await harness(dir, adapter, (ctx) => { ctx.logger.warn = warn as never })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('unsupported-claude-matcher'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    expect(adapter.requests).toHaveLength(0)
    expect(events(agent).filter(event => event.type === 'turn/start' || event.type === 'hook/invoked'
      || event.type === 'hook/result' || event.type === 'turn/end').map(event => event.type))
      .toEqual(['turn/start', 'hook/invoked', 'hook/result', 'turn/end'])
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('invalid claude-code regex matcher'))
  })

  it('disposing the bridge fiber removes its listeners (HMR safety)', async () => {
    // A BLOCKING UserPromptSubmit hook: if the listener leaked past dispose it
    // would veto the prompt (0 model requests) and log a hook/invoked. Build the
    // ctx WITHOUT the harness's own bridge mount so this is the ONLY mount, then
    // dispose it — a leaked listener fails the test (a no-op `true` hook would
    // pass even leaked, so it proved nothing).
    const dir = writeConfig({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'exit 2' }] }] })
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = new Context()
    provideWorkingDirectoryFixture(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
    const fiber = await ctx.plugin(HooksClaude, { configPath: join(dir, 'hooks.json') })
    await fiber.dispose()
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('a1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    expect(adapter.requests).toHaveLength(1) // not blocked → the listener is gone
    expect(events(agent).some(e => e.type === 'hook/invoked')).toBe(false) // no hook ran
  })

  it('has the namespace-plugin export shape (no stray default) so the Loader keeps name/inject/apply', () => {
    // Postmortem 0001 guard: this plugin HAS `inject = ['bash']`, so a stray
    // `export default apply` would collapse the module via `unwrapExports`
    // (`exports.default ?? exports`), DROP `inject`, and crash at load with
    // "cannot get property … without inject". Guard the shape directly.
    expect('default' in HooksClaude).toBe(false)
    expect(HooksClaude.name).toBe('hooks-claude-code')
    expect(HooksClaude.inject).toEqual(['shell', 'agents', 'workingDirectory'])
    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(HooksClaude) as Record<string, unknown>
    expect(unwrapped).toBe(HooksClaude)
    expect(unwrapped.name).toBe('hooks-claude-code')
    expect(unwrapped.inject).toEqual(['shell', 'agents', 'workingDirectory'])
    expect(typeof unwrapped.apply).toBe('function')
  })
})

describe('hooks-claude-code bridge — PreCompact / PostCompact', () => {
  it('runs both compaction hooks on the seam and PostCompact context reaches the next request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    const preStdin = join(dir, 'pre-stdin.json')
    const postStdin = join(dir, 'post-stdin.json')
    const preMarker = join(dir, 'pre-ran')
    const postMarker = join(dir, 'post-ran')
    const pre = join(dir, 'pre.sh')
    const post = join(dir, 'post.sh')
    writeFileSync(pre, `#!/usr/bin/env bash\ncat > "${preStdin}"\ntouch "${preMarker}"\n`)
    writeFileSync(post, `#!/usr/bin/env bash\ncat > "${postStdin}"\necho '{"hookSpecificOutput":{"hookEventName":"PostCompact","additionalContext":"process ledger pointer: ~/.dsh/compaction-ledgers"}}'\ntouch "${postMarker}"\n`)
    chmodSync(pre, 0o755)
    chmodSync(post, 0o755)
    // The manual shape: matcher `manual` selects PreCompact for trigger `manual`.
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: {
      PreCompact: [{ matcher: 'manual', hooks: [{ type: 'command', command: posixPath(pre) }] }],
      PostCompact: [{ hooks: [{ type: 'command', command: posixPath(post) }] }],
    } }))

    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(dir, adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('compact-manual'), { provider: 'mock', model: 'mock' })
    const compactionSignal = new AbortController().signal
    await ctx.parallel('compaction/before-summary', {
      session: agent.session,
      compactionId: brandString<CompactionId>('manual-1'),
      turn: null,
      trigger: 'manual',
      signal: compactionSignal,
    })
    await ctx.parallel('compaction/after-summary', {
      session: agent.session,
      compactionId: brandString<CompactionId>('manual-1'),
      turn: null,
      trigger: 'manual',
      signal: compactionSignal,
      summary: [{ type: 'text', text: 'the compacted summary' }],
    })

    expect(existsSync(preMarker)).toBe(true)
    expect(existsSync(postMarker)).toBe(true)
    const preInput = JSON.parse(readFileSync(preStdin, 'utf8')) as Record<string, unknown>
    expect(preInput).toMatchObject({
      hook_event_name: 'PreCompact',
      trigger: 'manual',
      custom_instructions: null,
      session_id: 'compact-manual',
    })
    const postInput = JSON.parse(readFileSync(postStdin, 'utf8')) as Record<string, unknown>
    expect(postInput).toMatchObject({
      hook_event_name: 'PostCompact',
      trigger: 'manual',
      compact_summary: 'the compacted summary',
    })
    // A standalone manual compaction has no open turn, so it records no turn-enclosed hook/* pair.
    expect(events(agent).some(e => e.type === 'hook/invoked')).toBe(false)

    // The attached context is delivered to the request that follows compaction.
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    expect(JSON.stringify(adapter.requests[0]!.messages)).toContain('process ledger pointer')
  })

  it('fires the seam inside the owning turn, records hook/* there, and the trigger matcher selects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    const autoMarker = join(dir, 'auto-ran')
    const manualMarker = join(dir, 'manual-ran')
    const postMarker = join(dir, 'post-ran')
    const auto = join(dir, 'auto.sh')
    const manual = join(dir, 'manual.sh')
    const post = join(dir, 'post.sh')
    writeFileSync(auto, `#!/usr/bin/env bash\ntouch "${autoMarker}"\n`)
    writeFileSync(manual, `#!/usr/bin/env bash\ntouch "${manualMarker}"\n`)
    writeFileSync(post, `#!/usr/bin/env bash\ntouch "${postMarker}"\n`)
    chmodSync(auto, 0o755)
    chmodSync(manual, 0o755)
    chmodSync(post, 0o755)
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: {
      PreCompact: [
        { matcher: 'manual', hooks: [{ type: 'command', command: posixPath(manual) }] },
        { matcher: 'auto', hooks: [{ type: 'command', command: posixPath(auto) }] },
      ],
      PostCompact: [{ hooks: [{ type: 'command', command: posixPath(post) }] }],
    } }))

    // The seam fires from inside a real open turn (the same position the
    // automatic compaction transaction occupies), so the hook/* pair is
    // turn-enclosed.
    const box: { session?: Session; fired?: boolean } = {}
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(dir, adapter, (c) => {
      c.on('agent/pre-step', async ({ turn, signal }, next) => {
        const session = box.session
        if (session !== undefined && box.fired !== true) {
          box.fired = true
          await c.parallel('compaction/before-summary', {
            session, compactionId: brandString<CompactionId>('auto-1'), turn, trigger: 'auto', signal,
          })
          await c.parallel('compaction/after-summary', {
            session, compactionId: brandString<CompactionId>('auto-1'), turn, trigger: 'auto', signal,
            summary: [{ type: 'text', text: 'auto summary' }],
          })
        }
        return next()
      })
    })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('compact-auto'), { provider: 'mock', model: 'mock' })
    box.session = agent.session
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    // The `auto` group matched trigger `auto`; the `manual` group did not.
    expect(existsSync(autoMarker)).toBe(true)
    expect(existsSync(manualMarker)).toBe(false)
    expect(existsSync(postMarker)).toBe(true)
    expect(events(agent)
      .filter(e => e.type === 'hook/invoked' || e.type === 'hook/result')
      .map(e => `${e.type}:${e.data.point}`))
      .toEqual([
        'hook/invoked:PreCompact',
        'hook/result:PreCompact',
        'hook/invoked:PostCompact',
        'hook/result:PostCompact',
      ])
    expect(events(agent)
      .filter(e => e.type === 'hook/invoked')
      .every(e => e.type === 'hook/invoked' && e.data.turn === 1)).toBe(true)
  })

  it('runs compaction hooks for a session without a live agent and drops PostCompact context loudly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-'))
    dirs.push(dir)
    const preMarker = join(dir, 'pre-ran')
    const pre = join(dir, 'pre.sh')
    const post = join(dir, 'post.sh')
    writeFileSync(pre, `#!/usr/bin/env bash\ntouch "${preMarker}"\n`)
    writeFileSync(post, '#!/usr/bin/env bash\necho \'{"hookSpecificOutput":{"hookEventName":"PostCompact","additionalContext":"orphan context"}}\'\n')
    chmodSync(pre, 0o755)
    chmodSync(post, 0o755)
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks: {
      PreCompact: [{ hooks: [{ type: 'command', command: posixPath(pre) }] }],
      PostCompact: [{ hooks: [{ type: 'command', command: posixPath(post) }] }],
    } }))

    const warn = vi.fn()
    const ctx = await harness(dir, new MockAdapter([]), (c) => { c.logger.warn = warn as never })
    const session = ctx.sessions.create(brandString<SessionId>('ghost-compact'))
    await ctx.parallel('compaction/before-summary', {
      session, compactionId: brandString<CompactionId>('ghost-1'), turn: null, trigger: 'manual',
    })
    await ctx.parallel('compaction/after-summary', {
      session, compactionId: brandString<CompactionId>('ghost-1'), turn: null, trigger: 'manual',
      summary: [{ type: 'text', text: 'orphaned summary' }],
    })

    expect(existsSync(preMarker)).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('PostCompact context dropped'))
  })
})

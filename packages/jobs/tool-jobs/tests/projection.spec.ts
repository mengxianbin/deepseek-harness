import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '../src/index.ts'
import { applyOpenBgJobs, openBgJobsProjection, type OpenBgJobsState } from '../src/projection.ts'

/** Envelope sequence; the fold reads types and data, never seq, but every event carries one. */
let stamped = 0
const nextSeq = (): SessionSeq => SessionSeq(++stamped)

function turnStart(): SessionEvent {
  return { type: 'turn/start', seq: nextSeq(), time: 0, data: { turn: 1 } }
}

function toolCall(callId: string, name: string, args: string): SessionEvent {
  return {
    type: 'tool/call',
    seq: nextSeq(),
    time: 0,
    data: { turn: 1, step: 0, callId: brandString<ToolCallId>(callId), name, arguments: args },
  }
}

function toolResult(callId: string, text: string, isError = false): SessionEvent {
  const content: ContentBlock[] = [{ type: 'text', text }]
  return {
    type: 'tool/result',
    seq: nextSeq(),
    time: 0,
    data: {
      turn: 1,
      step: 0,
      message: createToolResultMessage({ callId: brandString<ToolCallId>(callId), content, isError }),
    },
  } as SessionEvent
}

function notice(text: string, kind: 'tool-jobs' | 'user' = 'tool-jobs'): SessionEvent {
  const source = kind === 'tool-jobs'
    ? { kind: 'tool-jobs' as const, form: 'notice' as const, summary: 'notice' }
    : { kind: 'user' as const }
  return {
    type: 'user/message',
    seq: nextSeq(),
    time: 0,
    surfaceOp: 'append',
    data: createUserMessage({ content: [{ type: 'text', text }], source }),
  } as SessionEvent
}

/** Fold a whole history from the registered initial state. */
function fold(...events: SessionEvent[]): OpenBgJobsState {
  return events.reduce(applyOpenBgJobs, openBgJobsProjection.init())
}

describe('openBgJobs projection fold (job-restart-receipt-1214)', () => {
  it('records a started job from the shell wording and dedupes repeats', () => {
    const state = fold(
      toolResult('call-a', 'queued\nstarted background job bash-1234abcd'),
      toolResult('call-b', 'moved to background job bash-1234abcd'),
      turnStart(),
    )
    expect(state.open).toEqual(['bash-1234abcd'])
    expect(state.awaiting).toEqual([])
  })

  it('returns the same state reference for events it does not care about', () => {
    const state = fold(toolCall('call-x', 'bash', '{"command":"sleep 1"}'))
    expect(applyOpenBgJobs(state, turnStart())).toBe(state)
    expect(applyOpenBgJobs(state, notice('background job bash-1 finished', 'user'))).toBe(state)
    expect(applyOpenBgJobs(state, toolResult('call-y', 'plain output'))).toBe(state)
  })

  it('remembers a job_output call by id and drops the entry with its result', () => {
    const called = applyOpenBgJobs(openBgJobsProjection.init(), toolCall('call-1', 'job_output', JSON.stringify({ job_id: 'bash-1' })))
    expect(called.awaiting).toEqual([{ callId: 'call-1', tool: 'job_output', jobId: 'bash-1' }])
    const answered = applyOpenBgJobs(called, toolResult('call-1', 'partial\n[status: running]'))
    expect(answered.awaiting).toEqual([])
  })

  it('keeps a job whose job_output result is not terminal, and closes a terminal one', () => {
    const base = fold(
      toolResult('call-0', 'started background job bash-1'),
      toolCall('call-1', 'job_output', JSON.stringify({ job_id: 'bash-1' })),
    )
    expect(base.open).toEqual(['bash-1'])
    const running = applyOpenBgJobs(base, toolResult('call-1', '3/10\n[status: running, user steered]'))
    expect(running.open).toEqual(['bash-1'])
    const terminal = applyOpenBgJobs(base, toolResult('call-1', 'done\n[status: completed, exit code 0]'))
    expect(terminal.open).toEqual([])
    const killedTail = applyOpenBgJobs(base, toolResult('call-1', 'stopped\n[status: killed]'))
    expect(killedTail.open).toEqual([])
  })

  it('leaves the id open when job_output failed to read it', () => {
    const base = fold(
      toolResult('call-0', 'started background job bash-1'),
      toolCall('call-1', 'job_output', JSON.stringify({ job_id: 'bash-1' })),
    )
    const failedRead = applyOpenBgJobs(base, toolResult('call-1', 'unknown job bash-1', true))
    expect(failedRead.open).toEqual(['bash-1'])
    expect(failedRead.awaiting).toEqual([])
  })

  it('closes a job on its job_kill result without waiting for a status tail', () => {
    const state = fold(
      toolResult('call-0', 'started background job bash-1'),
      toolCall('call-1', 'job_kill', JSON.stringify({ job_id: 'bash-1', reason: 'done for now' })),
      toolResult('call-1', 'requested cancellation of job bash-1'),
    )
    expect(state.open).toEqual([])
    expect(state.awaiting).toEqual([])
  })

  it('closes terminal ids from job_list and keeps the running ones', () => {
    const state = fold(
      toolResult('call-0', 'started background job bash-1\nstarted background job bash-2'),
      toolCall('call-1', 'job_list', '{}'),
      toolResult('call-1', 'bash-1 [bash] completed — first label\nbash-2 [bash] running — second label'),
    )
    expect(state.open).toEqual(['bash-2'])
    expect(state.awaiting).toEqual([])
  })

  it('closes ids any delivered notice names, without choking on the receipt header', () => {
    const receipt = 'background job links lost in the restart — outcome unknown, output lost:\n'
      + 'background job bash-1\n'
      + 'Re-run the commands or inspect the artifacts; these ids are no longer readable (job_output and job_list cannot see them).'
    const state = fold(toolResult('call-0', 'started background job bash-1'), notice(receipt))
    expect(state.open).toEqual([])
  })

  it('survives job calls whose arguments are not valid JSON', () => {
    const state = fold(toolCall('call-1', 'job_output', '{not json'))
    expect(state.awaiting).toEqual([{ callId: 'call-1', tool: 'job_output', jobId: '' }])
  })

  it('validates its own state schema', () => {
    expect(openBgJobsProjection.stateSchema.parse({
      open: ['bash-1'],
      awaiting: [{ callId: 'c', tool: 'job_kill', jobId: 'bash-1' }],
    })).toEqual({ open: ['bash-1'], awaiting: [{ callId: 'c', tool: 'job_kill', jobId: 'bash-1' }] })
    expect(() => openBgJobsProjection.stateSchema.parse({
      open: ['bash-1'],
      awaiting: [{ callId: 'c', tool: 'job_wait', jobId: 'bash-1' }],
    })).toThrow()
  })
})

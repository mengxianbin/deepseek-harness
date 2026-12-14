/**
 * Session projection over the transcript's background-job trail: which job
 * ids were started and still lack any delivery. The in-process registry, its
 * settlement subscription, and every pending notice die with the host; this
 * fold is the surviving record of a job the model started and never heard
 * back from, so the plugin can name it in a restart receipt instead of
 * leaving the session waiting forever.
 *
 * @module @deepseek-ai/dsh-tool-jobs/projection
 */
import { z } from 'zod'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** A job-control call whose result has not been folded yet. */
const awaitingSchema = z.object({
  /** The tool call its result will answer. */
  callId: z.string(),
  /** Which control was called; the result's closing rule follows from it. */
  tool: z.enum(['job_output', 'job_kill', 'job_list']),
  /** The named job; empty when the call named none (`job_list`, unparseable input). */
  jobId: z.string(),
})

/** Folded state of one session's background-job trail. */
export const openBgJobsStateSchema = z.object({
  /** Started job ids with no delivery yet: no settlement notice, no terminal read. */
  open: z.array(z.string()),
  /** Job-control calls awaiting their result. */
  awaiting: z.array(awaitingSchema),
})

/** @see openBgJobsStateSchema */
export type OpenBgJobsState = z.infer<typeof openBgJobsStateSchema>

/** The shell tools' own wording when a command moves to the background. */
const START_RE = /(?:started background job|moved to background job) ([A-Za-z0-9_-]+)/g
/** Every line a delivered notice opens: `background job <id> …`. */
const NOTICE_RE = /background job ([A-Za-z0-9_-]+)/g
/** A `job_list` line whose status is terminal: `<id> [<kind>] <status> — <label>`. */
const JOB_LIST_RE = /^([A-Za-z0-9_-]+) \[[^\]]*\] (?:completed|killed|failed)\b/gm
/** A `job_output` result ending in a terminal status line. */
const TERMINAL_TAIL_RE = /\[status: (?:completed|killed|failed)(?:,.*)?\]\s*$/

/** The model-visible text of a message or result content. */
function textOf(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n')
}

/** `ids` without `id`; the same array when it was not there or there is nothing to drop. */
function without(ids: string[], id: string): string[] {
  if (id === '' || !ids.includes(id)) return ids
  return ids.filter(existing => existing !== id)
}

/**
 * Fold one session event into the open-job trail. Irrelevant events return
 * the state they were given, unchanged by reference, so the registry can
 * skip the write.
 * @param state - the folded state so far.
 * @param event - the committed session event.
 * @returns the state after the event.
 */
export function applyOpenBgJobs(state: OpenBgJobsState, event: SessionEvent): OpenBgJobsState {
  if (event.type === 'tool/call') {
    const { callId, name, arguments: raw } = event.data
    if (name !== 'job_output' && name !== 'job_kill' && name !== 'job_list') return state
    let jobId = ''
    if (name !== 'job_list') {
      try {
        const named = (JSON.parse(raw) as { job_id?: unknown } | null)?.job_id
        if (typeof named === 'string') jobId = named
      } catch {
        // Unparseable input names nothing; its result then closes nothing by id.
      }
    }
    return { ...state, awaiting: [...state.awaiting, { callId, tool: name, jobId }] }
  }
  if (event.type === 'tool/result') {
    const { message } = event.data
    const text = textOf(message.content)
    let open = state.open
    for (const [, id = ''] of text.matchAll(START_RE)) {
      if (!open.includes(id)) open = [...open, id]
    }
    let awaiting = state.awaiting
    const entry = awaiting.find(pending => pending.callId === message.toolCallId)
    if (entry !== undefined) {
      awaiting = awaiting.filter(pending => pending.callId !== entry.callId)
      if (entry.tool === 'job_kill') open = without(open, entry.jobId)
      else if (entry.tool === 'job_output' && TERMINAL_TAIL_RE.test(text)) open = without(open, entry.jobId)
      else if (entry.tool === 'job_list') {
        for (const [, id = ''] of text.matchAll(JOB_LIST_RE)) open = without(open, id)
      }
    }
    if (open === state.open && awaiting === state.awaiting) return state
    return { open, awaiting }
  }
  if (event.type === 'user/message') {
    if (event.data.source.kind !== 'tool-jobs') return state
    let open = state.open
    for (const [, id = ''] of textOf(event.data.content).matchAll(NOTICE_RE)) open = without(open, id)
    return open === state.open ? state : { ...state, open }
  }
  return state
}

/** The `openBgJobs` registration the plugin folds the transcript through. */
export const openBgJobsProjection = {
  key: 'openBgJobs',
  stateVersion: 1,
  stateSchema: openBgJobsStateSchema,
  init: (): OpenBgJobsState => ({ open: [], awaiting: [] }),
  apply: applyOpenBgJobs,
}

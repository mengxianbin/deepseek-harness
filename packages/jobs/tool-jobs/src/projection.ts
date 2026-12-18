/**
 * Session projection over the transcript's background-job trail: which job
 * ids were started and still lack any delivery. The in-process registry, its
 * settlement subscription, and every pending notice die with the host; this
 * fold is the surviving record of a job the model started and never heard
 * back from, so the plugin can name it in a restart receipt instead of
 * leaving the session waiting forever.
 *
 * The account is this Session's own `job/registered` / `job/settled` pair —
 * machine-written, per-session, and impossible to forge by echoing another
 * Session's transcript (bgjob-receipt-wake-1216 §二.5). A `tool/result` line
 * that merely *mentions* an id opens nothing.
 *
 * @module @deepseek-ai/dsh-tool-jobs/projection
 */
import { z } from 'zod'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /**
     * Started background-job ids the transcript never delivered a result for
     * (bgjob-receipt-wake-1216). The wire value is `{ open }` alone: `awaiting`
     * is host-side fold bookkeeping and never leaves the host, so a
     * `session/list` row hands the revive plugin a plain id list.
     */
    openBgJobs: { open: string[] }
  }
}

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
  /** Job ids registered here that neither settled nor reached the model: no settlement, no terminal read. */
  open: z.array(z.string()),
  /** Job-control calls awaiting their result. */
  awaiting: z.array(awaitingSchema),
})

/** @see openBgJobsStateSchema */
export type OpenBgJobsState = z.infer<typeof openBgJobsStateSchema>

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
 *
 * Opening is the lifecycle account alone: `job/registered` adds the id,
 * `job/settled` drops it. The delivery rules below only ever close — a
 * `tool/result` that merely quotes a start line opens nothing, so echoing
 * another Session's transcript cannot seed this one (bgjob-receipt-wake-1216
 * §二.5). Settlement closes the id because a settled job's fate did reach the
 * transcript; what this fold keeps is a job the model started and never heard
 * back from — the receipt's own subject.
 * @param state - the folded state so far.
 * @param event - the committed session event.
 * @returns the state after the event.
 */
export function applyOpenBgJobs(state: OpenBgJobsState, event: SessionEvent): OpenBgJobsState {
  if (event.type === 'job/registered') {
    const id = event.data.jobId
    return state.open.includes(id) ? state : { ...state, open: [...state.open, id] }
  }
  if (event.type === 'job/settled') {
    const open = without(state.open, event.data.jobId)
    return open === state.open ? state : { ...state, open }
  }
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
  // v2 (bgjob-receipt-wake-1216 §二.5): the seed moved from `START_RE` text
  // matching to the `job/registered` / `job/settled` account, so a v1 row —
  // which may hold an id echoed from another Session's transcript — cannot be
  // repaired by suffix replay and must refold from the log once.
  stateVersion: 2,
  stateSchema: openBgJobsStateSchema,
  init: (): OpenBgJobsState => ({ open: [], awaiting: [] }),
  apply: applyOpenBgJobs,
  /**
   * The wire view is the id list alone, copied so a reader never shares the
   * folded array; `awaiting` stays host-side state. Summary membership is the
   * default (`summary` omitted = true), so `summaryKeys()` carries
   * `openBgJobs` into every `session/list` row's `projections.values`.
   */
  wire: {
    viewSchema: z.object({ open: z.array(z.string()) }),
    view: (state: OpenBgJobsState) => ({ open: [...state.open] }),
  },
} satisfies ProjectionDefinition<'openBgJobs', OpenBgJobsState>

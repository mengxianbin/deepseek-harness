/** Answered-question Chat data from in-time tool results and late human replies. */
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationLocation, ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session/surface'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-user-questions/types'
import type {} from '@deepseek-ai/dsh-tool-executor-ptc/types'

/** One asked question as echoed in the reply payload. */
export interface QuestionReplyQuestion {
  readonly id: string
  readonly question: string
  readonly header?: string
}

/** One structured answer as echoed in the reply payload. */
export interface QuestionReplyAnswer {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** Presentation data of one submitted answer batch. */
export interface QuestionReplyData {
  readonly callId: string
  /** A submitted answer batch, including individually skipped questions. */
  readonly outcome: 'answered'
  readonly questions: readonly QuestionReplyQuestion[]
  readonly answers: readonly QuestionReplyAnswer[]
  /** Model-facing text, shown when the payload is unreadable. */
  readonly text: string
  /**
   * The card-level remark (题外话, ask-focus-restore-1125 裁定 D) the batch
   * carried. Both payloads spell it as a top-level `note` beside the answers;
   * this bubble is the reply's conversation echo, so it reads the same field
   * (remark-echo-1126: the row transcript already did, the bubble did not).
   */
  readonly note?: string
  readonly time: number
  /**
   * The carrier message's non-text blocks (ask-answer-attachments-1216): the
   * attachment content that rides the same message as the answer text, so this
   * bubble presents the attachment row above the Q/A list exactly as an
   * ordinary message with attachments does. Absent when the reply carries none.
   */
  readonly content?: readonly ContentBlock[]
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    /** One answered question batch, regardless of foreground wait timing. */
    'question-reply': QuestionReplyData
  }
}

interface QuestionReplyState extends QuestionReplyData {
  readonly seq: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read the question and answer pairs out of the reply text at the conversation boundary.
 * @param text - Model-facing JSON payload of the steered message.
 * @returns The pairs and the payload's card-level note, or empty lists when
 *   the payload is unreadable.
 */
export function replyPairsOf(text: string): Pick<QuestionReplyData, 'questions' | 'answers' | 'note'> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    // A reply whose text is not JSON renders as its raw text.
    void error
    return { questions: [], answers: [] }
  }
  const note = isRecord(value) && typeof value.note === 'string' && value.note !== '' ? value.note : undefined
  if (!isRecord(value) || !Array.isArray(value.questions)) {
    return { questions: [], answers: [], ...(note === undefined ? {} : { note }) }
  }
  const questions: QuestionReplyQuestion[] = []
  for (const question of value.questions) {
    if (!isRecord(question) || typeof question.id !== 'string' || typeof question.question !== 'string') continue
    questions.push({
      id: question.id,
      question: question.question,
      ...(typeof question.header === 'string' ? { header: question.header } : {}),
    })
  }
  const answers: QuestionReplyAnswer[] = []
  for (const answer of Array.isArray(value.answers) ? value.answers : []) {
    if (!isRecord(answer) || typeof answer.id !== 'string' || !Array.isArray(answer.selected)) continue
    answers.push({
      id: answer.id,
      selected: answer.selected.filter((item): item is string => typeof item === 'string'),
      ...(typeof answer.custom === 'string' ? { custom: answer.custom } : {}),
    })
  }
  return { questions, answers, ...(note === undefined ? {} : { note }) }
}

/**
 * Read one carrier message's content the way every reply reader must
 * (ask-answer-attachments-1216): the FIRST text block is the model-facing
 * envelope, and every non-text block is attachment content riding the same
 * message. Projection-safe readers (`answerBatchOf`, `isPendingResult`,
 * `replyPairsOf`, `replyClipboardText`) keep reading only that first text
 * block; the blocks are presentation data for this bubble alone.
 * @param content - Durable content of the message carrying the answer.
 * @returns The envelope text and, when present, the non-text blocks beside it.
 */
function replyContentOf(content: readonly ContentBlock[]): Pick<QuestionReplyData, 'text' | 'content'> {
  const text = content.find(item => item.type === 'text')?.text ?? ''
  const blocks = content.filter(item => item.type !== 'text')
  return { text, ...(blocks.length === 0 ? {} : { content: blocks }) }
}

/**
 * Answer values of one question in display order: the selected option labels
 * followed by a non-blank custom answer.
 * @param data - Projected reply holding the recorded answers.
 * @param id - Question id to read.
 * @returns The values, empty when the batch carried no value for that question.
 */
export function replyAnswerValues(data: QuestionReplyData, id: string): string[] {
  const answer = data.answers.find(item => item.id === id)
  const custom = answer?.custom?.trim() ?? ''
  return [...(answer?.selected ?? []), ...(custom === '' ? [] : [custom])]
}

/**
 * Clipboard text of one answer batch: every question with the answer the user
 * gave, without question details or unselected options. A question the batch
 * carried no value for keeps its heading and no answer line — skip is
 * abolished (ask-native-input-1128), so there is nothing to label.
 * @param data - Projected reply to copy.
 * @param t - Bound `question` namespace translator owning the answer labels.
 * @returns One block per question, or the model-facing text when the payload was unreadable.
 */
export function replyClipboardText(data: QuestionReplyData, t: PropsLocale<'question'>['t']): string {
  if (data.questions.length === 0) return data.text
  return data.questions.map((question) => {
    const values = replyAnswerValues(data, question.id)
    const heading = question.header && question.header !== question.question
      ? `${question.header} — ${question.question}`
      : question.question
    return values.length === 0
      ? heading
      : `${heading}\n${t('reply.answerLabel')}${values.join(', ')}`
  }).join('\n\n')
}

/** Validate a reply source value shared by the committed message and the queued inbox entry. */
function replySourceOf(source: unknown): { callId: string; outcome: QuestionReplyData['outcome'] } | null {
  return isRecord(source) && source.kind === 'user-question-reply'
    && typeof source.callId === 'string' && source.outcome === 'answered'
    ? { callId: source.callId, outcome: 'answered' }
    : null
}

/** Validate a late reply source at the persisted conversation boundary. */
function replySource(
  event: Pick<SessionEvent<'user/message'>, 'data'>,
): { callId: string; outcome: QuestionReplyData['outcome'] } | null {
  return replySourceOf(event.data.source)
}

/** Reply data retained until a matching tool result records a complete answer batch. */
interface AnsweredQuestionState {
  readonly questions: readonly QuestionReplyQuestion[] | null
  readonly reply: QuestionReplyState | undefined
}

function jsonRecord(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch (error) {
    // Malformed tool JSON remains visible through the generic Tool node.
    void error
    return null
  }
}

function callQuestions(value: unknown): readonly QuestionReplyQuestion[] | null {
  if (!isRecord(value) || !Array.isArray(value.questions) || value.questions.length === 0) return null
  const ids = new Set<string>()
  const questions: QuestionReplyQuestion[] = []
  for (const question of value.questions) {
    if (!isRecord(question) || typeof question.id !== 'string' || typeof question.question !== 'string'
      || ids.has(question.id) || (isRecord(question.intent) && question.intent.kind === 'plan-review')) return null
    ids.add(question.id)
    questions.push({
      id: question.id,
      question: question.question,
      ...(typeof question.header === 'string' ? { header: question.header } : {}),
    })
  }
  return questions
}

function resultReply(
  questions: readonly QuestionReplyQuestion[],
  event: SessionEvent<'tool/result' | 'tool/ptc-dispatch'>,
): QuestionReplyState | undefined {
  const result = event.type === 'tool/result' ? event.data.message : event.data
  if (result.isError === true) return undefined
  // ask-answer-attachments-1216: the envelope is the FIRST text block — an
  // answer's attachment blocks now ride the same result — so the old
  // "exactly one text block" read would drop the whole bubble whenever the
  // answer carried attachments. Everything else stays: pending, one item per
  // question, and the note below.
  const { text, content } = replyContentOf(result.content)
  const value = jsonRecord(text)
  if (value === null || value.pending === true || !Array.isArray(value.answers)
    || value.answers.length !== questions.length) return undefined
  const ids = new Set(questions.map(question => question.id))
  const answers: QuestionReplyAnswer[] = []
  for (const answer of value.answers) {
    if (!isRecord(answer) || typeof answer.id !== 'string' || !ids.delete(answer.id)
      || !Array.isArray(answer.selected) || !answer.selected.every(item => typeof item === 'string')
      || (answer.custom !== undefined && typeof answer.custom !== 'string')) return undefined
    answers.push({ id: answer.id, selected: answer.selected,
      ...(answer.custom === undefined ? {} : { custom: answer.custom }) })
  }
  // The result JSON carries the card-level note beside the answers; without
  // reading it here the conversation bubble echoed the answers but dropped
  // the remark the user had just submitted (remark-echo-1126).
  const note = typeof value.note === 'string' && value.note !== '' ? value.note : undefined
  return { seq: event.seq, time: event.time, callId: String(event.type === 'tool/result' ? event.data.message.source.callId : event.data.subCallId),
    outcome: 'answered', questions, answers, text, ...(note === undefined ? {} : { note }),
    ...content === undefined ? {} : { content } }
}

/**
 * In-time ask-user answers paired by native callId or PTC subCallId. Pending, failed, and
 * malformed results retain their generic Tool presentation; late answers are
 * owned by questionReplyDefinition. Work is bounded by this call's answer batch.
 */
export const answeredQuestionDefinition: ConversationNodeDefinition<AnsweredQuestionState> = {
  kind: 'answered-user-question',
  target: 'chat',
  match: (event) => {
    if (event.type === 'tool/call' && event.data.name === 'ask_user_question') {
      return { id: String(event.data.callId), role: 'start' }
    }
    if (event.type === 'tool/ptc-dispatch-start' && event.data.name === 'ask_user_question') {
      return { id: String(event.data.subCallId), role: 'start' }
    }
    if (event.type === 'tool/ptc-dispatch' && event.data.name === 'ask_user_question') {
      return { id: String(event.data.subCallId), role: 'update' }
    }
    // Native results omit the tool name; retain update-only matches for history prepends.
    if (event.type === 'tool/result' && isAppendSurfaceEvent(event)) {
      return { id: String(event.data.message.source.callId), role: 'update' }
    }
    return null
  },
  start: (_context, match) => {
    const event = match.event
    if (event.type !== 'tool/call' && event.type !== 'tool/ptc-dispatch-start') {
      throw new Error('answered-user-question requires tool/call or tool/ptc-dispatch-start')
    }
    return { questions: callQuestions(event.type === 'tool/call' ? jsonRecord(event.data.arguments) : event.data.arguments), reply: undefined }
  },
  update: (context, match) => {
    if ((match.event.type !== 'tool/result' && match.event.type !== 'tool/ptc-dispatch') || context.state.questions === null) return context.state
    return { ...context.state, reply: resultReply(context.state.questions, match.event) }
  },
  buildViewNode: (context) => {
    const reply = context.state?.reply
    if (reply === undefined) {
      const current = context.current.get('chat')
      return current == null ? null : { ...current, visibility: 'hidden' }
    }
    const { seq, ...data } = reply
    return {
      key: context.key, id: context.id, kind: 'question-reply', target: 'chat',
      anchorSeq: seq, location: context.start?.location ?? { kind: 'unresolved' },
      groupTree: 'turn', visibility: 'visible', data,
    }
  },
}

/**
 * Late-reply projection owned by the questions UI. It claims the reply message
 * on the Chat target, so the generic message Definition never presents it.
 */
export const questionReplyDefinition: ConversationNodeDefinition<QuestionReplyState> = {
  kind: 'user-question-reply',
  target: 'chat',
  match: (event) => {
    if (event.type !== 'user/message' || !isAppendSurfaceEvent(event)) return null
    return replySource(event) === null ? null : { id: String(event.data.id), role: 'start', exclusive: true }
  },
  start: (_context, match) => {
    if (match.event.type !== 'user/message') throw new Error('user-question-reply start requires user/message')
    const event = match.event
    // ask-answer-attachments-1216: the first text block is the envelope, the
    // remaining blocks are the attachments riding this same message.
    const { text, content } = replyContentOf(event.data.content)
    const source = replySource(event)
    if (source === null) throw new Error('user-question-reply start requires a reply source')
    return {
      seq: event.seq,
      time: event.time,
      callId: source.callId,
      outcome: source.outcome,
      text,
      ...replyPairsOf(text),
      ...content === undefined ? {} : { content },
    }
  },
  update: context => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined) return null
    const { seq, ...data } = context.state
    const location: ConversationLocation = context.start?.location ?? { kind: 'unresolved' }
    return {
      key: context.key,
      kind: 'question-reply',
      id: context.id,
      target: 'chat',
      anchorSeq: seq,
      location,
      groupTree: location.kind === 'step' && location.step.step === 1 ? 'exchange' : 'input',
      visibility: 'visible',
      data,
    }
  },
}

/** One next-step ask reply while it waits for the step boundary that commits it. */
interface QueuedReply {
  readonly messageId: string
  /** Insert-splice seq: this queued bubble's conversation anchor. */
  readonly seq: number
  readonly time: number
  readonly callId: string
  readonly text: string
  /** Non-text blocks of the queued reply message (ask-answer-attachments-1216). */
  readonly content?: readonly ContentBlock[]
}

/**
 * Fold over the durable next-step inbox (ask-answer-immediate-1212). `pending`
 * mirrors inbox positions — a null slot is pending input that is not an ask
 * reply — so splice coordinates replay exactly as the AgentLoop clamped them;
 * `claimed` parks replies a step boundary took whose materializing
 * `user/message` has not committed yet.
 */
interface QueuedQuestionReplyState {
  readonly pending: readonly (QueuedReply | null)[]
  readonly claimed: readonly QueuedReply[]
}

type InboxSpliceEvent = SessionEvent<'agent/inbox/spliced'>

const EMPTY_QUEUED: QueuedQuestionReplyState = { pending: [], claimed: [] }

function queuedReplyOf(message: InboxSpliceEvent['data']['inserted'][number], event: InboxSpliceEvent): QueuedReply | null {
  const source = replySourceOf(message.source)
  if (source === null) return null
  const { text, content } = replyContentOf(message.content)
  return {
    messageId: String(message.id),
    seq: event.seq,
    time: event.time,
    callId: source.callId,
    text,
    ...content === undefined ? {} : { content },
  }
}

/**
 * Apply one durable inbox splice. A claim (removal without an outcome) parks
 * the removed replies so they keep rendering until the boundary commits them;
 * a cancel or edit discards its removals, so a withdrawn reply never replays
 * from history. An inserted identity that was parked returns to pending
 * (idempotent restoration).
 * @param state - fold state before the splice.
 * @param event - the durable splice event, carrying already-clamped coordinates.
 * @returns the fold state after the splice.
 */
function foldQueuedSplice(state: QueuedQuestionReplyState, event: InboxSpliceEvent): QueuedQuestionReplyState {
  const splice = event.data
  const removedCount = splice.removedCount ?? 0
  const removed = state.pending.slice(splice.start, splice.start + removedCount)
  const pending = state.pending.toSpliced(splice.start, removedCount,
    ...splice.inserted.map(message => queuedReplyOf(message, event)))
  const parked = splice.outcome === 'canceled'
    ? state.claimed
    : [...state.claimed, ...removed.filter((entry): entry is QueuedReply => entry !== null)]
  const insertedIds = new Set(splice.inserted.map(message => String(message.id)))
  return { pending, claimed: parked.filter(entry => !insertedIds.has(entry.messageId)) }
}

/**
 * The newest reply still awaiting its commit. A claim empties the pending
 * list, so any pending reply postdates every parked one; among one splice's
 * inserts the later position is the newer reply.
 * @param state - fold state to read.
 * @returns the newest uncommitted reply, or undefined when none is queued.
 */
function newestQueuedReply(state: QueuedQuestionReplyState): QueuedReply | undefined {
  for (let index = state.pending.length - 1; index >= 0; index--) {
    const entry = state.pending[index]
    if (entry !== null) return entry
  }
  return state.claimed.at(-1)
}

/**
 * Queued-reply projection (ask-answer-immediate-1212): the durable inbox
 * splice that admits a late reply lands within milliseconds of the submit, but
 * the reply's `user/message` — and with it the settled bubble — waits for the
 * next step boundary, so the conversation showed nothing while the reply sat
 * queued (1s–120s in live measurements; the 120s case hit compaction itself).
 * This Definition folds the next-step splices into one Context (id = the inbox
 * target, because `match` is stateless and cannot route a cancel back to a
 * message id) and presents the newest uncommitted reply with the settled
 * renderer's payload. Every match returns the start role: a tail window can
 * open on `step/start` before any splice, and a start arriving after an update
 * would be rejected by the engine. The boundary's `step/start` parks nothing —
 * the commit that follows in the same batch hands the bubble to
 * `questionReplyDefinition`, so the two never render together.
 */
export const queuedQuestionReplyDefinition: ConversationNodeDefinition<QueuedQuestionReplyState> = {
  kind: 'queued-question-reply',
  target: 'chat',
  match: (event) => {
    if (event.type === 'agent/inbox/spliced') {
      return event.data.target === 'next-step' ? { id: 'next-step', role: 'start' } : null
    }
    if (event.type === 'step/start') return { id: 'next-step', role: 'start' }
    return null
  },
  start: (_context, match) => match.event.type === 'agent/inbox/spliced'
    ? foldQueuedSplice(EMPTY_QUEUED, match.event)
    : { pending: [], claimed: [] },
  update: (context, match) => {
    if (match.event.type === 'agent/inbox/spliced') return foldQueuedSplice(context.state, match.event)
    return context.state.claimed.length === 0 ? context.state : { ...context.state, claimed: [] }
  },
  buildViewNode: (context) => {
    const current = context.current.get('chat') ?? null
    const newest = context.state === undefined ? undefined : newestQueuedReply(context.state)
    if (newest === undefined) {
      return current === null ? null : { ...current, visibility: 'hidden' }
    }
    const anchor = context.matches.find(match => match.event.seq === newest.seq)
    const location: ConversationLocation = anchor?.location ?? context.start?.location ?? { kind: 'unresolved' }
    const { seq, time, callId, text, content } = newest
    return {
      key: context.key,
      kind: 'question-reply',
      id: context.id,
      target: 'chat',
      anchorSeq: seq,
      location,
      groupTree: location.kind === 'step' && location.step.step === 1 ? 'exchange' : 'input',
      visibility: 'visible',
      data: {
        callId, outcome: 'answered', text, time, ...replyPairsOf(text),
        ...content === undefined ? {} : { content },
      },
    }
  },
}

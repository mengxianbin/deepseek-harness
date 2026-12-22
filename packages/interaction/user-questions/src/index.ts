/**
 * Service Definition for the user-questions capability seam (`ctx.userQuestions`): a UI-backed service for
 * pausing an agent tool call until the human answers a question. The model-
 * facing tool lives in `@deepseek-ai/dsh-tool-ask-user`; UI packages compose
 * answerers on the Agent-scoped Cordis waterfall.
 *
 * @module @deepseek-ai/dsh-user-questions
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { mkdir, writeFile } from 'node:fs/promises'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import type { AdmittedPromptContentPart, AttachmentAdmissionPart } from '@deepseek-ai/dsh-attachment/types'
// Type-only: pulls the `ctx.fileUploads` Context merge `admitAnswerContent` reads.
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload'
import { createUserMessage, HarnessError, type MessageId, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { Session } from '@deepseek-ai/dsh-session'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import z from '@deepseek-ai/schemastery'
import { userQuestionProjectionDefinition, type UserQuestionProjectionState } from './projection.ts'
import { TimedQuestionWait } from './timed-wait.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    userQuestions: UserQuestionService
  }
}

import type {
  AskUserQuestionAnswer, AskUserQuestionAnswerAttachmentSource, AskUserQuestionAnswerContentPart,
  AskUserQuestionItem, AskUserQuestionRequestEvent,
  PendingUserQuestion,
} from './types.ts'

export type {
  AskUserQuestionAnswer, AskUserQuestionAnswerAttachment, AskUserQuestionAnswerAttachmentSource,
  AskUserQuestionAnswerContentPart, AskUserQuestionAnswerItem, AskUserQuestionAttachment,
  AskUserQuestionIntent, AskUserQuestionItem, AskUserQuestionOption, PendingUserQuestion, SettledUserQuestion,
  UserQuestionProjectionView, UserQuestionState,
} from './types.ts'
export { isTimedAskUserQuestionSchema, TIMED_WAIT_PARAMETER } from './projection.ts'

/** Request for a human answer. */
export interface AskUserQuestionRequest extends AskUserQuestionRequestEvent {}

/** Timed ask result returned when the foreground answer window closes. */
export type TimedUserQuestionResult = AskUserQuestionAnswer | { pending: true; callId: ToolCallId }

/** Stable error taxonomy for user-questions failures. */
export class UserQuestionError extends HarnessError {
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'UserQuestionError'
  }
}

function abortedQuestion(cause?: unknown): UserQuestionError {
  return new UserQuestionError(
    'ask_user_question was aborted before the user answered',
    'ASK_ABORTED',
    cause === undefined ? undefined : { cause },
  )
}

/** Pause between re-offers of a durable ask whose answerer disappeared. */
const ANSWERER_REOFFER_MS = 1_500

function reofferDelay(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ANSWERER_REOFFER_MS)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function restoreUserQuestionError(reason: unknown): unknown {
  if (reason instanceof UserQuestionError) return reason
  if (isRecord(reason)
    && reason.name === 'UserQuestionError'
    && typeof reason.message === 'string'
    && typeof reason.code === 'string') {
    return new UserQuestionError(reason.message, reason.code, { cause: reason })
  }
  return reason
}

type QueuedReply = { messageId: MessageId; claimedTurn?: number }

/** Deployment knobs for folding over-long question text out of the card. */
export interface Config {
  /** Per-field character budget for text rendered inline on the card; a longer field folds into an attachment. */
  readonly maxInlineChars: number
  /** Characters of a folded field kept inline as its summary. */
  readonly summaryChars: number
  /** Directory folded report files land in; defaults to `<dsh home>/ask-reports`. */
  readonly reportDir?: string
}

/** Inline marker appended to a summary so a folded field never reads as complete. */
const foldedNote = (chars: number): string => `\n\n…（已折叠：完整内容 ${String(chars)} 字见下方附件）`

/**
 * Default root for folded report files: the resolved DSH home (F' 四层
 * 配置插层——显式参 > `$DSH_HOME` > data-root 配置文件 > `~/.dsh`，见
 * dsh-home-configfile-1113) then `ask-reports`. Delegates to
 * `@deepseek-ai/dsh-home-paths` `resolveDshHome` so this seam can never
 * diverge from the single source of truth by reading the environment alone.
 * @returns the absolute default report directory.
 */
const defaultReportDir = (): string => join(resolveDshHome(), 'ask-reports')

/** File extension each answer-source media type materializes with (ask-attach-producer-1212). */
const sourceExtension: Record<AskUserQuestionAnswerAttachmentSource['mediaType'], string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** Cut a field to its inline summary, preferring a line boundary near the limit. */
function foldSummary(text: string, limit: number): string {
  if (text.length <= limit) return text
  const cut = text.slice(0, limit)
  const lastBreak = cut.lastIndexOf('\n')
  return (lastBreak > limit / 2 ? cut.slice(0, lastBreak) : cut).trimEnd()
}

/** Keep a path segment filename-safe on every platform. */
function safeSegment(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
  return safe.length > 0 ? safe : 'unnamed'
}

/** `ctx.userQuestions`: validation plus the scoped answerer waterfall. */
export class UserQuestionService extends TypertRemoteService {
  static Config: z<Config> = z.object({
    maxInlineChars: z.number().step(1).min(200).default(1_500),
    summaryChars: z.number().step(1).min(80).default(600),
    // Schemastery validates a present value and passes on absence — no
    // `.optional()` exists here; an absent reportDir means the default root.
    reportDir: z.string(),
  })
  /**
   * `answer()` admits the wire-only content an attachment answer carries
   * (ask-answer-attachments-1216), so the attachment service must exist
   * before this seam loads — every composition that loads user-questions
   * loads `attachment-local` beside it.
   */
  static inject = ['attachments']
  private userQuestionProjectionHandle: ProjectionHandle<UserQuestionProjectionState> | undefined
  private readonly waits = new Map<Agent, Map<ToolCallId, TimedQuestionWait>>()
  private readonly queuedReplies = new WeakMap<Session, Map<ToolCallId, QueuedReply>>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'userQuestions')
    ctx.effect(() => () => {
      for (const calls of this.waits.values()) {
        for (const wait of calls.values()) wait.close(abortedQuestion())
      }
      this.waits.clear()
    }, 'userQuestions: foreground waits')
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      const source = message.source
      if (source.kind !== 'user-question-reply') return
      const calls = this.queuedReplies.get(agent.session) ?? new Map<ToolCallId, QueuedReply>()
      const reply = calls.get(source.callId)
      if (reply === undefined) {
        calls.set(source.callId, { messageId: message.id, claimedTurn: turn })
        this.queuedReplies.set(agent.session, calls)
      } else if (reply.messageId === message.id) {
        reply.claimedTurn = turn
      }
    }, { global: true })
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      const source = message.source
      if (source.kind === 'user-question-reply') this.releaseReply(agent.session, source.callId, message.id)
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'user/message') {
        const source = event.data.source
        if (source.kind === 'user-question-reply') this.releaseReply(session, source.callId, event.data.id)
      } else if (event.type === 'turn/end') {
        const calls = this.queuedReplies.get(session)
        if (calls === undefined) return
        for (const [callId, reply] of calls) {
          if (reply.claimedTurn === event.data.turn) calls.delete(callId)
        }
      }
    }, { global: true })
  }

  private releaseReply(session: Session, callId: ToolCallId, messageId: MessageId): void {
    const calls = this.queuedReplies.get(session)
    if (calls?.get(callId)?.messageId !== messageId) return
    calls.delete(callId)
  }

  protected async [Service.init](): Promise<void> {
    const binding = this.ctx.inject(['sessionProjections'], async (ctx) => {
      this.userQuestionProjectionHandle = await ctx.sessionProjections.register(userQuestionProjectionDefinition)
      return () => { this.userQuestionProjectionHandle = undefined }
    })
    if (this.ctx.get('sessionProjections') !== undefined) await binding
  }

  private assertLiveRoot(agent: Agent): void {
    const agents = this.ctx.get('agents')
    if (agents === undefined || agents.get(agent.id) !== agent) {
      throw new UserQuestionError(
        'human interaction requires the exact live calling agent when an agent is supplied',
        'CALLER_NOT_LIVE')
    }
    if (agent.session.header.origin === 'subagent') {
      throw new UserQuestionError(
        'human interaction is unavailable while the calling agent is owned by another live agent; '
        + "include the unresolved question or decision in the child agent's final result",
        'DELEGATED_CALLER')
    }
  }

  private continued(agent: Agent): readonly PendingUserQuestion[] {
    return this.userQuestionProjectionHandle?.stateOf(agent.session).questions.active.filter(question => question.state === 'continued') ?? []
  }

  /**
   * Answer a continued question. The reply is steered into the agent as a
   * user message whose source names the call; that message is also the
   * record that closes the question in the projection.
   *
   * The only call this method can answer is one the projection lists as
   * `continued` on this Session, and it steers a user message into the running
   * turn, so it speaks for the person the Session runs for. A LiveShare reader
   * reaches it through the Session read role, which is safe only while an
   * approval question cannot become `continued`: the projection tracks only
   * calls made under the timed `ask_user_question` schema, and a call becomes
   * `continued` only by returning the pending result a timed wait produces (or,
   * for PTC, a pending dispatch) or by resume repair recording
   * `TOOL_OUTCOME_UNKNOWN` for a call the process never finished. Plan review
   * (`plan-review`) and the CUA approvals (`approval`) reach `ctx.userQuestions.ask`
   * without a `wait` and without a `timeout`, so their result is a settled
   * answer, an abort, or a failure, never a pending result, and they stay out
   * of the projection. A future approval surface must keep asking without
   * `wait`/`timeout`, or it must gain its own owner-only gate; giving it a timed
   * form makes an approval answerable by a share viewer.
   * @param agent - Live root agent for the owning Session.
   * @param callId - Continued question identity.
   * @param answer - Complete structured answer batch, one item per question of
   *   the call; its wire-only `content` (when present) is resolved and
   *   admitted into the reply message this call builds
   *   (ask-answer-attachments-1216), so the answer text and its attachments
   *   leave as ONE message.
   * @param sources - Wire-only attachment sources to materialize into stored
   *   paths (ask-attach-producer-1212): a single-question batch only, recorded
   *   on `answers[0]`. Stored attachments come only from these sources —
   *   client-supplied `attachments` on the batch are replaced when sources
   *   arrive and dropped when they do not.
   * @returns Resolves to whether the question is still continued (`false` when
   *   this Session lists no such continued call, or its composition carries no
   *   Session projections); an accepted reply stays queued until the agent
   *   admits its user message.
   * @throws {UserQuestionError} `BAD_ANSWER` when the batch does not name each
   *   question of the call exactly once, when `sources` meet a batch that is
   *   not exactly one question, or when `content` cites a file receipt this
   *   Session did not upload; `REPLY_QUEUED` when a reply is already waiting
   *   for admission. Rejects with the attachment service's `AttachmentError`
   *   when `answer.content` is refused, before any reply is queued.
   */
  @Remote
  async answer(
    agent: Agent,
    callId: ToolCallId,
    answer: AskUserQuestionAnswer,
    sources?: readonly AskUserQuestionAnswerAttachmentSource[],
  ): Promise<boolean> {
    this.assertLiveRoot(agent)
    // The projection is the authorization: its `continued` entries are exactly the
    // timed asks still answerable, and an approval ask never enters it. Reading the
    // fold directly also keeps this method off any answerer a viewer could install.
    const question = this.continued(agent).find(item => item.callId === callId)
    if (question === undefined) return false
    const queued = this.queuedReplies.get(agent.session)
    const matches = (message: UserMessage): boolean =>
      message.source.kind === 'user-question-reply' && message.source.callId === callId
    if (queued?.has(callId) || agent.inbox.nextTurn.some(matches) || agent.inbox.nextStep.some(matches)) {
      throw new UserQuestionError('a reply is already queued for this question', 'REPLY_QUEUED')
    }
    // The gateway validated the batch's shape from the type; the model-facing
    // contract also promises one item per question, which only this owner of
    // the asked questions can check before the batch reaches the model.
    const answered = new Set(answer.answers.map(item => item.id))
    if (answered.size !== answer.answers.length
      || question.questions.length !== answer.answers.length
      || !question.questions.every(item => answered.has(item.id))) {
      throw new UserQuestionError(
        `the answer batch for ${callId} must name each of its ${String(question.questions.length)} questions exactly once`,
        'BAD_ANSWER')
    }
    // Admit the answer's wire-only content (ask-answer-attachments-1216): the
    // Host is the only side that can turn encoded bytes into durable
    // references, and this reply is the message that must carry them, so the
    // send stays ONE message. Runs before any source is written — refused
    // content starts no writes.
    const attachmentBlocks = await this.admitAnswerContent(agent, answer.content)
    // Materialize plain-send attachment sources (ask-attach-producer-1212): the
    // Host is the only side that can mint absolute paths, so stored attachments
    // come only from here — a client-supplied `attachments` field on the batch
    // is replaced when sources arrive and dropped when they do not, which keeps
    // "a client path posing as a host path" structurally impossible. A source
    // batch must be exactly one question: a multi-question batch would have to
    // guess which item the attachment answers.
    let answers = answer.answers
    if (sources !== undefined && sources.length > 0) {
      const [item] = answers
      if (answers.length !== 1 || item === undefined) {
        throw new UserQuestionError('attachment sources require a single-question answer batch', 'BAD_ANSWER')
      }
      const directory = join(this.config.reportDir ?? defaultReportDir(), safeSegment(agent.session.id))
      mkdirSync(directory, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const attachments = sources.map((source, index) => {
        const path = join(directory, `${stamp}-${safeSegment(callId)}-${String(index)}.${sourceExtension[source.mediaType]}`)
        writeFileSync(path, Buffer.from(source.data, 'base64'))
        return { path, ...(source.name === undefined ? {} : { name: source.name }), mimeType: source.mediaType }
      })
      answers = [{ ...item, attachments }]
    } else if (answers.some(item => item.attachments !== undefined)) {
      answers = answers.map((item) => {
        if (item.attachments === undefined) return item
        const { attachments: _dropped, ...rest } = item
        return rest
      })
    }
    const message = createUserMessage({
      source: { kind: 'user-question-reply', callId, outcome: 'answered' },
      // ask-answer-attachments-1216: the admitted attachment blocks ride the
      // same message as the envelope, in ordinary message order — attachment
      // row first, then the text — so this reply presents exactly like an
      // ordinary message carrying attachments.
      content: [...attachmentBlocks, {
        type: 'text',
        text: JSON.stringify({
          kind: 'answer_to_pending_question', tool: 'ask_user_question', callId,
          questions: question.questions, answers,
          // FORK dsh-local (ask-focus-restore-1125, 2026-11-25 裁定 D): the
          // card-level remark rides the same envelope as the batch.
          ...(answer.note !== undefined ? { note: answer.note } : {}),
        }),
      }],
    })
    const calls = queued ?? new Map<ToolCallId, QueuedReply>()
    calls.set(callId, { messageId: message.id })
    this.queuedReplies.set(agent.session, calls)
    try {
      agent.steer(message)
    } catch (error: unknown) {
      this.releaseReply(agent.session, callId, message.id)
      throw error
    }
    return true
  }

  /**
   * Resolve the wire-only content one answer carries on its message face
   * (ask-answer-attachments-1216) into parts `ctx.attachments` can admit, so
   * the reply this call builds carries the attachments beside the answer text
   * and the send stays ONE message.
   *
   * File parts arrive as the opaque receipts the composer's upload already
   * staged — the only file vocabulary the wire carries — and are resolved
   * against THIS Agent's own staged uploads first, exactly as `session/prompt`
   * resolves them, so the attachment service's rule that "a wire caller can
   * never cite an attachment it did not upload" holds on this face too. An
   * image part is then checked against the current model's input modalities
   * the same way `session/prompt` checks an ordinary message, so a model that
   * cannot read images refuses the answer before anything is settled instead
   * of failing the turn that follows it.
   *
   * A resolved receipt is left staged rather than bound and retired: this path
   * has no prompt request id and no retry window (`REPLY_QUEUED` already
   * guards a second reply), the staged entry is session-scoped and tiny, and
   * leaving it staged lets a re-send of the same draft resolve again instead
   * of failing as unstaged.
   * @param agent - Live root agent whose staged uploads and model answer for this content.
   * @param content - Wire-only content the answer carries, if any.
   * @returns The resolved admission parts in message order; empty when the answer carries none.
   * @throws {UserQuestionError} `BAD_ANSWER` when a file receipt is unknown to
   *   this Session, or the current model refuses image input.
   */
  async resolveAnswerContent(
    agent: Agent,
    content: readonly AskUserQuestionAnswerContentPart[] | undefined,
  ): Promise<readonly AttachmentAdmissionPart[]> {
    if (content === undefined || content.length === 0) return []
    const staged = content.some(part => part.type === 'file') ? this.ctx.get('fileUploads') : undefined
    const admission: readonly AttachmentAdmissionPart[] = content.map((part): AttachmentAdmissionPart => {
      if (part.type !== 'file') return part
      if (staged === undefined) {
        throw new UserQuestionError(
          'this composition stages no upload receipts, so an answer cannot carry file attachments',
          'BAD_ANSWER')
      }
      const stored = staged.resolve(agent, part.receiptId as FileUploadReceiptId)
      if (stored === undefined) {
        throw new UserQuestionError('the answer cites a file receipt this Session did not upload', 'BAD_ANSWER')
      }
      return stored
    })
    if (!admission.some(part => part.type === 'image')) return admission
    const llm = this.ctx.get('llm')
    if (llm === undefined) return admission
    const current = agent.model.current()
    if (current === undefined) return admission
    const info = await llm.resolveModelInfo(current.provider, current.model)
    if (info.inputModalities !== undefined && !info.inputModalities.includes('image')) {
      throw new UserQuestionError(
        `the current model "${current.model}" does not accept image input, so the answer cannot carry images`,
        'BAD_ANSWER')
    }
    return admission
  }

  /**
   * Resolve and admit the wire-only content one answer carries, returning the
   * non-text blocks its message face must carry (ask-answer-attachments-1216).
   * Text parts are dropped: the envelope the reply builds is that message's
   * only text block, and the answer text already travels inside it (as
   * `custom`/`note`).
   * @param agent - Live root agent whose staged uploads and model answer for this content.
   * @param content - Wire-only content the answer carries, if any.
   * @returns The admitted non-text blocks in message order; empty when the answer carries none.
   */
  private async admitAnswerContent(
    agent: Agent,
    content: readonly AskUserQuestionAnswerContentPart[] | undefined,
  ): Promise<readonly AdmittedPromptContentPart[]> {
    const admission = await this.resolveAnswerContent(agent, content)
    if (admission.length === 0) return []
    const admitted = await this.ctx.attachments.admitPromptContent(admission)
    return admitted.filter((part): part is Exclude<AdmittedPromptContentPart, { type: 'text' }> => part.type !== 'text')
  }

  /**
   * Let one answer UI hold a live timed wait. Closing the stream releases its claim.
   * @param agent - Live root agent owning the question.
   * @param callId - Foreground tool call to attach to.
   * @param signal - Remote stream cancellation, including Client disconnect.
   * @returns One Host-computed remaining duration, or no frames once the wait ended.
   */
  @Remote({ mode: 'stream' })
  async *attachWait(agent: Agent, callId: ToolCallId, signal: AbortSignal): AsyncIterable<{ remainingMs: number }> {
    this.assertLiveRoot(agent)
    const wait = this.waits.get(agent)?.get(callId)
    if (wait !== undefined) yield* wait.attach(signal)
  }

  /**
   * Foreground wait whose first settlement the Client decides: the Client
   * rejects with `ASK_TIMED_OUT` when its countdown ends, and this method maps
   * that code to the pending result.
   * @param request - Questions, live owner agent, and abort signal.
   * @param callId - Tool call identity the Client card is keyed by.
   * @param timeoutMs - Positive foreground wait in milliseconds.
   * @returns The answer when it arrives inside the window, otherwise a pending
   *   result, also when no connected Client claimed the request by the deadline.
   * @throws {UserQuestionError} `BAD_TIMEOUT` for a non-integer, non-positive,
   *   or oversized wait.
   */
  async askTimed(
    request: AskUserQuestionRequest & { agent: Agent },
    callId: ToolCallId,
    timeoutMs: number,
  ): Promise<TimedUserQuestionResult> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new UserQuestionError('timeout must fit a positive platform timer', 'BAD_TIMEOUT')
    }
    this.assertLiveRoot(request.agent)
    const calls = this.waits.get(request.agent) ?? new Map<ToolCallId, TimedQuestionWait>()
    if (calls.has(callId)) throw new UserQuestionError('the question call already has a foreground wait', 'DUPLICATE_WAIT')
    const wait = new TimedQuestionWait(Date.now() + timeoutMs, request.signal,
      new UserQuestionError('ask_user_question timed out before the user answered', 'ASK_TIMED_OUT'))
    calls.set(callId, wait)
    this.waits.set(request.agent, calls)
    try {
      try {
        return await this.ask({ ...request, signal: wait.signal, wait: { callId, timed: true } })
      } catch (error) {
        if (wait.signal.aborted) throw wait.signal.reason
        if (error instanceof UserQuestionError && error.code === 'NO_PROVIDER') {
          await wait.done
          throw wait.signal.reason
        }
        throw error
      }
    } catch (error) {
      if (error instanceof UserQuestionError && error.code === 'ASK_TIMED_OUT') return { pending: true, callId }
      if (wait.signal.aborted) throw abortedQuestion(error)
      throw error
    } finally {
      wait.close(abortedQuestion())
      calls.delete(callId)
      if (calls.size === 0) this.waits.delete(request.agent)
    }
  }

  /**
   * Fold every question whose text fields exceed the inline budget into an
   * attachment: the over-long fields are written whole into one report file
   * under the report directory, and the question keeps a summary plus the
   * file path. A question carrying a presentation intent keeps its text
   * verbatim — plan-review renders its own scrollable panel — and a fold
   * whose file cannot be written keeps the original question, so the fold is
   * a presentation default that never loses or rejects content.
   * @param questions - validated question batch about to reach an answerer.
   * @param sessionId - owning Session id when one is known, for the file's directory.
   * @returns the batch as the card should present it.
   */
  private async foldLongQuestions(
    questions: readonly AskUserQuestionItem[],
    sessionId: string | undefined,
  ): Promise<readonly AskUserQuestionItem[]> {
    const { maxInlineChars, summaryChars } = this.config
    const folded: AskUserQuestionItem[] = []
    let directory: string | undefined
    let stamp: string | undefined
    for (const question of questions) {
      if (question.intent !== undefined || question.attachment !== undefined) {
        folded.push(question)
        continue
      }
      const options = question.options ?? []
      const over: { field: string; text: string }[] = []
      const scan = (field: string, text: string): void => {
        if (text.length > maxInlineChars) over.push({ field, text })
      }
      scan('question', question.question)
      if (question.detail !== undefined) scan('detail', question.detail)
      if (question.header !== undefined) scan('header', question.header)
      for (const [index, option] of options.entries()) {
        scan(`option[${String(index)}].label`, option.label)
        if (option.description !== undefined) scan(`option[${String(index)}].description`, option.description)
      }
      if (over.length === 0) {
        folded.push(question)
        continue
      }
      try {
        directory ??= join(this.config.reportDir ?? defaultReportDir(), safeSegment(sessionId ?? 'no-session'))
        stamp ??= new Date().toISOString().replace(/[:.]/g, '-')
        await mkdir(directory, { recursive: true })
        const path = join(directory, `${stamp}-${safeSegment(question.id)}.md`)
        const body = over.map(field => `## ${field.field}\n\n${field.text}`).join('\n\n')
        await writeFile(path, `# ask_user_question folded content\n\n${body}\n`, 'utf8')
        const chars = over.reduce((total, field) => total + field.text.length, 0)
        const overFields = new Set(over.map(field => field.field))
        const summaryOf = (text: string): string => `${foldSummary(text, summaryChars)}${foldedNote(text.length)}`
        const nextOptions = options.map((option, index) => ({
          label: overFields.has(`option[${String(index)}].label`) ? summaryOf(option.label) : option.label,
          ...option.description !== undefined && overFields.has(`option[${String(index)}].description`)
            ? { description: summaryOf(option.description) }
            : {},
        }))
        folded.push({
          ...question,
          question: overFields.has('question') ? summaryOf(question.question) : question.question,
          ...question.detail !== undefined && overFields.has('detail') ? { detail: summaryOf(question.detail) } : {},
          ...question.header !== undefined && overFields.has('header') ? { header: summaryOf(question.header) } : {},
          ...nextOptions.length > 0 ? { options: nextOptions } : {},
          attachment: { path, chars },
        })
      } catch (error) {
        // A fold is a presentation default: when the report cannot be
        // written, the question stays exactly as the asker spelled it.
        console.error('[user-questions] folded report write failed:', error)
        folded.push(question)
      }
    }
    return folded
  }

  /**
   * Ask the scoped answerer waterfall and wait for the user's answer.
   *
   * When a caller supplies an agent, human interaction is valid only for the
   * exact live instance of an ordinary Session. Explicit subagent origin
   * rejects delegated callers; historical ordinary forks may retain parent
   * metadata and still ask normally.
   *
   * A request that carries its call id outlives an answerer that disappears
   * mid-wait: when no answerer accepts, the waterfall is re-offered until one
   * takes it again or the signal aborts, so a page reload or client rebuild
   * no longer settles the call as `NO_PROVIDER`.
   *
   * @param request Questions, owner agent, and abort signal.
   * @returns The answer chosen or typed by the human.
   * @throws {UserQuestionError} code `ASK_ABORTED` when the supplied signal
   *   is already or becomes aborted, `CALLER_NOT_LIVE` when a supplied agent
   *   is not the registry's exact live instance, `DELEGATED_CALLER` when
   *   that live agent has subagent origin, or `PROVIDER_ERROR`, keeping the
   *   original message, when an answerer fails with a value that is not a
   *   `HarnessError`; a coded `HarnessError` from an answerer keeps its `name`
   *   and `code`.
   */
  async ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
    if (request.signal?.aborted) {
      throw abortedQuestion()
    }
    if (request.questions.length === 0) {
      throw new UserQuestionError('ask_user_question requires at least one question', 'EMPTY_QUESTIONS')
    }
    const agent = request.agent
    if (agent !== undefined) this.assertLiveRoot(agent)
    for (const question of request.questions) {
      const intent = question.intent
      if (intent === undefined) continue
      const labels = intent.kind === 'approval'
        ? [intent.approve, intent.reject, ...intent.always === undefined ? [] : [intent.always]]
        : [intent.approve]
      const options = question.options ?? []
      const unoffered = labels.find(label => !options.some(option => option.label === label))
      if (unoffered !== undefined) {
        if (intent.kind === 'plan-review') {
          throw new UserQuestionError(
            `question ${question.id} declares intent ${intent.kind} whose approve label `
            + `${JSON.stringify(intent.approve)} names none of its options`,
            'BAD_INTENT')
        }
        throw new UserQuestionError(`question ${question.id} declares intent ${intent.kind} whose action label `
          + `${JSON.stringify(unoffered)} names none of its options`, 'BAD_INTENT')
      }
      if (question.detail === undefined) {
        const detail = intent.kind === 'approval' ? 'scope detail it requires' : 'detail it reviews'
        throw new UserQuestionError(`question ${question.id} declares intent ${intent.kind} without the ${detail}`, 'BAD_INTENT')
      }
      if (intent.kind === 'approval') {
        if (request.questions.length !== 1) {
          throw new UserQuestionError(`approval presentation requires one question; received ${request.questions.length}`, 'BAD_INTENT')
        }
        if (question.multiSelect === true) {
          throw new UserQuestionError(`approval question ${question.id} does not support multiSelect`, 'BAD_INTENT')
        }
        if (request.wait !== undefined) {
          throw new UserQuestionError(`approval question ${question.id} requires a blocking request without wait`, 'BAD_INTENT')
        }
        if (new Set(labels).size !== labels.length) {
          throw new UserQuestionError(`approval question ${question.id} requires distinct action labels; received ${JSON.stringify(labels)}`, 'BAD_INTENT')
        }
        if (options.length !== labels.length) {
          throw new UserQuestionError(`approval question ${question.id} requires ${labels.length} options matching its actions; received ${options.length}`, 'BAD_INTENT')
        }
      }
    }
    // Presentation fold, after validation and before dispatch: over-long
    // text fields become a summary plus a file attachment, so the card never
    // becomes the reading surface for a long report.
    const questions = await this.foldLongQuestions(
      request.questions,
      agent === undefined ? undefined : String(agent.session.id),
    )
    const presented: AskUserQuestionRequest = { ...request, questions: [...questions] }
    const noAnswerer = () => Promise.reject(new UserQuestionError(
      'no user-questions answerer accepted the request',
      'NO_PROVIDER',
    ))
    const dispatch = () => (agent === undefined
      ? this.ctx.waterfall('user-questions/request', presented, noAnswerer)
      : this.ctx.waterfall(
        scopeTarget(agent, agent),
        'user-questions/request',
        { ...presented, agent },
        noAnswerer,
      ))
    try {
      // A durable ask — one carrying its call id — must outlive an answerer
      // that disappears while the question is in flight: a page reload, tab
      // close, or client HMR rebuild delegates every live waterfall, and the
      // fallback would otherwise settle the call as NO_PROVIDER before the
      // answerer could return. Re-dispatch until one takes the request again;
      // the abort signal still ends the wait.
      while (true) {
        try {
          return await dispatch()
        } catch (error) {
          if (request.wait?.callId === undefined
            || !(error instanceof UserQuestionError && error.code === 'NO_PROVIDER')) {
            throw error
          }
          if (request.signal?.aborted) throw abortedQuestion(error)
          await reofferDelay(request.signal)
          if (request.signal?.aborted) throw abortedQuestion(error)
        }
      }
    } catch (error) {
      const restored = restoreUserQuestionError(error)
      if (restored instanceof UserQuestionError) throw restored
      if (request.signal?.aborted) {
        throw abortedQuestion(error)
      }
      if (restored instanceof HarnessError) throw restored
      const message = error instanceof Error ? error.message : 'the user-questions answerer failed before the user answered'
      throw new UserQuestionError(message, 'PROVIDER_ERROR', { cause: error })
    }
  }
}

export default UserQuestionService

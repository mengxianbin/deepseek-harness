/** Client-safe question, answer, and event types. @module @deepseek-ai/dsh-user-questions/types */

import type { Scoped } from '@deepseek-ai/dsh-scope'
import type { Agent } from '@deepseek-ai/dsh-agent/types'
import type { PromptContentPart } from '@deepseek-ai/dsh-attachment/types'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type {} from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-projection/types'

/** One selectable answer offered to the user. */
export interface AskUserQuestionOption {
  /** User-facing label. */
  label: string
  /** Optional extra context rendered by capable UIs. */
  description?: string
}

/**
 * A caller-declared presentation intent: the question IS this kind of
 * decision, so a UI that recognises the tag may present it as such instead of as a
 * generic option list. Tagged so further intents can be added; a UI that does
 * not know a tag renders the generic flow, and the answer encoding is identical
 * either way — an intent changes presentation only, never the protocol.
 */
export type AskUserQuestionIntent = {
  /** A plan submitted for review: `detail` is the plan markdown `ask()` requires, and the decision approves or declines it. */
  kind: 'plan-review'
  /**
   * The option label that approves the plan; every other option declines it.
   * Named rather than positional so no UI infers the verdict from option order.
   * An `approve` naming no option of its own question is rejected at `ask()`.
   */
  approve: string
  /** Logged tool invocation whose arguments contain the reviewed plan. */
  callId?: ToolCallId
} | {
  /** A blocking permission decision with fixed actions and no free-text answer. */
  kind: 'approval'
  /** Option label granting the scope described by the caller. */
  approve: string
  /** Option label refusing the requested access. */
  reject: string
  /** Optional persistent grant offered only when the caller supports it. */
  always?: string
  /** Metadata for human recognition; the caller admits icon sources, which the UI may load as URLs. Never an authorization identity. */
  subject?: { name: string; icon?: string }
  /** Localized question and limited-grant label; fixed cards own reject/always wording. Option labels remain answer values. */
  display?: {
    question: { en: string; [locale: string]: string }
    detail?: { en: string; [locale: string]: string }
    approve?: { en: string; [locale: string]: string }
  }
}

/**
 * Full content of question text fields that exceeded the inline budget and
 * were folded out of the card into a file. The card keeps a short summary and
 * renders the file's path as an open-in-preview attachment.
 */
export interface AskUserQuestionAttachment {
  /** Absolute path of the file holding the complete folded text. */
  path: string
  /** Character count of the complete folded text. */
  chars: number
}

/** One question in a user-questions request. */
export interface AskUserQuestionItem {
  /** Stable caller-provided question id, echoed in the answer. */
  id: string
  /** The question to display. */
  question: string
  /** Optional supporting detail rendered with the question but kept out of option labels. */
  detail?: string
  /** Present when over-long text fields were folded out of the card; names the file holding their complete content. */
  attachment?: AskUserQuestionAttachment
  /** Optional short heading/group label. */
  header?: string
  /** Optional choices the UI can render as a menu. */
  options?: AskUserQuestionOption[]
  /** Whether more than one option may be selected. Defaults to single-select. */
  multiSelect?: boolean
  /** Optional presentation intent for capable UIs; absent asks for the generic option list. */
  intent?: AskUserQuestionIntent
}

/**
 * One file an answer carries (贴图作答, ask-panel-retire-1127 刀②): the
 * answer references it by path, the same folded-content convention the
 * question side uses, so the envelope stays plain JSON on the wire.
 */
export interface AskUserQuestionAnswerAttachment {
  /** Absolute path of the attached file the answer carries. */
  path: string
  /** Optional file name kept for display. */
  name?: string
  /** Optional MIME type (e.g. `image/png`); readers may infer it from the path. */
  mimeType?: string
}

/**
 * Wire-only attachment source a plain-send answer carries
 * (ask-attach-producer-1212): the Client holds bytes it cannot path-address, so
 * it hands them over on the `answer()` call and the Host materializes them into
 * {@link AskUserQuestionAnswerAttachment} records before the batch is recorded.
 * The source is its own method parameter — it never enters the stored batch, so
 * the record schema and its strict validation stay untouched. v1 answers attach
 * inline image bytes only; file receipts keep riding the ordinary message face.
 */
export type AskUserQuestionAnswerAttachmentSource = {
  /** Source kind; v1 answers attach images only. */
  type: 'image'
  /** Declared media type of `data` (the four prompt-image types). */
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  /** Canonical base64 encoding of the exact image bytes. */
  data: string
  /** Optional display name kept for display. */
  name?: string
}

/** Answer to one question. */
export interface AskUserQuestionAnswerItem {
  /** The answered question id. */
  id: string
  /** Selected option labels. May accompany custom text for a multi-select question. */
  selected: string[]
  /** Optional free-text "Other" answer. */
  custom?: string
  /**
   * Optional files the answer attaches (image paste/attach). Absent on older
   * records — every reader must keep parsing batches written without it.
   */
  attachments?: AskUserQuestionAnswerAttachment[]
}

/**
 * Wire-only attachment content one answer carries on its message face
 * (ask-answer-attachments-1216): text plus encoded images and the opaque
 * receipt of an already uploaded file — exactly the parts an ordinary prompt
 * message carries, admitted Host-side into the message that carries the
 * answer text so a plain send with attachments stays ONE message.
 *
 * Structurally {@link PromptContentPart} (text and encoded images) plus the
 * file member, because that union stops at encoded images while the composer
 * serializes a file as the receipt its completed upload already holds. The
 * file half is a RECEIPT, never a durable reference: the attachment service
 * documents that a wire caller must never cite an attachment it did not
 * upload, and a receipt is the only file vocabulary the wire carries —
 * `UserQuestionService.answer` resolves it against this Agent's own staged
 * uploads before admission, exactly as the ordinary prompt path does.
 */
export type AskUserQuestionAnswerContentPart = PromptContentPart | {
  /** Opaque receipt of a file this Session already uploaded. */
  readonly type: 'file'
  /** Typed `string` so the composer's `SubmitAttachment` fits structurally; resolved as a branded receipt Host-side. */
  readonly receiptId: string
}

/**
 * The human's answer.
 *
 * **Contract — `BAD_ANSWER` assembly for a plain-text answer
 * (ask-panel-retire-1127 刀②):** `answer()` rejects any batch that does not
 * name each question of the call exactly once (equal length, no duplicate
 * ids, full coverage — `UserQuestionService.answer`). A free-text answer
 * surface therefore assembles one of exactly two shapes:
 *
 * - **single question** — the typed text fills that question's `custom`
 *   (`answers[0] = { id, selected: [], custom }`);
 * - **multiple questions** — the typed text lifts to the batch-level `note`,
 *   and every question gets one empty entry (`{ id, selected: [] }`), so the
 *   batch still names each question exactly once.
 *
 * A skipped batch is the empty-entry shape with no `note`.
 */
export interface AskUserQuestionAnswer {
  /** Structured answers keyed by question id. */
  answers: AskUserQuestionAnswerItem[]
  /**
   * Optional card-level remark (ask-focus-restore-1125, 2026-11-25 裁定 D):
   * free text that belongs to no single question — the "off-topic" opinion a
   * multi-page card had nowhere to put. Typed once, kept across pages,
   * returned alongside `answers`. Absent on older records. Also the carrier
   * of a plain-text answer to a multi-question batch (contract above).
   */
  note?: string
  /**
   * Wire-only attachment content that rides this answer's message face
   * (ask-answer-attachments-1216): text plus encoded images and file
   * receipts, resolved and admitted Host-side into the same message that
   * carries the answer text, so the answer and its attachments present as one
   * ordinary attachment message. Never part of the model-facing JSON envelope
   * and never written into a stored batch; absent on every older record.
   */
  content?: readonly AskUserQuestionAnswerContentPart[]
}

/** `open` while the tool call may still return the answer; `continued` once the answer can only arrive as a new turn. */
export type UserQuestionState = 'open' | 'continued'

/** One unanswered timed `ask_user_question` call reconstructed from the Session log. */
export interface PendingUserQuestion {
  readonly callId: ToolCallId
  readonly questions: readonly AskUserQuestionItem[]
  readonly state: UserQuestionState
}

/**
 * One timed `ask_user_question` call and the answers it settled with: the
 * batch its own result carried when the user answered inside the window,
 * otherwise the batch its late reply carried, because that call's own result
 * recorded the timeout. A transcript row reads what the user finally answered
 * from here, and only a call listed here was a timed one.
 */
export interface SettledUserQuestion {
  /** The settled call. */
  readonly callId: ToolCallId
  /** The recorded batch, one entry per question; empty when the late reply carried none. */
  readonly answers: readonly AskUserQuestionAnswerItem[]
  /** The recorded card-level remark, when the settling answer carried one. */
  readonly note?: string
}

/**
 * Both halves of one Session's timed `ask_user_question` state, as every
 * Client reads them. A call made while the blocking legacy tool was in
 * effect appears in neither half.
 *
 * **Pending-ruling read contract (刀②, ask-panel-retire-1127):** whether a
 * Session still waits on an ask — a ruling brief, a confirmation, any pending
 * decision — is the *structural* predicate `view.active.length > 0`, never a
 * semantic reading of message text. Anything that must be machine-visible as
 * "pending" has to be registered here through an `ask_user_question` call
 * (the revive gate, the A+ gate, and the session-tree amber dot all read this
 * same projection); prose that never called the tool is invisible to them and
 * falls back to a completion display. The presentation form of the answer
 * surface is irrelevant to this read — retired panels change nothing here.
 */
export interface UserQuestionProjectionView {
  /** Calls that can still take an answer, in ask order. */
  readonly active: readonly PendingUserQuestion[]
  /** Calls an answer settled, in settlement order. */
  readonly settled: readonly SettledUserQuestion[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * Late reply to a continued `ask_user_question` call, steered into the
     * agent by `dsh-user-questions` as an answer batch. Closing a question
     * panel persists no reply. Readers preserve this message without the
     * producer; only the `userQuestions` projection reads the kind to close
     * the question and record its answers.
     * @persistenceAttribution
     */
    'user-question-reply': { kind: 'user-question-reply'; callId: ToolCallId; outcome: 'answered' }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Timed questions that remain answerable in this Session, and the ones a late reply settled. */
    userQuestions: UserQuestionProjectionView
  }
}

/** Client-safe payload declared for the user-question answerer waterfall. */
export interface AskUserQuestionRequestEvent {
  /** Questions to display. */
  questions: AskUserQuestionItem[]
  /** Agent identity projected to the corresponding Client Context in transit. */
  agent?: Agent
  /** Cancellation lifetime of the pending request. */
  signal?: AbortSignal
  /**
   * Tool call the Client card is keyed by. Timed answerers attach to the
   * business wait stream before starting their local countdown.
   */
  wait?: {
    /** Tool call the Client card is keyed by. */
    callId: ToolCallId
    /** True for a foreground wait that requires a Client claim; absent for indefinite waits. */
    timed?: boolean
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Ask composed answerers for structured user input. Return an answer to
     * claim the request or call `next()` to delegate. Scope-filtered dispatch
     * (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent.
     * @param request - pending user-question request.
     * @mode waterfall
     */
    'user-questions/request'(
      this: Scoped<Agent>,
      request: AskUserQuestionRequestEvent,
      next: () => Promise<AskUserQuestionAnswer>,
    ): Promise<AskUserQuestionAnswer>
  }
}

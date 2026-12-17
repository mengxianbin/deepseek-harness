# User Interaction

English | [中文](user-questions.zh.md)

The user-questions seam of [dsh-user-questions](../../packages/interaction/user-questions). It is the provider-neutral vocabulary a tool or permission plugin uses when it needs the human to answer before the agent can continue. Agent-scoped waterfall listeners compose the available UI surfaces, including listeners relayed to a connected client.

Source: [`packages/interaction/user-questions/src/index.ts`](../../packages/interaction/user-questions/src/index.ts)

## Question options

`AskUserQuestionOption` contains one selectable choice. `label` is the user-facing option text and also the model-facing selected value; `description` is optional UI help text.

```ts type-equiv
/** One selectable answer offered to the user. */
interface AskUserQuestionOption {
  /** User-facing label. */
  label: string
  /** Optional extra context rendered by capable UIs. */
  description?: string
}
```

## Presentation intent

`AskUserQuestionIntent` changes presentation while preserving option labels and the caller’s decision policy. `plan-review` names the approve option and requires plan detail. `approval` requires one blocking question with detail and distinct reject, approve and optional always-allow labels covering exactly the offered options. It rejects multi-select and timed waits. The CUA frontend renders its fixed approvals through the existing composer chain; ordinary questions and plan review keep their existing renderers.

```ts type-equiv
/**
 * A caller-declared presentation intent: the question IS this kind of
 * decision, so a UI that recognises the tag may present it as such instead of as a
 * generic option list. Tagged so further intents can be added; a UI that does
 * not know a tag renders the generic flow, and the answer encoding is identical
 * either way — an intent changes presentation only, never the protocol.
 */
type AskUserQuestionIntent = {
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
```

## Question item

`AskUserQuestionItem` is one question in a request. The caller supplies a stable `id`, which is echoed back with the answer so batched questions remain routable. Optional `detail` carries supporting text that providers render with the question but keep out of selectable option labels.

```ts type-equiv
/** One question in a user-questions request. */
interface AskUserQuestionItem {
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
```

## Ask request

`AskUserQuestionRequest` is the cross-package request. `questions` is an array so a UI can present related prompts in one flow while preserving a stable id per answer. When present, `agent` is the exact live caller; the interaction seam admits it only while the live registry identifies that instance as a runtime root.

```ts type-equiv
/** Request for a human answer. */
interface AskUserQuestionRequest extends AskUserQuestionRequestEvent {}
```

## Answer

Providers return one answer item per question id. `selected` contains selected option labels, and `custom` carries a free-form "Other" answer when the user typed one. For a single-select question, `custom` overrides the selected choice and `selected` is empty. For a multi-select question, `custom` may supplement the labels in `selected`. A UI may also use an item with empty `selected` and no `custom` to preserve a skipped question in an otherwise completed batch.

```ts type-equiv
/** Answer to one question. */
interface AskUserQuestionAnswerItem {
  /** The answered question id. */
  id: string
  /** Selected option labels. May accompany custom text for a multi-select question. */
  selected: string[]
  /** Optional free-text "Other" answer. */
  custom?: string
}
```

```ts type-equiv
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
type AskUserQuestionAnswerContentPart = PromptContentPart | {
  /** Opaque receipt of a file this Session already uploaded. */
  readonly type: 'file'
  /** Typed `string` so the composer's `SubmitAttachment` fits structurally; resolved as a branded receipt Host-side. */
  readonly receiptId: string
}
```

`content` is wire-only: it is resolved and admitted Host-side into the same message that carries the answer text, so a plain send with attachments stays one message whose presentation matches an ordinary attachment message. It never enters the model-facing envelope and is never written into a stored batch.

```ts type-equiv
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
interface AskUserQuestionAnswer {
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
```

Timed answerers receive `wait: { callId, timed: true }`. The call id identifies the card and the foreground wait. The Client calls `attachWait` to claim the wait and obtain its remaining duration; transport forwards the original event without inspecting or rewriting these fields. A `wait` without `timed` identifies an indefinite card-keyed request. An absent `wait` identifies a blocking request without a card key.

```ts type-equiv
/** Client-safe payload declared for the user-question answerer waterfall. */
interface AskUserQuestionRequestEvent {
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
```

## Timed questions and late replies

A timed question waits for a bounded foreground window and then lets the agent continue independent work. If the user answers inside the window, the tool returns the answer batch; otherwise `TimedUserQuestionResult` is `{ pending: true, callId }`. Pending means the question is still answerable; it is not an empty answer, a refusal, a confirmation, or permission.

```ts type-equiv
/** Timed ask result returned when the foreground answer window closes. */
type TimedUserQuestionResult = AskUserQuestionAnswer | { pending: true; callId: ToolCallId }
```

A Client claim is a business Remote stream, not a Gateway delivery. `TimedQuestionWait` holds the original Host deadline and runs its timer only while no claim exists. Its `attachWait` stream yields the current remaining duration, and the Client counts down with its own clock. Focus, editing, and Take time stay local. Stream cancellation releases that claim; after the last claim leaves, the Host resumes the original deadline. An unattended timeout aborts the foreground waterfall's private signal and returns pending without cancelling the Turn. Gateway and `api-remotes` contain no question-specific timing policy.

The `userQuestions` Session projection folds existing events into the answerable question set and the settled one; no wait state, focus state, or deadline is logged. Each `request/header` records the exact tool schemas the model saw. Native calls are tracked only when that header declares the timed `ask_user_question` schema with a `timeout` parameter; the blocking legacy tool never declares it. A native `tool/call` opens a question. A `tool/result` marks it `continued` only when it carries the pending payload or is the synthetic `TOOL_OUTCOME_UNKNOWN` result Session resume repair appends; an answer batch moves it into `settled` with that batch, and any failure drops it. A `run_code` PTC sub-call enters the projection when its `tool/ptc-dispatch` result is pending, even though the request header exposes only `run_code`. A late reply moves a continued question into `settled` when its message is admitted as `user/message`, together with the answer batch read out of that message: the timed call's own result recorded the timeout, so a transcript row has nowhere else to read what the user finally chose. A queued reply can be canceled before admission and leaves the question answerable. A reply whose text carries no readable batch settles the call with no answers; one naming a call that is not active changes nothing.

```ts type-equiv
/** `open` while the tool call may still return the answer; `continued` once the answer can only arrive as a new turn. */
type UserQuestionState = 'open' | 'continued'
```

```ts type-equiv
/** One unanswered timed `ask_user_question` call reconstructed from the Session log. */
interface PendingUserQuestion {
  readonly callId: ToolCallId
  readonly questions: readonly AskUserQuestionItem[]
  readonly state: UserQuestionState
}
```

```ts type-equiv
/**
 * One timed `ask_user_question` call and the answers it settled with: the
 * batch its own result carried when the user answered inside the window,
 * otherwise the batch its late reply carried, because that call's own result
 * recorded the timeout. A transcript row reads what the user finally answered
 * from here, and only a call listed here was a timed one.
 */
interface SettledUserQuestion {
  /** The settled call. */
  readonly callId: ToolCallId
  /** The recorded batch, one entry per question; empty when the late reply carried none. */
  readonly answers: readonly AskUserQuestionAnswerItem[]
}
```

```ts type-equiv
/**
 * Both halves of one Session's timed `ask_user_question` state, as every
 * Client reads them. A call made while the blocking legacy tool was in
 * effect appears in neither half.
 */
interface UserQuestionProjectionView {
  /** Calls that can still take an answer, in ask order. */
  readonly active: readonly PendingUserQuestion[]
  /** Calls an answer settled, in settlement order. */
  readonly settled: readonly SettledUserQuestion[]
}
```

An open question accepts answers only through the waterfall. Once it is `continued`, the `answer` Remote method queues a user message for the owning agent and wakes it if idle. The message has source `user-question-reply`, outcome `answered`, and an `answer_to_pending_question` payload. The method returns `false` for an open or unknown call, rejects a second queued reply with `REPLY_QUEUED` even after a Host restart, and rejects incomplete or duplicate answer batches with `BAD_ANSWER`.

Closing the Client panel sends nothing. A foreground timeout ends only the tool wait. Continued questions have no deadline; they stay answerable until a reply is admitted.

After a Host restart, the Remote layer resumes the root agent when the Session reopens. A late reply then enters a new turn.

## Errors

`UserQuestionError` extends `HarnessError`, so `ctx.tools.execute()` preserves `{ name, code }` for model-facing tool failures such as `EMPTY_QUESTIONS`, `BAD_INTENT`, `NO_PROVIDER`, `ASK_ABORTED`, or UI-side cancellation. An answerer failure that is not a `HarnessError` becomes `PROVIDER_ERROR` with the original message and the original as `cause`; another `HarnessError` keeps its own `name` and `code`.

```ts type-equiv
/** Stable error taxonomy for user-questions failures. */
class UserQuestionError extends HarnessError {
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'UserQuestionError'
  }
}
```

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxuserquestions--userquestionservice"></a>

### `ctx.userQuestions` — `UserQuestionService`

`ctx.userQuestions`: validation plus the scoped answerer waterfall.

```ts cordis-catalog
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
@Remote async answer( agent: Agent, callId: ToolCallId, answer: AskUserQuestionAnswer, sources?: readonly AskUserQuestionAnswerAttachmentSource[], ): Promise<boolean>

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
async resolveAnswerContent( agent: Agent, content: readonly AskUserQuestionAnswerContentPart[] | undefined, ): Promise<readonly AttachmentAdmissionPart[]>

/**
 * Let one answer UI hold a live timed wait. Closing the stream releases its claim.
 * @param agent - Live root agent owning the question.
 * @param callId - Foreground tool call to attach to.
 * @param signal - Remote stream cancellation, including Client disconnect.
 * @returns One Host-computed remaining duration, or no frames once the wait ended.
 */
@Remote({ mode: 'stream' }) async *attachWait(agent: Agent, callId: ToolCallId, signal: AbortSignal): AsyncIterable<{ remainingMs: number }>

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
async askTimed( request: AskUserQuestionRequest & { agent: Agent }, callId: ToolCallId, timeoutMs: number, ): Promise<TimedUserQuestionResult>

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
async ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer>
```

Types: [Agent](core.md) · [AttachmentAdmissionPart](attachment.md) · [ToolCallId](core.md)

Source: [`packages/interaction/user-questions/src/index.ts`](../../packages/interaction/user-questions/src/index.ts)

<a id="user-questions-events"></a>

### `user-questions/*` events

<a id="user-questionsrequest--waterfall"></a>

#### `user-questions/request` — waterfall

Ask composed answerers for structured user input. Return an answer to claim the request or call `next()` to delegate. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent.

```ts cordis-catalog
/**
 * Ask composed answerers for structured user input. Return an answer to
 * claim the request or call `next()` to delegate. Scope-filtered dispatch
 * (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent.
 * @param request - pending user-question request.
 * @mode waterfall
 */
'user-questions/request'( this: Scoped<Agent>, request: AskUserQuestionRequestEvent, next: () => Promise<AskUserQuestionAnswer>, ): Promise<AskUserQuestionAnswer>
```

Types: [Agent](core.md) · [Scoped](scope.md)

Source: [`packages/interaction/user-questions/src/types.ts`](../../packages/interaction/user-questions/src/types.ts)
<!-- END GENERATED cordis-surface -->

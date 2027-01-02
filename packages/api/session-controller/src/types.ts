/** Browser-safe request, result, and lifecycle vocabulary for the Session Remote service. */

import type {} from '@deepseek-ai/dsh-agent/types'
import type { NativeFileApplication } from '@deepseek-ai/dsh-native-command/types'
// FORK dsh-local (collab-step4b-a, marker: doneReceipt): the done-receipt
// event vocabulary lives with its writer (tool-present), like
// `deliverables/presented`; this type-only import brings the module
// augmentation into the Host projection's compilation.
import type {} from '@deepseek-ai/dsh-tool-present/types'
import type {
  ImageAttachmentLimits, ImageAttachmentRef, ImageMediaType,
} from '@deepseek-ai/dsh-attachment'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { LlmAttemptId, MessageId } from '@deepseek-ai/dsh-llm/types'
import type { LlmModelBadge, TextBlock } from '@deepseek-ai/dsh-llm'
import type { AgentCancelEntry, SessionId, SessionSeq, SessionSeqCursor } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionMap, SessionProjectionSummaryExcluded, SessionProjectionSummaryValues } from '@deepseek-ai/dsh-session-projection/types'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

export type { SessionListMetadata } from '@deepseek-ai/dsh-session-query/types'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Eligible latest failed turn/end for an empty prompt, or null. */
    conversationContinuation: SessionSeq | null
    /**
     * Attention temperature stamp (abcd-attention-landing-1206 分期1; 设计
     * session-row-redesign-1202 §十一 拍板 #1): folded from
     * `plugin:api-session-controller/attention-tier` whole-value records by
     * the `attentionTier` unit (attention-tier.ts). The wire resolves the
     * single default `C`, so a summary holding the cell always ships a
     * concrete tier; a summary without the key reads `C` at the fold —
     * fail-open, never null on the wire. Carried in the Session summary
     * (`summaryKeys()` default) so `session/list` rows read it on the same
     * channel as the session id. 视图层只读: the only writer is the
     * `POST /api/session-controller/attention-tier` route.
     */
    attentionTier: AttentionTier
    /**
     * End reason of the most recent completed turn, folded from the transcript
     * so the row-level failure marker survives a refresh and a Host restart
     * (collab step2 §7.2). `null` until a turn has ended.
     */
    lastTurnOutcome: SessionLastTurnOutcome | null
    /**
     * Whether the most recent turn ended because **its parent deliberately
     * interrupted it** (`turn/end` abort cause `parent` — 缺口 H
     * statusdot-gap-h-1122). `lastTurnOutcome` folds only `{kind, at}`, so an
     * intentional `interrupt_agent` and an outside cut (profile hot-reload,
     * host dispose, user stop) both read `aborted` there and the row could not
     * tell 主动中止 from a real failure; this key carries the one cause that
     * separates them, folded from the same `turn/end` with the same
     * `{kind, at}`-shaped record — **`lastTurnOutcome` and its `stateVersion`
     * stay untouched** (the 2026-11-03 甲案 shape bump stays rejected).
     * `null` on every other end reason, so an existing row's absence reads as
     * "not a deliberate stop" and never invents one.
     */
    deliberateStop: SessionDeliberateStop | null
    /**
     * The Session's latest done receipt (collab step2 §二 亮灯层, step4b 件A):
     * folded from `deliverables/receipt` so the 待收讫 light survives a refresh
     * and a restart; `null` until a receipt lands. Superseded by the next
     * turn's start — new work replaces the old close-out claim — while the
     * board row `[x]` stays the authority layer.
     */
    lastReceipt: SessionLastReceipt | null
    /**
     * The archive-seal verdict folded from plugin records
     * (seal-light-host-state-1109, 裁点3A): `null` until the domain's turn-end
     * compute lands a record, then the latest one. Carried in the Session
     * summary (`summaryKeys()` default) so `session/list` rows reconcile the
     * pushed `api-session/status` seal without a second channel — the key is
     * projection-face addition only; slim 选项 D must not cut it (跨单钉子).
     */
    seal: SessionSealState | null
    /**
     * Image-intake limits enforced by the Session prompt endpoint. Boot
     * constant, excluded from Session summary payloads: every Session shares
     * it, so a list row would repeat one host-wide fact.
     */
    imageLimits: SessionProjectionSummaryExcluded<ImageAttachmentLimits>
  }
}

/**
 * Turn-end reasons the row marker reads; plugin-merged variants are not folded
 * into the projection. `interrupted` — the closer resume recovery appends for a
 * turn the DSH process left open — reads red like `error`: the reply never
 * finished and its tool results are unknown, so the row has to say so instead
 * of staying silent across the restart.
 */
export type SessionLastTurnOutcomeKind = 'completed' | 'error' | 'aborted' | 'blocked' | 'interrupted'

/** Durable record of how the last turn ended, or `null` when no turn has ended yet. */
export interface SessionLastTurnOutcome {
  readonly kind: SessionLastTurnOutcomeKind
  /** Wall-clock time of the `turn/end` event that produced this record. */
  readonly at: number
}

/**
 * Durable record that the last turn was stopped **on purpose by its parent
 * Session** (缺口 H statusdot-gap-h-1122), or `null` for every other end.
 *
 * Only the `parent` cancel cause counts: a user stop, a profile hot-reload, a
 * host dispose and a hook all stay out of it, so the 统一红 ruling
 * (statusdot-abort-red-1104) keeps red for exactly the cases it was written
 * for — this key only lifts the case where *we* asked for the stop.
 */
export interface SessionDeliberateStop {
  /** Wall-clock time of the `turn/end` event that recorded the deliberate stop. */
  readonly at: number
}

/** 验章 attribute of the latest done receipt: AI 初验通过, or an exception awaiting a human ruling. */
export type SessionReceiptVerdict = 'pass' | 'exception'

/** Durable record of the latest done receipt (collab step2 §二), or `null` while none stands. */
export interface SessionLastReceipt {
  readonly verdict: SessionReceiptVerdict
  /** One-line 判据自证 the Session declared at close-out. */
  readonly summary: string
  /** Structured evidence anchors (commit hashes, gate names); absent when none were supplied. */
  readonly evidence?: string[]
  /** Wall-clock time of the `deliverables/receipt` event that produced this record. */
  readonly at: number
}

/**
 * Summary wire values a Session-list row carries. A `sequenced` block carries
 * every summary key computed at its `asOfSeq`; a `cached` block carries the
 * values the persisted cache holds and may omit keys or trail the Session.
 * The block omits the keys whose unit declares `summary: false`. `kind` and `asOfSeq` are independent facts: `kind` says
 * which sequence space `asOfSeq` belongs to, and therefore how a client may
 * merge the block; `asOfSeq` is the producer's watermark in that space.
 */
export interface SessionProjectionHints {
  /**
   * `sequenced`: the Host's live registry produced the block for an attached
   * Session, so `asOfSeq` is comparable with baselines and frames of the same
   * connection. `cached`: a header-only listing viewed the block from the
   * persisted projection cache, so `asOfSeq` is the stored record's own
   * watermark and must not be compared with the connected Session's values.
   */
  readonly kind: 'cached' | 'sequenced'
  /** Watermark of the block in the sequence space named by `kind`. */
  readonly asOfSeq: number
  /** Provider-validated summary values present in the block; omitted keys remain unknown. */
  readonly values: Partial<SessionProjectionSummaryValues>
}

/** Complete projection values at an exact Session event cursor. */
export interface SessionProjectionBaseline {
  readonly asOfSeq: number
  /** Provider-validated values; omitted keys are absent capabilities at this cut. */
  readonly values: SessionProjectionValues
}

/** Typed known projections plus JSON-safe values contributed outside this compilation face. */
export type SessionProjectionValues = Partial<SessionProjectionMap>
  & Readonly<Record<string, SessionProjectionValue>>

/**
 * Browser-submitted prompt content; the Host promotes image bytes to durable
 * references. File parts carry the opaque receipt returned by a preceding
 * upload on the same Session; the receipt of an image upload enters the
 * message as that image.
 */
export type PromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
    readonly type: 'image'
    readonly mediaType: ImageMediaType
    readonly data: string
    readonly name?: string
  }
  | { readonly type: 'file'; readonly receiptId: Branded<'file-upload-receipt-id'> }

/** Complete model selection for one Session. */
export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** One adapter-owned reasoning effort for an exact model route. */
export interface ModelReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** Selectable reasoning metadata for one exact model route. */
export interface ModelReasoning {
  readonly efforts: readonly ModelReasoningEffort[]
  /**
   * Default in effect when a selection omits an effort: the model's remembered
   * level when one is stored and this route accepts it, otherwise the route's
   * own default. Display and request both read it, so they cannot disagree.
   */
  readonly defaultEffort?: string
  /**
   * The remembered effort this route accepts for its model, or undefined when
   * this model has nothing stored. Selections use it to tell a remembered level
   * from a route default; it is never itself a default.
   */
  readonly effortMemory?: string
}

/** One model displayed inside its provider group. */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: ModelReasoning
  /** Provider-authored label shown beside the name; display data only. */
  readonly badge?: LlmModelBadge
}

/** One provider and its successfully loaded model catalog. */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}

/** One provider whose model catalog lookup failed. */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

/** Host-generation model catalog and the default used by unconfigured Sessions. */
export interface ModelCatalog {
  readonly default: ModelSelection
  /** Provider routes with at least one currently available catalog model. */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}

/** One client-requested mutation of a still-pending queue item. */
export type QueueAction =
  | {
    readonly kind: 'edit'
    /** Non-empty text-only replacement content. */
    readonly content: readonly TextBlock[]
  }
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' }

/** One Session list entry. */
export interface SessionSummary {
  /** Whether this Session currently owns a live Agent. */
  readonly agentAvailable: boolean
  /** Current for attached Sessions; otherwise the persistence format status when reported. */
  readonly formatStatus?: 'current' | 'migration-required'
  readonly sessionId: SessionId
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  readonly parentSessionId?: SessionId
  readonly origin?: 'subagent'
  readonly cwd?: string
  readonly projections?: SessionProjectionHints
}

/** One session-content search result. */
export interface SessionSearchItem {
  readonly sessionId: SessionId
  readonly snippet: string
}

/** Maximum number of Sessions returned by one search. */
export const SESSION_SEARCH_RESULT_LIMIT = 20

/** Maximum search snippet length in Unicode code points. */
export const SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS = 240

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A wait observation ended before a stopping state; the caller should reread. */
    'session/observation-ended': Record<string, never>
    /** No state arrived before the deadline; a timeout after a state returns its value instead. */
    'session/wait-timeout': Record<string, never>
    'session/provider-credentials-unavailable': Record<string, never>
    'session/provider-models-unavailable': { readonly provider: string }
    'session/model-unavailable': { readonly provider: string; readonly model: string }
    'session/conflict': {
      readonly sessionId: SessionId
      readonly requestedCwd: string
      readonly existingCwd?: string
    }
    'session/projections-unavailable': Record<string, never>
    'session/writer-held': { readonly sessionId: SessionId }
    'session/agent-busy': { readonly reason: string }
    'session/invalid-time-zone': { readonly value: string }
    'session/workspace-attach-failed': { readonly sessionId: SessionId; readonly workspaceId: string }
    'agent-preset/conflict': {
      readonly sessionId: SessionId
      readonly requestedPreset: string
    }
    'session/attachment-invalid': { readonly reason: string }
    'session/queue-item-not-found': { readonly itemId: MessageId }
    'session/steer-unavailable': { readonly itemId: MessageId }
    'session/title-invalid': { readonly sessionId: SessionId }
    /** The carried patch or the merged area breaks the shape contract; nothing was appended. */
    'session/extensions-invalid': { readonly sessionId: SessionId }
    /** The current area could not be folded, so a merge would drop keys; nothing was appended. */
    'session/extensions-unavailable': { readonly sessionId: SessionId }
    'session/fork-unavailable': { readonly sessionId: SessionId }
    'session/migration-required': { readonly sessionId: SessionId }
    'subagent/not-found': {
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
    }
    'subagent/catalog-diagnostic': {
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
      readonly reason: 'corrupt' | 'unsupported' | 'unavailable'
    }
  }
}

/** Session-addressed request for the human-invocable skill catalog. */
export interface SkillListRequest {
  readonly sessionId: SessionId
}

/** One skill available to the Session's human-facing composer. */
export interface SkillEntry {
  /** Absolute SKILL.md path when supplied by a filesystem provider. */
  readonly path?: string
  /** Kebab-case identifier referenced as `/name`. */
  readonly name: string
  /** Short routing description. */
  readonly description: string
  /** Optional extra routing guidance. */
  readonly whenToUse?: string
  /** Whether the same skill is also advertised to the model. */
  readonly modelInvocable: boolean
}

/** Human-invocable skills visible through one Session's composition. */
export interface SkillListValue {
  readonly skills: readonly SkillEntry[]
}

/** Session list request. */
export interface SessionListRequest {
  readonly cursor?: string
  /**
      Archived row scope (F′ default flip). Omitted or false, the listing
      cuts archived rows: the registry's archived ids are excluded from the
      directory scan before any header read, so that listing never opens,
      decompresses, or stats an archived session. Only an explicit true
      returns archived Sessions as rows.
  */
  readonly includeArchived?: boolean
  /**
      Subagent-origin row scope (F′ default flip). Omitted or false, the
      listing cuts subagent-origin rows: the registry's in-memory header
      index pre-excludes their ids, and a subagent row the index has not
      seen is dropped the moment its header reveals `origin`, before its
      stat. Only an explicit true returns subagent Sessions as rows. The
      two flags are independent: the thin first-party listing omits both,
      full-corpus consumers pass both true.
  */
  readonly includeSubagents?: boolean
  /**
      Trim the display-heavy projection keys (`tokenUsage`, `contextPressure`,
      `contextBreakdown`, `sessionStats`, `inbox`, `turnOutline`) from list
      hints (F′ default flip). Omitted or true, list hints carry the thin
      column set; only an explicit false restores every value the source
      holds. Cold-row authorities (`title`, `subagentCatalog`, `goal`,
      `agentPreset`) are kept either way.
  */
  readonly trimHeavyProjections?: boolean
}

/** Session list response value. */
export interface SessionListValue {
  readonly items: readonly SessionSummary[]
}

/** Session search request. */
export interface SessionSearchRequest {
  readonly query: string
}

/** Session search response value. */
export interface SessionSearchValue {
  readonly items: readonly SessionSearchItem[]
  readonly hasMore: boolean
}

/** Request for a Session for a new conversation. */
export interface SessionCreateRequest {
  /** Workspace the Session joins; exclusive with `cwd`. */
  readonly workspaceId?: WorkspaceId
  /** Directory the Session owns when no Workspace is named. */
  readonly cwd?: string
  /** Blank Session to reuse while it is reusable, or the identity of a new Session when none is stored under it. */
  readonly sessionId?: SessionId
  /** Preset the Session runs, replacing a reused Session's recorded preset; the configured default when omitted. */
  readonly agentPreset?: string
  /**
   * Caller-supplied extension key-values recorded on a NEW Session's header
   * (shape contract = SessionHeader.extensions; the protocol itself stays free
   * of business vocabulary — session-ext-area-design-1217). Ignored when the
   * request reuses a stored or live Session.
   */
  readonly extensions?: Readonly<Record<string, string>>
}

/** Session creation response value. */
export interface SessionCreateValue {
  /** The created or reused Session, which may differ from the requested `sessionId`. */
  readonly sessionId: SessionId
  /** Preset the Session runs, when the deployment composes a preset roster. */
  readonly agentPreset?: string
}

/** Session model-selection request. */
export interface SessionSelectModelRequest extends ModelSelection {
  readonly sessionId: SessionId
  /**
   * Model-level effort memory change carried alongside the selection: a string
   * remembers that effort for this model, null forgets it, and absence leaves
   * the memory untouched. Selections that never address effort — routing
   * automation above all — omit it, which is what keeps them structurally
   * unable to write memory.
   */
  readonly effortMemory?: string | null
}

/** Accepted model selection after Host resolution. */
export interface SessionSelectModelValue {
  readonly selected: ModelSelection
}

/** Session rename request. */
export interface SessionRenameRequest {
  readonly sessionId: SessionId
  readonly title: string
}

/** Normalized title and the durable event position that committed it. */
export interface SessionRenameValue {
  readonly title: string
  readonly seq: number
}

/**
 * Request to merge extension key-values into one Session
 * (handoff-archive-unify-1223 G1). Merge-only: the keys carried here are
 * overwritten, every other key of the area is left alone, and the protocol
 * offers no deletion — the shape contract is SessionHeader.extensions, so the
 * protocol stays free of business vocabulary (session-ext-area-design-1217).
 */
export interface SessionUpdateExtensionsRequest {
  readonly sessionId: SessionId
  /** Keys to overwrite; the merge is applied on top of the current area. */
  readonly extensions: Readonly<Record<string, string>>
}

/** The complete merged extension area and the durable write position that committed it. */
export interface SessionUpdateExtensionsValue {
  /** Whole area after the merge — header values plus every carried key. */
  readonly extensions: Readonly<Record<string, string>>
  /**
   * Position that committed the snapshot (ext-migration-audit-1226 B): the
   * sidecar state file's `rev`, which continues the transcript's event-seq
   * line — the first sidecar write takes the position its `session/extensions`
   * append would have claimed, so the answer stays monotonic for consumers
   * that compare write positions across the carrier change.
   */
  readonly seq: number
}

/** Session fork request. */
export interface SessionForkRequest {
  readonly sessionId: SessionId
  /** Exact inclusive source event seq; omission selects the latest completed-turn prefix. */
  readonly atSeq?: number
  /** False asks the Host to check for required migration before forking. Defaults to true. */
  readonly allowMigration?: boolean
  /**
   * Which UI entry asked for this fork, when the caller knows one: `'menu'`
   * (session row menu), `'shortcut'` (the session.fork keybinding), or
   * `'footer'` (the turn-tail branch action). Callers that do not tag one
   * (third-party plugins driving the same client service, remote-bridge
   * forwards) leave it absent; the Host records `'unknown'` — or a
   * best-effort `'remote'` derived in-process — into the fork audit ledger
   * (`~/.dsh/fork-audit/fork-ledger.json`), so every fork stays attributable
   * within one scheduling tick.
   */
  readonly entry?: string
  /** Client identity when the transport exposes one (e.g. a remote peer); recorded alongside `entry`. */
  readonly client?: string
}

/** Identity of a newly forked Session. */
export interface SessionForkValue {
  readonly sessionId: SessionId
}

/** Session prompt request. */
export interface SessionPromptRequest {
  /** Client-minted identity persisted on the accepted inbox input, including empty continuation. */
  readonly requestId: SessionRequestId
  readonly sessionId: SessionId
  readonly mode: 'queue' | 'steer'
  /** Non-whitespace text or attachments; an empty array continues an eligible failed idle Session. */
  readonly content: readonly PromptContentPart[]
  readonly clientTimeZone?: string
}

/** Receipt after one prompt enters the target Agent inbox. */
export interface SessionPromptValue {
  readonly accepted: true
  /**
   * Admission pre-check (session-send-park-visibility-1201): set when the
   * target Session still projects an unsettled ask card, so the A+ gate will
   * park this message in the durable inbox instead of claiming it — the
   * sender sees "queued but held" instead of a bare `accepted`. Absent (the
   * historical shape) when no card is provable: byte-identical to the
   * pre-field receipt, so old clients read no change. A per-admission read,
   * never stored: nothing here can stay lit past the card settling.
   */
  readonly parked?: 'user-question'
}

/** Durable image read request. */
export interface SessionAttachmentRequest {
  /** Gateway permission scope only; neither Session existence nor its image references are checked. */
  readonly sessionId: SessionId
  readonly attachment: ImageAttachmentRef
}

/** Durable image read response value. */
export interface SessionAttachmentValue {
  /** Supplied reference after ID, format, byte length, and dimensions verification; display fields are preserved. */
  readonly attachment: ImageAttachmentRef
  readonly data: string
}

/** Pending queue mutation request. */
export interface SessionUpdateQueueRequest {
  readonly sessionId: SessionId
  readonly itemId: MessageId
  readonly action: QueueAction
}

/** Receipt after one pending queue mutation commits. */
export interface SessionUpdateQueueValue {
  readonly accepted: true
}

/** Active-turn cancellation request. */
export interface SessionCancelRequest {
  readonly sessionId: SessionId
  /** UI entry that requested the stop; omitted by callers that record no entry (old data default). */
  readonly entry?: AgentCancelEntry
}

/** Receipt after cancellation is admitted to the live Agent. */
export interface SessionCancelValue {
  readonly accepted: true
}

/** Request to open one path prepared by a Session-aware caller on the Host desktop. */
export interface SessionOpenWorkspacePathRequest {
  /** File-manager navigation when requested; omission uses the default application. */
  readonly action?: 'reveal'
  /** Registered application identifier; ignored for reveal. Omission preserves the operating system default. */
  readonly application?: string
  /** Path after best-effort Session workspace resolution, in Host filesystem syntax. */
  readonly path: string
}

/** Confirmation that the Host handed a workspace path to its native opener. */
export interface SessionOpenWorkspacePathValue {
  readonly opened: true
}

/** Client-minted prompt identity used to reconcile optimistic and durable messages. */
export type SessionRequestId = Branded<'session-request-id'>

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * Browser prompt correlation, optional Host-validated time zone, and the
     * caller that submitted the prompt. `principal` is written only for a
     * caller other than the owner, so an absent `principal` means the owner.
     */
    'user-rpc': { kind: 'user'; rpcId: SessionRequestId; clientTimeZone?: string; principal?: Principal }
    /** Empty retry user message with browser prompt correlation and caller metadata. */
    'retry-rpc': { kind: 'retry'; rpcId: SessionRequestId; clientTimeZone?: string; principal?: Principal }
  }
}

/** Durable identity selecting an ordinary Session or one direct subagent child. */
export type SessionAddress =
  | { readonly kind: 'session'; readonly sessionId: SessionId }
  | {
    readonly kind: 'subagent'
    readonly parentSessionId: SessionId
    readonly childSessionId: SessionId
    readonly mode: 'one-shot' | 'continuable' | 'unknown'
  }

/** One non-activating Session projection read. */
export interface SessionProjectionsRequest {
  readonly sessionId: SessionId
}

/** Exact projections carry their event cut; required migration returns sequence-free cache hints. Null means absent. */
export type SessionProjectionsValue =
  | (SessionProjectionBaseline & { readonly kind: 'sequenced' })
  | { readonly kind: 'migration-required'; readonly values: SessionProjectionValues }
  | null

/** One raw Session event in the Remote journal. */
export interface SessionEventEntry {
  readonly type: 'event'
  readonly event: SessionWireEvent
}

/** Current logical Session metadata carried on the browser wire. */
export interface SessionWireHeader {
  readonly version: number
  readonly id: SessionId
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: SessionId
  /** Whether the Session contains a fork-inherited prefix. */
  readonly isSeeded: boolean
  readonly origin?: 'subagent'
  readonly delegationDepth?: number
  readonly agentPreset?: string
}

/** Browser wire surface operation; replacement endpoints are earlier event seqs in surface order. */
export type SessionWireSurfaceOp =
  | 'append'
  | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }

/** One history-page record with compact Assistant streams embedded inside events. */
export type SessionHistoryRecord = SessionEventEntry

/**
 * Exact Session event envelope accepted by the Client journal adapter.
 * Surface events require surfaceOp; only non-Assistant surface events may cite earlier sources.
 * Durable readers own recognition of merge-extensible event names.
 */
export interface SessionWireEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: JsonValue
  readonly ignorable?: true
  /** Earlier sources on current surface events; opaque JSON on unknown ignorable events. */
  readonly sourceEventSeqs?: JsonValue
  /** Canonical placement on current surface events; opaque JSON on unknown ignorable events. */
  readonly surfaceOp?: JsonValue
}

/** One message-aligned backwards-history request. */
export interface SessionPageRequest {
  readonly address: SessionAddress
  /**
   * Inclusive log cut; omission selects the observed log end. A follow opening
   * reports the cut it covered so a caller can pin the same point.
   */
  readonly throughSeq?: number
  readonly beforeSeq?: number
  readonly maxMessages?: number
  /** Stop at a Turn start after both minima, unless maxMessages or history exhaustion wins. */
  readonly turnWindow?: {
    /** Minimum append-origin user/assistant messages; must not exceed maxMessages. */
    readonly minMessages: number
    /** Minimum Turn starts crossed, including the partial Turn at beforeSeq. */
    readonly minTurns: number
  }
}

/** One live event request for a durable Session address. */
export interface SessionFollowRequest extends Pick<SessionPageRequest, 'maxMessages' | 'turnWindow'> {
  readonly address: SessionAddress
  /** Request background activation; omission leaves the read passive. */
  readonly activate?: boolean
  /** Include process-local assistant presentation frames for the Web client. */
  readonly assistantStream?: true
}

/** One active assistant attempt in a reconnect opening snapshot. */
export interface SessionAssistantStreamAttempt {
  readonly attemptId: LlmAttemptId
  /** Last durable Session seq observed when this attempt started. */
  readonly startedAfterSeq: SessionSeqCursor
  readonly turn: number
  readonly step: number
  /** Dense position expected for the next live chunk frame. */
  readonly nextIndex: number
  /** Compact detached stream accumulated at this opening revision. */
  readonly stream: readonly JsonValue[]
}

/** Complete process-local assistant state at one follow opening. */
export interface SessionAssistantStreamBaseline {
  readonly revision: number
  readonly activeAttempt?: SessionAssistantStreamAttempt
}

/** Browser wire form of one process-local assistant frame. */
export type SessionAssistantStreamFrame =
  | {
    readonly type: 'start'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    readonly startedAfterSeq: SessionSeqCursor
    readonly turn: number
    readonly step: number
  }
  | {
    readonly type: 'chunk'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    readonly index: number
    readonly time: number
    readonly chunk: JsonValue
  }
  | {
    readonly type: 'end'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    /** Number of chunk frames represented by this terminal marker. */
    readonly index: number
    readonly outcome:
      | {
        readonly kind: 'committed'
        readonly eventType: 'assistant/message' | 'assistant/attempt'
        readonly seq: number
      }
      | { readonly kind: 'abandoned' }
  }

/** One contiguous backwards page of a Session log. */
export interface SessionPage {
  readonly records: readonly SessionHistoryRecord[]
  readonly hasMore: boolean
}

/** Complete opening window followed by ordered durable events and opted-in assistant frames. */
export type SessionFollowFrame =
  | {
    readonly type: 'snapshot'
    readonly header: SessionWireHeader
    readonly cursor: number
    readonly records: readonly SessionHistoryRecord[]
    readonly hasMore: boolean
    readonly projections: SessionProjectionBaseline
    readonly assistantStream?: SessionAssistantStreamBaseline
  }
  | SessionEventEntry
  | { readonly type: 'assistant-stream'; readonly frame: SessionAssistantStreamFrame }

/** Complete live control baseline emitted once per control stream generation. */
export interface SessionControlBaseline {
  readonly projections: Readonly<Record<SessionId, SessionProjectionBaseline>>
}

/**
 * Projection changes caused by one committed Session event; the Host emits one
 * update per event that changed at least one client-visible projection view.
 */
export interface SessionProjectionUpdate {
  readonly sessionId: SessionId
  /** Seq of the committed event that caused every listed change. */
  readonly seq: number
  /**
   * One entry per client-visible key whose view the event changed, in
   * registration order without duplicate keys, with the key's new value as
   * `val`. A key absent from `changes` is unchanged; unlike a baseline, absence
   * does not mean an absent capability.
   */
  readonly changes: readonly { readonly key: string; readonly val: SessionProjectionValue }[]
}

/** Host-wide live state stream. Each generation starts with exactly one baseline. */
export type SessionControlFrame =
  | { readonly type: 'baseline'; readonly value: SessionControlBaseline }
  | ({ readonly type: 'projection' } & SessionProjectionUpdate)

/**
 * Objective "blocked on the user" kind carried by session status: a fact of
 * the Session itself, independent of any client card or read receipt. Today
 * only the durable userQuestions fold supplies one; the union grows as other
 * blocking folds (approvals, plan reviews) join the same channel.
 */
export type SessionAttentionKind = 'question'

/**
 * The archive-seal verdict as the Host carries it (seal-light-host-state-1109,
 * 裁点2A/3A): a structural value the Host never interprets — the six-value
 * grouping vocabulary belongs to the seal domain and its clients, so this
 * package only shuttles `{verdict, detail, followUpCount?}` from the
 * registering unit's projection onto `api-session/status` frames and
 * `SessionSummary.projections.seal`.
 */
export interface SessionSealState {
  /** The domain's verdict token; the Host treats it as an opaque string. */
  readonly verdict: string
  /** Machine breakdown the domain attached (contract C1 detail vocabulary). */
  readonly detail?: string
  /** Chat messages after the last sentinel; stale rows only. */
  readonly followUpCount?: number
}

/** One pending live-Agent inbox item, preserving placement and content order. */
export interface SessionQueuedItem {
  readonly id: MessageId
  readonly placement: 'queued' | 'steering' | 'context'
  readonly rpcId?: SessionRequestId
  readonly content: readonly JsonValue[]
}

/** State-owned classification of pending forwarded Remote events. */
export type SessionPendingInput = 'approval' | 'question' | 'other'

/** Passive Session state; a missing live Agent has no readable queue. */
export interface SessionState {
  readonly cursor: number
  readonly active: boolean
  readonly running: boolean
  readonly queue: readonly SessionQueuedItem[] | null
  /**
   * Pending Remote requests sampled when this state was read. A pending change alone does not
   * trigger `observeState`; `wait` refreshes on its own interval.
   */
  readonly pendingInput: readonly SessionPendingInput[]
}

/** Session identity for a passive state read or subscription. */
export interface SessionStateRequest {
  readonly sessionId: SessionId
}

/** Wait bounds and assistant output window; timeout omission uses the fixed 30-second default. */
export interface SessionWaitRequest extends SessionStateRequest {
  readonly timeoutMs?: number
  /** Exclusive output cursor; omission includes all available assistant records. */
  readonly afterSeq?: number
  /** Positive assistant-record limit; omission uses the history message budget. */
  readonly maxMessages?: number
}

/** Assistant messages after afterSeq through the stopping state's cursor, newest first. */
export interface SessionWaitOutput {
  readonly records: readonly SessionHistoryRecord[]
  /** More eligible assistant messages exist in the selected interval. */
  readonly truncated: boolean
}

/** A stopping condition, the last complete passive state and its bounded assistant output. */
export interface SessionWaitValue {
  readonly reason: 'idle' | 'input-required' | 'timeout'
  readonly state: SessionState
  readonly output: SessionWaitOutput
}

/**
 * One `session.events` page (or its deprecated `page` alias) with its inclusive cut:
 * the supplied `throughSeq`, otherwise the log end it was read at.
 */
export interface SessionEventsPage extends SessionPage {
  readonly cursor: number
}

/** Address for a passive event subscription. */
export interface SessionObserveEventRequest {
  readonly address: SessionAddress
}

/** Readiness confirms subscription only; event continuity starts with the first delivered event. */
export type SessionEventFrame =
  | { readonly type: 'ready' }
  | SessionEventEntry

/** Projection changes caused by one committed event of the observed Session. */
export type SessionProjectionChange = { readonly type: 'projection' } & Omit<SessionProjectionUpdate, 'sessionId'>

/** Subscription readiness without a baseline, followed by one change frame per committed event. */
export type SessionProjectionFrame =
  | { readonly type: 'ready' }
  | SessionProjectionChange

/** One invariant the 安康位 sweep accounting must satisfy (collab step1 §2.2). */
export type SessionHealthInvariant =
  /** The swept total equals the sum of the state buckets. */
  | 'total-partition'
  /** Every readable Session landed in a state bucket (none left unplaced). */
  | 'unclassified'
  /** Every swept id resolved to a live Session whose facts were readable. */
  | 'unreadable'

/** One broken invariant's detail: the check that failed and the Sessions it names. */
export interface SessionHealthIssue {
  readonly invariant: SessionHealthInvariant
  /** Witness Session identities; empty only if a future invariant names none. */
  readonly sessionIds: readonly SessionId[]
}

/** The sweep's mutually-exclusive state buckets (等回话 outranks 在跑; a failure残局 only while stopped). */
export interface SessionHealthCounts {
  readonly running: number
  readonly awaiting: number
  readonly failed: number
  readonly rest: number
}

/** One complete sweep audit (collab step2 §4.3 安康位): the verdict plus the accounting behind it. */
export interface SessionHealthReport {
  readonly ok: boolean
  /** Every id the sweep had published status for — the accounting's total. */
  readonly total: number
  readonly counts: SessionHealthCounts
  readonly issues: readonly SessionHealthIssue[]
  /**
   * The 值守总账 fold (批2 duty-shield-b2-1103, duty-inventory-shield-1103.md
   * §三约束①): the SAME 15s tick read `~/.dsh/duty-inventory-state.json`
   * (collector cadence 10min) plus a freshness judgment, so the shield audits
   * the watch items under the same single-frame, same-period discipline as the
   * Session invariants (step2 §4.3 duty extension). Absent only on a Host
   * predating the wiring — the client then treats the duty plane as not
   * attached, never as broken.
   */
  readonly duty?: DutyInventoryReport
  /**
   * The auto-route controller poll fold (2026-11-04 ruling: sustained meter-
   * poll failure is an availability fact for the shield). The dsh-auto-route
   * plugin writes one ledger per tick to `<dsh-home>/auto-route-poll-state.json`
   * (writer cadence ≤60 s, sibling of the duty ledger); the sweep reads it
   * beside the 值守总账 and turns streak age into the `sustained` verdict
   * (≥5 min ≈ N=7 consecutive misses). Optional plane — absent only when the
   * plugin is not installed, disabled, or its writer stopped; the client then
   * treats it as not attached, never as broken (the inverse of duty's
   * fail-closed, because that collector is mandatory and this one is not).
   */
  readonly autoRoute?: AutoRoutePollReport
  /**
   * The revive mechanism-health fold (拍板⑭⑮, ruled 2026-11-15: the shield
   * reports revive mechanism health ONLY — 插件激活 / mode=live / status 端点
   * 可读 / 断路器无连跳 / 无 HALT, 正常静默、异常才亮). dsh-session-revive
   * stamps `<dsh-home>/session-revive-health.json` ONLY when a fact flips
   * (change-only writer, deliberately no heartbeat), so the sweep reads it by
   * presence/parse — never by mtime — and folds it into this frame beside
   * duty and autoRoute (同一数据源同一周期). Absent = the plane is not
   * attached: the client renders the 「未接线」 quiet line, never broken
   * (optional plane, the inverse of duty's fail-closed).
   */
  readonly reviveHealth?: ReviveHealthReport
  /**
   * The alert-inbox fold (设计档 session-revival-v2-alert-inbox-1116.md §七 信号
   * 面, alert-inbox-signal-face-1116): the SAME 15s tick folds the revive state
   * machine's export into `<dsh-home>/alert-inbox.json` — clustered on the
   * write side (同因 + 同时段 → 一个事件族), change-only — and publishes the
   * counts the envelope badge renders (徽标数 = unread 计数 = 未处理数, the 机检
   * 对账基准) beside duty and reviveHealth. Optional plane — absent while
   * neither the state export nor the inbox document exists (面消失, quiet,
   * never broken; the inverse of duty's fail-closed).
   */
  readonly alertInbox?: AlertInboxReport
  /**
   * The repair-signal mirror line (三态账 + 盾挂, segment 4): the SAME 15s
   * tick reads the m-note writer's single-source
   * `<dsh-home>/repair-signal-ledger.json` and folds its three signal-repair
   * counters plus the oldest-waiting age beside duty/autoRoute/reviveHealth
   * (同一数据源同一周期, zero new timers). Read-only mirror — it never feeds
   * the shield's broken verdict or the queue-alert row, it only counts. The
   * queue-timeout demotion happens at READ time (a `queued` signal ≥30 min
   * old reads 无人管), so no writer state and no timer is needed for the
   * timeout case. Absent while the writer has not published the ledger —
   * quiet 「未接线」, never broken (optional plane, like autoRoute/reviveHealth).
   */
  readonly repairSignals?: RepairSignalReport
}

/**
 * One repair-signal row as the shield detail renders it (盾逐行三态,
 * auto-repair-impl-1202 期3): the SAME read that folds the counters carries
 * the per-signal facts — zero new ledger, zero new timer. `state` is the
 * read-time view (a `queued` signal past the 30-minute timeout arrives here
 * demoted to `unmanaged`, exactly as the counter counts it).
 */
export interface RepairSignalWireEntry {
  /** The writer's source fingerprint (`linked-build:<repo>:<failClass>/<head>`), raw. */
  readonly source: string
  /** The read-time state: `repairing` / fresh `queued` / `unmanaged` (incl. demoted). */
  readonly state: 'repairing' | 'queued' | 'unmanaged'
  /** The collector's alarm text (collector language, untranslated by policy). */
  readonly alarm?: string
  /** The repair session currently working the signal, when one is attached. */
  readonly sessionId?: string
  /** Epoch ms of the writer's last observation (`lastSeen`), when parseable. */
  readonly lastSeen?: number
  /**
   * Epoch ms of the signal's FIRST observation (`firstSeen`), when parseable —
   * the new-signal marker for the envelope's auto-复亮 (inbox-shield-split-1206):
   * a class whose newest `firstSeen` lands after the human's read is a NEW
   * signal and re-arms; `lastSeen` deliberately does NOT carry this judgment
   * (it advances while a signal merely persists → would harass).
   */
  readonly firstSeen?: number
}

/**
 * The repair-signal counters the sweep published (三态账 + 盾挂, segment 4).
 * Computed at READ time from the m-note ledger — no writer-side timer: the
 * queued→unmanaged demotion is the fold's own age judgment on the existing
 * 15s sweep tick.
 */
export interface RepairSignalReport {
  /** Signals in `repairing` state. */
  readonly repairing: number
  /** `queued` signals younger than the 30-minute timeout at read time. */
  readonly queued: number
  /**
   * 无人管: explicit `unmanaged` signals PLUS `queued` signals at/over the
   * 30-minute timeout (read-time demotion = 「超时无人动」 detected without
   * any new timer).
   */
  readonly unmanaged: number
  /** Whole minutes since the oldest `firstSeen` across all signals; 0 with no signals. */
  readonly oldestMin: number
  /**
   * Per-signal rows for the shield detail (盾逐行三态, 期3) — ledger order,
   * one entry per signal the fold could identify (a signal without a string
   * `source` still counts above but carries no row: a row needs its identity).
   */
  readonly entries: readonly RepairSignalWireEntry[]
}

/** One 值守总账 item exactly as the collector wrote it (清单档 §6.3 三态语义). */
export interface DutyInventoryItem {
  readonly id: string
  /**
   * The collector's three-state verdict: `healthy` / `disabled` (有意停用 —
   * grey, never lights, never queues) / `failed` (该跑没跑 · LastResult≠0 ·
   * 戳过期 · 日志超龄 — red, per-item detail, 插队 P0/P1).
   */
  readonly status: 'healthy' | 'disabled' | 'failed'
  /** On the collector's intentional-stop list (`DISABLED_INTENTIONAL_IDS`). */
  readonly intentional: boolean
  /** Why the collector judged it failed (collector language, untranslated by policy). */
  readonly reasons: readonly string[]
  /** Collector cadence label as written (e.g. 每 10 分钟); absent for the guard process item. */
  readonly cadenceLabel?: string
}

/** The 值守总账 verdict the sweep published with the audit (one file, fail-closed). */
export interface DutyInventoryReport {
  /**
   * Fail-closed verdict: the ledger is fresh AND holds zero failed items.
   * An unreadable or stale ledger reads `false` — a watch plane the sweep
   * cannot trust is failed, never quiet (step3 §5.2 执法者纪律 同源).
   */
  readonly ok: boolean
  /** The ledger parsed and is within the freshness bound (2× the collector cadence). */
  readonly fresh: boolean
  /** Seconds since the collector stamped the ledger; absent when the file could not be read. */
  readonly ageSec?: number
  /**
   * Sleep-window exemption (duty-sleep-gap-1126, 2026-11-26 ruling "A + 灰色豁免标记"):
   * `true` when the RAW age is stale but the collector-measured sleep overlap covers
   * it — the machine was asleep, not the collector broken. The report still reads
   * `fresh: true` (no lamp), while this flag lets the UI render a **grey**
   * "睡眠豁免" note instead of hiding the fact, so the偶发检查契机 stays visible
   * without lighting red. Absent = no exemption applied.
   */
  readonly sleepExempt?: boolean
  /**
   * Seconds the machine slept inside the stale window, as measured by the
   * collector (`sleepOverlapSec`, Kernel-Power 506/507 pairing). `0` / absent
   * = nothing deducted (fail-closed: read failure ⇒ no deduction ⇒ still red).
   */
  readonly sleepOverlapSec?: number
  readonly counts: {
    readonly total: number
    readonly healthy: number
    readonly disabled: number
    readonly failed: number
  }
  readonly items: readonly DutyInventoryItem[]
}

/**
 * The auto-route controller poll verdict the sweep published with the audit
 * (2026-11-04 ruling; one ledger, one file, optional plane). The dsh-auto-route
 * plugin writes facts only (`ok`, `failingSince`, bounded error); this side
 * owns the alarm policy — `sustained` flips once the current failure streak
 * reaches the threshold, which is what the 安康盾 and the queue alert key on.
 * Transient failures stay non-sustained: visible in the glance tooltip and
 * the detail section, never ambient (狼来了 discipline).
 */
export interface AutoRoutePollReport {
  /**
   * Fail-open on absence, fail-closed on presence: the latest tick's meter
   * poll verdict. `false` means the controller cannot read its meters right
   * now — whether that is alarming is `sustained`'s job, not this flag's.
   */
  readonly ok: boolean
  /** Epoch ms of the FIRST failure of the current consecutive streak; absent while ok. */
  readonly failingSince?: number
  /** Seconds the current failure streak has run at fold time; absent while ok. */
  readonly failingForSec?: number
  /**
   * The alarm verdict (2026-11-04 ruling): the streak has run ≥ the
   * sustained threshold (~5 min ≈ N=7 consecutive misses at the 45 s
   * cadence). Only `sustained: true` may redden the 安康盾 or insert the
   * queue alarm row.
   */
  readonly sustained: boolean
  /** The controller's bounded error text (untranslated, collector language). */
  readonly error?: string
  /** Seconds since the writer stamped the ledger; the sweep's freshness judgment. */
  readonly ageSec: number
}

/**
 * The revive mechanism-health verdict the sweep published (拍板⑭⑮, ruled
 * 2026-11-15). The dsh-web plugin owns the facts AND the composed `ok`; this
 * side only echoes them plus the red fact tokens for the detail surface —
 * 正常静默、异常才亮, and a missing document is 「未接线」 (quiet, never
 * broken — optional-plugin family, inverse of duty's fail-closed). No mtime
 * freshness judgment on purpose: a change-only writer's last stamp IS the
 * current truth until the next flip.
 */
export interface ReviveHealthReport {
  /** The writer's composed verdict (all five facts hold). Only `false` may redden. */
  readonly ok: boolean
  /** The configured revival mode; the verdict requires `live` (拍板⑮). */
  readonly mode: 'shadow' | 'live'
  /** The status endpoint read; the verdict requires `ok` (拍板⑮). */
  readonly status: 'ok' | 'error'
  /** Consecutive breaker trips since the last completed turn (detail surface). */
  readonly breakerTrips: number
  /** host-revive is HALTed (拍板⑮; missing host state reads healthy upstream). */
  readonly halted: boolean
  /** The red fact tokens exactly as the writer's fields name them (raw, collector language). */
  readonly failed: readonly string[]
  /** Epoch ms of the writer's last fact flip (change-only stamp — no freshness judgment). */
  readonly at: number
}

/**
 * The alert-inbox counts the sweep published (设计档 §七 信号面; the write side
 * lives in alert-inbox.ts). The badge renders `unread` —机检基准: 徽标数 =
 * unread 计数 = 未处理数 — and duty-inventory reads the SAME document with the
 * SAME `unread && !archived` predicate, so the two 对账 faces cannot disagree.
 */
/** The mailbox panel's HTTP surface (改版 A: 点开信箱的读/动作面). */
export const ALERT_INBOX_PATH = '/api/session-controller/alert-inbox'

/**
 * Attention temperature of one Session — the manual ABCD stamp
 * (abcd-attention-landing-1206; 设计 session-row-redesign-1202 §十一 拍板 #1/#9).
 * `A` hottest → `D` coldest; `C` is the birth default for every new Session
 * (no memory — the new-session panel's choice applies to that one create).
 */
export type AttentionTier = 'A' | 'B' | 'C' | 'D'

/**
 * The attention-tier stamp's HTTP surface (abcd-attention-landing-1206 分期1):
 * `POST { sessionId, tier }` — the ONLY writer of the session-side single
 * source (裁定① 「ABCD 存储：会话侧 单源」). The browser fold is read-only.
 */
export const ATTENTION_TIER_PATH = '/api/session-controller/attention-tier'

/** One mailbox entry as the signal face publishes it (改版 A 双栏视图的读侧形状). */
export interface AlertInboxEntryView {
  readonly id: string
  /** 分类键 (改判 B): one row per class — `restart-storm` / `zero-token` / … */
  readonly cause: string
  /** Class heat (改判 B): the last occurrence — drives both columns' 逆序. */
  readonly lastAt: number
  /** Class count (count24h / rle24 for source facts, attempts otherwise). */
  readonly count: number
  /**
   * 窗口计数 (缺口① Q7乙, alert-inbox-readside-1231, 2026-12-31 裁定): 「最近24h」
   * tab 行内显示的口径 —— 复活失败族 = 窗口内发生次数（fold `recentAts` 剪枝计数），
   * 源事实/修复类族 = `attempts` 本就是窗口读数。未读 tab 无窗口语义，仍显 `count`
   * （族累计）——渲染用例钉「显示值 = 所标窗口口径」。
   */
  readonly count24h: number
  /** Unread = in the left column (未读). */
  readonly unread: boolean
  /** Archived = human 已读 (right column within 24h; never a physical delete). */
  readonly archived: boolean
  /**
   * 投递时刻 (alert-inbox-readside-1231 缺口② 丙裁定, 2026-12-31): null = 从未
   * 投递红信封 — Recent 列表以它过滤「未投递不进列表」。Read side only: the
   * writer document already holds this field, reportOf just publishes it
   * (改判 G 发布面扩展同先例); 红绿谓词 `unread && !archived` 不动.
   */
  readonly deliveredAt: number | null

  // ── 改判 G (2026-11-30, detail view): everything the row's accordion needs.
  // Read side only — the writer document (foldAlertInbox / alert-inbox.json)
  // keeps byte-identical shape; reportOf just publishes more of what it holds. ──
  /** 起: first observed attempt of the family. */
  readonly startedAt: number
  /** 止: archive stamp (null while open) — `endedAt ?? lastAt` closes the window. */
  readonly endedAt: number | null
  /** 次数: failure observations folded into this family (`count`'s source fact). */
  readonly attempts: number
  /** 消耗: summed failure tokens. */
  readonly tokens: number
  /** 影响会话数: `sessionIds.length` (bounded count; the id list stays on disk). */
  readonly sessionCount: number
  /** 自愈方式: `auto` / `relay` / `manual`; null while unresolved. */
  readonly heal: string | null
  /** 超时升级 flag (改判 C: retired, always false — published for shape parity). */
  readonly escalated: boolean
  /** 结论回填: pointer to the conclusion doc / board row; null until backfilled. */
  readonly resolution: { readonly at: number; readonly ref: string; readonly note?: string } | null
}

export interface AlertInboxReport {
  /** Epoch ms of the inbox document's last content change (0 until the first flip). */
  readonly at: number
  /** Unread, unarchived entries — the badge count (未处理数). */
  readonly unread: number
  /** Of those, entries past the 2-cooldown escalation window (超时未确认; never disappears). */
  readonly escalated: number
  /** Every entry in the document, archived included (mailbox history length). */
  readonly total: number

  /**
   * The two columns' union: every unread entry plus every entry whose `lastAt`
   * falls in the trailing 24h, sorted `lastAt` descending (改判 A: 24h is a
   * VIEW window, never a storage bound — older read entries simply slide out).
   */
  readonly entries: readonly AlertInboxEntryView[]
}

/** One swept Session's facts exactly as that sweep traversal read them. */
export interface SessionHealthRow {
  readonly id: SessionId
  /** The live Session registry still resolved this id. */
  readonly live: boolean
  /** The projection channel (attention, durable outcome) was readable this tick. */
  readonly projected: boolean
  readonly running: boolean
  /** The objective blocked-on-the-user kind; absent when none was active. */
  readonly attention?: SessionAttentionKind
  /** The durable last turn ended in failure. */
  readonly failed: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A Session became visible or its Agent was created or disposed.
     * Consumers upsert the summary and replace its current running and availability state.
     * @mode emit
     * @param summary - current list row for the Session.
     */
    'api-session/added'(summary: SessionSummary): void
    /**
     * A Session left the live Host registry.
     * @mode emit
     * @param sessionId - removed Session identity.
     */
    'api-session/removed'(sessionId: SessionId): void
    /**
     * One Agent changed running state, a Session's objective attention fold refreshed,
     * or the archive-seal verdict on the row refreshed (seal-light-host-state-1109 裁点2A).
     * @mode emit
     * @param sessionId - Agent and Session identity.
     * @param running - whether the Agent is running.
     * @param attention - the Session's objective blocked-on-the-user kind while one is
     *   active ('question' = an unanswered durable ask); absent otherwise. Card-free:
     *   every connected client renders it the same way regardless of which view is open.
     *   `null` is the positional placeholder a frame carries when it has a seal but no
     *   attention (an explicit `undefined` arg is not lossless JSON — arg2 crash
     *   precedent, 2026-10-31); listeners fold `null` to absent.
     * @param seal - the Session's latest archive-seal verdict while the registering
     *   unit holds one; the argument is omitted entirely (old frame shape) when the
     *   Host holds no verdict, so an absent arg reads as "no verdict" rather than a
     *   schema break. Re-sent by the 15s sweep for every published Session.
     */
    'api-session/status'(
      sessionId: SessionId,
      running: boolean,
      attention?: SessionAttentionKind | null,
      seal?: SessionSealState,
    ): void
    /**
     * One 安康位 sweep audit (collab step2 §4.3, step4b 接力批2 件C5): the
     * heartbeat sweep's same traversal folds its Session set into the
     * three-invariant reconciliation (总数 = 各态和 / 无未分类 / 无读不到) and
     * publishes this frame every cadence — no sequence number, no replay, so
     * a client that stops hearing it flags the shield itself unreadable
     * (step3 §5.2 自指 fail-closed). Global: no Session resource; Sessions
     * appear only as issue witnesses.
     * @mode emit
     * @param report - the audit verdict over the sweep's Session set.
     */
    'api-session/health'(report: SessionHealthReport): void
    /**
     * One user-authored durable message advanced Session list activity.
     * @mode emit
     * @param sessionId - addressed Session identity.
     * @param updatedAt - durable message time used for list ordering.
     */
    'api-session/activity'(sessionId: SessionId, updatedAt: number): void
    /**
     * One Agent failed outside a durable turn position.
     * @mode emit
     * @param sessionId - Agent and Session identity.
     * @param message - user-safe failure chain.
     */
    'api-session/error'(sessionId: SessionId, message: string): void
  }
}

/** JSON-compatible projection value accepted by list consumers. */
export type SessionProjectionValue = JsonValue

/** Application metadata returned by the serving desktop for one file. */
export type SessionWorkspacePathApplication = NativeFileApplication

/**
 * Web question plugin, browser half: QuestionComposer registered as a
 * selector-routed entry of the conversation-declared composer chain, plus the
 * `question` dictionaries. The selector narrows the owner's currency to the
 * question carrier (matched prop), and the whole behavior surface rides the
 * carrier (domain encoding in contract/slots.ts PendingQuestion); copy rides
 * the standard locale seat. Export discipline: packages/client/AGENTS.md.
 *
 * One entry, three presentations (ask-panel-retire-1127 + ask-native-input-1128):
 * the composer chain's selector routes a `plan-review` intent to the plan
 * decision card and an `approval` intent to its option decision card, and
 * DECLINES every other (intent-less) request — the resident composer, the
 * ordinary chat input, then keeps the seat, so typing a message and sending it
 * IS the answer (① 表现层完全用普通 input，底层做适配). The plain send is
 * diverted back through the `questionAnswerSink` face this plugin provides:
 * the provider assembles the BAD_ANSWER batch and calls `pending.answer()`.
 *
 * The answer field (option card alike) joins the shared '/' trigger pipeline
 * on the `answer` surface: this plugin binds each Session's controller into
 * the injected `answerTriggers` face (track / keyboard arbitration / insert
 * target) and declares the `conversation.composer.overlay` slot whose entries
 * render the candidate menu (registered by ui-input-trigger) above the card.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { InboxWireState } from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ComposerChainProps, QuestionAnswerSink, SubmitAttachment, SubmitOutcome } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PendingInteractionPublisher } from '@deepseek-ai/dsh-client-ui-session/client'
import type { TypertClientEventListener } from '@deepseek-ai/dsh-typert-protocol'
import type { AskUserQuestionAnswerAttachmentSource, AskUserQuestionAnswerContentPart, AskUserQuestionItem, PendingUserQuestion, UserQuestionProjectionView } from '@deepseek-ai/dsh-user-questions/types'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the slash-pipeline service face resolved as `inputTriggers`.
import type { InputTriggerServiceContract } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { UserQuestionPanels } from '@deepseek-ai/dsh-client-ui-tool/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { composerEnterDisplay, composerEnterGestures, type ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import { installInputAudit, recordInputAuditEvent } from '@deepseek-ai/dsh-client-ui-primitives'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import {
  createWaterfallRequest, PendingQuestion,
  type AnswerTriggerSurface, type QuestionAnswer, type QuestionRpcChannel,
} from './contract/slots.ts'
import { createQuestionDraftStore } from './draft-store.ts'
import { QuestionComposer, intentSurfaceOf } from './QuestionComposer.tsx'
import { answeredQuestionDefinition, queuedQuestionReplyDefinition, questionReplyDefinition } from './question-reply.ts'
import { QuestionReplyView } from './QuestionReplyView.tsx'
import { en, ja, es, fr, de, ru, pt, zh, type QuestionKey } from './locales.ts'

export type {
  AnswerTriggerSurface, PendingQuestion, PlanReview, QuestionAnswer, QuestionComposerProps, QuestionWait,
} from './contract/slots.ts'
export type { QuestionKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The question composer's copy. */
    question: QuestionKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'question'

type QuestionListener = TypertClientEventListener<'user-questions/request'>
type ClientQuestionRequest = Parameters<QuestionListener>[0]
type ClientQuestionNext = Parameters<QuestionListener>[1]
type ClientQuestionAnswer = Awaited<ReturnType<QuestionListener>>

/**
 * Required services: Agent scopes, Remote Events, Session UI, Slot registry,
 * conversation nodes, copy, and the slash pipeline the answer field joins.
 * `uiSession.sessionStatus` is the dotted-path status table the plain-send
 * divert (`questionAnswerSink`) reads — a separate service gate from `uiSession`,
 * so it must be listed here or the read throws `without inject`.
 */
export const inject = [
  'sessions', 'remote', 'remote.userQuestions', 'uiSession', 'uiSession.sessionStatus', 'slots', 'locale', 'uiConversation', 'inputTriggers',
]

/** One card and the composer seat it moves in and out of. */
interface QuestionCard {
  readonly pending: PendingQuestion
  /** Withdraw the panel from the composer seat; the request stands and stays answerable. */
  readonly hide: () => void
  /** Publish the panel last, so it wins the seat against any other pending question. */
  readonly reveal: () => void
  /** Drop the card for good: the projection no longer lists its call. */
  readonly remove: () => void
  /** Track forwarded requests through claim opening and waterfall settlement. */
  readonly trackRequest: (completion: Promise<void>) => () => void
  /** Whether the forwarded request is still opening or waiting for settlement. */
  readonly hasRequest: () => boolean
}

/**
 * Cards published to the Session pending-interaction registry, keyed by
 * `PendingQuestion.key`. A tool-call-keyed card is shared by the forwarded
 * waterfall and the Session projection.
 *
 * A card outlives its seat. Closing the panel only unpublishes it, which keeps
 * the request answerable from its tool call row, so this registry — not the
 * pending-interaction registry — decides when a request is over.
 */
class QuestionCards {
  readonly #cards = new Map<string, QuestionCard>()

  constructor(private readonly publish: PendingInteractionPublisher<PendingQuestion>) {}

  byCallId(sessionId: SessionId, callId: string): QuestionCard | undefined {
    return this.#cards.get(PendingQuestion.keyOf(sessionId, callId))
  }

  /** Observable state for one card while the registry owns it. */
  source(key: string): PendingQuestion | undefined {
    return this.#cards.get(key)?.pending
  }

  values(): readonly QuestionCard[] {
    return [...this.#cards.values()]
  }

  /** Keys of every card registered for one Session. */
  keysFor(sessionId: SessionId): readonly string[] {
    return this.values().filter(card => card.pending.sessionId === sessionId).map(card => card.pending.key)
  }

  /**
   * Return the card of a tool call, creating and publishing it when absent.
   * A request without a call id always gets a fresh card.
   */
  ensure(sessionId: SessionId, questions: readonly AskUserQuestionItem[], callId: ToolCallId | undefined): QuestionCard {
    if (callId !== undefined) {
      const existing = this.byCallId(sessionId, callId)
      if (existing !== undefined) return existing
    }
    return this.#create(new PendingQuestion(sessionId, questions, callId, () => this.keysFor(sessionId)))
  }

  /** Publish one carrier into the composer seat and register the card that owns it. */
  #create(pending: PendingQuestion): QuestionCard {
    const requests = new Set<Promise<void>>()
    const delegate = async (): Promise<void> => {
      pending.delegate()
      await Promise.all(requests)
    }
    // Republishing is how a revealed card reaches the seat: the registry keeps
    // the last entry of equal precedence, and it rejects a duplicate key.
    let unpublish: (() => void) | undefined = this.publish(pending, delegate)
    const card: QuestionCard = {
      pending,
      hide: () => {
        unpublish?.()
        unpublish = undefined
      },
      reveal: () => {
        unpublish?.()
        unpublish = this.publish(pending, delegate)
      },
      remove: () => {
        /* v8 ignore next -- a card leaves the registry once; no caller holds a card the registry already replaced. */
        if (this.#cards.get(pending.key) !== card) return
        this.#cards.delete(pending.key)
        pending.close()
        unpublish?.()
        unpublish = undefined
      },
      trackRequest: (completion) => {
        requests.add(completion)
        return () => { requests.delete(completion) }
      },
      hasRequest: () => requests.size > 0,
    }
    pending.attachSeat({ hide: card.hide })
    this.#cards.set(pending.key, card)
    return card
  }

  /**
   * Show the panel of one answerable tool call.
   * @param sessionId - Session the tool call belongs to.
   * @param callId - `ask_user_question` call whose panel to show, as its
   * transcript row spells it.
   * @returns whether a card for that call is still answerable.
   */
  reveal(sessionId: SessionId, callId: string): boolean {
    const card = this.byCallId(sessionId, callId)
    if (card === undefined) return false
    card.reveal()
    return true
  }

  /**
   * Hand every live waterfall back at plugin teardown. The pending-interaction
   * registry only drains what it currently holds, and a hidden card is not in
   * it, so its Host request would wait for its own abort instead.
   */
  dispose(): void {
    for (const card of this.values()) {
      card.pending.delegate()
      card.remove()
    }
  }
}

/** Present one forwarded request through its card until the waterfall settles. */
async function answerQuestion(
  ctx: ClientContext,
  owner: ClientContext,
  request: ClientQuestionRequest,
  next: ClientQuestionNext,
  cards: QuestionCards,
): Promise<ClientQuestionAnswer> {
  const sessionId = ctx.sessions.scopeOf(owner)
  if (sessionId === undefined) return next()
  const callId = request.wait?.callId
  const card = cards.ensure(sessionId, request.questions, callId)
  const claimLifetime = new AbortController()
  const claimSignal = request.signal === undefined ? claimLifetime.signal
    : AbortSignal.any([claimLifetime.signal, request.signal])
  let claim: ReturnType<typeof ctx.remote.userQuestions.attachWait> | undefined
  let claimEnded: Promise<never> | undefined
  let delegateRequest: (() => void) | undefined
  const releaseClaim = request.wait?.timed === true && callId !== undefined
    ? ctx.effect(() => {
      claim = ctx.remote.userQuestions.attachWait(sessionId, callId, claimSignal)
      return async () => {
        delegateRequest?.()
        claimLifetime.abort()
        claim?.dispose()
        if (claimEnded !== undefined) await Promise.allSettled([claimEnded])
      }
    }, 'ui-user-questions: foreground claim')
    : undefined
  const completed = Promise.withResolvers<void>()
  const finishRequest = card.trackRequest(completed.promise)
  try {
    const iterator = claim?.[Symbol.asyncIterator]()
    const opening = iterator === undefined ? undefined : await iterator.next()
    if (opening?.done === true) return await next()
    const waterfall = createWaterfallRequest(
      opening === undefined ? undefined : Date.now() + opening.value.remainingMs,
      claimSignal,
      (channel) => { card.pending.detachWaterfall(channel) },
    )
    // Cancellation may win between the first claim frame and this continuation.
    // The request has already settled, so its channel must never reach the card.
    if (claimSignal.aborted) return await waterfall.result
    delegateRequest = () => { waterfall.channel.delegate() }
    card.pending.attachWaterfall(waterfall.channel)
    if (iterator !== undefined) {
      claimEnded = (async () => {
        await iterator.next()
        throw new Error('the foreground question wait ended')
      })()
    }
    try {
      return await (claimEnded === undefined ? waterfall.result : Promise.race([waterfall.result, claimEnded]))
    } catch (error) {
      if (waterfall.isDelegation(error)) {
        await releaseClaim?.()
        return await next()
      }
      throw error
    }
  } finally {
    if (releaseClaim === undefined) claimLifetime.abort()
    else if (claimEnded === undefined) await releaseClaim()
    else {
      // The Host closes the claim after accepting the waterfall outcome.
      // A local return precedes transmission and cannot release that claim.
      void Promise.allSettled([claimEnded]).then(() => { void releaseClaim() })
    }
    // A blocking request without a call id is not in the projection; its card ends with its waterfall.
    if (callId === undefined) card.remove()
    completed.resolve()
    finishRequest()
  }
}

/**
 * Mirror answerable calls onto cards. A submitted reply in the durable Inbox
 * removes the editable card until the reply is admitted or discarded.
 */
function publishContinuedQuestions(ctx: ClientContext, cards: QuestionCards): () => void {
  const sessions = ctx.sessions
  const stopProjections = new Map<SessionId, () => void>()

  const unwrap = <T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }
  const rpcFor = (sessionId: SessionId, callId: ToolCallId): QuestionRpcChannel => ({
    answer: async (answer, sources) => unwrap(await ctx.remote.userQuestions.answer(sessionId, callId, answer, sources)),
  })

  const reconcile = (): void => {
    const snapshot = sessions.list.getSnapshot()
    const bound = new Map(Object.values(snapshot.byId).flatMap((summary) => {
      const binding = sessions.binding(summary.id)
      return binding === undefined ? [] : [[summary.id, binding] as const]
    }))
    for (const [sessionId, stop] of stopProjections) {
      if (bound.has(sessionId)) continue
      stop()
      stopProjections.delete(sessionId)
    }
    for (const [sessionId, binding] of bound) {
      if (stopProjections.has(sessionId)) continue
      const stopQuestions = binding.session.projections.faceOf('userQuestions').subscribe(reconcile)
      const stopInbox = binding.session.projections.faceOf('inbox').subscribe(reconcile)
      stopProjections.set(sessionId, () => { stopQuestions(); stopInbox() })
    }
    const rows = new Map<string, { sessionId: SessionId; row: PendingUserQuestion }>()
    for (const [sessionId, binding] of bound) {
      const projected = binding.session.projections.faceOf('userQuestions').getSnapshot() as
        UserQuestionProjectionView | undefined
      const inbox = binding.session.projections.faceOf('inbox').getSnapshot() as InboxWireState | undefined
      const queued = new Set<string>()
      for (const message of [...(inbox?.['next-step'] ?? []), ...(inbox?.['next-turn'] ?? [])]) {
        if (typeof message !== 'object' || message === null || Array.isArray(message)) continue
        const source = message.source
        if (typeof source !== 'object' || source === null || Array.isArray(source)) continue
        if (source.kind === 'user-question-reply' && typeof source.callId === 'string') queued.add(source.callId)
      }
      for (const row of projected?.active ?? []) {
        if (row.state === 'continued' && queued.has(row.callId)) continue
        rows.set(PendingQuestion.keyOf(sessionId, row.callId), { sessionId, row })
      }
    }
    for (const { sessionId, row } of rows.values()) {
      if (row.state === 'continued') {
        const card = cards.ensure(sessionId, row.questions, row.callId)
        card.pending.attachRpc(rpcFor(sessionId, row.callId))
        card.pending.setState('continued')
        continue
      }
      cards.byCallId(sessionId, row.callId)?.pending.setState('open')
    }
    for (const card of cards.values()) {
      if (card.pending.callId === undefined
        || rows.has(card.pending.key)
        || card.hasRequest()
        || card.pending.hasWaterfall()) continue
      card.remove()
    }
  }

  reconcile()
  const stopList = sessions.list.subscribe(reconcile)
  return () => {
    stopList()
    for (const stop of stopProjections.values()) stop()
    stopProjections.clear()
  }
}

/**
 * BAD_ANSWER assembly, the one source both plain-send faces share
 * (ask-native-input-1128's card divert and ask-divert-restart-1213's
 * parked-receipt settle): every question exactly once; a single question
 * carries the text as its `custom`; a batch lifts it to the batch-level
 * `note` and leaves one empty entry per question; a blank draft fills
 * neither text field, so the batch stays the skip shape. Attachment
 * sources record on a single-question batch only (image bytes), matching
 * the Host's single-question materialization rule (ask-attach-producer-1212).
 * @param questions - the call's question items, exactly as the card shows them.
 * @param text - the sent draft, verbatim.
 * @param attachments - the send's serialized attachments, if any: encoded
 *   images and file-upload receipts, read for `sources` and handed on as `content`.
 * @param content - the wire parts the divert puts ON the answer itself
 *   (ask-answer-attachments-1216): the Host resolves and admits them onto the
 *   message carrying the answer text, so the send stays ONE message and no
 *   ordinary message follows it. The parked settle passes none — its message
 *   is already admitted and already carries them, so admitting them a second
 *   time would duplicate the attachments on the reply.
 * @returns the batch and its wire-only attachment sources.
 */
function assemblePlainAnswer(
  questions: readonly AskUserQuestionItem[],
  text: string,
  attachments?: readonly SubmitAttachment[],
  content?: readonly AskUserQuestionAnswerContentPart[],
): { answer: QuestionAnswer; sources: readonly AskUserQuestionAnswerAttachmentSource[] | undefined } {
  const [first] = questions
  const blank = text.trim() === ''
  const answers = questions.length === 1 && first !== undefined
    ? [{ id: first.id, selected: [], ...(blank ? {} : { custom: text }) }]
    : questions.map(item => ({ id: item.id, selected: [] }))
  const answer: QuestionAnswer = {
    answers,
    ...(questions.length === 1 || blank ? {} : { note: text }),
    ...(content === undefined || content.length === 0 ? {} : { content }),
  }
  const sources: readonly AskUserQuestionAnswerAttachmentSource[] | undefined =
    attachments !== undefined && questions.length === 1 && first !== undefined
      ? attachments.flatMap(item => item.type === 'image'
        ? [{ type: 'image' as const, mediaType: item.mediaType, data: item.data, ...(item.name === undefined ? {} : { name: item.name }) }]
        : [])
      : undefined
  return { answer, sources }
}

/**
 * Client plugin body: register the `question` dictionaries, the question
 * composer into the composer chain, and the late-reply conversation node.
 * Zero business face — data and verbs live on the matched carrier; t rides
 * the standard locale seat.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-user-questions: dictionaries')
  // Input-level audit (input-action-audit-1230): the read-only pre-send action
  // sampler observes the whole document; this plugin owns the ask answer
  // paths — the surface the audit blind spot was born on — so it carries the
  // mount. The disposer rides the plugin lifetime.
  ctx.effect(
    () => {
      // Node-environment suites (browser-plugin) apply this plugin without a
      // DOM; the sampler is a browser-only surface, so there is nothing to
      // install and the effect resolves to a no-op disposer.
      if (typeof document === 'undefined') return () => undefined
      return installInputAudit(document)
    },
    'ui-user-questions: input audit',
  )
  // The answer field consumes the shared composer gesture pair; its advance
  // row joins the shortcut reference from the same bindings, so the panel
  // shows what the keys actually do instead of leaving them to experiment.
  // The selection and paging pairs are not composer gestures, so they join as
  // literal rows below.
  ctx.inject(['shortcuts'], (scope) => {
    const t = ctx.locale.bind(NS)
    scope.effect(() => scope.shortcuts.registerFixed({
      id: 'fixed.question-advance' as ShortcutCommandId, label: () => t('shortcut.advance'),
      keys: scope.shortcuts.describeBinding(composerEnterDisplay.submit).keys,
      bindings: composerEnterGestures.submit, group: 'input',
    }), 'ui-user-questions: fixed question advance')
    // FORK dsh-local (ask-ref-rows-1117, 2026-11-17 E 批): the card's own
    // selection and paging keys are declared literally for the Ctrl+/
    // reference (fixed.slash precedent) — Enter/Space press the focused
    // option, PageUp/PageDown walk the questions and never submit. Plain
    // Enter is the newline gesture's physical binding (same key, contextual
    // meaning), so the code literal stays inside the gesture authority.
    scope.effect(() => scope.shortcuts.registerFixed({
      id: 'fixed.question-select' as ShortcutCommandId, label: () => t('shortcut.select'),
      keys: ['Enter', 'Space'],
      bindings: [...composerEnterGestures.newline, { code: 'Space', modifiers: [] }], group: 'input',
    }), 'ui-user-questions: fixed question select')
    // FORK dsh-local (ask-ctrl-arrow-nav-1123): the option walk moved onto
    // Ctrl+↑/↓ (the card's parallel-ring gesture, QuestionComposer frame
    // keydown) — the reference row advertises the modified pair the same
    // literal way, platform-presented through the binding authority, and the
    // fixed bindings reserve Ctrl+↑/↓ from editable commands. The menus
    // 'move' row keeps the bare ↑/↓ codes in another group; no registry
    // command is added.
    const describeRing = (code: 'ArrowUp' | 'ArrowDown'): readonly string[] =>
      scope.shortcuts.describeBinding({ code, modifiers: ['control'] }).keys
    scope.effect(() => scope.shortcuts.registerFixed({
      id: 'fixed.question-option-nav' as ShortcutCommandId, label: () => t('shortcut.optionNav'),
      keys: [...describeRing('ArrowUp'), ...describeRing('ArrowDown')],
      bindings: [{ code: 'ArrowUp', modifiers: ['control'] }, { code: 'ArrowDown', modifiers: ['control'] }], group: 'input',
    }), 'ui-user-questions: fixed question option nav')
  })
  const questionDraftStore = createQuestionDraftStore()
  const inputTriggers = ctx.get('inputTriggers') as InputTriggerServiceContract
  const sessions = ctx.sessions
  // Optional lookup rather than a cordis inject: an embedded conversation
  // surface without a Sidebar must still mount the composer, and its cards
  // fall back to showing the folded file path instead of a dead button.
  const sidebar = ctx.get('sidebarRight')
  /**
   * Bind one Session's answer-surface face to its trigger controller. The
   * composer entry injects once per Session binding — exactly when the
   * takeover can render — and resolves eagerly there, mirroring the slot
   * injects that resolve the same controller; without a resolvable Session
   * (the no-session path, and direct spec fixtures) the face is inert.
   * @param sessionId - Session the takeover renders for, or undefined.
   * @returns the answer field's pipeline face.
   */
  const answerSurfaceFor = (sessionId: SessionId | undefined): AnswerTriggerSurface => {
    const actx = sessionId === undefined ? undefined : sessions.scope(sessionId)
    const controller = actx === undefined ? undefined : inputTriggers.sessionOf(actx)
    return {
      attach: insert => controller?.attachAnswer(insert) ?? (() => undefined),
      track: (draft, caret, tier, draftRev) => {
        controller?.track(draft, caret, { tier }, draftRev, 'answer')
      },
      arbitrate: (key, composing) => controller?.arbitrate(key, composing) ?? 'pass',
    }
  }
  const registerPendingInteraction = ctx.uiSession.registerPendingInteraction<PendingQuestion>(
    pending => pending.kind === 'plan-review' ? 2 : 1,
  )
  const cards = new QuestionCards(registerPendingInteraction)
  ctx.effect(() => () => { cards.dispose() }, 'ui-user-questions: cards')
  const disposePanels = ctx.reflect.provide('userQuestionPanels', {
    reveal: (sessionId, callId) => cards.reveal(sessionId, callId),
  } satisfies UserQuestionPanels)
  ctx.effect(() => disposePanels, 'ui-user-questions: answer panels')
  /**
   * The plain-send divert (ask-native-input-1128): the conversation hub reads
   * this before the ordinary message path, so a typed-and-sent draft while an
   * intent-less question owns the Session IS that question's answer. Assembly
   * stays here, on the presentation side — the BAD_ANSWER contract itself
   * (one entry per question, batch text as `note`) is untouched. The draft's
   * attachments ride ON the answer (ask-answer-attachments-1216), so the
   * message that carries the answer text carries them too and no ordinary
   * message follows this send; a blank draft here is an attachments-only
   * send: it records the skip shape rather than an empty-string text field.
   */
  const disposeAnswerSink = ctx.reflect.provide('questionAnswerSink', {
    answer: async (sessionId: SessionId, text: string, attachments?: readonly SubmitAttachment[]): Promise<SubmitOutcome | null> => {
      const pending = ctx.uiSession.sessionStatus.getSnapshot().get(sessionId)?.pendingInteraction
      if (!(pending instanceof PendingQuestion)) return null
      // The card presentations keep their own answer surface; only the
      // resident composer's plain send is diverted.
      if (intentSurfaceOf(pending.questions).kind !== 'native') return null
      const { answer, sources } = assemblePlainAnswer(pending.questions, text, attachments, attachments)
      // The external-store render can lag the carrier as a continued call
      // re-arms: read the channel answer() uses in this same event turn.
      const channel = pending.snapshot().channel
      try {
        await pending.answer(answer, sources)
        if (channel === 'rpc') await pending.dismiss().catch(() => undefined)
        return { kind: 'success' }
      } catch (cause: unknown) {
        return { kind: 'error', text: cause instanceof Error ? cause.message : String(cause) }
      }
    },
    settleParked: async (sessionId: SessionId, text: string, attachments?: readonly SubmitAttachment[]): Promise<boolean> => {
      // ask-divert-restart-1213: the admission receipt already proved the
      // Host holds an unsettled ask (`parked:'user-question'`), while the
      // card this client rebuilds from the push-fed projection face has not
      // arrived yet — the plain-send divert declined, so the first reply
      // parked as an ordinary message the A+ gate holds with no answer to
      // follow. Read the Host's exact projection — the same fold the gate
      // gates on — and settle that ask with this send's text, so the first
      // reply IS the answer. Assembly and batch contract are the divert's
      // own (`assemblePlainAnswer`); the gate and `answer()` validation
      // stay untouched.
      try {
        const projected = await ctx.remote.session.projections({ sessionId })
        if (!projected.ok) return false
        const value = projected.value
        // A migration cut carries cache hints rather than an answerable
        // fold, and an absent Session answers nothing.
        if (value === null || value.kind !== 'sequenced') return false
        const row = value.values.userQuestions?.active.find(item => item.state === 'continued')
        // Only a `continued` call answers through this remote — the
        // foreground `open` window belongs to the card's waterfall path —
        // and plan-review/approval keep their own card: a plain send never
        // answers them (the divert's own native-surface gate, applied here).
        if (row === undefined || intentSurfaceOf(row.questions).kind !== 'native') return false
        // No `content` on this batch (ask-answer-attachments-1216): the parked
        // message was admitted by the ordinary prompt path and already carries
        // these parts on its own face, so putting them on the reply too would
        // admit them a second time — duplicate attachments on one message.
        const { answer, sources } = assemblePlainAnswer(row.questions, text, attachments)
        // Input-level audit marker (input-action-audit-1230): the parked
        // settle submits through the Remote directly, bypassing
        // PendingQuestion.answer — record this attempt too (read-only).
        recordInputAuditEvent({ kind: 'send-attempt', source: 'parked', sessionId })
        const result = await ctx.remote.userQuestions.answer(sessionId, row.callId, answer, sources)
        return result.ok
      } catch {
        // Best effort: the parked message stays admitted and the gate still
        // holds the turn; the next send reads its own parked receipt and
        // retries the same settle.
        return false
      }
    },
  } satisfies QuestionAnswerSink)
  ctx.effect(() => disposeAnswerSink, 'ui-user-questions: answer sink')
  ctx.effect(() => publishContinuedQuestions(ctx, cards), 'ui-user-questions: continued questions')
  ctx.slots.inject('conversation.composer', () => ctx.slots.register(
    {
      name: 'conversation.composer',
      /**
       * The one intent fork at the seat (ask-panel-retire-1127 D3 +
       * ask-native-input-1128): plan-review and approval elect their own card;
       * every other (intent-less) pending question DECLINES here, so the
       * owner's fallback — the resident composer, the ordinary chat input —
       * keeps the seat and a plain send is diverted back as the answer.
       */
      select: ({ pendingInteraction }: ComposerChainProps): PendingQuestion | null => {
        if (!(pendingInteraction instanceof PendingQuestion)) return null
        return intentSurfaceOf(pendingInteraction.questions).kind === 'native' ? null : pendingInteraction
      },
      locale: NS,
      store: questionDraftStore,
      inject: (sessionId: SessionId | undefined) => ({
        keyedHooks: { questionCard: (key: string) => cards.source(key) },
        answerTriggers: answerSurfaceFor(sessionId),
        ...(sessionId === undefined || sidebar === undefined
          ? {}
          : {
            openAttachment: (path: string): void => {
              const cwd = sessions.list.getSnapshot().byId[sessionId]?.cwd
              sidebar.openResource(fileAddressFor(sessionId, cwd, path))
            },
          }),
      }),
      children: {
        'conversation.plan-review.actions': { kind: 'list', scope: 'session' },
        // The card clips its own scroll, so the answer field's slash menu
        // renders through an anchor the flow seats outside the card.
        'conversation.composer.overlay': { kind: 'list', scope: 'session' },
      },
    },
    QuestionComposer,
  ))
  ctx.uiConversation.events.register(questionReplyDefinition)
  ctx.uiConversation.events.register(answeredQuestionDefinition)
  // Queued replies render from their durable inbox splice (ask-answer-immediate-1212).
  ctx.uiConversation.events.register(queuedQuestionReplyDefinition)
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'question-reply',
    locale: NS,
  }, QuestionReplyView))
  ctx.remote.$on('user-questions/request', function (request, next) {
    return answerQuestion(ctx, this, request, next, cards)
  })
}

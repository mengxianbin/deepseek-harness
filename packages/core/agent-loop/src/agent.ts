/**
 * Default Agent driver over queued turns and step-boundary input. Every request
 * is derived from the session log.
 * @module dsh-agent-loop/agent
 */

import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  DeferredClaimState,
  ModelSelection,
  ModelSelectionProjectionState,
  InboxTarget,
  InboxState,
  PreClaimDecision,
  PreStepDecision,
  RequestErrorAction,
} from '@deepseek-ai/dsh-agent'
import { AgentModel, agentEvents, assembleContextFor, installDegradationNotice, isBlankToolCallRejection } from '@deepseek-ai/dsh-agent'
import type { ContextFormed, GenerateOptions, LlmCallConfig, Message, PreparedLlmCall } from '@deepseek-ai/dsh-llm'
import {
  LlmError,
  boundContextSummary,
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createUserMessage,
  errorChain,
  markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import { assertNever, deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { EpochHeader, RequestContext, Session, SessionId, SessionSeq, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import { canonicalHeader, headerEquals, ToolCallRecovery } from '@deepseek-ai/dsh-session'
import { renderContextSections } from '@deepseek-ai/dsh-system-prompt'
import type { PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import { ToolActivationError, ToolBatchExecutionError } from '@deepseek-ai/dsh-tools'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { ReactLoopInbox } from './inbox.ts'
import { noteDispatch } from './dispatch-journal.ts'
import { RuntimeContextProjection } from './runtime-context.ts'
import { AssistantStreamAttempt } from './assistant-stream.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'in-band-recovery': { kind: 'in-band-recovery' } & ContextFormed
  }
}

/**
 * In-band re-send ceiling for one step (degrade-expand-1225 闸B). Both causes
 * are bounded and both fall back to the pre-existing `turn/end kind=error`.
 *
 * B1 (provider repetition truncation) takes the harness's own bounded
 * transient-retry ceiling — `DEFAULT_MAX_RETRIES = 5`
 * (`packages/llm/llm/src/retry-policy.ts`) — so a response the provider
 * refused to finish for repeating gets the same budget as an eligible
 * transient failure. B2 (blank tool-call refusal) keeps the blank-call
 * guard's own `Cap = 1` philosophy (防连环空烧): the rejected row never
 * enters the log, so a second told round carries no new information.
 */
const REPETITION_RESEND_LIMIT = 5
const BLANK_CALL_RESEND_LIMIT = 1

/**
 * The repetition marker mimo 官方 API ships inside the failure message
 * (`Provider finish_reason: repetition_truncation`, code `PI_AI_ERROR`).
 * Matched on the message alone so no other failure code or wording changes
 * hands (零碰其他 error 类型语义).
 */
const REPETITION_TRUNCATION_RE = /repetition_truncation/

/** Model-facing text of the B1 in-band notice: why the attempt was dropped and what to do. */
const REPETITION_NOTICE = '[harness] The provider cut your previous response off because it repeated itself '
  + '(finish_reason: repetition_truncation). Rewrite your answer from scratch and do not repeat the earlier content.'

/** Model-facing text of the B2 in-band notice: the refused row never entered the transcript. */
const BLANK_CALL_NOTICE = '[harness] Your last response was rejected before it entered the transcript: '
  + 'a tool-call block carried a blank tool-call id. Resend the call with a non-empty id.'

/** Projected facts consumed by this driver; registration stays with the factory. */
interface LoopProjections {
  /** Current model selection, including pending changes. */
  readonly modelSelection: () => ModelSelectionProjectionState
  /** Current queued and claimed input. */
  readonly inbox: () => InboxState
  /**
   * FORK deferredClaim (D6/E3): claims parked on a virgin surface before the
   * previous process died. Optional so test doubles that never persist a defer
   * event can omit it; the factory's production path always supplies it.
   */
  readonly deferredClaim?: () => DeferredClaimState
}

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | {
    kind: 'maintenance'
    abort: AbortController
    lastTurn: number
    wakeRequested: boolean
  }
  | { kind: 'running'; abort: AbortController; turn: number; step: number; wakeRequested: boolean }

type StepEndReason = Extract<TurnEndReason, { kind: 'completed' | 'max-tokens' }>

type PreparedStep =
  | { kind: 'reject'; gate?: string }
  | {
    kind: 'enter'
    messages: UserMessage[]
    startsRequestSeries?: true
    assembly: PromptAssembly
    selection: Readonly<ModelSelection>
    /** Admission shared by the step's declarations and dispatch; the turn disposes it after the step. */
    toolSet: ResolvedToolSet
  }

/** Remove adapter-derived values before plugins propose the next request config. */
function requestProposal(header: EpochHeader): LlmCallConfig {
  if (header.adapterDefaults === undefined) return header.config
  const proposal = { ...header.config }
  if (header.adapterDefaults.reasoningEffort === true) delete proposal.reasoningEffort
  if (header.adapterDefaults.maxTokens === true) delete proposal.maxTokens
  return proposal
}

/**
 * Read the cause `cancel()` passed when aborting a loop-owned signal, copying
 * only the fields `turn/end` records. The live reason stays the caller's
 * object, and Node's fetch assigns a `stack` onto it that `Session.append`
 * would either log or reject as data JSON cannot hold.
 * @param signal - a turn or maintenance signal this loop owns.
 * @returns the copied cause, or undefined while the signal is still live.
 */
function abortedCancelCause(signal: AbortSignal): AgentCancelCause | undefined {
  if (!signal.aborted) return undefined
  // `cancel()` is the only aborter of the signals this loop owns.
  const cause = signal.reason as AgentCancelCause
  switch (cause.kind) {
    case 'user':
      // R2: `entry` is the durable stop-entry record; absence keeps the
      // pre-entry record shape so old sessions replay unchanged.
      return cause.entry === undefined ? { kind: 'user' } : { kind: 'user', entry: cause.entry }
    case 'parent':
    case 'disposed':
      return { kind: cause.kind }
    case 'hook':
      return { kind: 'hook', reason: cause.reason }
    /* v8 ignore next -- cancel accepts the closed AgentCancelCause union */
    default:
      return assertNever(cause)
  }
}

/** Drives one session through turn and step boundaries. */
export class ReactLoopAgent implements Agent {
  readonly model: AgentModel
  readonly inbox: ReactLoopInbox
  private phase: Phase
  private activityDone: Promise<void> = Promise.resolve()

  /** The agent-scoped registration boundary; the lifecycle owner unwinds it after the driver exits. */
  readonly scope: Scope
  readonly ctx: Context

  /** Fused dispatcher, built once in the constructor so hot-path dispatches never allocate. */
  private readonly dispatch: AgentEventDispatch

  /** Whether this loop instance has appended its initial/resume request anchor. */
  private requestHeaderLogged = false
  /** Surface generation at attachment or the preceding built request. */
  private requestSurfaceGeneration: number
  private readonly runtimeContext: RuntimeContextProjection
  /** Process-local revision of assistant frames for this attached Session. */
  private assistantStreamRevision = 0
  private assistantAttemptCounter = 0
  /** Identities fully frozen by this loop; weak references do not retain replaced history. */
  private readonly frozenMessages = new WeakSet<Message>()
  /**
   * The parked `agent/created` dispatch (registry startup-barrier mode),
   * registered by publication instead of being awaited there. The first turn
   * joins it — bounded — before claiming input, so SessionStart-class context
   * injection stays ahead of the first LLM request (S1 fork patch).
   */
  private startupBarrier: Promise<void> | undefined
  /** Whether the first turn already joined (or released from) the startup barrier. */
  private startupBarrierJoined = false
  /**
   * Input this turn claimed out of the durable inbox but has not yet recorded
   * as `user/message`. The claim removes it from the projection immediately,
   * while materialization waits behind several abortable awaits (prompt
   * assembly, the pre-step waterfall, request preparation); an abort landing in
   * that window would otherwise drop the message from the transcript AND the
   * queue. `turn()`'s closing path flushes this residue, and a resolved
   * pre-step decision replaces it (a `reject` or an empty rewrite deliberately
   * discards it, matching the gate semantics those decisions encode).
   */
  private unrecordedClaim: UserMessage[] = []
  /**
   * Claimed input deferred across turns: written when the session's surface is
   * still empty (no `system/message` committed yet). Appending a user message
   * there would displace the system prompt from surface node 0, so the residue
   * waits until the next `step()` has committed the system head, then
   * materializes ahead of that step's own input. Survives a process restart
   * or fork seed: the same push writes an `agent/claim-deferred` record, and
   * this field is re-seeded from the `deferredClaim` projection on construction
   * (idempotent by id — a claim whose `user/message` already committed folds
   * away before construction reads it).
   */
  private deferredClaim: UserMessage[] = []

  constructor(
    private loopCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
    projections: LoopProjections,
    lastTurn: number,
    private readonly lifetimeSignal: AbortSignal,
  ) {
    this.requestSurfaceGeneration = session.surface.contentGeneration
    this.dispatch = agentEvents(loopCtx, this)
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
    this.model = new AgentModel(projections.modelSelection, session, options)
    this.inbox = new ReactLoopInbox(projections.inbox, session, this.dispatch)
    this.phase = { kind: 'idle', lastTurn }
    // Restart/fork restoration: claims deferred before the previous process
    // died are the projection's pending set (records without a materializing
    // `user/message`), so the next step can commit them behind the system head.
    this.deferredClaim = [...(projections.deferredClaim?.().messages ?? [])]
    this.runtimeContext = new RuntimeContextProjection(this.ctx, session)
    // Single assembly point: every loop agent (web/tui/acp/headless/subagent)
    // gets the blank tool-call degradation notice; listeners ride this scope.
    installDegradationNotice(this.ctx, session)
  }

  get status(): AgentStatus {
    return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running'
  }

  /** Commit a phase and publish its externally visible status transition. */
  private setPhase(next: Phase): void {
    const previousStatus = this.status
    this.phase = next
    const status = this.status
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status })
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    // Waking input cannot join an aborted activity, so it starts the next turn.
    // Captured before the insertion so a reentrant cancel from a splice observer cannot reclassify it.
    const wakingAfterAbort = wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target
    this.inbox.splice(resolvedTarget, Infinity, 0, [message])
    if (wakeup) this.wakeDriver(wakingAfterAbort)
  }

  followup(input: UserMessage): void {
    this.send(input, 'next-turn', true)
  }

  steer(input: UserMessage): void {
    this.send(input, 'next-step', true)
  }

  inject(input: UserMessage): void {
    this.send(input, 'next-step', false)
  }

  /**
   * Register the parked creation dispatch this driver must join before its
   * first turn (registry startup-barrier mode). Publication calls this
   * instead of awaiting the `agent/created` listeners on the create path, so
   * a slow SessionStart hook no longer delays session creation. Undefined
   * (barrier mode off): the first turn keeps its synchronous start.
   * @param barrier - settlement of this agent's serial creation dispatch.
   */
  setStartupBarrier(barrier: Promise<void> | undefined): void {
    this.startupBarrier = barrier
  }

  /**
   * Join the startup barrier once, ahead of the first turn's claim and prompt
   * assembly, so `agent.inject` context from a SessionStart-class listener is
   * still claimed into the first LLM request. Bounded by the loop's
   * `startupBarrierTimeoutMs` (hooks.json `timeout` semantic): on expiry the
   * turn proceeds with a warn — a hung hook must not block the first turn
   * forever, at the cost that a listener still in flight may miss this
   * request. Cancellation aborts the wait immediately and propagates the
   * turn's abort reason.
   */
  private async awaitStartupBarrier(signal: AbortSignal): Promise<void> {
    const barrier = this.startupBarrier
    if (barrier === undefined) return
    const timeoutMs = this.loopCtx.agentLoop.config.startupBarrierTimeoutMs
    let releaseTimer!: () => void
    const timeout = new Promise<'timeout'>((resolve) => {
      const timer = setTimeout(() => { resolve('timeout') }, timeoutMs)
      releaseTimer = () => { clearTimeout(timer) }
    })
    const canceled = Promise.withResolvers<never>()
    const onAbort = (): void => { canceled.reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const outcome = await Promise.race([
        barrier.then(() => 'settled' as const),
        timeout,
        canceled.promise,
      ])
      if (outcome === 'timeout') {
        this.loopCtx.logger.warn(
          `agent "${this.id}": startup barrier still pending after ${timeoutMs}ms; `
          + 'first turn proceeds without it (a listener still in flight may miss this request)',
        )
      }
    } finally {
      releaseTimer()
      signal.removeEventListener('abort', onAbort)
    }
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    try {
      if (!options.keepInbox) this.inbox.clear()
    } finally {
      // Queue persistence must not prevent cancellation of admitted work.
      if (this.phase.kind !== 'idle') {
        if (!options.keepInbox) this.phase.wakeRequested = false
        this.phase.abort.abort(cause)
      }
    }
  }

  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`)
    const done = Promise.withResolvers<void>()
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
    }
    this.setPhase(maintenance)
    this.activityDone = done.promise
    return (async () => {
      try {
        return await job(maintenance.abort.signal)
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn })
        const cause = abortedCancelCause(maintenance.abort.signal)
        if (cause?.kind !== 'disposed' && maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver()
        done.resolve()
      }
    })()
  }

  /**
   * Start one driver, or latch its wake behind maintenance or an aborted
   * activity. A wake sent while idle always opens its turn boundary, even
   * when its message was cleared; only a latched replay is suppressed when
   * the queue no longer holds the wake.
   * @param wakeAfterAbort - the {@link send} classification, captured before
   *   the inbox insertion so a reentrant cancel cannot reclassify it.
   */
  private wakeDriver(wakeAfterAbort = false): void {
    if (this.lifetimeSignal.aborted) return
    if (this.phase.kind !== 'idle') {
      // Maintenance and aborted drivers cannot deliver the wake: latch it for
      // replay at convergence. Live drivers claim queued work themselves;
      // disposal never latches, so teardown waits on no model turn.
      const reason = abortedCancelCause(this.phase.abort.signal)
      if (reason?.kind !== 'disposed' && (this.phase.kind === 'maintenance' || wakeAfterAbort)) {
        this.phase.wakeRequested = true
      }
      return
    }
    const driver = Promise.withResolvers<void>()
    this.activityDone = driver.promise
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      wakeRequested: false,
    })
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject)
  }

  /**
   * Reopen the durable input a process resume found still queued. The queue
   * survives a restart but its wake does not: `send`'s latch and the
   * maintenance replay both live in this driver's phase, so a resumed session
   * would otherwise hold queued `next-step` / `next-turn` input until the next
   * message arrives to send one. Callers judge the queue first (the resume
   * path does, on the durable fold, before initialization) and pace the call
   * on the resume-wake ramp; an empty or since-drained queue opens no turn.
   */
  resumeWake(): void {
    if (this.inbox.hasPending) this.wakeDriver()
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
    } while (activity !== this.activityDone)
  }

  /** Report one failure at its live boundary, then preserve it for driver containment. */
  private throwError(error: unknown): never {
    const turn = this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn
    const step = this.phase.kind === 'running' ? this.phase.step : 0
    this.dispatch.emit('agent/error', { turn, step, error })
    throw error
  }

  private async kick(): Promise<void> {
    try {
      while (await this.turn()) {}
    } catch (_error) {
      // Reported failures and cancellation are contained at the driver boundary.
    } finally {
      /* v8 ignore next -- kick owns a running phase until this driver boundary */
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    }
  }

  private async preStep(target: InboxTarget, position: { turn: number; step: number }): Promise<PreparedStep> {
    /* v8 ignore next -- private callers establish the running phase before proposing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": pre-step outside running phase`)
    const signal = this.phase.abort.signal
    // Admission before the claim (`agent/pre-claim`): a park ends the turn
    // `blocked` while the peeked batch is still in the durable inbox, so the
    // wake that lifts the hold re-considers the very same messages — a park
    // holds, it never discards (contrast `reject` below, which does).
    // Sync by design: the default and the host gate both decide without
    // yielding, so the claim stays in this tick — only a listener that
    // returns a promise defers it.
    const admission = this.dispatch.waterfall(
      'agent/pre-claim',
      { pending: this.inbox.peek(target), ...position, signal },
      (): PreClaimDecision => ({ kind: 'open' }),
    )
    const decision = admission instanceof Promise ? await admission : admission
    if (decision.kind === 'park') {
      const gate = decision.gate === undefined ? {} : { gate: decision.gate }
      return { kind: 'reject', ...gate }
    }
    const claimed = this.inbox.claim(target, position.turn)
    // The claim already dropped these from the durable projection; track them
    // until `step()` records them so an abort can still flush them to the log.
    this.unrecordedClaim = [...claimed]
    const selection = this.model.current()
    if (selection === undefined) {
      throw new Error(`agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`)
    }
    const toolSet = await this.loopCtx.tools.resolve({ agent: this, modelSelection: selection, signal })
    try {
      const assembly = await this.loopCtx.systemPrompt.assemble({ ...assembleContextFor(this, signal), modelSelection: selection, toolSet })
      signal.throwIfAborted()
      const decision = await this.dispatch.waterfall(
        'agent/pre-step', { messages: claimed, ...position, signal, modelSelection: selection },
        (): Promise<PreStepDecision> => {
          const sections = renderContextSections(assembly)
          const context = this.runtimeContext.project(sections)
          return Promise.resolve<PreStepDecision>({
            kind: 'enter',
            messages: context === undefined ? claimed : [...claimed, context],
          })
        },
      )
      signal.throwIfAborted()
      if (decision.kind === 'reject') {
        // A gate that blocks the proposal discards it deliberately: nothing was
        // admitted, so the claimed input must NOT reach the transcript.
        this.unrecordedClaim = []
        toolSet.dispose()
        return decision
      }
      this.unrecordedClaim = [...decision.messages]
      return { ...decision, assembly, selection, toolSet }
    } catch (error: unknown) {
      toolSet.dispose()
      throw error
    }
  }

  /** Open one turn before claiming its first proposed step. */
  private async turn(): Promise<boolean> {
    if (this.phase.kind !== 'running') {
      this.throwError(new Error(`agent "${this.id}": turn without driver reservation`))
    }
    const phase = this.phase
    const { signal } = phase.abort
    signal.throwIfAborted()
    // Startup-barrier join (S1 fork patch): the parked creation dispatch must
    // settle — or hit its timeout bound — before this turn claims input, so a
    // late SessionStart-class injection is still claimed into the first step.
    // Only the first turn of this instance joins; a timeout-abandoned barrier
    // is not re-armed for later turns.
    if (!this.startupBarrierJoined) {
      this.startupBarrierJoined = true
      // No parked barrier (registry barrier mode off): skip the await so the
      // first turn keeps its synchronous start.
      if (this.startupBarrier !== undefined) {
        await this.awaitStartupBarrier(signal)
        signal.throwIfAborted()
      }
    }
    const turn = phase.turn + 1
    try {
      this.session.append('turn/start', { turn })
    } catch (error: unknown) {
      this.throwError(error)
    }
    phase.turn = turn
    let turnEnds: TurnEndReason | null = null
    let target: InboxTarget = 'next-turn'
    try {
      while (true) {
        signal.throwIfAborted()
        const step = phase.step + 1
        const decision = await this.preStep(target, { turn, step })
        if (decision.kind === 'reject') {
          turnEnds = decision.gate === undefined ? { kind: 'blocked' } : { kind: 'blocked', gate: decision.gate }
          return false
        }
        try {
          if (turnEnds && decision.messages.length === 0) break
          // A removed waking message or an enter decision rewritten to empty
          // still owns the initial turn boundary, but it spends no model call.
          if (phase.step === 0 && decision.messages.length === 0) {
            turnEnds = { kind: 'completed' }
            return false
          }
          signal.throwIfAborted()
          this.session.append('step/start', { turn, step })
          phase.step = step
          const toolRecovery = new ToolCallRecovery()
          const stopRecovery = this.ctx.on('session/event', (session, event) => {
            if (session === this.session) toolRecovery.observe(event)
          })
          try {
            // max-tokens is sticky: once any step hits the ceiling, later steps
            // that complete normally must not downgrade the turn outcome.
            const stepEnd = await this.step(decision)
            // max-tokens stays sticky: a later completed step must not
            // downgrade the turn outcome.
            if (turnEnds === null || turnEnds.kind !== 'max-tokens') turnEnds = stepEnd
          } catch (error: unknown) {
            try {
              for (const event of toolRecovery.results()) {
                this.session.append('tool/result', event.data, {
                  surfaceOp: 'append',
                  ...event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs },
                })
              }
            } catch (recoveryError: unknown) {
              throw new AggregateError([error, recoveryError], 'Step failed and its pending tool results could not be recorded', { cause: error })
            }
            throw error
          } finally {
            stopRecovery()
            this.session.append('step/end', { turn, step })
          }
        } finally {
          // Admission closes once the step's tool batch settles or no step opens.
          decision.toolSet.dispose()
        }
        signal.throwIfAborted()
        if (turnEnds && this.inbox.nextStep.length === 0) {
          await this.dispatch.serial('agent/turn-stopping', { turn, signal })
          signal.throwIfAborted()
        }
        if (turnEnds && this.inbox.nextStep.length === 0) break
        target = 'next-step'
      }
    } catch (error: unknown) {
      // A cause is present exactly while the signal is aborted.
      const cause = abortedCancelCause(signal)
      if (cause !== undefined) {
        turnEnds = { kind: 'aborted', reason: cause }
        throw error
      }
      // Every failure is structured: an `LlmError` keeps its facts, a tool
      // activation failure keeps its code, and anything else flattens to
      // `errorChain` text under the `UNKNOWN` code.
      turnEnds = {
        kind: 'error',
        error: error instanceof LlmError
          ? error.failure
          : { message: errorChain(error), code: error instanceof ToolActivationError ? error.code : 'UNKNOWN' },
      }
      this.throwError(error)
    } finally {
      // A claim that never reached `step()` must not vanish: the durable inbox
      // projection already dropped it, so an abort anywhere between
      // `inbox.claim()` and the `user/message` append would otherwise lose the
      // prompt from BOTH the queue and the log (the claim race). `reject` and an
      // empty rewrite clear the residue on purpose, so a blocked prompt still
      // never reaches the transcript.
      //
      // Mid-session (surface head already present) the claims are written back
      // immediately. While the surface is still virgin the loop reserves
      // surface node 0 for the system prompt (`SessionEventMap`
      // ['system/message'], asserted by `systemOf`/`request.system`), and on a
      // session whose first turn died before the first `system/message` commit
      // there is no position after the head yet — appending would displace it
      // for every later request. Those claims are instead written back behind a
      // synthetic step sandwich (α, G1': see the branch below), which makes the
      // aborted prompt visible at once; only a failed write parks them in
      // `deferredClaim` to materialize at the next step (D6 fallback).
      // `reject` and an empty rewrite clear the residue on purpose, so a
      // blocked prompt still never reaches the transcript.
      const stranded = this.unrecordedClaim
      this.unrecordedClaim = []
      let failure: unknown
      if (stranded.length > 0) {
        if (this.session.surface.nodes.length > 0) {
          try {
            for (const message of stranded) {
              this.session.append('user/message', message, { surfaceOp: 'append' })
            }
          } catch (error: unknown) {
            failure = error
          }
        } else {
          // Write the claims back at once behind a synthetic step sandwich
          // (α, G1'): `step/start → empty system head → step/end → claims`.
          // The empty head takes surface node 0 so later materialization no
          // longer displaces it, and the aborted prompt becomes visible in the
          // transcript immediately instead of waiting for the next successful
          // step(). The step number shares `phase.step + 1` with the loop above
          // (D-S1): a turn that already spent a balanced empty step must
          // synthesize the NEXT number, or the log reads back corrupted.
          let sandwich: (() => void) | undefined
          const written = new Set<UserMessage>()
          try {
            const synStep = phase.step + 1
            this.session.append('step/start', { turn, step: synStep })
            sandwich = () => this.session.append('step/end', { turn, step: synStep })
            this.session.append('system/message', { turn, step: synStep, message: createSystemMessage('') }, { surfaceOp: 'append' })
            sandwich()
            sandwich = undefined
            for (const message of stranded) {
              this.session.append('user/message', message, { surfaceOp: 'append' })
              written.add(message)
            }
          } catch (error: unknown) {
            // A failed sandwich write still parks the claims — memory first,
            // then the durable record — exactly like the write-back failure
            // above, and the failure itself is reported through `failure`.
            // Balance a step/start the failure may have left open first: an
            // unbalanced step would corrupt the read-back. Only claims that
            // never reached the log may park — one already written would
            // double (in-process at the next step, and across a restart
            // through the defer fold).
            try { sandwich?.() } catch { /* best effort: report the original failure below */ }
            failure = error
            const unwritten = stranded.filter(message => !written.has(message))
            this.deferredClaim.push(...unwritten)
            try {
              this.session.append('agent/claim-deferred', { turn, messages: unwritten }, { ignorable: true })
            } catch (fallbackError: unknown) {
              failure = new AggregateError([error, fallbackError], 'Turn claims could not be written back and the durable defer record failed too', { cause: fallbackError })
            }
          }
        }
      }
      try {
        // oxlint-disable-next-line typescript/no-non-null-assertion -- every exit assigns a turn ending
        this.session.append('turn/end', { turn, reason: turnEnds! })
      } catch (error: unknown) {
        failure = failure === undefined
          ? error
          : new AggregateError([failure, error], 'Turn could not be closed and its claimed input could not be recorded', { cause: error })
      }
      if (failure !== undefined) this.throwError(failure)
    }
    if (!this.inbox.hasPending) return false
    phase.abort = new AbortController()
    // A fresh controller makes a latch set on the old one stale: the live driver claims the queue itself.
    phase.wakeRequested = false
    phase.step = 0
    return true
  }

  private async step(decision: Extract<PreparedStep, { kind: 'enter' }>): Promise<StepEndReason | null> {
    /* v8 ignore next -- private callers establish the running phase before executing a step */
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": step outside running phase`)
    const { turn, step, abort: { signal } } = this.phase
    signal.throwIfAborted()

    const { assembly } = decision
    let firstAttempt = true
    // One bounded self-heal per step (2026-10-09 fork patch): a blank
    // tool-call id is rejected at the append site, so the poisoned
    // assistant/message never enters the log and re-issuing this step's
    // request is idempotent. Cap = 1 (防连环空烧); a second rejection now
    // goes back to the model in-band and is counted on the degradation
    // notice as before (degrade-expand-1225 闸B2), and only an exhausted
    // budget propagates into the unchanged error ending.
    let blankCallRetryUsed = false
    // Bounded in-band re-sends for the two 闸B causes, one counter each so a
    // repetition round can never spend the blank-call budget (or vice versa).
    let repetitionResends = 0
    let blankCallResends = 0
    while (true) {
      const { config, preparedCall } = await this.prepareRequest(turn, step, decision.selection, signal)
      const currentContext = this.loopCtx.systemPrompt.refreshContext(assembly, {
        ...assembleContextFor(this, signal), modelSelection: decision.selection,
      })
      const sections = renderContextSections(currentContext)
      const context = this.runtimeContext.project(sections)
      signal.throwIfAborted()
      const startsRequestSeries = firstAttempt && decision.startsRequestSeries === true
      let contextAdmitted = false
      // A retry writes only the rebuild that an intervening compaction requires.
      for (const { message, intent } of assembly.systemUpdates(!firstAttempt)) {
        this.session.append('system/message', { turn, step, message }, intent)
      }
      if (firstAttempt) {
        // The system head was committed above, so claims deferred while the
        // surface was virgin can take their position behind it (in claim
        // order) instead of displacing node 0.
        for (const message of this.deferredClaim) {
          this.session.append('user/message', message, { surfaceOp: 'append' })
        }
        this.deferredClaim = []
        for (const message of decision.messages) {
          if (message.source.kind === 'runtime-context') {
            if (context !== undefined && !contextAdmitted) {
              this.session.append('user/message', context, { surfaceOp: 'append' })
              contextAdmitted = true
            }
          } else {
            this.session.append('user/message', message, { surfaceOp: 'append' })
          }
        }
        // Materialized: an abort after this point must not record them twice.
        this.unrecordedClaim = []
      }
      if (context !== undefined && !contextAdmitted) {
        this.session.append('user/message', context, { surfaceOp: 'append' })
      }
      firstAttempt = false
      const request = this.buildRequest(config, preparedCall, assembly.tools, { turn, step }, startsRequestSeries, signal)
      const live = new AssistantStreamAttempt(
        this.session.id,
        ++this.assistantAttemptCounter,
        () => ++this.assistantStreamRevision,
        turn,
        step,
        (frame) => { this.dispatch.emit('agent/assistant-stream', { frame }) },
      )
      // Dispatch journal (death-obs-strengthen-1230): one millisecond-stamped
      // line before the request leaves the process — the "last action before
      // death" record no exit hook can recover after a hard kill. Fire-and-
      // forget, fail-open, zero timers, zero synchronous writes.
      noteDispatch({
        sessionId: this.session.id,
        turn,
        step,
        provider: request.provider,
        model: request.model,
        attempt: this.assistantAttemptCounter,
      })
      let started = false
      try {
        const stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request)
        signal.throwIfAborted()
        live.start()
        started = true
        for await (const chunk of stream) {
          signal.throwIfAborted()
          live.push(chunk)
        }
        signal.throwIfAborted()
      } catch (error: unknown) {
        if (!started) throw error
        try {
          if (signal.aborted) {
            const content = live.interruptedBlocks()
            if (content.length > 0) {
              live.settle('assistant/message', () => this.session.append('assistant/message', {
                turn,
                step,
                message: createAssistantMessage({
                  content,
                  source: {
                    provider: request.provider,
                    model: request.model,
                    ...live.replayState === undefined ? {} : { replayState: live.replayState },
                  },
                }),
                interrupted: true,
                ...live.usage === undefined ? {} : { usage: live.usage },
                stream: live.stream,
              }, { surfaceOp: 'append' }).seq)
            } else {
              live.settle(
                'assistant/attempt',
                () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
              )
            }
          } else {
            live.settle(
              'assistant/attempt',
              () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
            )
          }
        } catch (settlementError: unknown) {
          throw new AggregateError(
            [error, settlementError],
            'Assistant stream failed and its durable settlement was rejected',
            { cause: error },
          )
        }
        throw error
      }
      // Durable assistant row of this attempt: the blank-reject guard below
      // may re-issue only while it is unset (a refused row never enters the
      // log), and it flips the moment the append commits. Held as an object
      // property so the flip inside settle's append callback stays visible to
      // type analysis (a `let` binding reads as narrowed-to-false and trips
      // no-unnecessary-condition).
      const rowCommitted = { assistant: false }
      try {
        const finish = live.finish
        if (finish.kind === 'error' || finish.kind === 'aborted') {
          live.settle(
            'assistant/attempt',
            () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
          )
          const action = await this.dispatch.waterfall(
            'agent/request-error', {
              turn,
              step,
              provider: request.provider,
              failure: finish.failure,
              retryPolicy: preparedCall?.retryPolicy,
              signal,
            },
            () => Promise.resolve<RequestErrorAction>(undefined),
          )
          signal.throwIfAborted()
          if (action?.kind !== 'retry') {
            // 闸B1 (degrade-expand-1225): a repetition-truncated response is
            // model output the provider refused to finish, so telling the model
            // and re-sending carries strictly more information than dying here.
            // The provider's own retry policy already had its chance above; only
            // the repetition marker is re-sent, only while the bounded budget
            // lasts, and every other failure keeps the pre-existing throw.
            if (finish.kind === 'error'
              && repetitionResends < REPETITION_RESEND_LIMIT
              && REPETITION_TRUNCATION_RE.test(finish.failure.message)) {
              repetitionResends += 1
              this.appendInBandNotice(REPETITION_NOTICE, 'provider repetition_truncation: rewrite requested')
              continue
            }
            throw LlmError.fromFailure(finish.failure)
          }
          continue
        }

        const message = createAssistantMessage({
          content: live.blocks(),
          source: {
            provider: request.provider,
            model: request.model,
            ...live.replayState !== undefined ? { replayState: live.replayState } : {},
          },
        })
        live.settle(
          'assistant/message',
          () => {
            const seq = this.session.append('assistant/message', {
              turn,
              step,
              message,
              ...live.usage === undefined ? {} : { usage: live.usage },
              stream: live.stream,
            }, { surfaceOp: 'append' }).seq
            rowCommitted.assistant = true
            return seq
          },
        )
        if (finish.kind === 'max-tokens') return { kind: 'max-tokens' }

        const toolCalls = message.content.filter(block => block.type === 'tool-call')
        if (toolCalls.length === 0) return { kind: 'completed' }
        const maxParallelToolCalls = this.loopCtx.agentLoop.config.maxParallelToolCalls.get()
        try {
          const result = await this.loopCtx.tools.execute({
            calls: toolCalls, signal, agent: this, log: { turn, step },
            maxParallelToolCalls, toolSet: decision.toolSet,
          })
          for (const context of result.additionalContexts) {
            this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context])
          }
          return result.concluded ? { kind: 'completed' } : null
        } catch (error: unknown) {
          if (!(error instanceof ToolBatchExecutionError)) throw error
          for (const context of error.partial.additionalContexts) {
            this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [context])
          }
          throw error.cause
        }
      } catch (error: unknown) {
        if (!live.ended) live.abandon()
        if (isBlankToolCallRejection(error)) {
          if (!blankCallRetryUsed) {
            // J1 assertion (dual-review 2026-10-09, pinned 2026-10-24): a blank
            // tool-call rejection can only originate at the assistant/message
            // append site, which refuses the poisoned row before it enters the
            // log — that is what makes the re-issue below idempotent. Once the
            // row has committed, no later append on this attempt can still raise
            // it: the post-commit path (executeToolCalls) replays call ids the
            // append site already proved nonempty. Re-issuing here would commit
            // a second assistant row for the same step, so fail loudly instead.
            if (rowCommitted.assistant) {
              throw new Error(
                `agent "${this.id}": blank tool-call rejection after the assistant row committed (turn ${turn}, step ${step}): re-issuing would commit a second assistant row for the same step (rejection: ${String(error)})`,
              )
            }
            // The rejected row is not in the log (append refused it), so the
            // retry rebuilds the exact same request from durable history — the
            // model gets one fresh chance to emit a well-formed tool call.
            blankCallRetryUsed = true
            continue
          }
          // 闸B2 (degrade-expand-1225): the single silent re-issue is spent, so
          // this refusal used to propagate into `turn/end kind=error`. L1 still
          // refuses the row loudly (zero fallback above); the refusal now also
          // goes back to the model in-band and is counted on the existing
          // degradation-notice channel — the same `agent/error` the notice has
          // always listened to (77af366e8b), so no second counter exists. The
          // post-commit J1 case and an exhausted budget keep the raw throw.
          if (!rowCommitted.assistant && blankCallResends < BLANK_CALL_RESEND_LIMIT) {
            blankCallResends += 1
            this.dispatch.emit('agent/error', { turn, step, error })
            this.appendInBandNotice(BLANK_CALL_NOTICE, 'blank tool-call id rejected: resend requested')
            continue
          }
        }
        throw error
      }
    }
  }

  /**
   * Commit one durable in-band notice the model reads on the re-sent request
   * instead of the turn ending in `kind: 'error'` (degrade-expand-1225 闸B).
   * It rides the same user-message surface every other injected notice uses
   * (the degradation notice, the runtime-context snapshot), so `deriveMessages`
   * hands it to the model on the very next buildRequest.
   * @param text - the model-facing explanation of why the attempt was dropped.
   * @param summary - one-line account shown without expanding the row.
   */
  private appendInBandNotice(text: string, summary: string): void {
    this.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'in-band-recovery', form: 'notice', summary: boundContextSummary(summary) },
    }), { surfaceOp: 'append' })
  }

  /** Resolve request config for the step's selection and bind its adapter before admitting model-visible input. */
  private async prepareRequest(
    turn: number,
    step: number,
    selection: Readonly<ModelSelection>,
    signal: AbortSignal,
  ): Promise<{ config: LlmCallConfig; preparedCall?: PreparedLlmCall }> {
    const { session } = this

    // A loop instance seeds output controls from its options until it logs its
    // own header; later steps re-resolve marked defaults.
    const maxTokens = this.options.maxTokens
    const persisted: Partial<LlmCallConfig> = this.requestHeaderLogged
      // oxlint-disable-next-line typescript/no-non-null-assertion -- the instance logged the header it now folds
      ? requestProposal(session.requestHeader()!)
      : maxTokens === undefined ? {} : { maxTokens }
    const { provider: _provider, model: _model, reasoningEffort: _effort, ...controls } = persisted
    const seedConfig = deepFreeze(structuredClone({ ...controls, ...selection }))
    const proposedConfig = await this.dispatch.waterfall(
      'agent/request', { turn, step, signal },
      () => Promise.resolve(seedConfig),
    )
    signal.throwIfAborted()
    if (proposedConfig.provider !== selection.provider || proposedConfig.model !== selection.model) {
      throw new Error(`agent "${this.id}": agent/request proposed "${proposedConfig.provider}/${proposedConfig.model}" after step preparation fixed "${selection.provider}/${selection.model}"; use agent.model.select() before step preparation`)
    }
    if (proposedConfig.reasoningEffort !== selection.reasoningEffort) {
      throw new Error(`agent "${this.id}": agent/request proposed reasoning effort "${proposedConfig.reasoningEffort ?? 'adapter default'}" after step preparation fixed "${selection.reasoningEffort ?? 'adapter default'}"; use agent.model.select() before step preparation`)
    }
    let config: LlmCallConfig
    let preparedCall: PreparedLlmCall | undefined
    try {
      preparedCall = await this.loopCtx.llm.prepareCall(proposedConfig, signal)
      config = preparedCall.config
    } catch (error: unknown) {
      // Middleware may serve an unregistered route; terminal dispatch still requires an adapter.
      if (!(error instanceof LlmError) || error.code !== 'NO_ADAPTER') throw error
      config = proposedConfig
    }
    signal.throwIfAborted()
    return { config, ...preparedCall === undefined ? {} : { preparedCall } }
  }

  /** Log the resolved envelope and derive a frozen request from the admitted surface. */
  private buildRequest(
    config: LlmCallConfig,
    preparedCall: PreparedLlmCall | undefined,
    tools: GenerateOptions['tools'] & object,
    position: { turn: number; step: number },
    startsRequestSeries: boolean,
    signal: AbortSignal,
  ): GenerateOptions {
    const { session } = this
    const surfaceGeneration = session.surface.contentGeneration
    const header = canonicalHeader({
      config,
      ...preparedCall === undefined ? {} : { adapterDefaults: preparedCall.adapterDefaults },
      ...tools.length > 0 ? { tools } : {},
    })
    const baseline = this.session.requestHeader()
    const startsSeries = startsRequestSeries
      || this.requestSurfaceGeneration !== surfaceGeneration
    let headerSeq: SessionSeq | undefined
    if (!this.requestHeaderLogged) {
      // Compaction during the first resumed pre-step must still mark a new series.
      headerSeq = this.session.append('request/header', {
        header,
        reason: baseline === undefined ? 'initial' : 'resume',
        ...startsSeries ? { startsSeries: true } : {},
      }).seq
      this.requestHeaderLogged = true
    } else if (baseline === undefined || !headerEquals(baseline, header)) {
      headerSeq = this.session.append('request/header', {
        header,
        reason: 'change',
        ...startsSeries ? { startsSeries: true } : {},
      }).seq
    } else if (startsSeries) {
      this.session.append('request/header', { header, reason: 'series' })
    }
    if (baseline !== undefined && headerSeq !== undefined) {
      const previousNames = new Set(baseline.tools?.map(tool => tool.name))
      const currentNames = new Set(tools.map(tool => tool.name))
      const additions = tools.filter(tool => !previousNames.has(tool.name))
        .map(tool => ({ type: 'tool-addition' as const, toolName: tool.name }))
      const removals = (baseline.tools ?? []).filter(tool => !currentNames.has(tool.name))
        .map(tool => ({ type: 'tool-removal' as const, toolName: tool.name }))
      if (additions.length > 0 || removals.length > 0) {
        session.append('developer/message', {
          ...position,
          message: createDeveloperMessage({ source: { kind: 'tool-registry' }, content: [...additions, ...removals] }),
          ...additions.length > 0 ? { headerSeq } : {},
        }, { surfaceOp: 'append' })
      }
    }
    this.requestSurfaceGeneration = surfaceGeneration

    const contextWindow = preparedCall?.context?.contextWindow
    const systemPromptUpdate = preparedCall?.systemPromptUpdate
    const requestContext: RequestContext = {
      provider: config.provider,
      model: config.model,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...systemPromptUpdate === undefined ? {} : { systemPromptUpdate },
    }
    const previousContext = session.requestContext()
    if (previousContext?.provider !== requestContext.provider
      || previousContext.model !== requestContext.model
      || previousContext.contextWindow !== requestContext.contextWindow
      || previousContext.systemPromptUpdate !== requestContext.systemPromptUpdate) {
      session.append('request/context', requestContext)
    }
    signal.throwIfAborted()

    // canonicalHeader is shallow; append logs a detached snapshot, not these local values.
    deepFreeze(header)
    const boundaryMessages = session.deriveMessages()
    for (const message of boundaryMessages) {
      if (this.frozenMessages.has(message)) continue
      deepFreeze(message)
      this.frozenMessages.add(message)
    }
    Object.freeze(boundaryMessages)
    const request = markAgentLoopRequest(Object.freeze({
      ...header.config,
      messages: boundaryMessages,
      toolHistory: session.toolHistory(),
      ...header.tools !== undefined ? { tools: header.tools } : {},
      sessionId: this.session.id,
      signal,
    }))
    return request
  }
}

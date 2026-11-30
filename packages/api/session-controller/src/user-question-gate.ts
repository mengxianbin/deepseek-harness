/**
 * The controller's admission gate for unanswered ask cards (A+,
 * ask-nopass-lamp-1126): while the Session's `userQuestions` projection
 * still lists an unsettled card (`active`, `open` or `continued`), the loop
 * must not open a new round. A revive "continue", a round-end nudge, a
 * session-send dispatch, a queued user message, and a crash-resume retry all
 * propose their step through `agent/pre-claim` and park instead: nothing is
 * claimed, so the durable inbox keeps every message for the next wake to
 * reconsider — a park holds, it never discards.
 *
 * The only admission is a settling reply (`user-question-reply`) or a
 * projection with no active card left. The reply's own step runs because it
 * rides the admitted batch; claim order takes the whole next-step batch
 * ahead of the queued-turn head, so the reply's `user/message` settles the
 * card first and the parked work it queues follows in the same step — the
 * gate never deadlocks the answer that lifts it.
 */

import type { Context, Plugin } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-session'

/** Structural read of the registered `userQuestions` projection state; this host package never imports the registering unit. */
interface QuestionProjectionState {
  stateOf(session: unknown, key: string): unknown
}

/**
 * The gate as a plugin for `ctx.plugin(...)`: it loads once the projection
 * registry exists and unwinds with the controller's fiber. An absent or
 * unreadable block admits the step (`undefined` active = no card provable),
 * the same direction as a profile that never loads the ask tool, where no
 * card can exist either.
 */
export const UserQuestionGate: Plugin.Object<void> = {
  name: 'user-question-gate',
  inject: ['sessionProjections'],
  apply(ctx: Context): void {
    ctx.on('agent/pre-claim', (payload, next) =>
      payload.pending.length === 0
      || payload.pending.some(isQuestionReply)
        ? next()
        : unsettledQuestion(ctx, payload.agent)
          // Sync decision: the gate never yields, so an admitted claim stays
          // in the turn's opening tick exactly as without a gate.
          ? { kind: 'park' as const, gate: 'user-question' }
          : next())
  },
}

/**
 * Whether a pending message is the reply that settles one question card.
 *
 * Read structurally: `user-question-reply` is registered on `MessageSourceMap`
 * by the `dsh-user-questions/types` augmentation, which this package's
 * tsconfig does not reference — a direct `kind ===` comparison would not even
 * type-check here (same reasoning as the structural projection read below).
 * @param message - one pending user message.
 * @returns whether it carries the question-reply source kind.
 */
function isQuestionReply(message: UserMessage): boolean {
  const source = message.source as { readonly kind?: unknown } | undefined
  return source?.kind === 'user-question-reply'
}

/**
 * Whether the Agent's Session still projects an unsettled ask card.
 * The structural read mirrors the status `attention` frame's `attentionFor`
 * (same file, `index.ts`): active length is the objective fact, and `open`
 * and `continued` alike both hold the gate.
 * @param ctx - Host context.
 * @param agent - the Agent whose next step would claim.
 * @returns whether a card must settle before the round may open.
 */
export function unsettledQuestion(ctx: Context, agent: Agent): boolean {
  const projections = ctx.sessionProjections as unknown as QuestionProjectionState
  const state = projections.stateOf(agent.session, 'userQuestions') as {
    readonly questions?: { readonly active?: readonly unknown[] }
  } | undefined
  return state?.questions?.active !== undefined && state.questions.active.length > 0
}

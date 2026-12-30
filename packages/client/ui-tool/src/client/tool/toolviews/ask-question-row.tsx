import { IconQuestionOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent/types'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
// Also merges the userQuestions key into SessionProjectionMap for useProjection.
import type { AskUserQuestionAnswerItem, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'
// The recorded-argument reader, in its own leaf so this browser view can re-read
// a settled call's questions without inheriting the host fold's imports.
import { questionsOf } from '@deepseek-ai/dsh-user-questions/src/questions-parse.ts'
// The whole-log outline's ask reader (and its turnOutline key merge): the row's
// printed number is derived from the log, never from a surface this card owns.
// Source-leaf import (same shape as questions-parse.ts above): a browser bundle
// inlines the pure helper instead of requesting a shared module-table row.
import { askCardOrdinal, askQuestionRange } from '@deepseek-ai/dsh-session-turn-outline/src/client.ts'
import type { ToolCallViewProps } from '../../contract/slots.ts'
import { singleResultText } from '../models/raw-tool-call.ts'
import { toolRowModel } from '../models/tool-call-model.ts'
import { ToolRow } from '../components/ToolRow.tsx'
import { QuestionToolRow } from '../components/QuestionToolRow.tsx'
import { CONVERSATION_NS as NS } from '../../locale.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Answer records from result JSON; null when the result is malformed.
 * ask-panel-retire-1127: the record card is retired with the ask panel — the
 * batch still feeds the row's answered-count summary, while the readable
 * record lives in the row's input/output sections and the `question-reply`
 * conversation bubble.
 */
function answerBatchOf(text: string): { answers: AskUserQuestionAnswerItem[] } | null {
  const parsed = parseJson(text)
  if (!isRecord(parsed)) return null
  const answers = parsed.answers
  if (!Array.isArray(answers) || !answers.every(isRecord)) return null
  const entries: AskUserQuestionAnswerItem[] = []
  for (const answer of answers) {
    if (typeof answer.id !== 'string'
      || !Array.isArray(answer.selected)
      || !answer.selected.every(item => typeof item === 'string')
      || (answer.custom !== undefined && typeof answer.custom !== 'string')) return null
    entries.push({
      id: answer.id,
      selected: answer.selected,
      ...(answer.custom === undefined ? {} : { custom: answer.custom }),
    })
  }
  return { answers: entries }
}

/** Answers from a submitted steer that still awaits admission to a step. */
function queuedAnswerBatch(message: unknown, callId: string): { answers: AskUserQuestionAnswerItem[] } | null {
  if (!isRecord(message) || !Array.isArray(message.content)) return null
  // ask-answer-attachments-1216: the envelope is the FIRST text block — a
  // reply carrying attachments has its attachment blocks in front of it.
  const content = message.content.find(
    (item): item is { readonly type: 'text'; readonly text: string } =>
      isRecord(item) && item.type === 'text' && typeof item.text === 'string',
  )
  if (content === undefined) return null
  const parsed = parseJson(content.text)
  if (!isRecord(parsed) || parsed.kind !== 'answer_to_pending_question' || parsed.callId !== callId) return null
  return answerBatchOf(content.text)
}

/** No projection entry: the row renders its raw record without a question area. */
const NO_QUESTIONS: readonly AskUserQuestionItem[] = []

/** Answered-count summary of one recorded batch. */
function answeredCountSummary(answers: readonly AskUserQuestionAnswerItem[], t: AskQuestionRowProps['t']): string {
  const answered = answers.filter(answer => answer.selected.length > 0 || (answer.custom ?? '') !== '').length
  return t('ask.answered', { answered, total: answers.length })
}

/** Best-effort answered-count summary when strict batch parsing fails. */
function answeredSummary(text: string, t: AskQuestionRowProps['t']): string | null {
  const parsed = parseJson(text)
  if (!isRecord(parsed)) return null
  const answers = parsed.answers
  if (!Array.isArray(answers) || !answers.every(isRecord)) return null
  const answered = answers.filter(a =>
    (Array.isArray(a.selected) && a.selected.length > 0)
    || (typeof a.custom === 'string' && a.custom !== '')).length
  return t('ask.answered', { answered, total: answers.length })
}

/** Whether a successful tool result records a still-answerable timed question. */
function isPendingResult(text: string): boolean {
  const parsed = parseJson(text)
  return isRecord(parsed) && parsed.pending === true && typeof parsed.callId === 'string'
}

/** Injected panel verb for the row's own Session, filled by the optional panel provider. */
interface AskQuestionPanelInjected {
  /**
   * Show one call's answer panel in the composer.
   * @param callId - the row's own `ask_user_question` call.
   * @returns whether a panel for that call was there to show.
   */
  revealPanel: (callId: string) => boolean
  /**
   * Copy one option's label into the session's composer and put focus back
   * there — the click guides the text, it never submits (the plain send in
   * the input stays the answering entry, ask-native-input-1128).
   * @param label - the option's label text.
   * @returns whether the composer took the text (idle plain draft, nothing clobbered).
   */
  guideAnswer: (label: string) => boolean
}

type AskQuestionRowProps = ToolCallViewProps & PropsLocale<'conversation'> & InjectFace<AskQuestionPanelInjected>

/**
 * Summarizes a pending, answered, cancelled, or interrupted question set.
 * ask-panel-retire-1127: the transcript card and the read-only record panel
 * are retired — the row keeps its summary/state and falls back to the raw
 * input/output sections.
 * ask-pending-stem-1129 (修正①): an answerable call renders the readable
 * question row instead of an answer button — the ordinary chat input is the
 * answering entry: ask-native-input-1128 diverts a plain send into this
 * question's answer, so the injected `revealPanel` face stays registered (the
 * toolview declaration, 登记层) while this row no longer calls it.
 * ask-plain-panel-1130 (方案二): that readable ground now covers every ask
 * verdict, settled ones included, so the conversation body carries no IN/OUT
 * JSON before or after the answer — the raw record survives only as the
 * fallback for a call whose arguments nothing can read, and as what Inspect
 * opens.
 */
export function AskQuestionRow({
  callId, toolName, block, inspect, useDisclosure, useProjection, t, guideAnswer,
}: AskQuestionRowProps) {
  const model = toolRowModel(toolName, block)
  // The number this card prints: which Turn issued the call, and its place
  // among that Turn's asks (ask-card-number-1214). Read from the whole-log
  // outline, so compaction — a surface replace — cannot renumber a card the
  // reader has already matched to its question. The selection is an object,
  // so it carries its own equality: ui-renderer re-binds the selector hook
  // per render, and Object.is over a freshly built object would re-render
  // forever.
  const ordinal = useProjection(
    'turnOutline',
    view => (view === undefined ? undefined : askCardOrdinal(view, callId)),
    (a, b) => a?.turn === b?.turn && a?.ordinal === b?.ordinal,
  )
  // The number the reader points at each QUESTION with (ask-question-number-1216):
  // the card's span among its Turn's questions, derived from the same outline
  // at the same time. Same object-with-equality selector shape as above; a
  // span the outline cannot derive stays `undefined` and the row degrades to
  // the card ordinal.
  const range = useProjection(
    'turnOutline',
    view => (view === undefined ? undefined : askQuestionRange(view, callId)),
    (a, b) => a?.turn === b?.turn && a?.from === b?.from && a?.to === b?.to,
  )
  // The `userQuestions` projection lists exactly the timed calls that can still
  // take an answer — the running ones and the ones the agent continued past —
  // so it, not the recorded result, decides whether an answer is still on
  // offer. A recorded pending result stays recorded after the reply, the skip,
  // or the timeout lands, and a legacy blocking call is never listed; whether
  // the row can show a readable question ground at all is settled below, from
  // the projection first and the recorded arguments otherwise.
  const answerable = useProjection('userQuestions', view =>
    view?.active.some(row => row.callId === callId) ?? false)
  // The readable stem and options come from that same projection: its active
  // entry already carries the parsed question items, so the row never
  // re-reads the argument JSON for its human text (ask-pending-stem-1129).
  const projected = useProjection('userQuestions', view =>
    view?.active.find(row => row.callId === callId)?.questions)
  // A settled entry carries the answers but not the questions it settled with,
  // and a legacy call never enters the projection at all. Fall back to the
  // recorded arguments through the very reader the fold itself uses, so an
  // answered row shows the byte-identical stems it showed while it waited —
  // the panel is one unchanged object either way (ask-plain-panel-1130 方案二).
  const questions = projected ?? (model.bodyRaw === null
    ? NO_QUESTIONS
    : questionsOf(model.bodyRaw) ?? NO_QUESTIONS)
  // The same projection settles every answered timed call with its batch: the
  // one its own result carried, or the one a late reply carried after the
  // result recorded the timeout. A legacy call is never settled there, so its
  // answers come from its result text alone.
  const settled = useProjection('userQuestions', view =>
    view?.settled.find(row => row.callId === callId))
  // A continued call stays answerable until its steered reply is admitted.
  // Select the durable Inbox entry so the queued answers can keep the row's
  // summary accurate during that interval, including after a browser reconnect.
  const queuedReply = useProjection('inbox', (view) => {
    const matches = (message: unknown): boolean => {
      const source = isRecord(message) ? message.source : undefined
      return isRecord(source) && source.kind === 'user-question-reply' && source.callId === callId
    }
    return view?.['next-step'].find(matches) ?? view?.['next-turn'].find(matches)
  })
  // Composer verdicts settle the call as specific UserQuestionErrors
  // (ask_user_question handler): 'ASK_CANCELLED' is the user's own
  // dismissal of the set, 'ASK_ABORTED' is a turn interrupt landing while the
  // question was pending. Both name their verdict instead of the generic
  // failed shape, and the abort keeps the shared stopped (amber) semantics of
  // any other interrupted tool call.
  const code = 'kind' in block ? block.error?.code : undefined
  let summary = model.summary
  let state = model.state
  // Which verdict this call reached, and the one line under the options that
  // says so. ask-plain-panel-1130 (方案二): pending, settled, cancelled and
  // interrupted all keep the readable question ground — the question half is
  // one unchanged object either side of the answer, and no verdict puts IN/OUT
  // JSON back into the conversation body. Only a hard failure carrying no ask
  // verdict falls through to the plain row, where the record itself is the
  // content the reader came for.
  let questionRow = false
  let hint = t('ask.closedDetail')
  if (code === 'ASK_CANCELLED') {
    summary = t('ask.cancelled')
    state = 'ok'
    questionRow = true
    hint = t('ask.cancelledDetail')
  } else if (code === 'ASK_ABORTED') {
    summary = t('ask.interrupted')
    state = 'stopped'
    questionRow = true
    hint = t('ask.interruptedDetail')
  } else if (model.state === 'running') {
    summary = t('ask.waiting')
    questionRow = true
    hint = t('ask.waitingDetail')
  } else if (code === 'TOOL_OUTCOME_UNKNOWN' && (answerable || settled !== undefined)) {
    // Crash repair has no pending result text; the durable question projection
    // still knows whether the interrupted call can take a late answer.
    state = 'ok'
    questionRow = true
    if (answerable) {
      summary = t('ask.pending')
      hint = t('ask.pendingDetail')
    } else if (settled?.answers.length === 0) {
      summary = t('ask.closed')
    } else if (settled !== undefined) {
      summary = answeredCountSummary(settled.answers, t)
    }
  } else if ('kind' in block && model.state === 'ok') {
    const text = singleResultText(block)
    if (text !== undefined) {
      questionRow = true
      const pending = isPendingResult(text)
      if (pending && answerable) {
        summary = t('ask.pending')
        hint = t('ask.pendingDetail')
      } else if (pending && (settled === undefined || settled.answers.length === 0)) {
        summary = t('ask.closed')
      } else {
        // Answered either way: whether the answer beat the timeout is the
        // agent's pacing, not something a reader of the row has to reason
        // about, so a late-answered call reads exactly like an in-time one.
        // The projection's settled record wins over the result text.
        const answers = (settled !== undefined ? { answers: settled.answers } : answerBatchOf(text))?.answers ?? null
        summary = (answers === null ? null : answeredCountSummary(answers, t)) ?? answeredSummary(text, t) ?? model.summary
      }
    }
  }
  if (answerable && queuedReply !== undefined && questionRow) {
    // A queued reply already owns this call's answer: keep the summary accurate.
    // The ground stays put (ask-plain-panel-1130) — it carries no answer button
    // any more, so this row never offers a second submission to reject with
    // REPLY_QUEUED, and the admitted reply lands as its own bubble below.
    const batch = queuedAnswerBatch(queuedReply, callId)
    if (batch !== null) summary = answeredCountSummary(batch.answers, t)
    hint = t('ask.closedDetail')
  }
  // A row with nothing readable to show has no ground to render: an unreadable
  // or absent argument record leaves only the raw record itself to fall back on.
  if (questionRow && questions.length > 0) return (
    <QuestionToolRow t={t} summary={summary} state={state} inspect={inspect}
      questions={questions} hint={hint} ordinal={ordinal} range={range}
      answerable={answerable} guideAnswer={guideAnswer} />
  )
  return (
    <ToolRow
      useDisclosure={useDisclosure}
      t={t}
      variant={model.variant}
      toolName={toolName}
      icon={<IconQuestionOutlineRegular />}
      title={t(model.titleKey)}
      summary={summary}
      bodyRaw={model.bodyRaw}
      output={model.output}
      state={state}
      inspect={inspect}
    />
  )
}

/** Registers the ask-user-question conversation row. */
export const askQuestionToolview = {
  name: 'ask-question-toolview',
  inject: ['slots', 'sessions'],
  apply(ctx: Context): void {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
      name: 'tool.call.toolview', key: 'ask_user_question', locale: NS,
      // Read per click, not per render: a composition with no question UI
      // provides no panel, and the row then falls back to its own record.
      inject: (sessionId): AskQuestionPanelInjected => ({
        revealPanel: callId => ctx.get('userQuestionPanels')?.reveal(sessionId, callId) ?? false,
        // ask-answer-entry-guidance-1229: an answerable option click lands in
        // the composer, never on the wire — fill only while the input sits
        // idle (plain phase, empty draft: a draft already typed is the
        // reader's own text and is never clobbered), then return focus there
        // so the send key answers. Fail-open: no binding / busy phase → the
        // click does nothing rather than half-filling a submitting editor.
        guideAnswer: (label) => {
          const binding = ctx.sessions.binding(sessionId)
          const input = binding === undefined
            ? undefined
            : binding.ctx.get('conversation')?.input.for(binding.ctx)
          if (input === undefined) return false
          const snapshot = input.state.getSnapshot()
          if (snapshot.phase !== 'plain' || snapshot.draft.trim() !== '') return false
          input.setDraft(label)
          input.focus()
          return true
        },
      }),
    }, AskQuestionRow))
  },
}

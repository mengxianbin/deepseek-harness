/** Question-owned summary, readable question stem, and transcript disclosure. */
import { useCallback, useMemo, useState } from 'react'
import {
  DisclosureRow, IconInspectOutlineRegular, IconQuestionOutlineRegular, MarkdownText, TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'
import type { AskCardOrdinal, AskQuestionRange } from '@deepseek-ai/dsh-session-turn-outline/client'
import type { ToolRowProps } from './ToolRow.tsx'
import { markdownLabels } from '../models/primitive-labels.ts'
import css from './ToolRow.module.css'
import questionCss from './QuestionToolRow.module.css'

type QuestionToolRowProps = Pick<ToolRowProps, 't' | 'summary' | 'state' | 'inspect'> & {
  /** Human-readable items this call asked, whichever reader produced them. */
  readonly questions: readonly AskUserQuestionItem[]
  /** How the call ended and where its answer lives: the single line under the options. */
  readonly hint: string
  /** Where this call sits in its Turn, when the outline knows it: printed before the row title. */
  readonly ordinal: AskCardOrdinal | undefined
  /** The numbers this card's questions carry in their Turn, when the outline can derive them. */
  readonly range: AskQuestionRange | undefined
  /** Whether the live projection still takes an answer for this call. */
  readonly answerable: boolean
  /** Guide one option's label into the session composer; absent = no composer to guide into. */
  readonly guideAnswer?: (label: string) => boolean
}

/**
 * Render one ask as its readable question ground and nothing else: the stems
 * and options on their yellow panel, one closing line, then the quiet jump to
 * the trajectory record.
 *
 * ask-plain-panel-1130 (方案二): this panel is the row, before and after the
 * answer alike — the same parsed items render either way, so answering never
 * re-renders the question half. The IN/OUT card and its `ask-json-toggle-1130`
 * sub-toggle are gone with it: JSON no longer appears in the conversation body,
 * and the raw record stays reachable only through Inspect. The answer itself
 * is not repeated here — it lands once, in the `question-reply` bubble below
 * (ask-plain-panel-1130 rejects the duplicate card).
 *
 * ask-pending-stem-1129 (修正①③④⑤) still holds: no answer button — the
 * ordinary chat input's plain send is the answering entry
 * (ask-native-input-1128); background-only amber, never a
 * stroke; stems and options render through Markdown, unclipped; the row opens
 * by default so a stem reads without interaction, local state owning the
 * toggle so the stem survives a seat reset the disclosure hook would collapse.
 *
 * ask-answer-entry-guidance-1229: while the call is still answerable, each
 * option is a real button that copies its label INTO the composer and returns
 * focus there — it guides, it never submits, so the plain send stays the
 * answering entry and a stray click can't fire an answer. Not answerable →
 * the display-only chip it has always been (the blind spot this row closes:
 * a click on a div landed nowhere and the answer never left the browser).
 * @param props - Question transcript, readable items, closing line, and disclosure state.
 * @returns The question's summary, readable question area, and record jump.
 */
export function QuestionToolRow({
  t, summary, state, inspect, questions, hint, ordinal, range, answerable, guideAnswer,
}: QuestionToolRowProps) {
  const [open, setOpen] = useState(true)
  const toggle = useCallback(() => {
    setOpen(value => !value)
  }, [])
  const labels = useMemo(() => markdownLabels(t), [t])
  const expandable = questions.length > 0
  const shown = open && expandable
  // ask-card-number-1214: several asks look alike (the row title is always the
  // same words), so the card carries its within-Turn number ahead of the title —
  // the number the reader matches an answer against. ask-question-number-1216:
  // the reader addresses a QUESTION, so the title leads with the question span
  // (a one-question card prints the single number); a log the count never
  // reached falls back to the card ordinal, and a call with no outline record
  // at all keeps the title exactly as it was.
  const number = range !== undefined
    ? (range.from === range.to
      ? t('ask.questionOrdinal', { turn: range.turn, ordinal: range.from })
      : t('ask.cardRange', { turn: range.turn, from: range.from, to: range.to }))
    : (ordinal !== undefined
      ? t('ask.cardOrdinal', { turn: ordinal.turn, ordinal: ordinal.ordinal })
      : undefined)
  const title = number === undefined ? t('ask.rowTitle') : `${number} · ${t('ask.rowTitle')}`
  return (
    <div className={css.root} data-variant="others" data-tool="ask_user_question" data-state={state}>
      {state === 'running' && <span className={css.visuallyHidden}>{t('row.running')}</span>}
      <DisclosureRow
        rowClassName={css.row} leadingClassName={css.leading} titleClassName={css.title}
        chevronClassName={css.chevron} icon={<IconQuestionOutlineRegular />} title={title}
        running={state === 'running'} open={shown} expandable={expandable}
        keepContentWhenOpen onToggle={toggle}
        collapsedContent={summary !== '' && <>
          <span className={css.sep} aria-hidden />
          <span className={css.summary}><TextShimmer active={state === 'running'}>{summary}</TextShimmer></span>
        </>}
      >
        {shown && <div className={css.bodyWrap} data-question-tool>
          {/* The whole readable body: what was asked, then how it ended. No
              IN/OUT card sits above or inside it, so the stem never has to
              compete with JSON for the reader's eye. */}
          <div className={questionCss.area} data-question-area>
            {questions.map((item, index) => (
              <div key={item.id !== '' ? item.id : `q${index}`} className={questionCss.entry}>
                <div className={questionCss.stem}>
                  {/* ask-question-number-1216: the number rides ahead of the
                      stem it belongs to — the address a batch of look-alike
                      questions is pointed at. No derivable span, no badge. */}
                  {range !== undefined && (
                    <span className={questionCss.badge} data-question-badge>
                      {t('ask.questionOrdinal', { turn: range.turn, ordinal: range.from + index })}
                    </span>
                  )}
                  <MarkdownText text={item.question} labels={labels} />
                </div>
                {item.options !== undefined && item.options.length > 0 && (
                  <div className={questionCss.options}>
                    {item.options.map((option, optionIndex) => {
                      // ask-answer-entry-guidance-1229: an answerable option is
                      // a button — the click fills the composer (never submits:
                      // ask-native-input-1128 keeps the plain send as THE
                      // answering entry), so the answer stops dying on a
                      // display-only div. No live answer on offer → the
                      // read-only chip, exactly as before.
                      const guide = answerable && guideAnswer !== undefined
                        ? () => { guideAnswer(option.label) }
                        : undefined
                      const body = <>
                        <MarkdownText text={option.label} labels={labels} />
                        {option.description !== undefined && option.description !== '' && (
                          <MarkdownText text={option.description} labels={labels} />
                        )}
                      </>
                      return guide === undefined ? (
                        <div key={`${option.label}-${optionIndex}`} className={questionCss.option}>{body}</div>
                      ) : (
                        <button key={`${option.label}-${optionIndex}`} type="button"
                          className={`${questionCss.option} ${questionCss.optionGuide}`}
                          onClick={guide}>{body}</button>
                      )
                    })}
                  </div>
                )}
              </div>
            ))}
            {/* The one line that differs by verdict; the question half above
                it is the same DOM text before and after the answer. */}
            <div className={questionCss.hint} data-question-hint>{hint}</div>
          </div>
          {/* The record stays one click away: raw JSON is out of the body, not out of reach. */}
          {inspect !== undefined && <button type="button" className={css.inspectButton} onClick={inspect}>
            <IconInspectOutlineRegular />{t('row.inspect')}
          </button>}
        </div>}
      </DisclosureRow>
    </div>
  )
}

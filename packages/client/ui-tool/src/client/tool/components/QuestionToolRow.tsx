/** Question-owned summary, readable pending stem, and transcript disclosure. */
import { useCallback, useMemo, useState } from 'react'
import {
  DisclosureRow, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular,
  IconInspectOutlineRegular, IconQuestionOutlineRegular, MarkdownText, TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'
import type { ToolRowProps } from './ToolRow.tsx'
import { formatToolBody } from '../models/tool-call-model.ts'
import { markdownLabels } from '../models/primitive-labels.ts'
import css from './ToolRow.module.css'
import questionCss from './QuestionToolRow.module.css'

type QuestionToolRowProps = Pick<ToolRowProps,
  't' | 'summary' | 'bodyRaw' | 'output' | 'state' | 'inspect'> & {
    /** Human-readable items the `userQuestions` projection carries for this call. */
    readonly questions: readonly AskUserQuestionItem[]
  }

/**
 * Render a pending question without its answer button: the raw record first
 * (the tool row, above and outside the question area), then the readable
 * stem and options on their yellow ground.
 *
 * ask-pending-stem-1129 (A案 + 五条修正):
 * ① no answer button — the composer input panel is the answering entry, so
 *    the injected panel verb stays registered but this row never calls it;
 * ② tool row before question area, raw JSON kept outside the question area;
 * ③ deep-yellow ground for the question area, pale yellow for its options —
 *    background only, never a stroke;
 * ④ stems and options render through Markdown, unclipped;
 * ⑤ the row opens by default so a pending stem reads without interaction —
 *    local state owns the toggle, keeping the stem visible across seat resets
 *    the seat-bound disclosure hook would otherwise collapse it through.
 *
 * ask-json-toggle-1130: the raw record carries its own sub-toggle, collapsed
 * by default, so JSON and the readable question area no longer share one
 * switch — the stem stays up while the IN/OUT card waits behind its button.
 * @param props - Question transcript, readable items, and disclosure state.
 * @returns The question's summary, raw record, and readable question area.
 */
export function QuestionToolRow({
  t, summary, bodyRaw, output, state, inspect, questions,
}: QuestionToolRowProps) {
  const [open, setOpen] = useState(true)
  const [rawOpen, setRawOpen] = useState(false)
  const toggle = useCallback(() => {
    setOpen(value => !value)
    // Row boundaries reset the sub-toggle: reopening restores the default
    // (ask-json-toggle-1130) — the JSON waits again, the questions stay up.
    setRawOpen(false)
  }, [])
  const toggleRaw = useCallback(() => {
    setRawOpen(value => !value)
  }, [])
  const labels = useMemo(() => markdownLabels(t), [t])
  const expandable = bodyRaw != null || output != null || questions.length > 0
  const shown = open && expandable
  return (
    <div className={css.root} data-variant="others" data-tool="ask_user_question" data-state={state}>
      {state === 'running' && <span className={css.visuallyHidden}>{t('row.running')}</span>}
      <DisclosureRow
        rowClassName={css.row} leadingClassName={css.leading} titleClassName={css.title}
        chevronClassName={css.chevron} icon={<IconQuestionOutlineRegular />} title={t('ask.rowTitle')}
        running={state === 'running'} open={shown} expandable={expandable}
        keepContentWhenOpen onToggle={toggle}
        collapsedContent={summary !== '' && <>
          <span className={css.sep} aria-hidden />
          <span className={css.summary}><TextShimmer active={state === 'running'}>{summary}</TextShimmer></span>
        </>}
      >
        {shown && <>
          {/* Tool row first: the raw IN/OUT record stays above the question
              area and outside it, so the readable stem never reads as JSON.
              The record waits behind its own sub-toggle (default collapsed):
              the question area below never shares that switch. */}
          <div className={css.bodyWrap} data-question-tool>
            <button
              type="button"
              className={questionCss.rawToggle}
              data-question-raw-toggle
              aria-expanded={rawOpen}
              onClick={toggleRaw}
            >
              {rawOpen
                ? <IconChevronUpOutlineRegular className={questionCss.rawChevron} />
                : <IconChevronDownOutlineRegular className={questionCss.rawChevron} />}
              {t('row.input')} / {t('row.output')}
            </button>
            {rawOpen && <>
              <div className={css.ioCard}>
                {bodyRaw != null && <div className={css.ioSection}>
                  <span className={css.ioLabel}>{t('row.input')}</span>
                  <span className={css.ioText}>{formatToolBody('others', bodyRaw)}</span>
                </div>}
                {bodyRaw != null && output != null && <span className={css.ioDivider} aria-hidden />}
                {output != null && <div className={css.ioSection}>
                  <span className={css.ioLabel}>{t('row.output')}</span><span className={css.ioText}>{output}</span>
                </div>}
              </div>
              {inspect !== undefined && <button type="button" className={css.inspectButton} onClick={inspect}>
                <IconInspectOutlineRegular />{t('row.inspect')}
              </button>}
            </>}
          </div>
          {questions.length > 0 && (
            <div className={questionCss.area} data-question-area>
              {questions.map((item, index) => (
                <div key={item.id !== '' ? item.id : `q${index}`} className={questionCss.entry}>
                  <div className={questionCss.stem}>
                    <MarkdownText text={item.question} labels={labels} />
                  </div>
                  {item.options !== undefined && item.options.length > 0 && (
                    <div className={questionCss.options}>
                      {item.options.map((option, optionIndex) => (
                        <div key={`${option.label}-${optionIndex}`} className={questionCss.option}>
                          <MarkdownText text={option.label} labels={labels} />
                          {option.description !== undefined && option.description !== '' && (
                            <MarkdownText text={option.description} labels={labels} />
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              {/* Where to answer now that the row carries no button. */}
              <div className={questionCss.hint}>
                {state === 'running' ? t('ask.waitingDetail') : t('ask.pendingDetail')}
              </div>
            </div>
          )}
        </>}
      </DisclosureRow>
    </div>
  )
}

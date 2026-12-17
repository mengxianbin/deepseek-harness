/** Settled question batches rendered with the shared user-message surface. */
import { memo } from 'react'
import type { ReactNode } from 'react'
import type { UserContentAttachment } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  IconCheckOutlineRegular, IconCopyOutlineRegular, Tooltip, UserMessageBubble, useClipboardCopy,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { QuestionReplyData } from './question-reply.ts'
import { replyAnswerValues, replyClipboardText } from './question-reply.ts'
import css from './QuestionReplyView.module.css'

type QuestionReplyNodeProps = PropsRuntime<'conversation.chat.node', 'question-reply'>

type QuestionReplyViewProps = QuestionReplyNodeProps & PropsLocale<'question'> & PropsRenderFactories

/**
 * The attachment row of one reply, built exactly like an ordinary message
 * builds its own (ask-answer-attachments-1216): the shared
 * `conversation.chat.user.content` factory owns the presentation — image
 * thumbnails through its `conversation.chat.user.images` slot, file cards
 * through `FileTypeIcon`/`fileSizeText` — so this bubble shows the same row an
 * ordinary attachment message shows. The factory renders no text bubble of its
 * own here: the Q/A list below is this reply's content.
 * @param blocks - Non-text blocks of the carrier message.
 * @param renderFactorySlot - Framework-supplied factory seat; absent only in bare fixtures.
 * @param loadImage - Framework-supplied image loader the factory needs for thumbnails.
 * @returns The attachment row, or null when there is nothing to show.
 */
function replyAttachments(
  blocks: readonly ContentBlock[],
  renderFactorySlot: PropsRenderFactories['renderFactorySlot'] | undefined,
  loadImage: QuestionReplyNodeProps['loadImage'] | undefined,
): ReactNode {
  if (renderFactorySlot === undefined || loadImage === undefined) return null
  const attachments = blocks.flatMap((block): UserContentAttachment[] => {
    if (block.type === 'image') return [{ type: 'image', image: { attachment: block.attachment } }]
    if (block.type === 'file') return [{ type: 'file', file: block.attachment }]
    return []
  })
  if (attachments.length === 0) return null
  return renderFactorySlot('conversation.chat.user.content', {
    content: { text: '', attachments, extraBlocks: [] },
    facts: {},
    loadImage,
  })
}

/** Render one settled reply through the shared user-message attachment surface. */
export const QuestionReplyView = memo(function QuestionReplyView({ node, t, renderFactorySlot, loadImage }: QuestionReplyViewProps) {
  return <QuestionReplyBubble
    data={node.data} t={t} renderFactorySlot={renderFactorySlot} loadImage={loadImage} />
})

/**
 * Render one answered batch with questions above their corresponding answers.
 * @param props - Reply data, the question locale translator, and — when the
 *   caller is the framework — the attachment seats the carrier message's
 *   content is presented with.
 * @returns The right-aligned, fully visible question-and-answer bubble.
 */
export function QuestionReplyBubble({ data, t, renderFactorySlot, loadImage }: {
  data: QuestionReplyData
  t: PropsLocale<'question'>['t']
  /** Framework seat for the shared attachment row; a bare fixture may omit it. */
  renderFactorySlot?: PropsRenderFactories['renderFactorySlot']
  /** Image loader the shared attachment row needs; a bare fixture may omit it. */
  loadImage?: QuestionReplyNodeProps['loadImage']
}) {
  const copyText = replyClipboardText(data, t)
  const { copied, onCopy } = useClipboardCopy(copyText)
  const attachments = replyAttachments(data.content ?? [], renderFactorySlot, loadImage)
  return (
    <div className={css.row} data-question-reply={data.callId} data-reply-outcome={data.outcome}
      role="group" aria-label={t('reply.label')}>
      <div className={css.bubbleWidth}>
        {attachments}
        <UserMessageBubble className={css.bubble}>
          {data.questions.length === 0
            ? <p className={css.text}>{data.text}</p>
            : <dl className={css.details}>
              {data.questions.map((question) => {
                const values = replyAnswerValues(data, question.id)
                // No per-question value: nothing is labelled "skipped"
                // (ask-native-input-1128 — skip is abolished, so an empty
                // entry is the batch text's own, carried by the remark below).
                return <div key={question.id}>
                  <dt className={css.question}>
                    {question.header && question.header !== question.question && <span className={css.header}>{question.header}</span>}
                    <span>{question.question}</span>
                  </dt>
                  {values.length === 0 ? null : <dd className={css.answer}>{values.join(', ')}</dd>}
                </div>
              })}
              {/* The card-level remark (题外话, ask-focus-restore-1125 裁定 D):
                  read as one more question-shaped item so the echo shows the
                  whole submission, not just its answers (remark-echo-1126). */}
              {data.note !== undefined && (
                <div>
                  <dt className={css.question}><span>{t('note.toggle')}</span></dt>
                  <dd className={css.answer}>{data.note}</dd>
                </div>
              )}
            </dl>}
        </UserMessageBubble>
      </div>
      <div className={css.actions}>
        <span className={css.time}>
          {new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false }).format(data.time)}
        </span>
        <Tooltip label={copied ? t('copied') : t('copy')} side="bottom">
          <button type="button" className={css.action} aria-label={copied ? t('copied') : t('copy')} onClick={onCopy}>
            {copied ? <IconCheckOutlineRegular /> : <IconCopyOutlineRegular />}
          </button>
        </Tooltip>
      </div>
    </div>
  )
}

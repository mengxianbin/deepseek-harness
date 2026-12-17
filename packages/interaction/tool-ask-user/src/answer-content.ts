/**
 * Answer attachment content carried from an `ask_user_question` execution to
 * the tool result that presents it (ask-answer-attachments-1216).
 * @module @deepseek-ai/dsh-tool-ask-user/answer-content
 */

import type { Context } from '@deepseek-ai/cordis'
import type { AdmittedPromptContentPart } from '@deepseek-ai/dsh-attachment/types'
import type { Agent } from '@deepseek-ai/dsh-agent/types'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions/types'

/** One registration's bridge from a settled answer to its tool result content. */
export interface AnswerContentCarrier {
  /**
   * Resolve, admit, and keep the non-text blocks of the wire-only content an
   * answer carries, for this call's tool result. Resolution (file receipts,
   * image modality) is the user-question seam's own — the same rule the reply
   * message follows — and the attachment service admits it here, so the
   * in-time answer's carrier shows the same content the late one does.
   * Text parts are dropped: the envelope the definition's `render` produces
   * is the result's only text block.
   * @param agent - Execution's agent; its staged uploads resolve file receipts.
   * @param callId - Tool call whose result will carry the blocks.
   * @param answer - Answer the user-question seam returned.
   * @throws `UserQuestionError` or the attachment service's `AttachmentError` when the content is refused.
   */
  retain(agent: Agent | undefined, callId: ToolCallId, answer: AskUserQuestionAnswer): Promise<void>
  /**
   * `defineTool`'s `projectContent`: install the retained blocks in front of
   * the rendered result content, so the tool result — the in-time answer's
   * carrier — shows the attachment row above the envelope exactly as an
   * ordinary message with attachments does. Pops the entry, so an error result
   * (which keeps its own content and never carries attachments) and a second
   * projection of the same call both leave nothing behind.
   * @param exec - Executed call, read for its id only.
   * @param result - Canonical result whose content is being installed.
   * @returns The combined content, or `undefined` when this call carries none.
   */
  // A property, not a method: `projectContent` closes over the retained map and
  // never reads `this`, so `defineTool` may take the reference as it stands.
  readonly projectContent: (
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>,
  ) => ContentBlock[] | undefined
}

/**
 * Create one registration's carrier. `retain` runs immediately before the
 * successful return of `execute`, and a body that throws never reaches it, so
 * no failure path can leave an entry the projector will not pop.
 * @param ctx - Host context carrying the user-question and attachment services.
 * @returns The retain/project pair to hand to `defineTool` and `execute`.
 */
export function createAnswerContentCarrier(ctx: Context): AnswerContentCarrier {
  const pending = new Map<ToolCallId, ContentBlock[]>()
  return {
    async retain(agent, callId, answer) {
      if (answer.content === undefined || answer.content.length === 0) return
      // An agent-less ask never reaches a Client answerer (`NO_PROVIDER`), so
      // the seam's resolution — which reads that agent's staged uploads — is
      // only ever asked with one.
      if (agent === undefined) return
      const admission = await ctx.userQuestions.resolveAnswerContent(agent, answer.content)
      if (admission.length === 0) return
      const blocks = (await ctx.attachments.admitPromptContent(admission))
        .filter((part): part is Exclude<AdmittedPromptContentPart, { type: 'text' }> => part.type !== 'text')
      if (blocks.length > 0) pending.set(callId, blocks)
    },
    projectContent: (exec, result) => {
      const blocks = pending.get(exec.callId)
      if (blocks === undefined) return undefined
      pending.delete(exec.callId)
      if (result.isError) return undefined
      return [...blocks, ...result.content]
    },
  }
}

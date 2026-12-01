/**
 * Loose reader for the logged `ask_user_question` arguments, split out of the
 * Session projection so a browser bundle can read a recorded call's questions
 * without inheriting the fold's host-only imports (`node:fs`, the Session log,
 * the brand writer). One source of truth: the transcript row and the fold read
 * the recorded arguments through this same function, so a question's stem and
 * options are byte-identical whether the projection still lists the call or
 * the call has already settled (ask-plain-panel-1130).
 */
import { z } from 'zod'
import type { AskUserQuestionItem } from './types.ts'

const toolOptionSchema = z.object({
  label: z.string(),
  description: z.string().optional(),
}).loose()

const toolQuestionSchema = z.object({
  id: z.string(),
  question: z.string(),
  header: z.string().optional(),
  options: z.array(toolOptionSchema).optional(),
  multi_select: z.boolean().optional(),
}).loose()

const toolArgumentsSchema = z.object({
  questions: z.array(toolQuestionSchema).min(1),
}).loose()

/**
 * Read the question batch out of logged `ask_user_question` arguments.
 * @param argumentsText - Raw JSON arguments recorded on the `tool/call` event.
 * @returns The questions in service vocabulary, or null when the arguments are unreadable.
 */
export function questionsOf(argumentsText: string): readonly AskUserQuestionItem[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(argumentsText)
  } catch (error) {
    // Malformed model arguments never reached the tool; there is no card to show.
    void error
    return null
  }
  const result = toolArgumentsSchema.safeParse(parsed)
  if (!result.success) return null
  return result.data.questions.map(question => ({
    id: question.id,
    question: question.question,
    ...(question.header === undefined ? {} : { header: question.header }),
    ...(question.options === undefined
      ? {}
      : {
        options: question.options.map(option => ({
          label: option.label,
          ...(option.description === undefined ? {} : { description: option.description }),
        })),
      }),
    ...(question.multi_select === undefined ? {} : { multiSelect: question.multi_select }),
  }))
}

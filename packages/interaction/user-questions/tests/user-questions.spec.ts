import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import UserQuestionService, {
  TIMED_WAIT_PARAMETER,
  UserQuestionError,
  type AskUserQuestionAnswer,
  type AskUserQuestionRequest,
} from '@deepseek-ai/dsh-user-questions'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AdmittedPromptContentPart, AttachmentAdmissionPart, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { createToolResultMessage, createUserMessage, type ToolCallId, type ToolSchema, type UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, type SessionId, SESSION_FORMAT_VERSION, TOOL_OUTCOME_UNKNOWN } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'

interface QuestionAnswerer {
  ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer>
}

function registerAnswerer(ctx: Context, answerer: QuestionAnswerer): () => void {
  return ctx.on('user-questions/request', request => answerer.ask(request))
}

function provider(answer = 'approved'): QuestionAnswerer & { seen: AskUserQuestionRequest[] } {
  const seen: AskUserQuestionRequest[] = []
  return {
    seen,
    async ask(request) {
      seen.push(request)
      return {
        answers: request.questions.map(question => ({ id: question.id, selected: [answer] })),
      }
    },
  }
}

function stubAgent(id: string, delegationDepth = 0, origin?: 'subagent'): Agent {
  const agentId = brandString<SessionId>(id)
  return {
    id: agentId,
    session: Session.create(agentId, undefined, {
      version: SESSION_FORMAT_VERSION, id: agentId, createdAt: 0, isSeeded: false,
      delegationDepth, ...origin === undefined ? {} : { origin },
    }),
  } as Agent
}

describe('UserQuestionService', () => {
  it('delegates ask requests to the registered provider', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const p = provider('yes')
    registerAnswerer(ctx, p)
    const questions = [{ id: 'confirm', question: 'Proceed?', options: [{ label: 'yes' }] }]

    const result = await ctx.userQuestions.ask({ questions })

    expect(result).toEqual({ answers: [{ id: 'confirm', selected: ['yes'] }] })
    expect(p.seen).toEqual([{ questions }])
  })

  it('rejects ask requests when no provider is registered', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)

    await expect(ctx.userQuestions.ask({ questions: [{ id: 'confirm', question: 'Proceed?' }] }))
      .rejects.toMatchObject({ name: 'UserQuestionError', code: 'NO_PROVIDER' })
  })

  it('registers providers with HMR-safe disposal', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const p = provider()
    const dispose = registerAnswerer(ctx, p)

    dispose()
    dispose()

    await expect(ctx.userQuestions.ask({ questions: [{ id: 'confirm', question: 'Proceed?' }] }))
      .rejects.toMatchObject({ code: 'NO_PROVIDER' })
  })

  it('re-offers a durable ask after its answerer delegates mid-wait', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    // An answerer that hands every request onward — the delegate-to-nowhere
    // shape of a page reload or client rebuild once it unregisters.
    ctx.on('user-questions/request', (_request, next) => next())
    const questions = [{ id: 'confirm', question: 'Proceed?' }]

    const answer = ctx.userQuestions.ask({ questions, wait: { callId: 'call_durable' as ToolCallId } })
    await vi.advanceTimersByTimeAsync(1_500)
    registerAnswerer(ctx, provider('back'))
    await vi.advanceTimersByTimeAsync(1_500)

    await expect(answer).resolves.toEqual({ answers: [{ id: 'confirm', selected: ['back'] }] })
  })

  it('aborts a durable re-offering ask when its signal cancels', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const controller = new AbortController()

    const answer = ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
      wait: { callId: 'call_abort' as ToolCallId },
      signal: controller.signal,
    })
    // Attach the rejection expectation before any timer tick so the async
    // rejection inside the re-offer delay is never handler-less.
    const settled = expect(answer).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await vi.advanceTimersByTimeAsync(1_500)

    await settled
  })

  it('delegates through composed answerers', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const delegated = vi.fn()
    ctx.on('user-questions/request', (_request, next) => {
      delegated()
      return next()
    })
    const p = provider('second')
    registerAnswerer(ctx, p)

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?', options: [{ label: 'second' }] }],
    })).resolves.toEqual({ answers: [{ id: 'confirm', selected: ['second'] }] })
    expect(delegated).toHaveBeenCalledOnce()
  })

  it('fails before reaching the provider when the signal is already aborted', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [{ id: 'confirm', selected: ['too late'] }] })) }
    registerAnswerer(ctx, p)
    const controller = new AbortController()
    controller.abort()

    await expect(ctx.userQuestions.ask({ questions: [{ id: 'confirm', question: 'Proceed?' }], signal: controller.signal }))
      .rejects.toMatchObject({ code: 'ASK_ABORTED' })
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('normalizes an in-flight signal cancellation to ASK_ABORTED', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const pending = Promise.withResolvers<never>()
    registerAnswerer(ctx, { ask: () => pending.promise })
    const controller = new AbortController()
    const abortReason = new DOMException('This operation was aborted', 'AbortError')

    const answer = ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
      signal: controller.signal,
    })
    controller.abort(abortReason)
    pending.reject(abortReason)

    await expect(answer).rejects.toMatchObject({
      name: 'UserQuestionError',
      code: 'ASK_ABORTED',
      cause: abortReason,
    })
  })

  it('preserves a domain rejection when its provider also aborts the signal', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const controller = new AbortController()
    const cancelled = new UserQuestionError('the user cancelled ask_user_question', 'ASK_CANCELLED')
    registerAnswerer(ctx, {
      ask: () => {
        controller.abort()
        return Promise.reject(cancelled)
      },
    })

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
      signal: controller.signal,
    })).rejects.toBe(cancelled)
  })

  it('restores a transported provider rejection to UserQuestionError', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const transported = Object.assign(new Error('the user cancelled ask_user_question'), {
      name: 'UserQuestionError',
      code: 'ASK_CANCELLED',
    })
    registerAnswerer(ctx, { ask: () => Promise.reject(transported) })

    const rejection = await ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
    }).then(
      () => undefined,
      (error: unknown) => error,
    )

    expect(rejection).toBeInstanceOf(UserQuestionError)
    expect(rejection).toMatchObject({
      name: 'UserQuestionError',
      code: 'ASK_CANCELLED',
      cause: transported,
    })
  })

  it.each([
    ['an ordinary Error', new Error('provider failed'), 'provider failed'],
    ['a namesake Error without a string code', Object.assign(new Error('provider failed'), {
      name: 'UserQuestionError',
    }), 'provider failed'],
    ['a non-Error rejection', { name: 'UserQuestionError', code: 'ASK_CANCELLED' }, 'the user-questions answerer failed before the user answered'],
  ])('classifies %s from the provider as PROVIDER_ERROR', async (_label, rejection, message) => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    registerAnswerer(ctx, { ask: vi.fn().mockRejectedValue(rejection) })

    const failure = await ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
    }).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(UserQuestionError)
    expect(failure).toMatchObject({ name: 'UserQuestionError', code: 'PROVIDER_ERROR', message, cause: rejection })
  })

  it('rejects empty question batches before reaching the provider', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [] })) }
    registerAnswerer(ctx, p)

    await expect(ctx.userQuestions.ask({ questions: [] }))
      .rejects.toMatchObject({ name: 'UserQuestionError', code: 'EMPTY_QUESTIONS' })
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('rejects a live subagent before reaching the provider', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [] })) }
    registerAnswerer(ctx, p)
    const root = stubAgent('root', 0)
    const child = stubAgent('child', 0, 'subagent')
    ctx.agents.enter(root)
    ctx.agents.enter(child)

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
      agent: child,
    })).rejects.toMatchObject({
      name: 'UserQuestionError',
      code: 'DELEGATED_CALLER',
      message: "human interaction is unavailable while the calling agent is owned by another live agent; include the unresolved question or decision in the child agent's final result",
    })
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('reaches the provider for a lineage-bearing session resumed as a runtime root', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const p = provider('yes')
    registerAnswerer(ctx, p)
    const agent = stubAgent('resumed-root', 1)
    ctx.agents.enter(agent)

    const result = await ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?', options: [{ label: 'yes' }] }],
      agent,
    })

    expect(result).toEqual({ answers: [{ id: 'confirm', selected: ['yes'] }] })
  })

  it('rejects a supplied agent when no live registry can attest it', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [] })) }
    registerAnswerer(ctx, p)

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
      agent: stubAgent('unattested'),
    })).rejects.toMatchObject({ name: 'UserQuestionError', code: 'CALLER_NOT_LIVE' })
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('rejects a stale agent object that reuses a live id', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [] })) }
    registerAnswerer(ctx, p)
    const live = stubAgent('same-id')
    ctx.agents.enter(live)

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
      agent: stubAgent('same-id'),
    })).rejects.toMatchObject({ name: 'UserQuestionError', code: 'CALLER_NOT_LIVE' })
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('restores a transported UserQuestionError to the public error class', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const transported = Object.assign(new Error('the user cancelled ask_user_question'), {
      name: 'UserQuestionError',
      code: 'ASK_CANCELLED',
    })
    registerAnswerer(ctx, { ask: () => Promise.reject(transported) })

    const failure = await ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
    }).then(() => undefined, (error: unknown) => error)

    expect(failure).toBeInstanceOf(UserQuestionError)
    expect(failure).toMatchObject({
      name: 'UserQuestionError', code: 'ASK_CANCELLED', cause: transported,
    })
  })

  it('preserves a coded provider rejection outside the UserQuestionError taxonomy', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const failure = new HarnessError('provider failed', 'PROVIDER_OFFLINE')
    registerAnswerer(ctx, { ask: () => Promise.reject(failure) })

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
    })).rejects.toBe(failure)
  })

  it('rejects an intent whose approve label names none of its own options', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [] })) }
    registerAnswerer(ctx, p)
    const question = { id: 'plan-review', question: 'Approve?', detail: '# Plan' }

    // A wrong label among offered options, and no options offered at all.
    for (const options of [[{ label: 'Approve' }], undefined]) {
      await expect(ctx.userQuestions.ask({
        questions: [{
          ...question,
          ...(options === undefined ? {} : { options }),
          intent: { kind: 'plan-review', approve: 'Ship it' },
        }],
      })).rejects.toMatchObject({ name: 'UserQuestionError', code: 'BAD_INTENT',
        message: 'question plan-review declares intent plan-review whose approve label "Ship it" names none of its options' })
    }
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('rejects a plan-review intent on a question carrying no plan to review', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [] })) }
    registerAnswerer(ctx, p)

    // Detail IS the plan for this intent, so a UI honouring it would ask the
    // user to approve something they cannot see.
    await expect(ctx.userQuestions.ask({
      questions: [{
        id: 'plan-review', question: 'Approve?',
        options: [{ label: 'Approve' }, { label: 'Keep planning' }],
        intent: { kind: 'plan-review', approve: 'Approve' },
      }],
    })).rejects.toMatchObject({ name: 'UserQuestionError', code: 'BAD_INTENT',
      message: 'question plan-review declares intent plan-review without the detail it reviews' })
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('passes an intent through once its approve label names an offered option', async () => {
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const p = provider('Approve')
    registerAnswerer(ctx, p)
    const intent = { kind: 'plan-review', approve: 'Approve' } as const

    const result = await ctx.userQuestions.ask({
      questions: [
        { id: 'plain', question: 'Proceed?', options: [{ label: 'Approve' }] },
        {
          id: 'plan-review', question: 'Approve?', detail: '# Plan',
          options: [{ label: 'Approve' }, { label: 'Keep planning' }], intent,
        },
      ],
    })

    expect(result.answers).toEqual([
      { id: 'plain', selected: ['Approve'] },
      { id: 'plan-review', selected: ['Approve'] },
    ])
    expect(p.seen[0]?.questions[1]?.intent).toEqual(intent)
  })
})

/** Rejection as the Client runtime ships it across the wire: a plain Error carrying the typed name and code. */
function wireRejection(code: string): Error {
  const error = new Error(`client rejected with ${code}`) as Error & { code: string }
  error.name = 'UserQuestionError'
  error.code = code
  return error
}

interface LiveAgent extends Agent {
  steer: ReturnType<typeof vi.fn<(message: UserMessage) => void>>
  inject: ReturnType<typeof vi.fn<(message: UserMessage) => void>>
  queuedTurns: UserMessage[]
  queuedMessages: UserMessage[]
}

function liveAgent(id: string): LiveAgent {
  const queuedTurns: UserMessage[] = []
  const queuedMessages: UserMessage[] = []
  const steer = vi.fn<(message: UserMessage) => void>((message) => { queuedMessages.push(message) })
  const inject = vi.fn<(message: UserMessage) => void>()
  return Object.assign(stubAgent(id), {
    session: Session.create(brandString<SessionId>(id)),
    inbox: { nextTurn: queuedTurns, nextStep: queuedMessages },
    steer,
    inject,
    queuedTurns,
    queuedMessages,
  })
}

async function timedContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  provideAttachments(ctx)
  await ctx.plugin(UserQuestionService)
  return ctx
}

const timedQuestions = [{ id: 'scope', question: 'Which scope?', options: [{ label: 'Tool only' }] }]
const timedCallId = brandString<ToolCallId>('ask-timed')

/**
 * The attachment and staged-receipt seams the seam now reaches
 * (ask-answer-attachments-1216). A faithful stand-in for admission: text and
 * durable file references pass through, an encoded image comes back as a
 * durable reference — the shape the reply message records. Only the receipt
 * these specs stage resolves, to the durable file its upload stored.
 */
function provideAttachments(ctx: Context): void {
  ctx.provide('fileUploads', {
    resolve: (_agent: unknown, receiptId: string) => receiptId === 'staged-1'
      ? { type: 'file' as const, attachment: { attachmentId: 'file-1' as never, name: 'notes.md', bytes: 5 } }
      : undefined,
  } as never)
  ctx.provide('attachments', {
    admitPromptContent: async (content: readonly AttachmentAdmissionPart[]): Promise<AdmittedPromptContentPart[]> =>
      content.map((part): AdmittedPromptContentPart => {
        if (part.type === 'text' || part.type === 'file') return part
        if ('attachment' in part) return { type: 'image', attachment: part.attachment }
        return {
          type: 'image',
          attachment: {
            attachmentId: 'admitted-image' as ImageAttachmentRef['attachmentId'],
            mediaType: part.mediaType,
            bytes: Buffer.byteLength(part.data, 'base64'),
            width: 1,
            height: 1,
          },
        }
      }),
  } as never)
}

/** The model-facing envelope of a reply: the message's FIRST text block (ask-answer-attachments-1216). */
function replyText(message: UserMessage): unknown {
  const block = message.content.find(item => item.type === 'text')
  if (block === undefined) throw new Error('expected a text reply')
  return JSON.parse(block.text)
}

describe('askTimed', () => {
  it('keeps sibling waits independent and cancels the remaining wait when the service unloads', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const ctx = await timedContext()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const agent = liveAgent('timed-sibling-waits')
    ctx.agents.enter(agent)
    const service = ctx.userQuestions
    const laterCallId = brandString<ToolCallId>('ask-later')
    const first = service.askTimed({ agent, questions: timedQuestions }, timedCallId, 1_000)
    const later = service.askTimed({ agent, questions: timedQuestions }, laterCallId, 2_000)
    const cancelled = expect(later).rejects.toMatchObject({ code: 'ASK_ABORTED' })

    await vi.advanceTimersByTimeAsync(1_000)
    await expect(first).resolves.toEqual({ pending: true, callId: timedCallId })
    const claim = service.attachWait(agent, laterCallId, new AbortController().signal)[Symbol.asyncIterator]()
    expect(await claim.next()).toEqual({ done: false, value: { remainingMs: 1_000 } })
    const end = claim.next()

    await ctx.fiber.dispose()

    await cancelled
    expect(await end).toEqual({ done: true, value: undefined })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('expires a forwarded request even when no Client ever responds or delegates', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const ctx = await timedContext()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const agent = liveAgent('timed-no-client')
    ctx.agents.enter(agent)
    const turn = new AbortController()
    let forwardedSignal: AbortSignal | undefined
    registerAnswerer(ctx, {
      ask: request => new Promise((_resolve, reject) => {
        forwardedSignal = request.signal
        request.signal?.addEventListener('abort', () => {
          reject(new Error('forwarded request aborted', { cause: request.signal?.reason }))
        }, { once: true })
      }),
    })
    const result = ctx.userQuestions.askTimed(
      { agent, questions: timedQuestions, signal: turn.signal }, timedCallId, 5_000,
    )
    expect(forwardedSignal).not.toBe(turn.signal)
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(result).resolves.toEqual({ pending: true, callId: timedCallId })
    expect(forwardedSignal?.aborted).toBe(true)
    expect(turn.signal.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps a Client-claimed wait open and closes its stream when the answer settles', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const ctx = await timedContext()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const agent = liveAgent('timed-claimed')
    ctx.agents.enter(agent)
    const answer = Promise.withResolvers<AskUserQuestionAnswer>()
    registerAnswerer(ctx, { ask: () => answer.promise })
    let settled = false
    const result = ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 5_000)
      .finally(() => { settled = true })
    const stream = ctx.userQuestions.attachWait(agent, timedCallId, new AbortController().signal)[Symbol.asyncIterator]()
    expect(await stream.next()).toEqual({ done: false, value: { remainingMs: 5_000 } })
    const end = stream.next()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(settled).toBe(false)
    await expect(ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 5_000))
      .rejects.toMatchObject({ code: 'DUPLICATE_WAIT' })
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }
    answer.resolve(batch)
    await expect(result).resolves.toEqual(batch)
    expect(await end).toEqual({ done: true, value: undefined })
    expect(await ctx.userQuestions.attachWait(agent, timedCallId, new AbortController().signal)
      [Symbol.asyncIterator]().next()).toMatchObject({ done: true })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns the answer when a Client settles the request inside the window', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('timed-answered')
    ctx.agents.enter(agent)
    const seen: AskUserQuestionRequest[] = []
    registerAnswerer(ctx, {
      ask: async (request) => { seen.push(request); return { answers: [{ id: 'scope', selected: ['Tool only'] }] } },
    })
    const result = await ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 120_000)

    expect(result).toEqual({ answers: [{ id: 'scope', selected: ['Tool only'] }] })
    expect(seen[0]?.wait?.callId).toBe(timedCallId)
    expect(seen[0]?.wait?.timed).toBe(true)
    await ctx.fiber.dispose()
  })

  it('maps the Client deadline rejection to the pending result and rethrows any other code', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('timed-expired')
    ctx.agents.enter(agent)
    let code = 'ASK_TIMED_OUT'
    registerAnswerer(ctx, { ask: () => Promise.reject(wireRejection(code)) })

    await expect(ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 120_000))
      .resolves.toEqual({ pending: true, callId: timedCallId })
    code = 'ASK_CANCELLED'
    await expect(ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 120_000))
      .rejects.toMatchObject({ name: 'UserQuestionError', code: 'ASK_CANCELLED' })
    await ctx.fiber.dispose()
  })

  it('holds an unclaimed request until the deadline and then returns pending', async () => {
    vi.useFakeTimers()
    try {
      const ctx = await timedContext()
      const agent = liveAgent('timed-unclaimed')
      ctx.agents.enter(agent)
      let settled = false
      const result = ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 5_000)
        .finally(() => { settled = true })

      await vi.advanceTimersByTimeAsync(4_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await expect(result).resolves.toEqual({ pending: true, callId: timedCallId })
      await ctx.fiber.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts the hold with the turn signal', async () => {
    vi.useFakeTimers()
    try {
      const ctx = await timedContext()
      const agent = liveAgent('timed-aborted-hold')
      ctx.agents.enter(agent)
      const controller = new AbortController()
      const result = ctx.userQuestions.askTimed(
        { agent, questions: timedQuestions, signal: controller.signal }, timedCallId, 5_000,
      )
      const rejection = expect(result).rejects.toMatchObject({ code: 'ASK_ABORTED' })

      await vi.advanceTimersByTimeAsync(1_000)
      controller.abort()

      await rejection
      await ctx.fiber.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('classifies a provider failure that is not a question error as PROVIDER_ERROR', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('timed-provider-crash')
    ctx.agents.enter(agent)
    const crash = new TypeError('provider crashed')
    registerAnswerer(ctx, { ask: () => Promise.reject(crash) })

    await expect(ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 120_000))
      .rejects.toMatchObject({ name: 'UserQuestionError', code: 'PROVIDER_ERROR', message: 'provider crashed', cause: crash })
    await ctx.fiber.dispose()
  })

  it('does not start the unclaimed hold when the turn ended while the request went unclaimed', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('timed-preaborted-hold')
    ctx.agents.enter(agent)
    const controller = new AbortController()
    registerAnswerer(ctx, {
      ask: () => {
        controller.abort(new Error('turn ended'))
        return Promise.reject(wireRejection('NO_PROVIDER'))
      },
    })

    await expect(ctx.userQuestions.askTimed(
      { agent, questions: timedQuestions, signal: controller.signal }, timedCallId, 5_000,
    )).rejects.toMatchObject({ name: 'UserQuestionError', code: 'ASK_ABORTED' })
    await ctx.fiber.dispose()
  })

  it('rejects non-positive waits before dispatching', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('timed-invalid')
    ctx.agents.enter(agent)
    const ask = vi.fn(async () => ({ answers: [] }))
    registerAnswerer(ctx, { ask })

    await expect(ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 0))
      .rejects.toMatchObject({ code: 'BAD_TIMEOUT' })
    expect(ask).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })
})

describe('late replies', () => {
  /** The timed tool's schema as the request header records it: the wait parameter is what marks the calls that follow as timed. */
  const timedToolSchema: ToolSchema = {
    name: 'ask_user_question',
    description: 'Ask brief questions.',
    parameters: { type: 'object', properties: { questions: { type: 'array' }, [TIMED_WAIT_PARAMETER]: { type: 'integer' } } },
  }

  function askInLog(agent: Agent, callId: ToolCallId, tools: ToolSchema[] = [timedToolSchema]): void {
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('step/start', { turn: 1, step: 1 })
    agent.session.append('request/header', {
      header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, tools },
      reason: 'initial',
    })
    agent.session.append('tool/call', {
      turn: 1, step: 1, callId, name: 'ask_user_question',
      arguments: JSON.stringify({ questions: timedQuestions }),
    })
  }

  function continueInLog(agent: Agent, callId: ToolCallId): void {
    agent.session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId, content: [{ type: 'text', text: JSON.stringify({ pending: true, callId }) }], isError: false,
      }),
    }, { surfaceOp: 'append' })
  }

  it('steers an answer into a continued question and closes it once the reply is admitted', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-answer')
    ctx.agents.enter(agent)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch)).resolves.toBe(true)

    expect(agent.steer).toHaveBeenCalledOnce()
    const steered = agent.steer.mock.calls[0]![0]
    expect(steered.source).toEqual({ kind: 'user-question-reply', callId: timedCallId, outcome: 'answered' })
    expect(replyText(steered)).toEqual({
      kind: 'answer_to_pending_question', tool: 'ask_user_question', callId: timedCallId,
      questions: timedQuestions, answers: batch.answers,
    })
    agent.session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [steered] })
    agent.session.append('user/message', steered, { surfaceOp: 'append' })
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch)).resolves.toBe(false)
    await ctx.fiber.dispose()
  })

  it('materializes attachment sources onto the recorded answer (ask-attach-producer-1212)', async () => {
    const reportDir = await mkdtemp(join(tmpdir(), 'ask-attach-spec-'))
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService, { maxInlineChars: 1_500, summaryChars: 600, reportDir })
    const agent = liveAgent('late-attach')
    ctx.agents.enter(agent)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch: AskUserQuestionAnswer = { answers: [{ id: 'scope', selected: ['Tool only'] }] }
    const bytes = Buffer.from('89504e470d0a1a0a-cafe-attach-bytes', 'utf8')
    const source = { type: 'image' as const, mediaType: 'image/png' as const, data: bytes.toString('base64'), name: 'shot.png' }

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch, [source])).resolves.toBe(true)

    // The recorded envelope carries the host-materialized attachment; the
    // incoming batch object itself is never mutated and no source bytes leak
    // into the record.
    const steered = agent.steer.mock.calls[0]![0]
    const envelope = replyText(steered) as {
      answers: { attachments?: { path: string; name?: string; mimeType?: string }[] }[]
    }
    const [attachment] = envelope.answers[0]?.attachments ?? []
    expect(attachment).toBeDefined()
    const path = attachment!.path
    expect(isAbsolute(path)).toBe(true)
    expect(path.startsWith(join(reportDir, String(agent.session.id)))).toBe(true)
    expect(attachment!.mimeType).toBe('image/png')
    expect(attachment!.name).toBe('shot.png')
    expect(await readFile(path)).toEqual(bytes)
    expect(batch.answers[0]?.attachments).toBeUndefined()
    expect(JSON.stringify(envelope.answers)).not.toContain(bytes.toString('base64'))
    await ctx.fiber.dispose()
  })

  it('admits the answer content into the reply message that carries the envelope (ask-answer-attachments-1216)', async () => {
    const reportDir = await mkdtemp(join(tmpdir(), 'ask-content-spec-'))
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService, { maxInlineChars: 1_500, summaryChars: 600, reportDir })
    const agent = liveAgent('late-answer-content')
    ctx.agents.enter(agent)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const content = [
      { type: 'image' as const, mediaType: 'image/png' as const, data: 'aGVsbG8=', name: 'shot.png' },
      { type: 'file' as const, receiptId: 'staged-1' },
    ]
    const batch: AskUserQuestionAnswer = {
      answers: [{ id: 'scope', selected: ['Tool only'] }],
      content,
    }

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch)).resolves.toBe(true)

    // ONE message: the admitted attachment blocks and the envelope travel
    // together, in ordinary message order (attachments first, text last).
    const steered = agent.steer.mock.calls[0]![0]
    expect(steered.content.map(item => item.type)).toEqual(['image', 'file', 'text'])
    expect(steered.content[0]).toMatchObject({ type: 'image', attachment: { attachmentId: 'admitted-image' } })
    expect(steered.content[1]).toEqual({
      type: 'file', attachment: { attachmentId: 'file-1', name: 'notes.md', bytes: 5 },
    })
    // The envelope is the message's only text block and never carries `content`.
    expect(replyText(steered)).toEqual({
      kind: 'answer_to_pending_question', tool: 'ask_user_question', callId: timedCallId,
      questions: timedQuestions, answers: batch.answers,
    })
    const text = (steered.content[2] as { type: 'text'; text: string }).text
    expect(text).not.toContain('"content"')
    expect(text).not.toContain('aGVsbG8=')
    await ctx.fiber.dispose()
  })

  it('refuses attachment sources on a batch that is not exactly one question (ask-attach-producer-1212)', async () => {
    const reportDir = await mkdtemp(join(tmpdir(), 'ask-attach-spec-'))
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService, { maxInlineChars: 1_500, summaryChars: 600, reportDir })
    const agent = liveAgent('late-attach-multi')
    ctx.agents.enter(agent)
    const multiQuestions = [...timedQuestions, { id: 'extra', question: 'More?', options: [{ label: 'yes' }] }]
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('step/start', { turn: 1, step: 1 })
    agent.session.append('request/header', {
      header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, tools: [timedToolSchema] },
      reason: 'initial',
    })
    agent.session.append('tool/call', {
      turn: 1, step: 1, callId: timedCallId, name: 'ask_user_question',
      arguments: JSON.stringify({ questions: multiQuestions }),
    })
    continueInLog(agent, timedCallId)
    const batch = {
      answers: [
        { id: 'scope', selected: ['Tool only'] },
        { id: 'extra', selected: ['yes'] },
      ],
    }
    const source = { type: 'image' as const, mediaType: 'image/png' as const, data: 'aGVsbG8=' }

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch, [source]))
      .rejects.toThrow(expect.objectContaining({ code: 'BAD_ANSWER' }))
    expect(agent.steer).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('accepts steers for different continued batches while both await the next step', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-out-of-order')
    const secondCallId = brandString<ToolCallId>('another-timed-batch')
    ctx.agents.enter(agent)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    agent.session.append('tool/call', {
      turn: 1, step: 1, callId: secondCallId, name: 'ask_user_question',
      arguments: JSON.stringify({ questions: timedQuestions }),
    })
    continueInLog(agent, secondCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }

    await expect(ctx.userQuestions.answer(agent, secondCallId, batch)).resolves.toBe(true)
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch)).resolves.toBe(true)
    expect(agent.queuedMessages.map(message => message.source)).toEqual([
      { kind: 'user-question-reply', callId: secondCallId, outcome: 'answered' },
      { kind: 'user-question-reply', callId: timedCallId, outcome: 'answered' },
    ])
    expect(agent.queuedTurns).toEqual([])
    await ctx.fiber.dispose()
  })

  it('accepts one queued reply and permits retry when it is discarded', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-duplicate')
    ctx.agents.enter(agent)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch)).resolves.toBe(true)
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch))
      .rejects.toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))
    expect(agent.steer).toHaveBeenCalledTimes(1)

    const first = agent.steer.mock.calls[0]![0]
    agent.queuedMessages.shift()
    agentEvents(ctx, agent).emit('agent/inbox/discarded', { message: first })
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch)).resolves.toBe(true)
    expect(agent.steer).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })

  it('refuses a reply already present in the durable inbox', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-inbox')
    ctx.agents.enter(agent)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }
    const reply = createUserMessage({
      source: { kind: 'user-question-reply', callId: timedCallId, outcome: 'answered' },
      content: [{ type: 'text', text: 'queued reply' }],
    })
    agent.queuedMessages.push(reply)

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch))
      .rejects.toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))
    agent.queuedMessages.shift()
    agent.queuedTurns.push(reply)
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch))
      .rejects.toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))
    expect(agent.steer).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('reserves a restored inbox reply while it is claimed for admission', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-restored-claim')
    ctx.agents.enter(agent)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }
    const reply = createUserMessage({
      source: { kind: 'user-question-reply', callId: timedCallId, outcome: 'answered' },
      content: [{ type: 'text', text: 'restored reply' }],
    })
    agent.queuedMessages.push(reply)
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch))
      .rejects.toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))

    agent.queuedMessages.shift()
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: reply, turn: 1 })
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch))
      .rejects.toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))

    // An unexpected second claim for the same call must not replace the first reservation.
    const otherReply = createUserMessage({
      source: { kind: 'user-question-reply', callId: timedCallId, outcome: 'answered' },
      content: [{ type: 'text', text: 'another restored reply' }],
    })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: otherReply, turn: 2 })

    const ended = agent.session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    ctx.emit('session/event', agent.session, ended)
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch)).resolves.toBe(true)
    await ctx.fiber.dispose()
  })

  it('keeps the reservation through unrelated inbox and Session events', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-unrelated')
    ctx.agents.enter(agent)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }
    const other = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'other' }] })
    const otherReply = createUserMessage({
      source: { kind: 'user-question-reply', callId: brandString<ToolCallId>('other-call'), outcome: 'answered' },
      content: [{ type: 'text', text: 'other reply' }],
    })
    const events = agentEvents(ctx, agent)
    const otherSession = Session.create(brandString<SessionId>('other-session'))
    const otherEnd = otherSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    ctx.emit('session/event', otherSession, otherEnd)
    events.emit('agent/inbox/claimed', { message: otherReply, turn: 1 })

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch)).resolves.toBe(true)
    events.emit('agent/inbox/claimed', { message: other, turn: 1 })
    events.emit('agent/inbox/claimed', { message: otherReply, turn: 1 })
    events.emit('agent/inbox/discarded', { message: other })
    events.emit('agent/inbox/discarded', { message: otherReply })
    for (const message of [other, otherReply]) {
      const event = agent.session.append('user/message', message, { surfaceOp: 'append' })
      ctx.emit('session/event', agent.session, event)
    }
    const stepEnd = agent.session.append('step/end', { turn: 1, step: 1 })
    ctx.emit('session/event', agent.session, stepEnd)
    const turnEnd = agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    ctx.emit('session/event', agent.session, turnEnd)

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch))
      .rejects.toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))
    expect(agent.steer).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })

  it('permits retry when a claimed reply ends without admission', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-claimed')
    ctx.agents.enter(agent)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch)).resolves.toBe(true)
    const first = agent.steer.mock.calls[0]![0]
    agent.queuedMessages.shift()
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: first, turn: 1 })
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch))
      .rejects.toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))

    const ended = agent.session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    ctx.emit('session/event', agent.session, ended)
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch)).resolves.toBe(true)
    expect(agent.steer).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })

  it('permits retry when steering a reply throws before it is queued', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-steer-error')
    ctx.agents.enter(agent)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }
    agent.steer.mockImplementationOnce(() => { throw new Error('steer failed') })

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch)).rejects.toThrow('steer failed')
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch)).resolves.toBe(true)
    expect(agent.steer).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })

  it('answers nothing when the composition carries no Session projections', async () => {
    const ctx = new Context()
    const agent = liveAgent('late-no-projections')
    ctx.provide('agents', {
      get: (id: SessionId) => id === agent.id ? agent : undefined,
    } as never)
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)

    await expect(ctx.userQuestions.answer(agent, timedCallId, { answers: [] })).resolves.toBe(false)
    expect(agent.steer).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('refuses an open question and an unknown call', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-open')
    ctx.agents.enter(agent)
    askInLog(agent, timedCallId)

    await expect(ctx.userQuestions.answer(agent, timedCallId, { answers: [] })).resolves.toBe(false)
    await expect(ctx.userQuestions.answer(agent, brandString<ToolCallId>('never-asked'), { answers: [] })).resolves.toBe(false)
    expect(agent.steer).not.toHaveBeenCalled()
    expect(agent.inject).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('refuses a batch that does not name each question of the call exactly once', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-malformed')
    ctx.agents.enter(agent)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)

    for (const answers of [
      [],
      [{ id: 'other', selected: ['Tool only'] }],
      [{ id: 'scope', selected: ['Tool only'] }, { id: 'scope', selected: [] }],
      [{ id: 'scope', selected: ['Tool only'] }, { id: 'other', selected: [] }],
    ]) {
      await expect(ctx.userQuestions.answer(agent, timedCallId, { answers }))
        .rejects.toThrow(expect.objectContaining({ name: 'UserQuestionError', code: 'BAD_ANSWER' }))
    }
    expect(agent.steer).not.toHaveBeenCalled()
    // The question stays continued and takes a well-formed batch afterwards.
    await expect(ctx.userQuestions.answer(agent, timedCallId, { answers: [{ id: 'scope', selected: [] }] })).resolves.toBe(true)
    await ctx.fiber.dispose()
  })

  it('leaves a blocking approval ask unanswerable, however that ask settles', async () => {
    const ctx = await timedContext()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const agent = liveAgent('approval-blocking')
    ctx.agents.enter(agent)
    const answers = [{ id: 'scope', selected: ['Tool only'] }]
    // The plan-review and CUA approvals reach `ctx.userQuestions.ask` with no wait
    // and no timeout; the timed schema in this header must not pull them in.
    askInLog(agent, timedCallId)
    const answerer = registerAnswerer(ctx, provider('Tool only'))
    expect(await ctx.userQuestions.ask({ agent, questions: timedQuestions }))
      .toEqual({ answers })
    // The call is recorded, but a blocking ask writes no tool result of its own, so
    // the projection keeps it `open` and never makes it a continued, answerable one.
    expect(ctx.sessionProjections.checkpoint(agent.session).userQuestions?.val)
      .toMatchObject({ questions: { active: [{ callId: timedCallId, state: 'open' }], settled: [] } })
    await expect(ctx.userQuestions.answer(agent, timedCallId, { answers })).resolves.toBe(false)
    expect(agent.steer).not.toHaveBeenCalled()

    // A cancelled blocking ask is a settled abort, never the pending result a timed wait returns.
    answerer()
    const callId = brandString<ToolCallId>('approval-cancelled')
    askInLog(agent, callId)
    const controller = new AbortController()
    registerAnswerer(ctx, {
      ask: () => {
        controller.abort(new Error('turn ended'))
        return Promise.reject(new Error('the answer UI closed'))
      },
    })
    await expect(ctx.userQuestions.ask({ agent, questions: timedQuestions, signal: controller.signal }))
      .rejects.toMatchObject({ code: 'ASK_ABORTED' })
    // The cancelled approval's own result, when the turn records one, is an error result
    // or an abort before dispatch, neither of which the fold reads as continued.
    expect(ctx.sessionProjections.checkpoint(agent.session).userQuestions?.val).toMatchObject({
      questions: { active: [{}, { callId, state: 'open' }], settled: [] },
    })
    await expect(ctx.userQuestions.answer(agent, callId, { answers })).resolves.toBe(false)
    expect(agent.steer).not.toHaveBeenCalled()
  })

  it('never lists a call the blocking legacy tool made, even one the process never finished', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('legacy-interrupted')
    ctx.agents.enter(agent)
    const legacySchema: ToolSchema = { ...timedToolSchema, parameters: { type: 'object', properties: { questions: { type: 'array' } } } }
    askInLog(agent, timedCallId, [legacySchema])
    agent.session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId: timedCallId, content: [{ type: 'text', text: 'The tool call was interrupted after it was recorded.' }], isError: true,
      }),
      error: { name: 'SessionFormatError', code: TOOL_OUTCOME_UNKNOWN },
    }, { surfaceOp: 'append' })

    expect(ctx.sessionProjections.checkpoint(agent.session).userQuestions?.val).toMatchObject({ questions: { active: [], settled: [] } })
    await expect(ctx.userQuestions.answer(agent, timedCallId, { answers: [{ id: 'scope', selected: [] }] })).resolves.toBe(false)
    expect(agent.steer).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })
})

describe('folding over-long question text out of the card', () => {
  const longText = (chars: number, seed: string): string => seed.repeat(Math.ceil(chars / seed.length)).slice(0, chars)

  async function foldContext(): Promise<{ ctx: Context; reportDir: string; p: ReturnType<typeof provider> }> {
    const reportDir = await mkdtemp(join(tmpdir(), 'ask-fold-spec-'))
    const ctx = new Context()
    // AgentRegistry declares `static inject = ['sessionProjections']`, so the
    // registry only lands once the projection service exists — every factory
    // in this file registers it first (baseline-red fix, stash A/B proved the
    // failure predates ask-panel-retire-1127).
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    // Full Config literal, as the service's typed constructor expects; zod's
    // defaults fill these in production, tests state them explicitly.
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService, { maxInlineChars: 1_500, summaryChars: 600, reportDir })
    const p = provider('ok')
    registerAnswerer(ctx, p)
    return { ctx, reportDir, p }
  }

  it('parks over-long fields in a report file and hands the card a summary with an attachment', async () => {
    const { ctx, p } = await foldContext()
    const detail = longText(4_000, '呈报内容 diff 行 ')
    const description = longText(1_800, '选项说明也很长 ')
    const questions = [{ id: 'report', question: '收到？', detail, options: [{ label: '收到', description }] }]

    const result = await ctx.userQuestions.ask({ questions })

    expect(result.answers[0]?.selected).toEqual(['ok'])
    const seen = p.seen[0]?.questions[0]
    expect(seen).toBeDefined()
    // Short fields stay verbatim; only the over-long ones fold.
    expect(seen?.question).toBe('收到？')
    expect(seen?.detail?.length).toBeLessThan(1_500)
    expect(seen?.detail).toContain('已折叠')
    expect(seen?.options?.[0]?.description?.length).toBeLessThan(1_500)
    expect(seen?.attachment?.chars).toBe(4_000 + 1_800)
    const written = await readFile(seen?.attachment?.path ?? '', 'utf8')
    expect(written).toContain(detail)
    expect(written).toContain(description)
  })

  it('leaves a short batch completely untouched', async () => {
    const { ctx, p } = await foldContext()
    const questions = [{ id: 'short', question: 'Continue?', options: [{ label: 'yes' }] }]

    await ctx.userQuestions.ask({ questions })

    expect(p.seen).toEqual([{ questions }])
    expect(p.seen[0]?.questions[0]).not.toHaveProperty('attachment')
  })

  it('keeps a presentation intent verbatim — plan-review renders its own scrollable panel', async () => {
    const { ctx, p } = await foldContext()
    const plan = longText(6_000, '计划正文 block\n')
    const questions = [{
      id: 'plan', question: '执行这份计划？', detail: plan,
      options: [{ label: 'approve' }, { label: 'decline' }],
      intent: { kind: 'plan-review' as const, approve: 'approve' },
    }]

    await ctx.userQuestions.ask({ questions })

    expect(p.seen?.[0]?.questions[0]?.detail).toBe(plan)
    expect(p.seen?.[0]?.questions[0]).not.toHaveProperty('attachment')
  })

  it('folds the question, header, and option label fields too, under the Session directory', async () => {
    const { ctx, p, reportDir } = await foldContext()
    const agent = stubAgent('fold-session-1')
    ctx.agents.enter(agent)
    const question = longText(1_600, '问句被塞满 ')
    const header = longText(1_600, '标题也被塞满 ')
    const label = longText(1_600, '选项标签塞满 ')
    const questions = [{ id: 'bloated', question, header, options: [{ label }] }]

    await ctx.userQuestions.ask({ questions, agent })

    const seen = p.seen[0]?.questions[0]
    expect(seen?.question).toContain('已折叠')
    expect(seen?.header).toContain('已折叠')
    expect(seen?.options?.[0]?.label).toContain('已折叠')
    const path = seen?.attachment?.path ?? ''
    expect(path.startsWith(join(reportDir, String(agent.session.id)))).toBe(true)
    expect(await readFile(path, 'utf8')).toContain(label)
  })

  it('passes a pre-attached question through without rewriting it', async () => {
    const { ctx, p } = await foldContext()
    const attachment = { path: 'C:/somewhere/already.md', chars: 9_999 }
    const detail = longText(5_000, '已折叠过的内容 ')
    const questions = [{ id: 'again', question: '带附件？', detail, attachment }]

    await ctx.userQuestions.ask({ questions })

    expect(p.seen[0]?.questions[0]).toEqual(questions[0])
  })

  it('keeps the original question when the report file cannot be written', async () => {
    const blocker = await mkdtemp(join(tmpdir(), 'ask-fold-block-'))
    const notADir = join(blocker, 'file-not-dir')
    await writeFile(notADir, 'occupied', 'utf8')
    const ctx = new Context()
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService, { maxInlineChars: 1_500, summaryChars: 600, reportDir: notADir })
    const p = provider('ok')
    registerAnswerer(ctx, p)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => { errorSpy.mockRestore() })
    const detail = longText(4_000, '写盘失败也要留住 ')
    const questions = [{ id: 'keep', question: '原文保留？', detail }]

    await ctx.userQuestions.ask({ questions })

    expect(p.seen).toEqual([{ questions }])
    expect(p.seen[0]?.questions[0]).not.toHaveProperty('attachment')
    expect(errorSpy).toHaveBeenCalledOnce()
  })
})

describe('fixed approval presentation', () => {
  const question = { id: 'access', question: 'Allow access?', detail: 'Scope of access',
    options: [{ label: 'Task' }, { label: 'Deny' }, { label: 'Always' }],
    intent: { kind: 'approval' as const, approve: 'Task', reject: 'Deny', always: 'Always' } }
  it.each([true, false])('preserves fixed choices with persistent action offered=%s', async (persistent) => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const selected = persistent ? 'Always' : 'Task'
    const p = provider(selected)
    registerAnswerer(ctx, p)
    const item = persistent ? question : { ...question, options: question.options.slice(0, 2),
      intent: { kind: 'approval' as const, approve: 'Task', reject: 'Deny' } }
    expect(await ctx.userQuestions.ask({ questions: [item] })).toEqual({ answers: [{ id: 'access', selected: [selected] }] })
    expect(p.seen[0]?.questions[0]?.intent).toEqual(item.intent)
  })
  it.each([
    ['unoffered', 'question access declares intent approval whose action label "Unknown" names none of its options'],
    ['duplicate', 'approval question access requires distinct action labels; received ["Task","Deny","Task"]'],
    ['extra', 'approval question access requires 3 options matching its actions; received 4'],
    ['multiple', 'approval presentation requires one question; received 2'],
    ['multiselect', 'approval question access does not support multiSelect'],
    ['timed', 'approval question access requires a blocking request without wait'],
    ['detail', 'question access declares intent approval without the scope detail it requires'],
  ])('rejects %s approval actions before display', async (kind, message) => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    provideAttachments(ctx)
    await ctx.plugin(UserQuestionService)
    const p = provider()
    registerAnswerer(ctx, p)
    const item = structuredClone(question)
    if (kind === 'unoffered') item.intent.approve = 'Unknown'
    if (kind === 'duplicate') item.intent.always = 'Task'
    if (kind === 'extra') item.options.push({ label: 'Something else' })
    const { detail: _detail, ...withoutDetail } = item
    const questions = kind === 'multiple' ? [item, { ...item, id: 'other' }]
      : kind === 'detail' ? [withoutDetail] : [{ ...item, multiSelect: kind === 'multiselect' }]
    await expect(ctx.userQuestions.ask({ questions,
      ...(kind === 'timed' ? { wait: { callId: brandString<ToolCallId>('call') } } : {}),
    })).rejects.toMatchObject({ code: 'BAD_INTENT', message })
    expect(p.seen).toEqual([])
  })
})

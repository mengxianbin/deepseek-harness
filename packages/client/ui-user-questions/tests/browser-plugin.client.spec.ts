/** Scoped Remote Event wiring and projection publishing for the browser question consumer. */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InboxWireState } from '@deepseek-ai/dsh-agent/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { PendingUserQuestion, UserQuestionProjectionView } from '@deepseek-ai/dsh-user-questions/types'
import { QuestionComposer } from '../src/client/QuestionComposer.tsx'
import { PendingQuestion, type QuestionComposerProps } from '../src/client/contract/slots.ts'
import { createQuestionDraftStore } from '../src/client/draft-store.ts'
import { apply, inject } from '../src/client/index.ts'
import { TimedQuestionWait } from '../../../interaction/user-questions/src/timed-wait.ts'

const SESSION_ID = 'session-question' as SessionId
const SESSION_SCOPE = Symbol('question-session-scope')
const CALL = brandString<ToolCallId>('call-timed')
const QUESTIONS = [{ id: 'mode', question: 'Choose a mode' }] as const
const ANSWER = { answers: [{ id: 'mode', selected: ['Fast'] }] }
const PLAN_QUESTIONS: PendingQuestion['questions'] = [{
  id: 'plan',
  question: 'Approve this plan?',
  detail: '# Plan',
  options: [{ label: 'Approve' }, { label: 'Keep planning' }],
  intent: { kind: 'plan-review', approve: 'Approve' },
}]
const CONTINUED: PendingUserQuestion = { callId: CALL, questions: [...QUESTIONS], state: 'continued' }
/** The projection value this consumer reads; it acts on the answerable half alone. */
const view = (active: readonly PendingUserQuestion[]): UserQuestionProjectionView => ({ active, settled: [] })
const emptyInbox = (): InboxWireState => ({ 'next-step': [], 'next-turn': [] })
const queuedInbox = (callId: ToolCallId): InboxWireState => ({
  'next-step': [{ source: { kind: 'user-question-reply', callId }, content: [] }],
  'next-turn': [],
})

type QuestionRequest = {
  questions: PendingQuestion['questions']
  signal?: AbortSignal
  wait?: { callId: ToolCallId; timed?: boolean }
}
type QuestionAnswer = typeof ANSWER
type QuestionNext = () => Promise<QuestionAnswer>
type QuestionListener = (
  this: Context,
  request: QuestionRequest,
  next: QuestionNext,
) => Promise<QuestionAnswer>
type RemoteBooleanResult = { ok: true; value: boolean } | { ok: false; error: { message: string } }

/** `absent` seeds a projection face that has published nothing yet. */
async function bench(
  declare = true,
  durable: readonly PendingUserQuestion[] | 'absent' = [],
  remainingMs = 60_000,
  initialInbox: InboxWireState = emptyInbox(),
  /** Optional shortcut service: the fixed reference rows publish only when one is present. */
  shortcuts?: object,
) {
  const ctx = new Context()
  if (shortcuts !== undefined) ctx.provide('shortcuts', shortcuts as never)
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  if (declare) {
    slots.register(
      {
        name: 'root',
        children: {
          'conversation.composer': { kind: 'chain', scope: 'session' },
          'conversation.chat.node': { kind: 'keyed', scope: 'session' },
        },
      } as never,
      () => null,
    )
  }
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  const agent = ctx.extend({ [SESSION_SCOPE]: SESSION_ID })
  const scopeOf = vi.fn((candidate: Context) => (
    candidate as Context & { [SESSION_SCOPE]?: SessionId }
  )[SESSION_SCOPE])
  const projection = createSnapshotStore<UserQuestionProjectionView | undefined>(durable === 'absent' ? undefined : view(durable))
  const inbox = createSnapshotStore<InboxWireState | undefined>(initialInbox)
  const list = createSnapshotStore({
    ids: [SESSION_ID],
    byId: { [SESSION_ID]: { id: SESSION_ID } },
    phase: 'ready',
    subagentsByParent: {},
    jobsBySession: {},
    currentAddress: undefined,
  })
  const binding = vi.fn((sessionId: SessionId) => sessionId === SESSION_ID
    ? ({ sessionId: SESSION_ID, session: { projections: { faceOf: (name: string) => name === 'inbox' ? inbox : projection } } })
    : undefined)
  ctx.provide('sessions', { scopeOf, list, binding } as never)
  const pending = new Map<PendingQuestion, () => Promise<void>>()
  const registerPendingInteraction = vi.fn((_precedence: (value: PendingQuestion) => number) => (
    value: PendingQuestion,
    delegate: () => Promise<void>,
  ) => {
    _precedence(value)
    pending.set(value, delegate)
    return () => { pending.delete(value) }
  })
  // The answer divert reads the same published carriers the seat does.
  // Provided both ways: as the `uiSession` member (structural face) and as the
  // standalone dotted service `uiSession.sessionStatus` the inject gate checks.
  const sessionStatus = {
    getSnapshot: () => {
      const snapshot = new Map<SessionId, { pendingInteraction: PendingQuestion | undefined }>()
      for (const [carrier] of pending) snapshot.set(carrier.sessionId, { pendingInteraction: carrier })
      return snapshot
    },
    subscribe: () => () => {},
  }
  ctx.provide('uiSession', {
    registerPendingInteraction,
    sessionStatus,
  } as never)
  ctx.provide('uiSession.sessionStatus', sessionStatus as never)
  const registerNode = vi.fn((_definition: { kind: string }) => () => {})
  ctx.provide('uiConversation', { events: { register: registerNode } } as never)
  // Slash-pipeline stub: only reached through the entry inject's sessionId
  // path (a direct inject() call without one is inert by contract).
  const attachAnswer = vi.fn(() => () => {})
  const answerTrack = vi.fn()
  const answerArbitrate = vi.fn(() => 'pass' as const)
  const sessionOf = vi.fn(() => ({ attachAnswer, track: answerTrack, arbitrate: answerArbitrate }) as never)
  ctx.provide('inputTriggers', { registerSource: () => () => {}, sessionOf } as never)
  let listener: QuestionListener | undefined
  const on = vi.fn((event: string, value: QuestionListener) => {
    expect(event).toBe('user-questions/request')
    listener = value
    return () => { listener = undefined }
  })
  const remoteQuestions = {
    attachWait: vi.fn((_sessionId: SessionId, _callId: ToolCallId, signal: AbortSignal) => {
      const ended = Promise.withResolvers<IteratorResult<{ remainingMs: number }>>()
      const dispose = (): void => {
        signal.removeEventListener('abort', dispose)
        ended.resolve({ done: true, value: undefined })
      }
      signal.addEventListener('abort', dispose, { once: true })
      let first = true
      return {
        dispose, send: () => {}, end: () => {},
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (!first) return ended.promise
            first = false
            return Promise.resolve({ done: false as const, value: { remainingMs } })
          },
        }),
      }
    }),
    answer: vi.fn(async (
      _sessionId: SessionId, _callId: string, _answer: QuestionAnswer,
    ): Promise<RemoteBooleanResult> => ({ ok: true, value: true })),
  }
  // The exact `session/projections` read the parked-receipt settle makes
  // (ask-divert-restart-1213): the Host's own fold, the same one its gate
  // gates on. Defaults to the continued ask this fixture also projects.
  const projectionsRead = vi.fn((_request: { readonly sessionId: SessionId }) => Promise.resolve({
    ok: true as const,
    value: { kind: 'sequenced' as const, asOfSeq: 1, values: { userQuestions: view([CONTINUED]) } },
  }))
  ctx.provide('remote.userQuestions', remoteQuestions as never)
  ctx.provide('remote', { $on: on, userQuestions: remoteQuestions, session: { projections: projectionsRead } } as never)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  const invoke = (
    owner: Context,
    request: QuestionRequest,
    next: QuestionNext,
  ): Promise<QuestionAnswer> => {
    if (listener === undefined) throw new Error('question listener was not installed')
    return listener.call(owner, request, next)
  }
  return {
    ctx,
    slots,
    locale,
    agent,
    scopeOf,
    pending: { getSnapshot: () => [...pending.keys()] },
    /** The answer-panel provider this plugin fills for the tool call row. */
    panels: () => ctx.get('userQuestionPanels'),
    registerPendingInteraction,
    /** Slash-pipeline stub handles, for the entry inject's answer-surface face. */
    slash: { sessionOf, attachAnswer, answerTrack, answerArbitrate },
    registerNode,
    on,
    fiber,
    list,
    binding,
    projection,
    inbox,
    remoteQuestions,
    projectionsRead,
    invoke,
    async releasePending() {
      const delegates = [...pending.values()]
      pending.clear()
      await Promise.allSettled(delegates.map(delegate => delegate()))
    },
  }
}

const timed = (): QuestionRequest => ({
  questions: QUESTIONS,
  wait: { callId: CALL, timed: true },
})

describe('apply', () => {
  it('delegates an expired foreground wait and releases its claim stream', async () => {
    const b = await bench()
    const dispose = vi.fn()
    b.remoteQuestions.attachWait.mockImplementationOnce(() => ({
      dispose, send: () => {}, end: () => {},
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: true as const, value: undefined }),
      }),
    }))
    try {
      const next = vi.fn(async () => ANSWER)

      await expect(b.invoke(b.agent, timed(), next)).resolves.toBe(ANSWER)

      expect(next).toHaveBeenCalledOnce()
      expect(dispose).toHaveBeenCalledOnce()
      expect(b.remoteQuestions.attachWait.mock.calls[0]![2].aborted).toBe(true)
      expect(b.pending.getSnapshot()[0]?.snapshot()).toMatchObject({ channel: 'none' })
      b.projection.set(view([]))
      expect(b.pending.getSnapshot()).toEqual([])
    } finally {
      await b.fiber.dispose()
    }
  })

  it('does not attach a cancelled claim after its first frame', async () => {
    const b = await bench(true, [CONTINUED])
    const controller = new AbortController()
    b.remoteQuestions.attachWait.mockImplementationOnce(() => ({
      dispose: vi.fn(), send: () => {}, end: () => {},
      [Symbol.asyncIterator]: () => ({
        next: () => {
          controller.abort()
          return Promise.resolve({ done: false as const, value: { remainingMs: 60_000 } })
        },
      }),
    }))
    try {
      await expect(b.invoke(b.agent, { ...timed(), signal: controller.signal }, async () => ANSWER))
        .rejects.toMatchObject({ code: 'ASK_ABORTED' })
      const card = b.pending.getSnapshot()[0]!
      expect(card.snapshot()).toMatchObject({ state: 'continued', channel: 'rpc' })
      await card.answer(ANSWER)
      expect(b.remoteQuestions.answer).toHaveBeenCalledOnce()
    } finally {
      await b.fiber.dispose()
    }
  })

  it('keeps a timed card during a Session update before the claim first frame', async () => {
    const b = await bench()
    const opening = Promise.withResolvers<IteratorResult<{ remainingMs: number }>>()
    const ended = Promise.withResolvers<IteratorResult<{ remainingMs: number }>>()
    b.remoteQuestions.attachWait.mockImplementationOnce(() => {
      let reads = 0
      return {
        dispose: () => { ended.resolve({ done: true, value: undefined }) },
        send: () => {}, end: () => {},
        [Symbol.asyncIterator]: () => ({ next: () => ++reads === 1 ? opening.promise : ended.promise }),
      }
    })
    try {
      const result = b.invoke(b.agent, timed(), async () => ANSWER)
      const card = b.pending.getSnapshot()[0]!
      b.list.set({ ...b.list.getSnapshot() })
      expect(b.pending.getSnapshot()).toContain(card)
      expect(card.snapshot().closed).toBe(false)

      opening.resolve({ done: false, value: { remainingMs: 60_000 } })
      await vi.waitFor(() => { expect(card.snapshot().channel).toBe('waterfall') })
      await card.answer(ANSWER)
      await expect(result).resolves.toEqual(ANSWER)
    } finally {
      opening.resolve({ done: true, value: undefined })
      await b.fiber.dispose()
    }
  })

  it('attaches an indefinite request before publishing control back to the caller', async () => {
    const b = await bench()
    try {
      const result = b.invoke(b.agent, { questions: QUESTIONS }, async () => ANSWER)
      expect(b.pending.getSnapshot()[0]?.snapshot().channel).toBe('waterfall')
      await b.pending.getSnapshot()[0]!.answer(ANSWER)
      await expect(result).resolves.toEqual(ANSWER)
    } finally {
      await b.fiber.dispose()
    }
  })

  it('keeps a claim until the Host accepts an answer submitted after the deadline', async () => {
    const b = await bench()
    vi.useFakeTimers()
    const wait = new TimedQuestionWait(Date.now() + 5_000, undefined, new Error('unclaimed timeout'))
    const claimed = Promise.withResolvers<undefined>()
    const released = Promise.withResolvers<undefined>()
    const dispose = vi.fn(() => { released.resolve(undefined) })
    b.remoteQuestions.attachWait.mockImplementationOnce((_sessionId, _callId, signal) => {
      const iterator = wait.attach(signal)[Symbol.asyncIterator]()
      let reads = 0
      return {
        dispose, send: () => {}, end: () => {},
        [Symbol.asyncIterator]: () => ({
          next: () => {
            const result = iterator.next()
            if (++reads === 2) claimed.resolve(undefined)
            return result
          },
        }),
      }
    })
    try {
      const result = b.invoke(b.agent, timed(), async () => ANSWER)
      await claimed.promise
      const pending = b.pending.getSnapshot()[0]!
      await vi.advanceTimersByTimeAsync(6_000)
      await pending.answer(ANSWER)
      await expect(result).resolves.toEqual(ANSWER)

      // The event carrier sends the answer only after its Client listener returns.
      // Keep delivery withheld while the original deadline is already past.
      await vi.advanceTimersByTimeAsync(1_000)
      expect(wait.signal.aborted).toBe(false)
      expect(dispose).not.toHaveBeenCalled()

      wait.close(new Error('Host accepted the answer'))
      await released.promise
      expect(dispose).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      wait.close(new Error('test ended'))
      await b.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('declares the services it binds', () => {
    expect(inject).toEqual([
      'sessions', 'remote', 'remote.userQuestions', 'uiSession', 'uiSession.sessionStatus', 'slots', 'locale', 'uiConversation', 'inputTriggers',
    ])
  })

  it('installs the Remote Event listener and delegates an unscoped request', async () => {
    const b = await bench(false)
    const next = vi.fn(async () => ANSWER)

    await expect(b.invoke(b.ctx, { questions: QUESTIONS }, next)).resolves.toBe(ANSWER)

    expect(b.on).toHaveBeenCalledOnce()
    expect(next).toHaveBeenCalledOnce()
    expect(b.slots.entries('conversation.composer')).toHaveLength(0)
    expect(b.pending.getSnapshot()).toEqual([])
  })

  it('registers the late-reply conversation nodes with the conversation runtime', async () => {
    const b = await bench()

    expect(b.registerNode).toHaveBeenCalledTimes(3)
    expect(b.registerNode.mock.calls[0]![0]).toMatchObject({ kind: 'user-question-reply', target: 'chat' })
    expect(b.registerNode.mock.calls[1]![0]).toMatchObject({ kind: 'answered-user-question', target: 'chat' })
    expect(b.registerNode.mock.calls[2]![0]).toMatchObject({ kind: 'queued-question-reply', target: 'chat' })
    expect(b.slots.entries('conversation.chat.node').map(entry => entry.options.key)).toEqual(['question-reply'])
  })

  it('follows only bound Sessions and drops a projection subscription with its Session', async () => {
    const b = await bench(true, 'absent')
    const other = 'session-unbound' as SessionId
    expect(b.pending.getSnapshot()).toEqual([])

    b.list.set({ ...b.list.getSnapshot(), ids: [SESSION_ID, other], byId: { [SESSION_ID]: { id: SESSION_ID }, [other]: { id: other } } })
    expect(b.binding).toHaveBeenCalledWith(other)
    b.projection.set(view([CONTINUED]))
    expect(b.pending.getSnapshot().map(card => card.key)).toEqual([`question:${SESSION_ID}:${CALL}`])

    // Unbinding the Session removes its cards and stops following its projection.
    b.list.set({ ...b.list.getSnapshot(), ids: [other], byId: { [other]: { id: other } } })
    expect(b.pending.getSnapshot()).toEqual([])
    b.projection.set(view([{ ...CONTINUED, callId: brandString<ToolCallId>('call-after-unbind') }]))
    expect(b.pending.getSnapshot()).toEqual([])
  })

  it('projects a scoped request through one stable composer and returns its answer', async () => {
    const b = await bench()
    const next = vi.fn(async () => ANSWER)
    const result = b.invoke(b.agent, { questions: QUESTIONS }, next)
    await Promise.resolve()

    const entry = b.slots.entries('conversation.composer')[0]!
    expect(entry.component).toBe(QuestionComposer)
    expect(entry.locale).toBe('question')
    const store = entry.store as ReturnType<typeof createQuestionDraftStore>
    expect(store.create(SESSION_ID).getSnapshot()).toEqual({ progressByRequest: {} })
    const pending = b.pending.getSnapshot()[0]!
    const face = (entry.inject as () => {
      keyedHooks: { questionCard: (key: string) => PendingQuestion | undefined }
      answerTriggers: QuestionComposerProps['answerTriggers']
    })()
    expect(face.keyedHooks.questionCard(pending.key)).toBe(pending)
    expect(face.keyedHooks.questionCard('question:missing')).toBeUndefined()
    // No sessionId (the framework hands one only to a Session-bound entry):
    // the answer-surface face is inert — no controller resolution, pass-through keys.
    expect(face.answerTriggers.arbitrate('enter', false)).toBe('pass')
    expect(face.answerTriggers.attach(() => false)).toBeTypeOf('function')
    face.answerTriggers.track('/g', 2, 'plain', 1)
    expect(b.slash.sessionOf).not.toHaveBeenCalled()
    expect(b.slash.answerTrack).not.toHaveBeenCalled()
    const select = entry.select as (
      owner: { pendingInteraction: PendingQuestion | undefined },
    ) => PendingQuestion | null
    expect(select({ pendingInteraction: undefined })).toBeNull()
    // An intent-less request declines the takeover: the resident composer — the
    // ordinary chat input — takes the seat instead (ask-native-input-1128).
    expect(select({ pendingInteraction: pending })).toBeNull()
    expect(select({ pendingInteraction: new PendingQuestion(SESSION_ID, PLAN_QUESTIONS) })?.kind).toBe('plan-review')
    const approval = new PendingQuestion(SESSION_ID, [{ id: 'cua-app-access', question: 'Allow?',
      intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' } }])
    expect(select({ pendingInteraction: approval })).toBe(approval)
    expect(pending).toMatchObject({ kind: 'question', sessionId: SESSION_ID, questions: QUESTIONS, callId: undefined })
    expect(pending.snapshot()).toEqual({
      state: 'open',
      channel: 'waterfall', closed: false,
    })

    await pending.answer(ANSWER)
    await expect(result).resolves.toBe(ANSWER)
    expect(next).not.toHaveBeenCalled()
    expect(b.pending.getSnapshot()).toEqual([])
    expect(b.slots.entries('conversation.composer')).toHaveLength(1)
  })

  it('a request the Host never named ends with ASK_CANCELLED when the user closes its panel', async () => {
    const b = await bench()
    const result = b.invoke(b.agent, { questions: QUESTIONS }, async () => ANSWER)
    await Promise.resolve()
    const pending = b.pending.getSnapshot()[0]!
    expect(pending.dismissal).toBe('cancel')
    const rejection = expect(result).rejects.toMatchObject({
      name: 'UserQuestionError',
      code: 'ASK_CANCELLED',
      message: 'the user cancelled ask_user_question',
    })

    await pending.dismiss()
    await rejection
    expect(b.pending.getSnapshot()).toEqual([])
  })

  it('removes an aborted blocking request while preserving the stable composer', async () => {
    const b = await bench()
    const controller = new AbortController()
    const result = b.invoke(b.agent, { questions: QUESTIONS, signal: controller.signal }, async () => ANSWER)
    await Promise.resolve()
    expect(b.pending.getSnapshot()).toHaveLength(1)

    controller.abort()

    await expect(result).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    expect(b.pending.getSnapshot()).toEqual([])
    expect(b.slots.entries('conversation.composer')).toHaveLength(1)
  })

  it('delegates an active request when its interaction domain unloads, and settles the release only once the listener has handed it on', async () => {
    const b = await bench()
    const handedOn = Promise.withResolvers<typeof ANSWER>()
    const next = vi.fn(() => handedOn.promise)
    const result = b.invoke(b.agent, { questions: QUESTIONS }, next)
    await Promise.resolve()
    expect(b.pending.getSnapshot()).toHaveLength(1)

    let released = false
    const release = b.releasePending().then(() => { released = true })
    await Promise.resolve()
    await Promise.resolve()
    // The registry's release awaits the listener's `next()`, exactly as the
    // blocking question always did, so a plugin teardown never resolves ahead
    // of the request it is handing back.
    expect(next).toHaveBeenCalledOnce()
    expect(released).toBe(false)

    handedOn.resolve(ANSWER)
    await release

    expect(released).toBe(true)
    await expect(result).resolves.toBe(ANSWER)
    expect(b.pending.getSnapshot()).toEqual([])
  })

  it('keys a timed request by Session and call and never settles it on the Client', async () => {
    const b = await bench()
    vi.useFakeTimers()
    try {
      const result = b.invoke(b.agent, timed(), async () => ANSWER)
      await Promise.resolve()
      const pending = b.pending.getSnapshot()[0]!
      expect(pending.key).toBe(`question:${SESSION_ID}:${CALL}`)
      expect(pending.dismissal).toBe('hide')
      expect(pending.snapshot()).toEqual({
        state: 'open', channel: 'waterfall', closed: false,
      })
      // The Client adopts no deadline of its own: no local clock, no local
      // settlement, so the call stays answerable however long the user takes.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(vi.getTimerCount()).toBe(0)
      expect(b.pending.getSnapshot()).toEqual([pending])
      expect(pending.snapshot().channel).toBe('waterfall')

      await pending.answer(ANSWER)
      await expect(result).resolves.toBe(ANSWER)
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a Host-measured remaining wait instead of anchoring it to the Client clock', async () => {
    const b = await bench(true, [], 2_000)
    vi.useFakeTimers()
    try {
      const result = b.invoke(b.agent, timed(), async () => ANSWER)
      await Promise.resolve()
      const pending = b.pending.getSnapshot()[0]!
      await vi.advanceTimersByTimeAsync(3_000)
      expect(vi.getTimerCount()).toBe(0)
      expect(pending.snapshot().channel).toBe('waterfall')

      await pending.answer(ANSWER)
      await expect(result).resolves.toBe(ANSWER)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a card-keyed request without a deadline waits with no local clock', async () => {
    const b = await bench()
    // Nothing settles an indefinite wait, so the request stays pending past this test.
    void b.invoke(b.agent, { questions: QUESTIONS, wait: { callId: CALL } }, async () => ANSWER)
    await Promise.resolve()

    const pending = b.pending.getSnapshot()[0]!
    expect(pending.key).toBe(`question:${SESSION_ID}:${CALL}`)
    expect(pending.dismissal).toBe('hide')
    expect(pending.snapshot()).toEqual({
      state: 'open', channel: 'waterfall', closed: false,
    })
  })

  it('closing a card-keyed panel only leaves the seat, and the panel provider brings it back', async () => {
    const b = await bench()
    const next = vi.fn(async () => ANSWER)
    const result = b.invoke(b.agent, timed(), next)
    await Promise.resolve()
    const pending = b.pending.getSnapshot()[0]!

    await pending.dismiss()

    // Nothing settled: the tool call still waits, and its countdown still runs.
    expect(b.pending.getSnapshot()).toEqual([])
    expect(next).not.toHaveBeenCalled()
    expect(pending.snapshot()).toMatchObject({ channel: 'waterfall', closed: false })

    expect(b.panels()?.reveal(SESSION_ID, CALL)).toBe(true)
    expect(b.pending.getSnapshot()).toEqual([pending])

    await pending.answer(ANSWER)
    await expect(result).resolves.toBe(ANSWER)
  })

  it('reveals nothing for a call this Client holds no card for', async () => {
    const b = await bench()
    expect(b.panels()?.reveal(SESSION_ID, 'call-unknown')).toBe(false)
    expect(b.pending.getSnapshot()).toEqual([])
  })

  it('withdraws the panel provider with the plugin lifetime', async () => {
    const b = await bench()
    expect(b.panels()).toBeDefined()

    await b.fiber.dispose()

    expect(b.panels()).toBeUndefined()
  })

  it('keeps a timed card through a cancelled delivery until the projection closes it', async () => {
    const b = await bench()
    const controller = new AbortController()
    const result = b.invoke(b.agent, { ...timed(), signal: controller.signal }, async () => ANSWER)
    await Promise.resolve()
    const pending = b.pending.getSnapshot()[0]!

    controller.abort()
    await expect(result).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    expect(b.pending.getSnapshot()).toEqual([pending])
    expect(pending.snapshot().channel).toBe('none')

    b.projection.set(view([CONTINUED]))
    expect(b.pending.getSnapshot()).toEqual([pending])
    expect(pending.snapshot()).toMatchObject({ state: 'continued', channel: 'rpc' })

    b.projection.set(view([]))
    expect(b.pending.getSnapshot()).toEqual([])
    expect(pending.snapshot().closed).toBe(true)
  })

  it('creates a continued card from the projection and answers it through the Remote path', async () => {
    const b = await bench()

    b.projection.set(view([CONTINUED, { callId: brandString<ToolCallId>('call-other'), questions: [...QUESTIONS], state: 'continued' }]))
    const cards = b.pending.getSnapshot()
    expect(cards.map(card => card.key)).toEqual([
      `question:${SESSION_ID}:${CALL}`, `question:${SESSION_ID}:call-other`,
    ])
    const card = cards[0]!
    expect(card.snapshot()).toMatchObject({ state: 'continued', channel: 'rpc' })
    expect(card.liveKeys()).toEqual(cards.map(item => item.key))

    await card.answer(ANSWER)
    expect(b.remoteQuestions.answer).toHaveBeenCalledWith(SESSION_ID, CALL, ANSWER, undefined)

    b.remoteQuestions.answer.mockResolvedValueOnce({ ok: true, value: false })
    await expect(card.answer(ANSWER)).rejects.toThrow(/no longer answerable/)
    b.remoteQuestions.answer.mockResolvedValueOnce({ ok: false, error: { message: 'offline' } })
    await expect(card.answer(ANSWER)).rejects.toThrow('offline')
  })

  it('queues an older answer while a later question is waiting', async () => {
    const currentCall = brandString<ToolCallId>('call-current')
    const b = await bench(true, [CONTINUED, { ...CONTINUED, callId: currentCall, state: 'open' }])
    const current = b.invoke(b.agent, { ...timed(), wait: { callId: currentCall, timed: true } }, async () => ANSWER)
    await vi.waitFor(() => {
      expect(b.pending.getSnapshot().find(card => card.callId === currentCall)?.snapshot().channel).toBe('waterfall')
    })

    const currentCard = b.pending.getSnapshot().find(card => card.callId === currentCall)!
    const earlier = b.pending.getSnapshot().find(card => card.callId === CALL)!
    expect(earlier.snapshot()).toMatchObject({ state: 'continued', channel: 'rpc' })
    await earlier.answer(ANSWER)
    expect(b.remoteQuestions.answer).toHaveBeenCalledWith(SESSION_ID, CALL, ANSWER, undefined)
    expect(currentCard.snapshot().channel).toBe('waterfall')

    await currentCard.answer(ANSWER)
    await expect(current).resolves.toEqual(ANSWER)
  })

  it('does not reopen a queued older answer after a browser reconnect', async () => {
    const currentCall = brandString<ToolCallId>('call-current')
    const active = [CONTINUED, { ...CONTINUED, callId: currentCall, state: 'open' as const }]
    const b = await bench(true, active)
    try {
      const current = b.invoke(b.agent, { ...timed(), wait: { callId: currentCall, timed: true } }, async () => ANSWER)
      await vi.waitFor(() => {
        expect(b.pending.getSnapshot().find(card => card.callId === currentCall)?.snapshot().channel).toBe('waterfall')
      })
      const oldCard = b.pending.getSnapshot()[0]!
      b.inbox.set(queuedInbox(CALL))

      expect(oldCard.snapshot().closed).toBe(true)
      expect(b.pending.getSnapshot().map(card => card.callId)).toEqual([currentCall])
      expect(b.panels()?.reveal(SESSION_ID, CALL)).toBe(false)

      b.inbox.set(emptyInbox())
      expect(b.pending.getSnapshot().find(card => card.callId === CALL)?.snapshot())
        .toMatchObject({ state: 'continued', channel: 'rpc' })
      await b.pending.getSnapshot().find(card => card.callId === currentCall)!.answer(ANSWER)
      await expect(current).resolves.toEqual(ANSWER)
    } finally {
      await b.fiber.dispose()
    }

    const reconnected = await bench(true, active, 60_000, queuedInbox(CALL))
    try {
      expect(reconnected.pending.getSnapshot()).toEqual([])
      expect(reconnected.panels()?.reveal(SESSION_ID, CALL)).toBe(false)
    } finally {
      await reconnected.fiber.dispose()
    }
  })

  it('ignores unrelated inbox entries and recognizes a next-turn reply', async () => {
    const otherCall = brandString<ToolCallId>('call-other')
    const b = await bench(true, [CONTINUED, { ...CONTINUED, callId: otherCall }])
    try {
      b.inbox.set(undefined)
      expect(b.pending.getSnapshot().map(card => card.callId)).toEqual([CALL, otherCall])

      b.inbox.set({
        'next-step': [null, { source: null }, { source: { kind: 'other', callId: CALL } },
          { source: { kind: 'user-question-reply', callId: 42 } }],
        'next-turn': [{ source: { kind: 'user-question-reply', callId: otherCall } }],
      })
      expect(b.pending.getSnapshot().map(card => card.callId)).toEqual([CALL])
      expect(b.panels()?.reveal(SESSION_ID, otherCall)).toBe(false)
    } finally {
      await b.fiber.dispose()
    }
  })

  it('publishes a plan-review request ahead of plain questions', async () => {
    const b = await bench()
    const result = b.invoke(b.agent, { questions: PLAN_QUESTIONS }, async () => ANSWER)
    await Promise.resolve()

    const pending = b.pending.getSnapshot()[0]!
    expect(pending.kind).toBe('plan-review')
    const precedence = b.registerPendingInteraction.mock.calls[0]![0]
    expect(precedence(pending)).toBe(2)
    expect(precedence(new PendingQuestion(SESSION_ID, QUESTIONS))).toBe(1)

    await pending.answer(ANSWER)
    await expect(result).resolves.toBe(ANSWER)
  })

  it('closing a continued panel keeps the question answerable from its tool call', async () => {
    const b = await bench()
    b.projection.set(view([CONTINUED]))
    const card = b.pending.getSnapshot()[0]!

    await card.dismiss()

    // No Remote call and no projection change: the dismissal is Client-local.
    expect(b.remoteQuestions.answer).not.toHaveBeenCalled()
    expect(b.pending.getSnapshot()).toEqual([])
    expect(card.snapshot()).toMatchObject({ state: 'continued', channel: 'rpc', closed: false })

    expect(b.panels()?.reveal(SESSION_ID, CALL)).toBe(true)
    expect(b.pending.getSnapshot()).toEqual([card])
  })

  it('ignores open rows and lets a re-delivered request attach to a projection-created card', async () => {
    const b = await bench(true, [{ ...CONTINUED, state: 'open' }])
    expect(b.pending.getSnapshot()).toEqual([])

    b.projection.set(view([CONTINUED]))
    const card = b.pending.getSnapshot()[0]!
    const result = b.invoke(b.agent, timed(), async () => ANSWER)
    await Promise.resolve()

    expect(b.pending.getSnapshot()).toEqual([card])
    expect(card.snapshot()).toMatchObject({ state: 'continued', channel: 'waterfall' })
    await card.answer(ANSWER)
    await expect(result).resolves.toBe(ANSWER)
    expect(b.remoteQuestions.answer).not.toHaveBeenCalled()
    expect(b.pending.getSnapshot()).toEqual([card])

    b.projection.set(view([]))
    expect(b.pending.getSnapshot()).toEqual([])
  })

  it('stops following the projection with the plugin lifetime', async () => {
    const b = await bench(true, [CONTINUED])
    const card = b.pending.getSnapshot()[0]!
    expect(b.slots.entries('conversation.composer')).toHaveLength(1)

    await b.fiber.dispose()

    // Teardown drops every card, hidden ones included: a hidden card is not in
    // the pending-interaction registry, so nothing else would end its request.
    expect(b.slots.entries('conversation.composer')).toHaveLength(0)
    expect(b.pending.getSnapshot()).toEqual([])
    expect(card.snapshot().closed).toBe(true)

    b.projection.set(view([CONTINUED, { callId: brandString<ToolCallId>('call-after-dispose'), questions: [...QUESTIONS], state: 'continued' }]))
    expect(b.pending.getSnapshot()).toEqual([])
  })

  it("publishes the card's selection and option-walk keys as fixed reference rows", async () => {
    const registerFixed = vi.fn((_command: unknown) => () => {})
    // FORK ask-ctrl-arrow-nav-1123: the option-nav row presents its keys
    // through the binding authority (Ctrl+↑/↓), so the stub echoes the
    // Windows presentation of a control chord and leaves every other
    // binding on the display it had.
    const describeBinding = vi.fn((binding: { code: string; modifiers: readonly string[] } | null) => ({
      keys: binding !== null && binding.modifiers.includes('control')
        ? ['Ctrl', '+', binding.code === 'ArrowUp' ? '↑' : '↓']
        : ['Shift', 'Enter'],
    }))
    const b = await bench(true, [], 60_000, emptyInbox(), {
      describeBinding,
      registerFixed,
    })
    try {
      expect(registerFixed).toHaveBeenCalledTimes(3)
      const rows = registerFixed.mock.calls.map(([command]) => command as {
        id: string
        label: () => string
        keys: readonly string[]
        bindings: readonly { code: string; modifiers: readonly string[] }[]
        group: string
      })
      // ask-panel-retire-1127: the pager row retired with the option pages;
      // selection and option-walk rows stay with the retained decision card.
      expect(rows.map(row => row.id)).toEqual([
        'fixed.question-advance', 'fixed.question-select', 'fixed.question-option-nav',
      ])
      // A key the dictionaries do not carry would surface as the bare key.
      const labels = rows.map(row => row.label())
      expect(labels).not.toContain('shortcut.advance')
      expect(labels).not.toContain('shortcut.select')
      expect(labels).not.toContain('shortcut.optionNav')
      expect(labels.every(label => label.length > 0)).toBe(true)
      expect(rows[0]).toMatchObject({ group: 'input' })
      expect(rows[1]).toMatchObject({
        group: 'input', keys: ['Enter', 'Space'],
        bindings: [{ code: 'Enter', modifiers: [] }, { code: 'Space', modifiers: [] }],
      })
      expect(rows[2]).toMatchObject({
        group: 'input', keys: ['Ctrl', '+', '↑', 'Ctrl', '+', '↓'],
        bindings: [{ code: 'ArrowUp', modifiers: ['control'] }, { code: 'ArrowDown', modifiers: ['control'] }],
      })
      // The ring pair is reserved through the binding authority at registration.
      expect(describeBinding).toHaveBeenCalledWith({ code: 'ArrowUp', modifiers: ['control'] })
      expect(describeBinding).toHaveBeenCalledWith({ code: 'ArrowDown', modifiers: ['control'] })
    } finally {
      await b.fiber.dispose()
    }
  })
})

describe('questionAnswerSink', () => {
  it('turns a plain send into the single question’s own custom answer', async () => {
    const b = await bench()
    try {
      const result = b.invoke(b.agent, { questions: QUESTIONS }, async () => ANSWER)
      await Promise.resolve()
      const sink = b.ctx.get('questionAnswerSink')
      expect(sink).toBeDefined()

      await expect(sink!.answer(SESSION_ID, 'Fast')).resolves.toEqual({ kind: 'success' })
      // BAD_ANSWER, unchanged: one entry per question, the text as `custom`.
      await expect(result).resolves.toEqual({ answers: [{ id: 'mode', selected: [], custom: 'Fast' }] })
      expect(b.pending.getSnapshot()).toEqual([])
    } finally {
      await b.fiber.dispose()
    }
  })

  it('carries the draft attachments on the answer itself (ask-answer-attachments-1216)', async () => {
    const b = await bench()
    try {
      const result = b.invoke(b.agent, { questions: QUESTIONS }, async () => ANSWER)
      await Promise.resolve()
      const sink = b.ctx.get('questionAnswerSink')!
      const attachments = [
        { type: 'image' as const, mediaType: 'image/png' as const, data: 'AA==' },
        { type: 'file' as const, receiptId: 'staged-1' },
      ]

      await expect(sink.answer(SESSION_ID, 'Fast', attachments)).resolves.toEqual({ kind: 'success' })
      // Every attachment rides the answer itself — files and images alike —
      // so the message carrying the answer text carries them too, and no
      // ordinary message follows the send.
      await expect(result).resolves.toEqual({
        answers: [{ id: 'mode', selected: [], custom: 'Fast' }],
        content: attachments,
      })
    } finally {
      await b.fiber.dispose()
    }
  })

  it('lifts a plain send to the batch note for a multi-question request', async () => {
    const b = await bench()
    try {
      const questions = [
        { id: 'first', question: 'First?' },
        { id: 'second', question: 'Second?' },
      ]
      const result = b.invoke(b.agent, { questions }, async () => ANSWER)
      await Promise.resolve()
      const sink = b.ctx.get('questionAnswerSink')!

      await expect(sink.answer(SESSION_ID, 'the answer')).resolves.toEqual({ kind: 'success' })
      await expect(result).resolves.toEqual({
        answers: [{ id: 'first', selected: [] }, { id: 'second', selected: [] }],
        note: 'the answer',
      })
    } finally {
      await b.fiber.dispose()
    }
  })

  it('leaves both text fields out for a blank draft (an attachments-only send)', async () => {
    const b = await bench()
    try {
      const single = b.invoke(b.agent, { questions: QUESTIONS }, async () => ANSWER)
      await Promise.resolve()
      const sink = b.ctx.get('questionAnswerSink')!

      // A blank draft carries no text: no `custom` on a single question, so
      // the batch stays the skip shape instead of recording an empty string.
      await expect(sink.answer(SESSION_ID, '   ')).resolves.toEqual({ kind: 'success' })
      await expect(single).resolves.toEqual({ answers: [{ id: 'mode', selected: [] }] })
    } finally {
      await b.fiber.dispose()
    }
  })

  it('lifts no note for a blank draft on a multi-question request', async () => {
    const b = await bench()
    try {
      const questions = [
        { id: 'first', question: 'First?' },
        { id: 'second', question: 'Second?' },
      ]
      const result = b.invoke(b.agent, { questions }, async () => ANSWER)
      await Promise.resolve()
      const sink = b.ctx.get('questionAnswerSink')!

      await expect(sink.answer(SESSION_ID, '')).resolves.toEqual({ kind: 'success' })
      await expect(result).resolves.toEqual({
        answers: [{ id: 'first', selected: [] }, { id: 'second', selected: [] }],
      })
    } finally {
      await b.fiber.dispose()
    }
  })

  it('declines a send no pending question owns and one a card presentation owns', async () => {
    const b = await bench()
    try {
      const sink = b.ctx.get('questionAnswerSink')!
      await expect(sink.answer(SESSION_ID, 'nothing pending')).resolves.toBeNull()

      // A card presentation keeps its own answer surface: the divert is for
      // the resident composer alone (ask-native-input-1128).
      const result = b.invoke(b.agent, { questions: PLAN_QUESTIONS }, async () => ANSWER)
      await Promise.resolve()
      await expect(sink.answer(SESSION_ID, 'not an option')).resolves.toBeNull()
      expect(b.pending.getSnapshot()).toHaveLength(1)

      await b.releasePending()
      await expect(result).resolves.toBe(ANSWER)
    } finally {
      await b.fiber.dispose()
    }
  })

  it('reports a failed settlement as an ordinary submission error', async () => {
    const b = await bench()
    try {
      const sink = b.ctx.get('questionAnswerSink')!
      // A card published before any channel attached: answer() has nothing to
      // settle through, so the send surfaces as an error and the composer
      // keeps the draft instead of swallowing it.
      const carrier = new PendingQuestion(SESSION_ID, QUESTIONS, CALL)
      b.registerPendingInteraction(() => 0)(carrier, async () => {})
      await expect(sink.answer(SESSION_ID, 'Fast')).resolves.toMatchObject({ kind: 'error' })
    } finally {
      await b.fiber.dispose()
    }
  })

  it('settles the continued ask from the Host projection with the sent text as the batch note (ask-divert-restart-1213)', async () => {
    const b = await bench()
    try {
      const sink = b.ctx.get('questionAnswerSink')!
      // The restart window: no card owns the Session here, so the settle
      // reads the Host's exact projection instead of a card carrier. A
      // two-question batch lifts the verbatim text to the batch-level note —
      // the receipt this settle records carries the user's actual intent.
      const pair: PendingUserQuestion = {
        callId: CALL,
        questions: [
          { id: 'mode', question: 'Choose a mode' },
          { id: 'scope', question: 'Choose a scope' },
        ],
        state: 'continued',
      }
      b.projectionsRead.mockResolvedValueOnce({
        ok: true, value: { kind: 'sequenced', asOfSeq: 2, values: { userQuestions: view([pair]) } },
      })

      await expect(sink.settleParked!(SESSION_ID, '两问按推荐，立单派工。')).resolves.toBe(true)

      expect(b.remoteQuestions.answer).toHaveBeenCalledWith(
        SESSION_ID, CALL,
        { answers: [{ id: 'mode', selected: [] }, { id: 'scope', selected: [] }], note: '两问按推荐，立单派工。' },
        undefined,
      )
    } finally {
      await b.fiber.dispose()
    }
  })

  it('never puts content on the parked settle — its message already carries the parts (ask-answer-attachments-1216)', async () => {
    const b = await bench()
    try {
      const sink = b.ctx.get('questionAnswerSink')!
      const pair: PendingUserQuestion = {
        callId: CALL,
        questions: [{ id: 'mode', question: 'Choose a mode' }],
        state: 'continued',
      }
      b.projectionsRead.mockResolvedValueOnce({
        ok: true, value: { kind: 'sequenced', asOfSeq: 2, values: { userQuestions: view([pair]) } },
      })

      await expect(sink.settleParked!(SESSION_ID, 'Fast', [
        { type: 'file', receiptId: 'staged-1' },
      ])).resolves.toBe(true)

      // The parked message was admitted by the ordinary prompt path and
      // already carries these parts; `content` would admit them a second time
      // into the reply (duplicate attachments on one message). `sources` stays
      // empty — a file receipt is not a stored image source.
      expect(b.remoteQuestions.answer).toHaveBeenCalledWith(
        SESSION_ID, CALL,
        { answers: [{ id: 'mode', selected: [], custom: 'Fast' }] },
        [],
      )
      expect(b.remoteQuestions.answer.mock.calls[0]?.[2]).not.toHaveProperty('content')
    } finally {
      await b.fiber.dispose()
    }
  })

  it('declines when the Host projection lists no continued ask', async () => {
    const b = await bench()
    try {
      const sink = b.ctx.get('questionAnswerSink')!
      b.projectionsRead.mockResolvedValueOnce({
        ok: true, value: { kind: 'sequenced', asOfSeq: 2, values: { userQuestions: view([]) } },
      })

      await expect(sink.settleParked!(SESSION_ID, 'no ask open')).resolves.toBe(false)
      expect(b.remoteQuestions.answer).not.toHaveBeenCalled()
    } finally {
      await b.fiber.dispose()
    }
  })

  it('declines a migration cut — cache hints are not an answerable fold', async () => {
    const b = await bench()
    try {
      const sink = b.ctx.get('questionAnswerSink')!
      b.projectionsRead.mockResolvedValueOnce({
        ok: true, value: { kind: 'migration-required', values: {} },
      } as never)

      await expect(sink.settleParked!(SESSION_ID, 'anything')).resolves.toBe(false)
      expect(b.remoteQuestions.answer).not.toHaveBeenCalled()
    } finally {
      await b.fiber.dispose()
    }
  })

  it('leaves plan-review to its own card — a plain send never answers it', async () => {
    const b = await bench()
    try {
      const sink = b.ctx.get('questionAnswerSink')!
      const review: PendingUserQuestion = { callId: CALL, questions: [...PLAN_QUESTIONS], state: 'continued' }
      b.projectionsRead.mockResolvedValueOnce({
        ok: true, value: { kind: 'sequenced', asOfSeq: 2, values: { userQuestions: view([review]) } },
      })

      await expect(sink.settleParked!(SESSION_ID, 'ship it')).resolves.toBe(false)
      expect(b.remoteQuestions.answer).not.toHaveBeenCalled()
    } finally {
      await b.fiber.dispose()
    }
  })

  it('maps a rejected answer to false so the parked message stays for the next send', async () => {
    const b = await bench()
    try {
      const sink = b.ctx.get('questionAnswerSink')!
      b.remoteQuestions.answer.mockResolvedValueOnce({ ok: false, error: { message: 'call already settled' } })

      await expect(sink.settleParked!(SESSION_ID, 'Fast')).resolves.toBe(false)
    } finally {
      await b.fiber.dispose()
    }
  })
})

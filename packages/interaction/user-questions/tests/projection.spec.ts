import { describe, expect, it } from 'vitest'
import { SessionLogOffset, SessionSeq, TOOL_OUTCOME_UNKNOWN, type SessionEvent } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createToolResultMessage, createUserMessage, type ToolCallId, type ToolSchema } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-tool-executor-ptc/types'
import {
  applyUserQuestionEvent, foldUserQuestions, isTimedAskUserQuestionSchema, questionsOf, TIMED_WAIT_PARAMETER,
  userQuestionProjectionDefinition,
} from '../src/projection.ts'

const callId = brandString<ToolCallId>('call_ask_1')
const toolArguments = JSON.stringify({
  questions: [{
    id: 'scope',
    question: 'Which scope?',
    header: 'Scope',
    options: [{ label: 'Tool only', description: 'Only the tool package.' }, { label: 'Everything' }],
    multi_select: true,
  }],
})
const questions = [{
  id: 'scope',
  question: 'Which scope?',
  header: 'Scope',
  options: [{ label: 'Tool only', description: 'Only the tool package.' }, { label: 'Everything' }],
  multiSelect: true,
}]

function event<K extends SessionEvent['type']>(seq: number, type: K, data: SessionEvent<K>['data']): SessionEvent {
  return { type, seq: SessionSeq(seq), time: seq, data } as SessionEvent
}

/** The `ask_user_question` schema as the blocking legacy tool declares it: no wait parameter. */
const legacySchema: ToolSchema = {
  name: 'ask_user_question',
  description: 'Ask the user a concise question.',
  parameters: { type: 'object', properties: { questions: { type: 'array' } } },
}

/** The `ask_user_question` schema as the timed tool declares it: the wait parameter marks it. */
const timedSchema: ToolSchema = {
  name: 'ask_user_question',
  description: 'Ask brief questions.',
  parameters: { type: 'object', properties: { questions: { type: 'array' }, [TIMED_WAIT_PARAMETER]: { type: 'integer' } } },
}

const bashSchema: ToolSchema = { name: 'bash', description: 'Run a command.', parameters: { type: 'object', properties: {} } }

/** The request header the model saw before it asked. */
function header(seq: number, tools: ToolSchema[] | undefined): SessionEvent {
  return event(seq, 'request/header', {
    header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, ...(tools === undefined ? {} : { tools }) },
    reason: 'initial',
  })
}

const timedHeader = header(0, [bashSchema, timedSchema])
const legacyHeader = header(0, [bashSchema, legacySchema])

const asked = event(1, 'tool/call', { turn: 1, step: 1, callId, name: 'ask_user_question', arguments: toolArguments })

function resulted(text: string, error?: { name: string; code: string }): SessionEvent {
  return event(2, 'tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({ callId, content: [{ type: 'text', text }], isError: error !== undefined }),
    ...(error === undefined ? {} : { error }),
  })
}

const reply = (text = '{}') => createUserMessage({
  source: { kind: 'user-question-reply', callId, outcome: 'answered' },
  content: [{ type: 'text', text }],
})

const answerBatch = [{ id: 'scope', selected: ['Tool only'], custom: 'also docs' }]
const answeredText = JSON.stringify({
  kind: 'answer_to_pending_question', tool: 'ask_user_question', callId,
  questions, answers: answerBatch,
})

const empty = { active: [], settled: [] }

describe('userQuestions projection fold', () => {
  it('recognises the timed tool schema by its wait parameter alone', () => {
    expect(isTimedAskUserQuestionSchema(timedSchema)).toBe(true)
    expect(isTimedAskUserQuestionSchema(legacySchema)).toBe(false)
    expect(isTimedAskUserQuestionSchema({ ...timedSchema, name: 'bash' })).toBe(false)
    expect(isTimedAskUserQuestionSchema({ name: 'ask_user_question', parameters: { type: 'object' } })).toBe(false)
  })

  it('opens a question asked under the timed schema and maps the tool vocabulary', () => {
    expect(foldUserQuestions([timedHeader, asked])).toEqual({ active: [{ callId, questions, state: 'open' }], settled: [] })
  })

  it('never tracks a call made under the blocking legacy tool, so a legacy Session folds to the empty view', () => {
    const legacyLog = [legacyHeader, asked]
    expect(foldUserQuestions(legacyLog)).toEqual(empty)
    expect(foldUserQuestions([...legacyLog, resulted('{"answers":[{"id":"scope","selected":["Tool only"]}]}')])).toEqual(empty)
    expect(foldUserQuestions([
      ...legacyLog,
      resulted('The tool call was interrupted after it was recorded.', { name: 'SessionFormatError', code: TOOL_OUTCOME_UNKNOWN }),
    ])).toEqual(empty)
    // No header at all, a header without tools, and a seeded header whose
    // tools are a placeholder string all read as the legacy tool.
    expect(foldUserQuestions([asked])).toEqual(empty)
    expect(foldUserQuestions([header(0, undefined), asked])).toEqual(empty)
    expect(foldUserQuestions([
      event(0, 'request/header', { header: { config: {}, tools: '{{tools}}' }, reason: 'initial' } as never),
      asked,
    ])).toEqual(empty)
  })

  it('follows the latest header when the composed tool changes mid-Session', () => {
    const later = event(3, 'tool/call', { turn: 2, step: 1, callId: brandString<ToolCallId>('call_ask_2'), name: 'ask_user_question', arguments: toolArguments })
    expect(foldUserQuestions([legacyHeader, asked, header(2, [timedSchema]), later])).toEqual({
      active: [{ callId: brandString<ToolCallId>('call_ask_2'), questions, state: 'open' }], settled: [],
    })
    expect(foldUserQuestions([timedHeader, asked, header(2, [legacySchema]), later])).toEqual({
      active: [{ callId, questions, state: 'open' }], settled: [],
    })
  })

  it('settles an in-time answer batch with that batch and holds every failure as continued (判据③ A+)', () => {
    expect(foldUserQuestions([timedHeader, asked, resulted('{"answers":[{"id":"scope","selected":["Tool only"]}]}')]))
      .toEqual({ active: [], settled: [{ callId, answers: [{ id: 'scope', selected: ['Tool only'] }] }] })
    // Only an answer batch leaves the active set: a live Host's failure
    // results (abort, cancellation, unexpected errors) and a non-batch
    // success keep the card `continued` and answerable instead of vanishing
    // silently — the admission gate must have something to hold.
    const continued = { active: [{ callId, questions, state: 'continued' }], settled: [] }
    expect(foldUserQuestions([timedHeader, asked, resulted('cancelled', { name: 'UserQuestionError', code: 'ASK_CANCELLED' })])).toEqual(continued)
    expect(foldUserQuestions([timedHeader, asked, resulted('aborted', { name: 'UserQuestionError', code: 'ASK_ABORTED' })])).toEqual(continued)
    expect(foldUserQuestions([timedHeader, asked, resulted('boom', { name: 'Error', code: 'UNEXPECTED' })])).toEqual(continued)
    expect(foldUserQuestions([timedHeader, asked, resulted('NO_PROVIDER: no answerer', { name: 'UserQuestionError', code: 'NO_PROVIDER' })])).toEqual(continued)
    expect(foldUserQuestions([timedHeader, asked, resulted('not json at all')])).toEqual(continued)
    expect(foldUserQuestions([timedHeader, asked, resulted('{"answers":"nope"}')])).toEqual(continued)
    // A batch spelled inside an error result is a failure, whatever its text says.
    expect(foldUserQuestions([timedHeader, asked, event(2, 'tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({ callId, content: [{ type: 'text', text: '{"answers":[]}' }], isError: true }),
    })])).toEqual(continued)
  })

  it('keeps a pending call, or one the process never finished, answerable as continued', () => {
    const continued = { active: [{ callId, questions, state: 'continued' }], settled: [] }
    expect(foldUserQuestions([timedHeader, asked, resulted('{"pending":true,"callId":"call_ask_1"}')])).toEqual(continued)
    expect(foldUserQuestions([
      timedHeader,
      asked,
      resulted('The tool call was interrupted after it was recorded.', { name: 'SessionFormatError', code: TOOL_OUTCOME_UNKNOWN }),
    ])).toEqual(continued)
  })

  it('closes a continued question only when its reply is admitted as a user message', () => {
    const continued = [timedHeader, asked, resulted('{"pending":true,"callId":"call_ask_1"}')]
    const settled = { active: [], settled: [{ callId, answers: [] }] }
    expect(foldUserQuestions([
      ...continued,
      event(3, 'agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [reply()] }),
      event(4, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' }),
    ])).toEqual({ active: [{ callId, questions, state: 'continued' }], settled: [] })
    expect(foldUserQuestions([...continued, event(3, 'user/message', reply())])).toEqual(settled)
  })

  it('records the answers one reply carried, exactly once across its splice and its own event', () => {
    const replied = reply(answeredText)
    const settled = { active: [], settled: [{ callId, answers: answerBatch }] }
    const continued = [timedHeader, asked, resulted('{"pending":true,"callId":"call_ask_1"}')]
    expect(foldUserQuestions([...continued, event(3, 'user/message', replied)])).toEqual(settled)
    expect(foldUserQuestions([
      ...continued,
      event(3, 'agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [replied] }),
      event(4, 'user/message', replied),
    ])).toEqual(settled)
  })

  it('continues a pending PTC sub-call when only run_code appeared in the request header', () => {
    const subCallId = brandString<ToolCallId>('run_1:ptc:1')
    const dispatchData: SessionEvent<'tool/ptc-dispatch'>['data'] = {
      rootCallId: brandString<ToolCallId>('run_1'), parentCallId: brandString<ToolCallId>('run_1'), subCallId,
      name: 'ask_user_question', arguments: JSON.parse(toolArguments), isError: false,
      content: [{ type: 'text', text: JSON.stringify({ pending: true, callId: subCallId }) }],
    }
    const dispatch = event(2, 'tool/ptc-dispatch', dispatchData)
    const runCodeHeader = header(0, [{ name: 'run_code', description: 'Run code.', parameters: { type: 'object' } }])
    expect(foldUserQuestions([runCodeHeader, dispatch])).toEqual({
      active: [{ callId: subCallId, questions, state: 'continued' }], settled: [],
    })
    expect(foldUserQuestions([runCodeHeader, dispatch, dispatch])).toEqual({
      active: [{ callId: subCallId, questions, state: 'continued' }], settled: [],
    })
    expect(foldUserQuestions([runCodeHeader, event(2, 'tool/ptc-dispatch', {
      ...dispatchData, arguments: { questions: 'invalid' },
    })])).toEqual(empty)
    expect(foldUserQuestions([runCodeHeader, event(2, 'tool/ptc-dispatch', { ...dispatchData, isError: true })])).toEqual(empty)
    expect(foldUserQuestions([runCodeHeader, event(2, 'tool/ptc-dispatch', {
      ...dispatchData, content: [{ type: 'text', text: '{"answers":[]}' }],
    })])).toEqual(empty)
  })

  it('settles with no answers when the reply text carries none this reader can use', () => {
    const continued = [timedHeader, asked, resulted('{"pending":true,"callId":"call_ask_1"}')]
    const settled = { active: [], settled: [{ callId, answers: [] }] }
    expect(foldUserQuestions([...continued, event(3, 'user/message', reply('no json here'))])).toEqual(settled)
    expect(foldUserQuestions([...continued, event(3, 'user/message', reply('{"answers":"nope"}'))])).toEqual(settled)
    expect(foldUserQuestions([...continued, event(3, 'user/message', createUserMessage({
      source: { kind: 'user-question-reply', callId, outcome: 'answered' },
      content: [],
    }))])).toEqual(settled)
  })

  it('returns the same fold for unrelated events, unreadable calls, and an unchanged header', () => {
    const fold = [timedHeader, asked].reduce(applyUserQuestionEvent, { timed: false, questions: empty })
    expect(applyUserQuestionEvent(fold, event(5, 'turn/start', { turn: 2 }))).toBe(fold)
    expect(applyUserQuestionEvent(fold, header(5, [timedSchema]))).toBe(fold)
    expect(applyUserQuestionEvent(fold, event(5, 'tool/call', {
      turn: 1, step: 2, callId: brandString<ToolCallId>('other'), name: 'bash', arguments: '{}',
    }))).toBe(fold)
    expect(applyUserQuestionEvent(fold, event(5, 'tool/call', {
      turn: 1, step: 2, callId: brandString<ToolCallId>('broken'), name: 'ask_user_question', arguments: '{not json',
    }))).toBe(fold)
    expect(applyUserQuestionEvent(fold, event(5, 'agent/inbox/spliced', {
      target: 'next-step', start: 0, inserted: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })],
    }))).toBe(fold)
    expect(applyUserQuestionEvent(fold, event(5, 'user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }],
    })))).toBe(fold)
    expect(applyUserQuestionEvent(fold, event(5, 'user/message', createUserMessage({
      source: { kind: 'user-question-reply', callId: brandString<ToolCallId>('other'), outcome: 'answered' },
      content: [{ type: 'text', text: '{}' }],
    })))).toBe(fold)
    expect(applyUserQuestionEvent(fold, event(2, 'tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({ callId: brandString<ToolCallId>('other'), content: [{ type: 'text', text: '{}' }], isError: false }),
    }))).toBe(fold)
  })

  it('tracks several timed calls at once and re-asks under a reused call id in place', () => {
    const otherId = brandString<ToolCallId>('call_ask_2')
    const other = event(3, 'tool/call', {
      turn: 1, step: 2, callId: otherId, name: 'ask_user_question',
      arguments: '{"questions":[{"id":"name","question":"Name?"}]}',
    })
    const both = [timedHeader, asked, other].reduce(applyUserQuestionEvent, { timed: false, questions: empty })
    expect(both.questions.active.map(question => question.callId)).toEqual([callId, otherId])

    const continued = applyUserQuestionEvent(both, resulted('{"pending":true,"callId":"call_ask_1"}'))
    expect(continued.questions.active.map(question => question.state)).toEqual(['continued', 'open'])

    const reasked = applyUserQuestionEvent(continued, asked)
    expect(reasked.questions.active.map(question => [question.callId, question.state]))
      .toEqual([[otherId, 'open'], [callId, 'open']])
  })

  it('keeps a tracked call whose result carries no text at all answerable as continued (判据③ A+)', () => {
    expect(foldUserQuestions([timedHeader, asked, event(2, 'tool/result', {
      turn: 1, step: 1, message: createToolResultMessage({ callId, content: [], isError: false }),
    })])).toEqual({ active: [{ callId, questions, state: 'continued' }], settled: [] })
  })

  it('records the card-level remark beside the batch it settled with (ask-focus-restore-1125)', () => {
    const noted = '{"answers":[{"id":"scope","selected":["Tool only"]}],"note":"顺带看看部署日志"}'
    const settledWithNote = { active: [], settled: [{ callId, answers: [{ id: 'scope', selected: ['Tool only'] }], note: '顺带看看部署日志' }] }
    // In-time result: the note rides the batch into the settled record.
    expect(foldUserQuestions([timedHeader, asked, resulted(noted)])).toEqual(settledWithNote)
    // Late reply: the steered envelope carries it the same way.
    const continued = [timedHeader, asked, resulted('{"pending":true,"callId":"call_ask_1"}')]
    expect(foldUserQuestions([...continued, event(3, 'user/message', reply(noted))])).toEqual(settledWithNote)
    // The strict state and wire schemas accept the field — and records
    // written before it still parse (optional, backwards compatible).
    const view = { active: [], settled: [{ callId: 'call_ask_1', answers: answerBatch, note: '题外话' }] }
    expect(userQuestionProjectionDefinition.stateSchema.parse({ inheritedEventCount: 0, timed: true, questions: view }))
      .toMatchObject({ questions: view })
    expect(userQuestionProjectionDefinition.wire.viewSchema.parse({
      active: [], settled: [{ callId: 'call_ask_1', answers: answerBatch }],
    })).toBeTruthy()
  })

  it('restores a checkpointed state in service vocabulary and refuses duplicate call ids', () => {
    const full = {
      callId: 'call_ask_1',
      questions: [
        {
          id: 'plan', question: 'Approve?', detail: '# Plan', header: 'Review',
          options: [{ label: 'Approve', description: 'Ship it.' }, { label: 'Refuse' }], multiSelect: false,
        },
        { id: 'bare', question: 'Anything else?' },
      ],
      state: 'continued',
    }
    const view = { active: [full], settled: [{ callId: 'call_ask_0', answers: answerBatch }] }
    const restored = userQuestionProjectionDefinition.stateSchema.parse({ inheritedEventCount: 3, timed: true, questions: view })
    expect(restored).toEqual({ inheritedEventCount: SessionLogOffset(3), timed: true, questions: view })
    expect(restored.questions.active[0]?.questions[1]).not.toHaveProperty('options')

    const { viewSchema } = userQuestionProjectionDefinition.wire
    expect(() => viewSchema.parse({ active: [full, { ...full, state: 'open' }], settled: [] })).toThrow(/callIds must be unique/)
    expect(() => viewSchema.parse({ active: [{ ...full, callId: '' }], settled: [] })).toThrow()
  })

  it('reads only well-formed question batches out of the arguments', () => {
    expect(questionsOf('{"questions":[]}')).toBeNull()
    expect(questionsOf('{"questions":[{"id":"x"}]}')).toBeNull()
    expect(questionsOf('[]')).toBeNull()
    expect(questionsOf('{"questions":[{"id":"x","question":"Q?"}]}')).toEqual([{ id: 'x', question: 'Q?' }])
  })

  it('parses answer attachments and keeps every record written without them (ask-panel-retire-1127 刀②)', () => {
    const withAttachments = [{
      id: 'scope', selected: [], custom: '看图作答',
      attachments: [{ path: 'C:\\shots\\answer.png', name: 'answer.png', mimeType: 'image/png' }],
    }]
    const view = { active: [], settled: [{ callId: 'call_ask_1', answers: withAttachments }] }
    // The strict state and wire schemas accept the new slot…
    expect(userQuestionProjectionDefinition.stateSchema.parse({ inheritedEventCount: 0, timed: true, questions: view }))
      .toMatchObject({ questions: view })
    expect(userQuestionProjectionDefinition.wire.viewSchema.parse(view)).toMatchObject(view)
    // …while a record written before it still parses unchanged (回归：旧记录不破).
    const legacy = {
      active: [],
      settled: [{ callId: 'call_ask_1', answers: [{ id: 'scope', selected: ['Tool only'], custom: 'also docs' }] }],
    }
    expect(userQuestionProjectionDefinition.wire.viewSchema.parse(legacy)).toMatchObject(legacy)
    expect(userQuestionProjectionDefinition.wire.viewSchema.parse({ active: [], settled: [{ callId: 'call_ask_1', answers: [] }] }))
      .toBeTruthy()
    // A malformed attachment slot is rejected loudly, never silently dropped.
    expect(() => userQuestionProjectionDefinition.wire.viewSchema.parse({
      active: [],
      settled: [{ callId: 'call_ask_1', answers: [{ id: 'scope', selected: [], attachments: [{ name: 'answer.png' }] }] }],
    })).toThrow()
    // In-time results and late replies carry the slot through the batch schema.
    const batch = '{"answers":[{"id":"scope","selected":[],"attachments":[{"path":"/tmp/a.png"}]}]}'
    expect(foldUserQuestions([timedHeader, asked, resulted(batch)])).toEqual({
      active: [],
      settled: [{ callId, answers: [{ id: 'scope', selected: [], attachments: [{ path: '/tmp/a.png' }] }] }],
    })
    const continued = [timedHeader, asked, resulted('{"pending":true,"callId":"call_ask_1"}')]
    expect(foldUserQuestions([...continued, event(3, 'user/message', reply(batch))])).toEqual({
      active: [],
      settled: [{ callId, answers: [{ id: 'scope', selected: [], attachments: [{ path: '/tmp/a.png' }] }] }],
    })
  })

  it('reads a pending ruling brief structurally through active.length, never through prose (刀② 读法契约)', () => {
    // 裁决简报类待裁必须过 ① 层登记（简报正文 + ask 调用一体）：只有这样
    // `active.length > 0` 才读得出「待裁」——revive 闸 / 琥珀点同读这一处。
    const briefArgs = JSON.stringify({
      questions: [{ id: 'q-brief', question: '采用 A 案还是 B 案？', detail: '# 裁决简报\n\n五块结构长背景……' }],
    })
    const brief = event(1, 'tool/call', {
      turn: 1, step: 1, callId: brandString<ToolCallId>('call_brief'), name: 'ask_user_question', arguments: briefArgs,
    })
    const view = foldUserQuestions([timedHeader, brief])
    expect(view.active.length).toBeGreaterThan(0)
    expect(view.active[0]?.callId).toBe(brandString<ToolCallId>('call_brief'))
    // A decision that only lives in conversation prose registers nothing.
    expect(foldUserQuestions([timedHeader]).active).toEqual([])
  })

  it('does not inherit a parent Session question into a fork and exposes the whole view on the wire', () => {
    const inherited = userQuestionProjectionDefinition.init({} as never, SessionLogOffset(2))
    expect(userQuestionProjectionDefinition.apply(inherited, timedHeader)).toBe(inherited)
    expect(userQuestionProjectionDefinition.apply(inherited, asked)).toBe(inherited)

    const fresh = userQuestionProjectionDefinition.init({} as never, SessionLogOffset(0))
    const armed = userQuestionProjectionDefinition.apply(fresh, timedHeader)
    expect(armed).toMatchObject({ inheritedEventCount: 0, timed: true })
    expect(userQuestionProjectionDefinition.wire.view(armed)).toBe(userQuestionProjectionDefinition.wire.view(fresh))
    const opened = userQuestionProjectionDefinition.apply(armed, asked)
    expect(opened).not.toBe(armed)
    expect(userQuestionProjectionDefinition.wire.view(opened))
      .toEqual({ active: [{ callId, questions, state: 'open' }], settled: [] })
    expect(userQuestionProjectionDefinition.apply(opened, event(5, 'turn/start', { turn: 2 }))).toBe(opened)
    expect(userQuestionProjectionDefinition.stateVersion).toBe(2)
  })
})

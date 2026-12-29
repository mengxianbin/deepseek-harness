// @vitest-environment jsdom
/**
 * ask_user_question toolview acceptance: `waiting` summary while running,
 * answered-count from the result JSON once settled (skipped answers
 * excluded), the same reading for a call a late reply answered, the
 * cancelled/interrupted verdicts, shared ToolRow state semantics for
 * interrupted/failed calls, and generic fallbacks on malformed results.
 *
 * ask-pending-stem-1129 (A案 + 五条修正): an answerable call renders the
 * readable question row — the question area (Markdown stems and options on
 * yellow ground) first, default expanded, with no answer button because the
 * ordinary chat input's plain send is the answering entry
 * (ask-native-input-1128). The reveal-panel face stays
 * registered but this row never calls it.
 *
 * ask-answer-entry-guidance-1229: while the projection still lists the call,
 * each option renders as a button whose click runs the injected
 * `guideAnswer` — the label lands in the composer, nothing submits (the
 * blind spot behind 「给了回答但 ASK 不识别」: the old display-only div
 * swallowed the click and the answer never left the browser). Not answerable
 * → the options stay display-only chips, and the waiting detail now says
 * where the answer goes.
 *
 * ask-plain-panel-1130 (方案二): that readable ground is the row for every
 * ask verdict — pending, settled, cancelled, interrupted — so the question
 * half renders byte-identically before and after the answer and the
 * conversation body never shows IN/OUT JSON. The `ask-json-toggle-1130`
 * sub-toggle and its ioCard are gone; Inspect is the only route to the raw
 * record, and only a call whose arguments nothing can read falls back to the
 * plain row.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useDisclosure } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/use-disclosure.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolCallBlock, ToolResultNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { questionsOf } from '@deepseek-ai/dsh-user-questions/src/projection.ts'
// Export discipline: packages/client/AGENTS.md.
import { AskQuestionRow, askQuestionToolview } from '../src/client/tool/toolviews/ask-question-row.tsx'
import { toolRowModel } from '../src/client/tool/models/tool-call-model.ts'
import type { UserQuestionPanels } from '../src/client/contract/slots.ts'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import type { TurnOutlineEntry } from '@deepseek-ai/dsh-session-turn-outline/client'
import { zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'

afterEach(cleanup)

const ARGS = JSON.stringify({ questions: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] })
const READABLE_ARGS = JSON.stringify({ questions: [
  { id: 'goal', question: 'What do you want to accomplish?' },
  { id: 'scope', question: 'Which project should this apply to?' },
  { id: 'notes', question: 'Anything else?' },
] })
const PENDING_RESULT = JSON.stringify({ pending: true, callId: 'c1' })

const resultNode = (argsRaw: string, resultText: string | null, over?: Partial<ToolResultNode>): ToolResultNode => {
  const call = over?.call === undefined ? { name: 'ask_user_question', argsRaw } : over.call
  return {
    kind: 'tool-result', seq: 10, time: 2_000, callTime: 1_000, callId: 'c1',
    name: call?.name ?? '', args: call === null ? PartialArguments.EMPTY : PartialArguments.fromText(call.argsRaw),
    call,
    content: resultText === null ? [] : [{ type: 'text', text: resultText }],
    isError: false, subCalls: [], ...over,
  }
}

const runningCall = (argsRaw: string): ToolCallBlock =>
  ({ phase: 'start', args: PartialArguments.fromText(argsRaw), callId: 'c1', name: 'ask_user_question', argsRaw, turn: 1, step: 1, time: 1_000, subCalls: [] })

const t = makeTranslate(zh, commonZh)

/** What the row's environment says about the call, beyond the recorded block. */
interface RowEnvironment {
  /** Call ids the `userQuestions` projection still lists as answerable; absent = none. */
  answerable?: readonly string[]
  /** Answer batches the projection settled a late reply with, by call id; absent = none. */
  settled?: Readonly<Record<string, readonly unknown[]>>
  /** Pending steers mirrored by the durable Inbox projection. */
  inbox?: { readonly 'next-turn': readonly unknown[]; readonly 'next-step': readonly unknown[] }
  /** Whole-log outline entries the `turnOutline` projection serves; absent = no record of the call. */
  turnOutline?: readonly TurnOutlineEntry[]
  /** The injected reopen verb; absent = a panel is always there to show. */
  revealPanel?: (callId: string) => boolean
  /** The injected composer-guide verb; absent = options stay display-only. */
  guideAnswer?: (label: string) => boolean
}

function rowProps(block: ToolCallBlock, env: RowEnvironment = {}): Parameters<typeof AskQuestionRow>[0] {
  const view = {
    active: (env.answerable ?? []).map(callId => ({ callId, questions: projectedQuestions(block) })),
    settled: Object.entries(env.settled ?? {}).map(([callId, answers]) => ({ callId, answers })),
  }
  const useProjection = (key: string, select: (value: unknown) => unknown) =>
    select(key === 'inbox' ? env.inbox : key === 'turnOutline' ? env.turnOutline : view)
  const props = {
    useDisclosure, callId: 'c1', toolName: 'ask_user_question', t,
    ...('kind' in block ? { phase: 'result', block } : { phase: block.phase, block }),
    openFile: vi.fn(),
    loadImage: vi.fn(async () => ''),
    sessionId: 's1' as SessionId,
    useSession: vi.fn(),
    useSessions: () => undefined,
    useProjection,
    revealPanel: env.revealPanel ?? (() => true),
    ...(env.guideAnswer === undefined ? {} : { guideAnswer: env.guideAnswer }),
  } as Parameters<typeof AskQuestionRow>[0]
  return props
}

const answers = (entries: unknown[]): string => JSON.stringify({ answers: entries })

/**
 * The readable items the `userQuestions` projection carries for a call, as
 * `foldUserQuestions` derives them from the recorded arguments.
 * @param block - the call's recorded block.
 * @returns The projection's question items, or none when unreadable.
 */
function projectedQuestions(block: ToolCallBlock): ReturnType<typeof questionsOf> {
  const raw = toolRowModel('ask_user_question', block).bodyRaw
  if (raw === null) return []
  return questionsOf(raw) ?? []
}

const queuedReply = (callId: string, entries: unknown[]): unknown => ({
  source: { kind: 'user-question-reply', callId, outcome: 'answered' },
  content: [{ type: 'text', text: JSON.stringify({
    kind: 'answer_to_pending_question', tool: 'ask_user_question', callId, answers: entries,
  }) }],
})

/** Every pill the row can offer, by its visible copy. */
const PILL = { reopen: '回答' } as const

/** The disclosure toggle of either row shape, by its accessible name. */
const TOGGLE = '提问'

/** The panel verbs the registered toolview hands each row of one Session. */
interface PanelFace {
  revealPanel: (callId: string) => boolean
  guideAnswer: (label: string) => boolean
}

/** The keyed toolview declaration, as far as this spec reads it. */
interface ToolviewDeclaration {
  inject?: (sessionId: string) => PanelFace
}

/** The optional panel provider, as far as this spec calls it. */
type PanelProvider = UserQuestionPanels

/** The session service the guide verb resolves its composer through. */
interface SessionsService {
  binding: (sessionId: string) => unknown
}

/**
 * Apply the plugin against a fake root and return the face it injects into a
 * row of Session `s1`.
 * @param get - the root's optional-service lookup.
 * @param sessions - the session service the guide verb reads; absent = the face is never asked to guide.
 * @returns the injected panel verbs.
 */
function injectedFace(
  get: (name: string) => PanelProvider | undefined,
  sessions?: SessionsService,
): PanelFace {
  let declaration: ToolviewDeclaration | undefined
  askQuestionToolview.apply({
    get,
    sessions,
    slots: {
      inject: (_name: string, callback: () => () => void) => callback(),
      register: (declared: ToolviewDeclaration) => {
        declaration = declared
        return () => undefined
      },
    },
  } as never)
  const face = declaration?.inject?.('s1')
  if (face === undefined) throw new Error('the toolview registered no injected face')
  return face
}

describe('AskQuestionRow', () => {
  it('running call reads waiting (args-independent: the composer takeover shows the questions)', () => {
    const view = render(<AskQuestionRow {...rowProps(runningCall(ARGS))} />)
    expect(screen.getByText('提问')).toBeTruthy()
    expect(screen.getByText('等待回答')).toBeTruthy()
    expect(view.container.querySelector('[data-state="running"]')).not.toBeNull()
    expect(view.container.querySelector('[data-tool="ask_user_question"]')).not.toBeNull()
    expect(view.container.querySelector('[class*="panelButton"]')).toBeNull()
  })

  it('a running call the projection still lists renders the question row with no answer button', () => {
    const revealPanel = vi.fn(() => true)
    const view = render(<AskQuestionRow {...rowProps(runningCall(ARGS), { answerable: ['c1'], revealPanel })} />)

    // 修正①: the plain send is the answering entry (ask-native-input-1128) — the row
    // carries no answer verb at all, and the registered face is never asked.
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(view.container.querySelector('[class*="panelButton"]')).toBeNull()
    expect(revealPanel).not.toHaveBeenCalled()
    expect(screen.getByText('等待回答')).toBeTruthy()
  })

  it('a pending row opens by default and its leading glyph collapses and reopens the body', () => {
    const revealPanel = vi.fn(() => true)
    const view = render(<AskQuestionRow {...rowProps(
      resultNode(READABLE_ARGS, PENDING_RESULT),
      { answerable: ['c1'], revealPanel },
    )} />)

    // The panel row owns no row-wide disclosure target: only its leading
    // glyph toggles the body. 修正⑤: it starts open, so the readable stem is
    // on screen before any click; ask-plain-panel-1130: there is no raw
    // record in the body to wait behind any sub-toggle.
    expect(view.container.querySelector('[data-disclosure-row]')?.getAttribute('role')).toBeNull()
    expect(screen.getByRole('button', { expanded: true })).toBeTruthy()
    expect(view.container.querySelector('[data-question-raw-toggle]')).toBeNull()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
    expect(view.container.querySelector('[data-question-area]')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: TOGGLE }))
    expect(screen.getByRole('button', { expanded: false })).toBeTruthy()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
    expect(view.container.querySelector('[data-question-area]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: TOGGLE }))
    expect(screen.getByRole('button', { expanded: true })).toBeTruthy()
    expect(view.container.querySelector('[data-question-area]')).not.toBeNull()
    // Reopening the row restores the default: the readable questions are up,
    // still with no JSON anywhere in the body.
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()

    // 修正①: no answer verb anywhere; the panel face is never called.
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(revealPanel).not.toHaveBeenCalled()
  })

  it('shows a queued steer as the answered count with no second answer action', () => {
    const revealPanel = vi.fn(() => true)
    const batch = [
      { id: 'goal', selected: ['Develop a feature'] },
      { id: 'scope', selected: [], custom: 'the web app' },
      { id: 'notes', selected: [] },
    ]
    render(<AskQuestionRow {...rowProps(
      resultNode(READABLE_ARGS, PENDING_RESULT),
      {
        answerable: ['c1'],
        inbox: { 'next-step': [queuedReply('other', batch), queuedReply('c1', batch)], 'next-turn': [] },
        revealPanel,
      },
    )} />)

    // A queued reply already owns this call's answer: a second submission
    // would reject with REPLY_QUEUED, so the reopen action is dropped while
    // the summary keeps the batch's answered count accurate.
    expect(screen.getByText('2/3 已回答')).toBeTruthy()
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(revealPanel).not.toHaveBeenCalled()
  })

  it('keeps the readable question row while a pending steer is queued and after it lands', () => {
    const block = resultNode(READABLE_ARGS, PENDING_RESULT)
    const batch = [
      { id: 'goal', selected: ['Develop a feature'] },
      { id: 'scope', selected: [] },
      { id: 'notes', selected: [] },
    ]
    const view = render(<AskQuestionRow {...rowProps(block, {
      answerable: ['c1'], inbox: { 'next-step': [], 'next-turn': [queuedReply('c1', batch)] },
    })} />)
    expect(screen.getByText('1/3 已回答')).toBeTruthy()
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    // ask-plain-panel-1130: a queued reply owns the answer, but it never
    // takes the question ground down with it — the row stays readable with
    // the closed verdict under the options.
    const queuedArea = view.container.querySelector('[data-question-area]')
    expect(queuedArea).not.toBeNull()
    expect(screen.getByText('该问题已结束，结果见下方对话')).toBeTruthy()

    view.rerender(<AskQuestionRow {...rowProps(block, {
      answerable: ['c1'], inbox: { 'next-step': [], 'next-turn': [] },
    })} />)
    expect(screen.getByText('已继续工作，仍可回答')).toBeTruthy()
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    const area = view.container.querySelector('[data-question-area]')
    expect(area).not.toBeNull()
    expect(area?.textContent).toContain('What do you want to accomplish?')
    expect(screen.getByText('等待中的问题仍可在输入框中回答')).toBeTruthy()
  })

  it('an unrelated queued reply leaves this row answerable', () => {
    const view = render(<AskQuestionRow {...rowProps(resultNode(READABLE_ARGS, PENDING_RESULT), {
      answerable: ['c1'],
      inbox: { 'next-step': [queuedReply('other', [])], 'next-turn': [] },
    })} />)
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(screen.getByText('已继续工作，仍可回答')).toBeTruthy()
    expect(view.container.querySelector('[data-question-area]')).not.toBeNull()
  })

  it('a queued reply for this call drops the answer action even when its payload is unreadable', () => {
    // The durable Inbox entry is keyed by its source, not its body: it says a
    // reply is already queued for this call, so reopening would hit
    // REPLY_QUEUED. An unreadable payload only costs the count refresh.
    const revealPanel = vi.fn(() => true)
    const bad = { source: { kind: 'user-question-reply', callId: 'c1' }, content: [
      { type: 'text', text: JSON.stringify({ kind: 'wrong', callId: 'c1', answers: [] }) },
    ] }
    render(<AskQuestionRow {...rowProps(resultNode(READABLE_ARGS, PENDING_RESULT), {
      answerable: ['c1'], inbox: { 'next-step': [], 'next-turn': [bad] }, revealPanel,
    })} />)
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(screen.getByText('已继续工作，仍可回答')).toBeTruthy()
    expect(revealPanel).not.toHaveBeenCalled()
  })

  it('the pending row shows its readable stem with no panel verb and no JSON', () => {
    // The projection lists the call, but this row carries no answer verb:
    // the plain send is the answering entry (修正①), so a provider
    // that would refuse a reveal is never asked for one.
    const revealPanel = vi.fn(() => false)
    const view = render(<AskQuestionRow {...rowProps(
      resultNode(READABLE_ARGS, PENDING_RESULT),
      { answerable: ['c1'], revealPanel },
    )} />)

    expect(screen.getByRole('button', { expanded: true })).toBeTruthy()
    const area = view.container.querySelector('[data-question-area]')
    expect(area).not.toBeNull()
    expect(area?.textContent).toContain('What do you want to accomplish?')
    // ask-plain-panel-1130: no sub-toggle, no ioCard, no recorded result
    // text anywhere in the body.
    expect(view.container.querySelector('[data-question-raw-toggle]')).toBeNull()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
    expect(view.container.textContent).not.toContain('"pending"')
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(revealPanel).not.toHaveBeenCalled()
  })

  it('a pending result the projection dropped reads as closed on its own question ground', () => {
    // The recorded result stays `pending` after the reply, the skip, or the
    // timeout lands; the projection is what says the question is over. The
    // ground stays up with the closed verdict (ask-plain-panel-1130) — the
    // recorded JSON never comes back into the body.
    const view = render(<AskQuestionRow {...rowProps(resultNode(READABLE_ARGS, PENDING_RESULT))} />)

    expect(screen.getByText('已结束')).toBeTruthy()
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(view.container.querySelector('[class*="panelButton"]')).toBeNull()
    expect(view.container.querySelector('[data-state="ok"]')).not.toBeNull()
    const area = view.container.querySelector('[data-question-area]')
    expect(area).not.toBeNull()
    expect(area?.textContent).toContain('What do you want to accomplish?')
    expect(screen.getByText('该问题已结束，结果见下方对话')).toBeTruthy()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
    expect(screen.queryByText(/"pending"/)).toBeNull()
  })

  it('a crash-repaired question keeps its readable stem visible', () => {
    const revealPanel = vi.fn(() => true)
    const repaired = resultNode(READABLE_ARGS, 'The tool call was interrupted after it was recorded.', {
      isError: true, error: { name: 'SessionFormatError', code: 'TOOL_OUTCOME_UNKNOWN' },
    })
    const view = render(<AskQuestionRow {...rowProps(repaired, { answerable: ['c1'], revealPanel })} />)

    expect(screen.getByText('已继续工作，仍可回答')).toBeTruthy()
    const area = view.container.querySelector('[data-question-area]')
    expect(area).not.toBeNull()
    expect(area?.textContent).toContain('What do you want to accomplish?')
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(revealPanel).not.toHaveBeenCalled()
  })

  it('a late answer after crash repair reads as the answered count with no panel action', () => {
    const batch = [
      { id: 'goal', selected: ['Develop a feature'] },
      { id: 'scope', selected: [], custom: 'the web app' },
      { id: 'notes', selected: [] },
    ]
    const repaired = resultNode(READABLE_ARGS, 'The tool call was interrupted after it was recorded.', {
      isError: true, error: { name: 'SessionFormatError', code: 'TOOL_OUTCOME_UNKNOWN' },
    })
    render(<AskQuestionRow {...rowProps(repaired, { settled: { c1: batch } })} />)

    expect(screen.getByText('2/3 已回答')).toBeTruthy()
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(screen.getByText('提问')).toBeTruthy()
  })

  it('shows an unreadable late reply after crash repair as closed', () => {
    const repaired = resultNode(READABLE_ARGS, 'The tool call was interrupted after it was recorded.', {
      isError: true, error: { name: 'SessionFormatError', code: 'TOOL_OUTCOME_UNKNOWN' },
    })
    render(<AskQuestionRow {...rowProps(repaired, { settled: { c1: [] } })} />)

    expect(screen.getByText('已结束')).toBeTruthy()
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
  })

  it('a late reply makes its row read exactly like one answered in time', () => {
    // The timed call's own result is the timeout, so the answers come from the
    // projection; which one beat the clock is the agent's pacing, not the
    // reader's problem.
    const answered = [
      { id: 'goal', selected: ['Develop a feature'] },
      { id: 'scope', selected: [], custom: 'the web app' },
      { id: 'notes', selected: [] },
    ]
    const view = render(<AskQuestionRow {...rowProps(
      resultNode(READABLE_ARGS, PENDING_RESULT),
      { settled: { c1: answered } },
    )} />)

    expect(screen.getByText('2/3 已回答')).toBeTruthy()
    expect(screen.queryByText('已结束')).toBeNull()
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(screen.queryByText(/"pending"/)).toBeNull()

    // ask-plain-panel-1130: the readable record is the question ground the
    // row already showed while it waited — same stems, closed verdict
    // underneath, and the recorded JSON nowhere in the body.
    const area = view.container.querySelector('[data-question-area]')
    expect(area).not.toBeNull()
    expect(area?.textContent).toContain('What do you want to accomplish?')
    expect(screen.getByText('该问题已结束，结果见下方对话')).toBeTruthy()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
    expect(view.container.querySelector('[data-question-raw-toggle]')).toBeNull()
  })

  it('a reply that settled the call without answers leaves the row closed', () => {
    render(<AskQuestionRow {...rowProps(resultNode(READABLE_ARGS, PENDING_RESULT), { settled: { c1: [] } })} />)
    expect(screen.getByText('已结束')).toBeTruthy()
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
  })

  it('a still-answerable row keeps its question area even after another call was settled', () => {
    const view = render(<AskQuestionRow {...rowProps(
      resultNode(READABLE_ARGS, PENDING_RESULT),
      { answerable: ['c1'], settled: { other: [{ id: 'goal', selected: ['x'] }] } },
    )} />)
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(view.container.querySelector('[data-question-area]')).not.toBeNull()
    expect(screen.getByText('已继续工作，仍可回答')).toBeTruthy()
  })

  it('another session question being answered leaves this row alone', () => {
    render(<AskQuestionRow {...rowProps(runningCall(ARGS), { answerable: ['other'] })} />)
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
  })

  it('settled result counts answered entries (selected choices or custom text)', () => {
    render(<AskQuestionRow {...rowProps(resultNode(ARGS, answers([
      { id: 'a', selected: ['x'] },
      { id: 'b', selected: [], custom: 'freeform' },
      { id: 'c', selected: ['y', 'z'], custom: '' },
    ])))} />)
    expect(screen.getByText('3/3 已回答')).toBeTruthy()
  })

  it('an answerable row shows the readable question area and no raw record anywhere', () => {
    const view = render(<AskQuestionRow {...rowProps(
      resultNode(READABLE_ARGS, PENDING_RESULT),
      { answerable: ['c1'] },
    )} />)

    expect(screen.getByText('已继续工作，仍可回答')).toBeTruthy()
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(view.container.querySelector('[data-question-area]')).not.toBeNull()
    // ask-plain-panel-1130: the raw record has no seat in the body at all —
    // no sub-toggle, no ioCard, not one line of the recorded JSON.
    expect(view.container.querySelector('[data-question-raw-toggle]')).toBeNull()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
    expect(view.container.textContent).not.toContain('"question":')
    expect(view.container.textContent).not.toContain('"pending"')
    // The readable stem is the whole body, JSON-free top to bottom:
    expect(view.container.querySelector('[data-question-area]')?.textContent)
      .toContain('What do you want to accomplish?')
    // No record card: the transcript's paired question list is gone.
    expect(view.container.querySelector('[class*="transcript"]')).toBeNull()
    expect(screen.queryByText('未回答')).toBeNull()
  })

  it('a pending row shows the question area whether or not the projection still lists it', () => {
    // ask-plain-panel-1130: the readable ground no longer keys off the
    // projection — a pending result the projection dropped still parses its
    // recorded arguments into the same stems, reading as closed.
    const pending = resultNode(READABLE_ARGS, PENDING_RESULT)
    const answerable = render(<AskQuestionRow {...rowProps(pending, { answerable: ['c1'] })} />)
    expect(answerable.container.querySelector('[data-question-area]')).not.toBeNull()
    expect(answerable.container.textContent).toContain('What do you want to accomplish?')
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    cleanup()

    const plain = render(<AskQuestionRow {...rowProps(pending)} />)
    expect(plain.container.querySelector('[data-question-area]')).not.toBeNull()
    expect(plain.container.textContent).toContain('What do you want to accomplish?')
    expect(screen.getByText('已结束')).toBeTruthy()
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(screen.queryByText(/"pending"/)).toBeNull()
  })

  it('both row shapes render the ask tool identity and the collapsed summary', () => {
    const pending = resultNode(READABLE_ARGS, PENDING_RESULT)
    const panel = render(<AskQuestionRow {...rowProps(pending, { answerable: ['c1'] })} />)
    expect(panel.container.querySelector('[data-tool="ask_user_question"]')).not.toBeNull()
    expect(panel.container.querySelector('[data-variant="others"]')).not.toBeNull()
    expect(panel.container.querySelector('[data-state="ok"]')).not.toBeNull()
    cleanup()

    const plain = render(<AskQuestionRow {...rowProps(pending)} />)
    expect(plain.container.querySelector('[data-tool="ask_user_question"]')).not.toBeNull()
    expect(plain.container.querySelector('[data-variant="others"]')).not.toBeNull()
    expect(plain.container.querySelector('[data-state="ok"]')).not.toBeNull()
    expect(plain.container.querySelector('[class*="panelButton"]')).toBeNull()
  })
  it('a running row shows its readable question area while the composer waits', () => {
    const args = JSON.stringify({ questions: [{
      id: 'color',
      question: 'Which color do you prefer?',
      options: [{ label: 'Blue' }, { label: 'Green' }],
    }] })
    const view = render(<AskQuestionRow {...rowProps(runningCall(args))} />)

    // ask-plain-panel-1130: the stem is up with no interaction, the waiting
    // verdict under it, and the recorded arguments never render as JSON.
    expect(screen.getByText('等待回答')).toBeTruthy()
    const area = view.container.querySelector('[data-question-area]')
    expect(area).not.toBeNull()
    expect(area?.textContent).toContain('Which color do you prefer?')
    expect(area?.textContent).toContain('Blue')
    expect(area?.textContent).toContain('Green')
    expect(screen.getByText('问题已提交——在输入框输入你的回答并发送即可')).toBeTruthy()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
    expect(view.container.textContent).not.toContain('"question":')
  })

  it('an answerable option is a button that guides its label into the composer', () => {
    // ask-answer-entry-guidance-1229: the click that used to land on a
    // display-only div — the first attempt that never left the browser —
    // now runs the injected guide verb with the option's label.
    const args = JSON.stringify({ questions: [{
      id: 'color',
      question: 'Which color do you prefer?',
      options: [{ label: 'Blue' }, { label: 'Green', description: 'the other one' }],
    }] })
    const guideAnswer = vi.fn(() => true)
    render(<AskQuestionRow {...rowProps(runningCall(args), { answerable: ['c1'], guideAnswer })} />)

    fireEvent.click(screen.getByRole('button', { name: /Blue/ }))
    expect(guideAnswer).toHaveBeenCalledWith('Blue')
    expect(guideAnswer).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /Green/ }))
    expect(guideAnswer).toHaveBeenCalledWith('Green')
    expect(guideAnswer).toHaveBeenCalledTimes(2)
  })

  it('a row with no live answer keeps its options display-only', () => {
    // Settled (or never listed): no guide face is wired for this call, so the
    // chips are not buttons — nothing to mislead a reader into clicking.
    const args = JSON.stringify({ questions: [{
      id: 'color',
      question: 'Which color do you prefer?',
      options: [{ label: 'Blue' }, { label: 'Green' }],
    }] })
    const guideAnswer = vi.fn(() => true)
    render(<AskQuestionRow {...rowProps(resultNode(args, answers([
      { id: 'color', selected: ['Blue'] },
    ])), { guideAnswer })} />)

    expect(screen.queryByRole('button', { name: /Blue/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Green/ })).toBeNull()
    expect(screen.getByText(/Blue/)).toBeTruthy()
  })

  it('a reader who collapses the question body keeps it collapsed', () => {
    const view = render(<AskQuestionRow {...rowProps(resultNode(READABLE_ARGS, answers([
      { id: 'goal', selected: ['Develop a feature'] },
      { id: 'scope', selected: [] },
      { id: 'notes', selected: [] },
    ])))} />)
    expect(screen.getByText('1/3 已回答')).toBeTruthy()
    expect(screen.getByRole('button', { expanded: true })).toBeTruthy()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { expanded: true }))
    expect(screen.getByRole('button', { expanded: false })).toBeTruthy()
    expect(screen.queryByText('What do you want to accomplish?')).toBeNull()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { expanded: false }))
    expect(screen.getByRole('button', { expanded: true })).toBeTruthy()
    expect(view.container.querySelector('[data-question-area]')).not.toBeNull()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
  })

  it('an answered legacy call reads as its answered count on the question ground, no pill', () => {
    // The projection never lists a call the blocking legacy tool made, so the
    // row has nothing to reopen; its recorded arguments still parse into the
    // readable ground (ask-plain-panel-1130), with the answers left to the
    // conversation below rather than repeated here.
    const view = render(<AskQuestionRow {...rowProps(resultNode(READABLE_ARGS, answers([
      { id: 'goal', selected: ['Develop a feature'] },
      { id: 'scope', selected: [], custom: 'the web app' },
      { id: 'notes', selected: [] },
    ])))} />)

    expect(screen.getByText('2/3 已回答')).toBeTruthy()
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(view.container.querySelector('[class*="panelButton"]')).toBeNull()
    const area = view.container.querySelector('[data-question-area]')
    expect(area).not.toBeNull()
    expect(area?.textContent).toContain('What do you want to accomplish?')
    expect(screen.getByText('该问题已结束，结果见下方对话')).toBeTruthy()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
    expect(screen.queryByText(/"answers"/)).toBeNull()
    expect(screen.queryByText('未回答')).toBeNull()
  })

  it('a settled call keeps its answered count when its arguments were unparseable', () => {
    const batch = [{ id: 'a', selected: ['x'] }]
    const view = render(<AskQuestionRow {...rowProps(resultNode('oops', answers(batch)), { settled: { c1: batch } })} />)
    expect(screen.getByText('1/1 已回答')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    expect(view.container.querySelector('[class*="ioCard"]')).not.toBeNull()
  })

  it.each([
    { label: 'missing id', value: { selected: ['x'] }, count: '1/1 已回答' },
    { label: 'non-array selection', value: { id: 'a', selected: 'x' }, count: '0/1 已回答' },
    { label: 'non-string selection', value: { id: 'a', selected: [1] }, count: '1/1 已回答' },
    { label: 'non-string custom text', value: { id: 'a', selected: [], custom: 1 }, count: '0/1 已回答' },
  ])('a result with $label still gets its best-effort count ($count)', ({ value, count }) => {
    // Strict batch parsing rejects the entry; the lenient recount still says
    // how many questions carry an answer, so the summary never goes blank.
    const view = render(<AskQuestionRow {...rowProps(resultNode(READABLE_ARGS, answers([value])))} />)
    expect(screen.getByText(count)).toBeTruthy()
    // The count rides the open question ground; the rejected entry never
    // surfaces as raw JSON anywhere in the body.
    expect(view.container.querySelector('[data-question-area]')).not.toBeNull()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
    expect(view.container.textContent).not.toContain('"answers"')
  })

  it('keeps generic diagnostics when a valid answer result includes a non-text block', () => {
    const resultText = answers([
      { id: 'goal', selected: ['Develop a feature'] },
      { id: 'scope', selected: ['deepseek-harness'] },
      { id: 'notes', selected: [] },
    ])
    const view = render(<AskQuestionRow {...rowProps(resultNode(READABLE_ARGS, resultText, {
      content: [
        { type: 'text', text: resultText },
        { type: 'reasoning', text: 'unexpected diagnostic' },
      ],
    }))} />)

    expect(screen.getByText(READABLE_ARGS)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    expect(view.container.querySelector('[class*="ioCard"]')).not.toBeNull()
    expect(view.container.textContent).toContain('"type": "reasoning"')
    expect(view.container.textContent).toContain('"text": "unexpected diagnostic"')
  })

  it('skipped questions (no selection, no custom) stay out of the answered count', () => {
    const view = render(<AskQuestionRow {...rowProps(resultNode(ARGS, answers([
      { id: 'a', selected: ['x'] },
      { id: 'b', selected: [], custom: '' },
      { id: 'c' },
    ])))} />)
    expect(screen.getByText('1/3 已回答')).toBeTruthy()
    expect(view.container.querySelector('[data-state="ok"]')).not.toBeNull()
  })

  it.each([
    { label: 'non-JSON result text', text: 'oops' },
    { label: 'non-object result root', text: '"str"' },
    { label: 'null result root', text: 'null' },
    { label: 'missing answers array', text: '{"other":1}' },
    { label: 'null answer entries', text: '{"answers":[null]}' },
    { label: 'empty result content', text: null },
  ])('settled result falls back to the generic summary on $label', ({ text }) => {
    render(<AskQuestionRow {...rowProps(resultNode(ARGS, text))} />)
    expect(screen.getByText(ARGS)).toBeTruthy()
  })

  it.each([
    { label: 'a cancelled set', code: 'ASK_CANCELLED', summary: '已取消', state: 'ok' },
    { label: 'an aborted turn', code: 'ASK_ABORTED', summary: '已中断', state: 'stopped' },
  ])('$label reads its verdict with no answer action', ({ code, summary, state }) => {
    const view = render(<AskQuestionRow {...rowProps(resultNode(READABLE_ARGS, null,
      { isError: true, error: { name: 'UserQuestionError', code } }))} />)
    expect(screen.getByText(summary)).toBeTruthy()
    expect(view.container.querySelector(`[data-state="${state}"]`)).not.toBeNull()
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(view.container.querySelector('[class*="panelButton"]')).toBeNull()
  })

  it('user cancellation reads as cancelled on its question ground, diagnostics out of the body', () => {
    // ASK_CANCELLED: the ask_user_question handler's cancel error.
    const view = render(<AskQuestionRow {...rowProps(resultNode(READABLE_ARGS, null,
      { isError: true, error: { name: 'UserQuestionError', code: 'ASK_CANCELLED' } }))} />)
    expect(screen.getByText('已取消')).toBeTruthy()
    expect(view.container.querySelector('[data-state="ok"]')).not.toBeNull()
    expect(view.container.querySelector('[class*="panelButton"]')).toBeNull()
    // ask-plain-panel-1130: the ground stays up with the cancelled verdict —
    // no raw JSON, no error text, no ioCard anywhere in the body (the record
    // remains one Inspect click away).
    const area = view.container.querySelector('[data-question-area]')
    expect(area).not.toBeNull()
    expect(area?.textContent).toContain('What do you want to accomplish?')
    expect(screen.getByText('本轮已取消，未提交回答')).toBeTruthy()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
    expect(screen.queryByText(/"questions"/)).toBeNull()
    expect(screen.queryByText(/the user cancelled ask_user_question/)).toBeNull()
    expect(screen.queryByText(/UserQuestionError/)).toBeNull()
  })

  it('a turn abort reads as stopped on its question ground, with no raw arguments in the body', () => {
    // ASK_ABORTED: the ask handler's turn-abort settlement.
    const view = render(<AskQuestionRow {...rowProps(resultNode(READABLE_ARGS, null,
      { isError: true, error: { name: 'UserQuestionError', code: 'ASK_ABORTED' } }))} />)
    expect(screen.getByText('已中断')).toBeTruthy()
    expect(view.container.querySelector('[data-state="stopped"]')).not.toBeNull()
    expect(view.container.querySelector('[class*="panelButton"]')).toBeNull()
    const area = view.container.querySelector('[data-question-area]')
    expect(area).not.toBeNull()
    expect(area?.textContent).toContain('What do you want to accomplish?')
    expect(screen.getByText('本轮已中断，未提交回答')).toBeTruthy()
    expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
    expect(view.container.textContent).not.toContain('"questions"')
  })

  it.each([
    { label: 'non-JSON args', args: 'oops' },
    { label: 'an empty question set', args: '{"questions":[]}' },
    { label: 'a question without visible text', args: '{"questions":[{"id":"a"}]}' },
  ])('cancelled result keeps raw diagnostics for $label', ({ args }) => {
    const view = render(<AskQuestionRow {...rowProps(resultNode(args, null,
      { isError: true, error: { name: 'UserQuestionError', code: 'ASK_CANCELLED' } }))} />)
    expect(screen.getByText('已取消')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    expect(view.container.querySelector('[class*="ioCard"]')).not.toBeNull()
  })

  it('an interrupted turn reads as stopped, not cancelled', () => {
    const view = render(<AskQuestionRow {...rowProps(resultNode(ARGS, null,
      { isError: true, error: { name: 'Interrupted', code: 'interrupted' } }))} />)
    expect(view.container.querySelector('[data-state="stopped"]')).not.toBeNull()
    expect(view.container.querySelector('[data-state="stopped"] svg')).not.toBeNull()
    expect(screen.queryByText('已取消')).toBeNull()
    expect(screen.getByText(ARGS)).toBeTruthy()
  })

  it('other tool errors keep the generic summary with the error state', () => {
    const view = render(<AskQuestionRow {...rowProps(resultNode(ARGS, null, { isError: true }))} />)
    expect(view.container.querySelector('[data-state="error"]')).not.toBeNull()
    expect(view.container.querySelector('[data-state="error"] svg')).not.toBeNull()
    expect(screen.getByText(ARGS)).toBeTruthy()
  })

  it('window-truncated result (call head lost) falls back to the callId summary', () => {
    render(<AskQuestionRow {...rowProps(resultNode('', null, { call: null }))} />)
    expect(screen.getByText('c1')).toBeTruthy()
  })

  it('leading toggle expands the raw args body', () => {
    render(<AskQuestionRow {...rowProps(resultNode(ARGS, answers([])))} />)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    expect(screen.getByRole('button', { expanded: true })).toBeTruthy()
  })

  it('askQuestionToolview injects the toolview declaration directly', () => {
    expect(askQuestionToolview.name).toBe('ask-question-toolview')
    // ask-answer-entry-guidance-1229: 'sessions' rides along for the guide
    // verb — it resolves the row's composer through the session binding.
    expect(askQuestionToolview.inject).toEqual(['slots', 'sessions'])
    const register = vi.fn((_declaration: ToolviewDeclaration, _view: unknown) => () => undefined)
    const inject = vi.fn((_name: string, callback: () => () => void) => callback())
    askQuestionToolview.apply({ slots: { inject, register }, get: () => undefined } as never)
    expect(inject).toHaveBeenCalledWith('tool.call.toolview', expect.any(Function))
    expect(register).toHaveBeenCalledWith(
      {
        name: 'tool.call.toolview', key: 'ask_user_question', locale: 'conversation',
        inject: expect.any(Function) as ToolviewDeclaration['inject'],
      },
      AskQuestionRow,
    )
  })

  it('the injected reveal verb asks the optional panel provider for the row own session', () => {
    const reveal = vi.fn<UserQuestionPanels['reveal']>(() => true)
    const get = vi.fn((_name: string): PanelProvider => ({
      reveal: (_sessionId, callId) => reveal(_sessionId, callId),
    }))
    expect(injectedFace(get).revealPanel('c1')).toBe(true)
    expect(get).toHaveBeenCalledWith('userQuestionPanels')
    expect(reveal).toHaveBeenCalledWith('s1', 'c1')
  })

  it('a composition with no question UI exposes no panel, and it reports no panel', () => {
    const face = injectedFace(() => undefined)
    // ask-panel-retire-1127: the read-only review verb is retired with the
    // record card — the face carries revealPanel plus the guide verb
    // (ask-answer-entry-guidance-1229); no provider → no panel to show.
    expect(Object.keys(face)).toEqual(['revealPanel', 'guideAnswer'])
    expect(face.revealPanel('c1')).toBe(false)
  })

  it('the injected guide verb fills an idle plain composer and fails open otherwise', () => {
    // ask-answer-entry-guidance-1229: the click's contract — take the label
    // only when the input sits idle, never clobber a typed draft, never
    // write into a submitting editor, and put focus back for the send.
    const snapshot: { phase: string; draft: string } = { phase: 'plain', draft: '' }
    const setDraft = vi.fn()
    const focus = vi.fn()
    const input = { state: { getSnapshot: () => snapshot }, setDraft, focus }
    const binding = {
      ctx: { get: (name: string) => (name === 'conversation' ? { input: { for: () => input } } : undefined) },
    }
    const face = injectedFace(() => undefined, { binding: () => binding })

    expect(face.guideAnswer('Blue')).toBe(true)
    expect(setDraft).toHaveBeenCalledWith('Blue')
    expect(focus).toHaveBeenCalledTimes(1)

    // A busy submit plane refuses: nothing is written into an editor in flight.
    snapshot.phase = 'sending'
    expect(face.guideAnswer('Green')).toBe(false)
    expect(setDraft).toHaveBeenCalledTimes(1)

    // A draft already typed is the reader's own text — it is never clobbered.
    snapshot.phase = 'plain'
    snapshot.draft = 'my own words'
    expect(face.guideAnswer('Green')).toBe(false)
    expect(setDraft).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledTimes(1)
  })

  // ---- ask-pending-stem-1129 (A案 + 五条修正) acceptance ----

  const RICH_ARGS = JSON.stringify({ questions: [{
    id: 'plan',
    question: 'Which plan should **ship** today?',
    options: [
      { label: 'Plan A — [start now](https://example.com/a)', description: 'Take the *thin* slice' },
      { label: 'Plan B — hold', description: 'Wait for review' },
    ],
  }] })

  it('a pending row shows the full stem and option labels without interaction (判据①)', () => {
    const view = render(<AskQuestionRow {...rowProps(
      resultNode(RICH_ARGS, PENDING_RESULT),
      { answerable: ['c1'] },
    )} />)

    // No click anywhere: the readable stem and every option label are on screen.
    const area = view.container.querySelector('[data-question-area]')
    expect(area).not.toBeNull()
    expect(area?.textContent).toContain('Which plan should')
    expect(area?.textContent).toContain('ship')
    expect(area?.textContent).toContain('Plan A — start now')
    expect(area?.textContent).toContain('Plan B — hold')
    expect(area?.textContent).toContain('Take the')
    expect(area?.textContent).toContain('Wait for review')
    // 非 JSON: the question area never carries the raw record…
    expect(area?.querySelector('[class*="ioCard"]')).toBeNull()
    expect(area?.textContent).not.toContain('"questions"')
    // …and the row starts expanded (修正⑤), so none of it needs a click.
    expect(screen.getByRole('button', { expanded: true })).toBeTruthy()
    // The plain send is the answering entry (修正①): existing copy says so,
    // and the row offers no answer button.
    expect(area?.textContent).toContain('仍可在输入框中回答')
    expect(screen.queryByRole('button', { name: PILL.reopen })).toBeNull()
    expect(view.container.querySelector('[class*="panelButton"]')).toBeNull()
  })

  it('the question ground is the whole body, with no raw record beside or inside it (修正② superseded)', () => {
    const view = render(<AskQuestionRow {...rowProps(
      resultNode(READABLE_ARGS, PENDING_RESULT),
      { answerable: ['c1'] },
    )} />)

    const toolRow = view.container.querySelector('[data-question-tool]')
    const area = view.container.querySelector('[data-question-area]')
    expect(toolRow).not.toBeNull()
    expect(area).not.toBeNull()
    // 修正② once parked the raw record above the question area; ask-plain-panel-1130
    // retires that record from the body entirely, so the tool row wraps the
    // ground itself and carries nothing else.
    expect(toolRow!.contains(area)).toBe(true)
    expect(area!.querySelector('[class*="ioCard"]')).toBeNull()
    expect(view.container.querySelector('[data-question-raw-toggle]')).toBeNull()
    expect(toolRow!.querySelector('[class*="ioCard"]')).toBeNull()
    expect(view.container.textContent).not.toContain('"pending"')
    expect(view.container.textContent).not.toContain('"question":')
  })

  it('stems and options render as Markdown, unclipped (修正④)', () => {
    const args = JSON.stringify({ questions: [{
      id: 'md',
      question: 'Ship **bold** with `code` and a [link](https://example.com/doc)?',
      options: [
        { label: 'Yes — ![shot](https://example.com/i.png)', description: 'With *emphasis* throughout' },
        { label: 'No', description: '```js\nanswer(0)\n```' },
      ],
    }] })
    const view = render(<AskQuestionRow {...rowProps(resultNode(args, PENDING_RESULT), { answerable: ['c1'] })} />)
    const area = view.container.querySelector('[data-question-area]')
    expect(area).not.toBeNull()
    expect(area?.querySelector('strong')?.textContent).toBe('bold')
    expect(area?.querySelector('code')?.textContent).toBe('code')
    expect(area?.querySelector('a')?.getAttribute('href')).toBe('https://example.com/doc')
    expect(area?.querySelector('img')?.getAttribute('src')).toBe('https://example.com/i.png')
    expect(area?.querySelector('em')?.textContent).toBe('emphasis')
    // The fenced block in an option description survives as code, not text:
    expect(area?.textContent).toContain('answer(0)')
    // Markdown source never leaks as literal plain text:
    expect(area?.textContent).not.toContain('**bold**')
    expect(area?.textContent).not.toContain('![shot]')
  })

  it('the question ground renders byte-identically before and after the answer (ask-plain-panel-1130)', () => {
    // The whole point of 方案二: answering never re-renders the question
    // half. The same recorded arguments feed both states through the same
    // reader, so the stems and options are the same DOM text either way —
    // only the verdict line under them swaps, and neither side carries JSON.
    const answered = [
      { id: 'goal', selected: ['Develop a feature'] },
      { id: 'scope', selected: [], custom: 'the web app' },
      { id: 'notes', selected: [] },
    ]
    const pendingView = render(<AskQuestionRow {...rowProps(
      resultNode(READABLE_ARGS, PENDING_RESULT),
      { answerable: ['c1'] },
    )} />)
    const pendingArea = pendingView.container.querySelector('[data-question-area]')
    expect(pendingArea).not.toBeNull()
    expect(pendingArea?.textContent).toContain('What do you want to accomplish?')
    expect(screen.getByText('等待中的问题仍可在输入框中回答')).toBeTruthy()
    cleanup()

    const settledView = render(<AskQuestionRow {...rowProps(
      resultNode(READABLE_ARGS, answers(answered)),
      { settled: { c1: answered } },
    )} />)
    const settledArea = settledView.container.querySelector('[data-question-area]')
    expect(settledArea).not.toBeNull()
    expect(settledArea?.textContent).toContain('What do you want to accomplish?')
    expect(screen.getByText('该问题已结束，结果见下方对话')).toBeTruthy()

    // Same question half, verbatim — the panel the reader saw while the
    // question waited is the panel they see after it closed. Only the hint
    // line under it swaps verdicts, so it stays out of the comparison.
    const questionHalf = (area: Element | null): string => Array.from(area?.children ?? [])
      .filter(child => !child.hasAttribute('data-question-hint'))
      .map(child => child.textContent ?? '')
      .join('')
    expect(questionHalf(settledArea)).toBe(questionHalf(pendingArea))
    expect(questionHalf(pendingArea)).toContain('What do you want to accomplish?')
    expect(screen.getByText('2/3 已回答')).toBeTruthy()

    // Neither state puts the record back into the conversation body.
    for (const view of [pendingView, settledView]) {
      expect(view.container.querySelector('[data-question-raw-toggle]')).toBeNull()
      expect(view.container.querySelector('[class*="ioCard"]')).toBeNull()
      expect(view.container.textContent).not.toContain('"pending"')
      expect(view.container.textContent).not.toContain('"answers"')
    }
  })

  it('prints the within-Turn card number ahead of the row title (ask-card-number-1214)', () => {
    const outline: readonly TurnOutlineEntry[] = [{
      turn: 8, seq: SessionSeq(3), prompt: 'pick a lane', response: '', interventions: [],
      issuedAsks: [{ callId: 'c2' }, { callId: 'c1' }],
    }]
    render(<AskQuestionRow {...rowProps(
      resultNode(READABLE_ARGS, PENDING_RESULT),
      { answerable: ['c1'], turnOutline: outline },
    )} />)
    // The card's number follows issue order, not answer order: c1 was issued
    // second in turn 8, so its card reads 问 2 — and the aria-label the
    // toggle button carries is the same string.
    expect(screen.getByText('第 8 轮 · 问 2 · 提问')).toBeTruthy()
    expect(screen.getByRole('button', { name: '第 8 轮 · 问 2 · 提问' })).toBeTruthy()
  })

  it('prints the question span ahead of the title and each number ahead of its stem (ask-question-number-1216)', () => {
    const outline: readonly TurnOutlineEntry[] = [{
      turn: 8, seq: SessionSeq(3), prompt: 'pick a lane', response: '', interventions: [],
      issuedAsks: [{ callId: 'c2', qCount: 1 }, { callId: 'c1', qCount: 3 }],
    }]
    const { container } = render(<AskQuestionRow {...rowProps(
      resultNode(READABLE_ARGS, PENDING_RESULT),
      { answerable: ['c1'], turnOutline: outline },
    )} />)
    // c1 is the second card of turn 8, after a one-question c2: its three
    // questions are 问 2–问 4. The row title carries the span, and every stem
    // carries the number the reader points at — the address a batch of
    // look-alike questions is distinguished by.
    expect(screen.getByText('第 8 轮 · 问 2–问 4 · 提问')).toBeTruthy()
    const badges = Array.from(container.querySelectorAll('[data-question-badge]'))
      .map(badge => badge.textContent)
    expect(badges).toEqual(['第 8 轮 · 问 2', '第 8 轮 · 问 3', '第 8 轮 · 问 4'])
  })

  it('leaves the row title alone when the outline has no record of the call', () => {
    render(<AskQuestionRow {...rowProps(resultNode(READABLE_ARGS, PENDING_RESULT), { answerable: ['c1'] })} />)
    expect(screen.getByText('提问')).toBeTruthy()
    expect(screen.queryByText(/· 提问/)).toBeNull()
  })
})

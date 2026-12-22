/**
 * The durable last-turn-outcome projection fold (collab step2 §7.2): the
 * transcript is the single source of the row marker, so the recorded end
 * reason survives a refresh and a Host restart until a later turn supersedes
 * it. The 任务已停止 red-dot ruling (2026-11-01) adds `interrupted` — the
 * crash closer for a turn the DSH process left open — to the reasons the row
 * marker reads: it advances the state like `error` instead of passing the
 * previous outcome through, so the row says so instead of staying silent.
 */
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { applyDeliberateStop, applyLastTurnOutcome } from '../src/list.ts'

const end = (kind: string, time = 100) =>
  ({ type: 'turn/end', time, data: { turn: 1, reason: { kind } } }) as unknown as SessionEvent

/** A `turn/end` carrying the abort cause the deliberate-stop fold reads (缺口 H). */
const endWith = (reason: unknown, time = 100) =>
  ({ type: 'turn/end', time, data: { turn: 1, reason } }) as unknown as SessionEvent

describe('applyLastTurnOutcome', () => {
  it('records each end reason the row marker reads, including the crash closer', () => {
    expect(applyLastTurnOutcome(null, end('completed'))).toEqual({ kind: 'completed', at: 100 })
    expect(applyLastTurnOutcome(null, end('error'))).toEqual({ kind: 'error', at: 100 })
    expect(applyLastTurnOutcome(null, end('aborted'))).toEqual({ kind: 'aborted', at: 100 })
    expect(applyLastTurnOutcome(null, end('blocked'))).toEqual({ kind: 'blocked', at: 100 })
    expect(applyLastTurnOutcome(null, end('interrupted'))).toEqual({ kind: 'interrupted', at: 100 })
  })

  it('an interrupted turn supersedes the pre-crash outcome — the row no longer reads the stale mark', () => {
    const clean = applyLastTurnOutcome(null, end('completed'))
    expect(applyLastTurnOutcome(clean, end('interrupted', 200))).toEqual({ kind: 'interrupted', at: 200 })
  })

  it('a later turn end supersedes the interruption — a clean rerun turns the mark over', () => {
    const interrupted = applyLastTurnOutcome(null, end('interrupted'))
    expect(applyLastTurnOutcome(interrupted, end('completed', 300))).toEqual({ kind: 'completed', at: 300 })
  })

  it('ignores unrelated events and plugin-merged end reasons (fail-closed)', () => {
    const interrupted = applyLastTurnOutcome(null, end('interrupted'))
    const other = { type: 'turn/start', time: 200, data: { turn: 2 } } as SessionEvent
    expect(applyLastTurnOutcome(interrupted, other)).toBe(interrupted)
    expect(applyLastTurnOutcome(interrupted, end('forked', 300))).toBe(interrupted)
  })
})

/**
 * The deliberate-stop fold (缺口 H statusdot-gap-h-1122): `lastTurnOutcome`
 * reads every abort alike, so the one cause that means *we* asked for the
 * stop — the parent's own `interrupt_agent` — rides this key instead. It is
 * what keeps 主动中止 out of the red face while 统一红 (2026-11-04) keeps every
 * other abort in it.
 */
describe('applyDeliberateStop', () => {
  it('records only the parent-caused abort; every other cause stays null', () => {
    expect(applyDeliberateStop(null, endWith({ kind: 'aborted', reason: { kind: 'parent' } }))).toEqual({ at: 100 })
    expect(applyDeliberateStop(null, endWith({ kind: 'aborted', reason: { kind: 'user' } }))).toBeNull()
    expect(applyDeliberateStop(null, endWith({ kind: 'aborted', reason: { kind: 'disposed' } }))).toBeNull()
    expect(applyDeliberateStop(null, endWith({ kind: 'aborted', reason: { kind: 'hook', reason: 'gate' } }))).toBeNull()
    expect(applyDeliberateStop(null, endWith({ kind: 'aborted', reason: { kind: 'legacy' } }))).toBeNull()
  })

  it('clears on every other end and ignores unrelated events', () => {
    const stopped = applyDeliberateStop(null, endWith({ kind: 'aborted', reason: { kind: 'parent' } }))
    const other = { type: 'turn/start', time: 200, data: { turn: 2 } } as SessionEvent
    expect(applyDeliberateStop(stopped, other)).toBe(stopped)
    expect(applyDeliberateStop(stopped, endWith({ kind: 'completed' }, 300))).toBeNull()
    expect(applyDeliberateStop(stopped, endWith({ kind: 'error' }, 300))).toBeNull()
  })

  it('keeps the same record for a repeated event — no republish churn', () => {
    const reason = { kind: 'aborted', reason: { kind: 'parent' } }
    const first = applyDeliberateStop(null, endWith(reason))
    expect(applyDeliberateStop(first, endWith(reason))).toBe(first)
  })
})

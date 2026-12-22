/** Browser restart reads: the capability page global, the running count, and the recheck view. */
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it } from 'vitest'
import { RESTART_SIGNAL_STATES, resolveRestartCapability, resolveRestartSignal } from '../src/restart.ts'
import { countRunningSessions } from '../src/client/restart-count.ts'

/** One status entry with only the running fact decided. */
function status(running: boolean | undefined): SessionStatus {
  return { running, pendingInteraction: undefined, completionUnread: false }
}

describe('resolveRestartCapability', () => {
  it('accepts exactly the announced configured marker', () => {
    expect(resolveRestartCapability({ configured: true })).toBe(true)
  })

  it.each([
    ['absent', undefined],
    ['null', null],
    ['an array', [true]],
    ['a string', 'configured'],
    ['a number', 1],
    ['a missing field', {}],
    ['a non-boolean field', { configured: 'yes' }],
    ['an explicit false', { configured: false }],
  ])('rejects %s', (_label, value) => {
    expect(resolveRestartCapability(value)).toBe(false)
  })
})

describe('countRunningSessions', () => {
  it('counts only Sessions whose running fact is established true', () => {
    const snapshot: SessionStatusSnapshot = new Map([
      [SessionId('running-a'), status(true)],
      [SessionId('running-b'), status(true)],
      [SessionId('stopped'), status(false)],
      [SessionId('baseline-pending'), status(undefined)],
    ])
    expect(countRunningSessions(snapshot)).toBe(2)
  })

  it('counts an empty snapshot as zero', () => {
    expect(countRunningSessions(new Map())).toBe(0)
  })
})

describe('resolveRestartSignal', () => {
  it('accepts every legal state on either axis (prod-version-mgmt-1211 P1, 7→5 two-axis)', () => {
    for (const state of RESTART_SIGNAL_STATES) {
      expect(resolveRestartSignal({ host: { state }, client: { state } })).toEqual({ host: { state }, client: { state } })
    }
  })

  it('passes the activation reason LIST through — config, built, and the dual cause', () => {
    expect(resolveRestartSignal({ host: { state: 'NEED_ACTIVATE', reasons: ['config'] }, client: { state: 'OK' } }))
      .toEqual({ host: { state: 'NEED_ACTIVATE', reasons: ['config'] }, client: { state: 'OK' } })
    expect(resolveRestartSignal({ host: { state: 'NEED_ACTIVATE', reasons: ['built'] }, client: { state: 'OK' } }))
      .toEqual({ host: { state: 'NEED_ACTIVATE', reasons: ['built'] }, client: { state: 'OK' } })
    // 双因都列: a configuration change and a newer build ride the same seat together.
    expect(resolveRestartSignal({ host: { state: 'NEED_ACTIVATE', reasons: ['config', 'built'] }, client: { state: 'OK' } }))
      .toEqual({ host: { state: 'NEED_ACTIVATE', reasons: ['config', 'built'] }, client: { state: 'OK' } })
  })

  it('drops an empty reason list to absent — the state alone stands', () => {
    expect(resolveRestartSignal({ host: { state: 'NEED_ACTIVATE', reasons: [] }, client: { state: 'OK' } }))
      .toEqual({ host: { state: 'NEED_ACTIVATE' }, client: { state: 'OK' } })
  })

  it('passes the BUILDING start time through to the timer tooltip (build-timer-tooltip-1101)', () => {
    expect(resolveRestartSignal({ host: { state: 'BUILDING', startedAt: '2026-11-01T13:36:21.476Z' }, client: { state: 'OK' } }))
      .toEqual({ host: { state: 'BUILDING', startedAt: '2026-11-01T13:36:21.476Z' }, client: { state: 'OK' } })
  })

  it('passes both formatted version seats through as non-empty strings, failing soft otherwise (E案生效版本 + 三号直显)', () => {
    expect(resolveRestartSignal({ host: { state: 'OK' }, client: { state: 'OK' }, effectiveVersion: 'm261212.111902-36f0aff2' }))
      .toEqual({ host: { state: 'OK' }, client: { state: 'OK' }, effectiveVersion: 'm261212.111902-36f0aff2' })
    expect(resolveRestartSignal({ host: { state: 'OK' }, client: { state: 'OK' }, buildVersion: 'm261212.143005-aabbccdd' }))
      .toEqual({ host: { state: 'OK' }, client: { state: 'OK' }, buildVersion: 'm261212.143005-aabbccdd' })
    // Absent / empty / non-string all fail soft to absent — the panel row hides
    // rather than rendering a half-truth (不撒谎).
    for (const buildVersion of ['', 42, null, {}, []]) {
      expect(resolveRestartSignal({ host: { state: 'OK' }, client: { state: 'OK' }, buildVersion }))
        .toEqual({ host: { state: 'OK' }, client: { state: 'OK' } })
    }
    for (const effectiveVersion of ['', 42, null, {}, []]) {
      expect(resolveRestartSignal({ host: { state: 'OK' }, client: { state: 'OK' }, effectiveVersion }))
        .toEqual({ host: { state: 'OK' }, client: { state: 'OK' } })
    }
  })

  it('passes the linked-drift repository name through for the lamp copy (build-scope-rework-1105 A)', () => {
    expect(resolveRestartSignal({ host: { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web-worktrees/auto-route-1024' }, client: { state: 'OK' } }))
      .toEqual({ host: { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web-worktrees/auto-route-1024' }, client: { state: 'OK' } })
    // Absent stays absent: a main-tree NEED_BUILD keeps the generic copy seat.
    expect(resolveRestartSignal({ host: { state: 'NEED_BUILD' }, client: { state: 'OK' } }))
      .toEqual({ host: { state: 'NEED_BUILD' }, client: { state: 'OK' } })
  })

  it('passes the data-confirmed linked build pair through as one seat (linked-lamp-twostate-1111)', () => {
    expect(resolveRestartSignal({ host: { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'building' }, client: { state: 'OK' } }))
      .toEqual({ host: { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'building' }, client: { state: 'OK' } })
    expect(resolveRestartSignal({ host: { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'failed', linkedBuildFailures: 9 }, client: { state: 'OK' } }))
      .toEqual({ host: { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'failed', linkedBuildFailures: 9 }, client: { state: 'OK' } })
    // A count is meaningless beside `building`: the stray half is dropped, never rendered.
    expect(resolveRestartSignal({ host: { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'building', linkedBuildFailures: 3 }, client: { state: 'OK' } }))
      .toEqual({ host: { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'building' }, client: { state: 'OK' } })
  })

  it('fails the linked build pair open to the plain linked line (old host, malformed half)', () => {
    // Old-host serialization sample: the seats simply do not exist — the view
    // stays valid and the copy shows the plain linked line, never a crash.
    const plainHost = { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web' }
    expect(resolveRestartSignal({ host: plainHost, client: { state: 'OK' } }))
      .toEqual({ host: plainHost, client: { state: 'OK' } })
    const plain = { host: plainHost, client: { state: 'OK' } }
    for (const host of [
      { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'maybe' },
      { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 7 },
      { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: null },
      { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'failed' },
      { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'failed', linkedBuildFailures: -1 },
      { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'failed', linkedBuildFailures: 2.5 },
      { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'failed', linkedBuildFailures: '9' },
      { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuildFailures: 9 },
    ]) expect(resolveRestartSignal({ host, client: { state: 'OK' } })).toEqual(plain)
  })

  it.each([
    ['absent', undefined],
    ['null', null],
    ['an array', []],
    ['a missing host axis', { client: { state: 'OK' } }],
    ['a missing client axis', { host: { state: 'OK' } }],
    ['a missing state', { host: {}, client: { state: 'OK' } }],
    ['an unknown state', { host: { state: 'RESTART_SOON' }, client: { state: 'OK' } }],
    ['a non-string state', { host: { state: 7 }, client: { state: 'OK' } }],
    ['an unknown reason', { host: { state: 'NEED_ACTIVATE', reasons: ['someday'] }, client: { state: 'OK' } }],
    ['a non-list reason', { host: { state: 'NEED_ACTIVATE', reasons: 'config' }, client: { state: 'OK' } }],
    ['a malformed client axis', { host: { state: 'OK' }, client: { state: 'RESTART_SOON' } }],
    ['a non-string build start', { host: { state: 'BUILDING', startedAt: 7 }, client: { state: 'OK' } }],
    ['an unreadable build start', { host: { state: 'BUILDING', startedAt: 'yesterday' }, client: { state: 'OK' } }],
    ['a non-string linked repo', { host: { state: 'NEED_BUILD', linkedRepo: 7 }, client: { state: 'OK' } }],
    ['an empty linked repo', { host: { state: 'NEED_BUILD', linkedRepo: '' }, client: { state: 'OK' } }],
  ])('rejects %s', (_label, value) => {
    expect(resolveRestartSignal(value)).toBeUndefined()
  })
})

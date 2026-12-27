/**
 * The tail-window cap of a held Session (tail-window-warm-cap-1226): while no facet derives from the window the
 * retained surface — stream buffer first, then the event window — keeps at most `TAIL_WINDOW_TURNS` Turns and evicts
 * the oldest, while `hasMore` and paging back stay correct. Lifting the cap (a facet deriving again) restores normal
 * paging, so the budget costs nothing to the main view.
 */

import { describe, expect } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session/types'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { Session, TAIL_WINDOW_TURNS } from '../src/client/sessions/session.ts'
import { plainTurn } from './event-script.client.ts'
import { sessionBench } from './remote/bench.client.ts'
import { FOLLOW, PAGE, followScript, history, pageRule } from './remote/session.client.ts'

/** A Session talks through the Gateway client; its dependency cone is the Typert registry and the Connection. */
const API_ROSTER = webApp.closure(['@deepseek-ai/dsh-api-gateway'])
const it = createClientTest({ roster: API_ROSTER })
const SID = 'tail-s1' as SessionId
/** The first client boot pays the cold module transform of the api cone. */
const COLD_BOOT_TIMEOUT_MS = 60_000

/** `count` consecutive plain Turns of six events each, starting at seq 0. */
function turns(count: number): SessionEvent[] {
  return Array.from({ length: count }, (_, turn) => plainTurn(
    SessionSeq(turn * 6), turn, `ask ${turn}`, `answer ${turn}`,
  )).flat()
}

function windowEntries(session: Session): readonly { readonly event: { readonly type: string; readonly seq: number } }[] {
  return session.eventSource.getSnapshot().entries
}

function eventSeqs(session: Session): number[] {
  return session.eventSource.getSnapshot().entries.map(entry => entry.event.seq)
}

/** Turns the given window still holds, counted by their `turn/start`. */
function turnCount(entries: readonly { readonly event: { readonly type: string } }[]): number {
  return entries.filter(entry => entry.event.type === 'turn/start').length
}

describe('tail window of a held Session', () => {
  it('keeps only the tail Turns once no facet derives from the window, evicting the oldest', async ({ mock, start }) => {
    const overflow = 12
    const all = turns(TAIL_WINDOW_TURNS + overflow)
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(all)))
    await session.open()
    expect(turnCount(windowEntries(session))).toBe(TAIL_WINDOW_TURNS + overflow)

    session.setTailHeld(true)

    const entries = windowEntries(session)
    // Exactly the budget stays, it starts on a Turn boundary, and its tail is still the newest event.
    expect(turnCount(entries)).toBe(TAIL_WINDOW_TURNS)
    expect(entries[0]?.event.type).toBe('turn/start')
    expect(entries[0]?.event.seq).toBe(overflow * 6)
    expect(entries.at(-1)?.event.seq).toBe(all.at(-1)?.seq)
    // The evicted Turns are gone but reachable, so the window claims older history again.
    expect(session.getSnapshot()).toMatchObject({ hasMore: true, historyWasPartial: true })
  }, COLD_BOOT_TIMEOUT_MS)

  it('pages the evicted Turns back from the Host without a gap or a duplicate', async ({ mock, start }) => {
    const overflow = 12
    const all = turns(TAIL_WINDOW_TURNS + overflow)
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(all)))
    mock.remote.session.page.mockImplementation(pageRule(history(all)))
    await session.open()
    session.setTailHeld(true)
    expect(eventSeqs(session)[0]).toBe(overflow * 6)

    await session.loadOlder()

    expect(mock.log.requests(PAGE)).toHaveLength(1)
    expect(eventSeqs(session)).toEqual(all.map(event => event.seq))
    expect(session.getSnapshot()).toMatchObject({ hasMore: false, historyWasPartial: true })
  }, COLD_BOOT_TIMEOUT_MS)

  it('lifts the cap while a facet derives again, so reading further back keeps working', async ({ mock, start }) => {
    const all = turns(TAIL_WINDOW_TURNS + 12)
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(all)))
    mock.remote.session.page.mockImplementation(pageRule(history(all)))
    await session.open()
    session.setTailHeld(true)
    expect(turnCount(windowEntries(session))).toBe(TAIL_WINDOW_TURNS)

    session.setTailHeld(false)
    await session.loadOlder()

    expect(turnCount(windowEntries(session))).toBe(TAIL_WINDOW_TURNS + 12)
    expect(eventSeqs(session)).toEqual(all.map(event => event.seq))
  }, COLD_BOOT_TIMEOUT_MS)

  it('keeps the stream buffer inside the budget and hands the rest back to the Host', async ({ mock, start }) => {
    const all = turns(TAIL_WINDOW_TURNS + 140)
    const session = await sessionBench(mock, start, SID)
    mock.stream(FOLLOW, followScript(history(all)))
    let hostReads = 0
    mock.remote.session.page.mockImplementation((request) => {
      hostReads += 1
      return pageRule(history(all))(request)
    })
    await session.open()
    session.bufferOlder()
    const bufferedTurns = turnCount(windowEntries(session))
    expect(bufferedTurns).toBeLessThan(TAIL_WINDOW_TURNS)

    session.setTailHeld(true)
    // The uncapped buffer would have served every buffered Turn locally, so the Host would never be asked; the cut
    // drops the oldest buffered records and re-arms the Host boundary instead.
    let bufferPages = 0
    let firstBeforeHost = eventSeqs(session)[0] ?? -1
    while (session.getSnapshot().hasMore && hostReads === 0) {
      await session.loadOlder()
      bufferPages += 1
      if (hostReads === 0) firstBeforeHost = eventSeqs(session)[0] ?? -1
    }
    expect(hostReads).toBeGreaterThan(0)
    // The oldest Turns were evicted rather than buffered: the window still starts after them when the Host takes over.
    expect(firstBeforeHost).toBeGreaterThan(0)
    // 179 buffered Turns would have cost 8 local pages; the cut leaves only the tail, so the Host takes over sooner.
    expect(bufferPages).toBeLessThan(8)

    while (session.getSnapshot().hasMore) await session.loadOlder()
    expect(hostReads).toBe(1)
    expect(eventSeqs(session)).toEqual(all.map(event => event.seq))
    expect(session.getSnapshot().hasMore).toBe(false)
  }, COLD_BOOT_TIMEOUT_MS)
})

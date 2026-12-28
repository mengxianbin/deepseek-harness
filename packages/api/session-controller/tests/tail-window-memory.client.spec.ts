/**
 * Hot-Session memory baseline for the tail-window cap (tail-window-warm-cap-1226).
 *
 * One kept-alive Session costs whatever its retained event window holds; this spec measures that cost at three
 * transcript scales with a DevTools-equivalent reading (forced V8 GC + `used_heap_size` deltas) and prints a table
 * whose per-Turn column is the input to N (tail turns) and to the startup-warm memory cap.
 *
 * Method per sample: build the transcript, open a bare Session over the mock follow, drop every reference outside the
 * Session, then read the heap with a forced GC before and after tearing the Session down. `alive - dead` is what the
 * Session keeps; `dead - base` is the leak check (it must stay near zero, otherwise the harness — not the Session —
 * still holds data).
 *
 * The Host paginates, so a real opening frame is a tail page; the mock hands the whole transcript to the follow in
 * one frame, which is why this table reports the uncapped cost only. The capped surface is asserted where it is
 * implemented (`tail-window.client.spec.ts`: exactly `TAIL_WINDOW_TURNS` Turns, oldest evicted), and the warm budget
 * derives its per-Session bytes from this table's per-Turn column instead of from a second, frame-confounded read.
 */

import { describe, expect } from 'vitest'
import v8 from 'node:v8'
import vm from 'node:vm'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session/types'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, webApp, type TestClient } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { Session } from '../src/client/sessions/session.ts'
import { plainTurn } from './event-script.client.ts'
import { FOLLOW, followScript, history, sessionWorld } from './remote/session.client.ts'

/** A Session talks through the Gateway client; its dependency cone is the Typert registry and the Connection. */
const API_ROSTER = webApp.closure(['@deepseek-ai/dsh-api-gateway'])
const it = createClientTest({ roster: API_ROSTER })
const SID = 'mem-s1' as SessionId
/** The first client boot pays the cold module transform of the api cone. */
const COLD_BOOT_TIMEOUT_MS = 120_000

/** Transcript scales: small / medium / large sessions, one each (task criterion 1). */
const SCALES: readonly { readonly name: 'small' | 'medium' | 'large'; readonly turns: number }[] = [
  { name: 'small', turns: 10 },
  { name: 'medium', turns: 100 },
  { name: 'large', turns: 1000 },
]

/** Samples averaged per scale, so the reported number is a mean and not one noisy reading. */
const SAMPLES = 3

/** Longest realistic plain answer: ~1 KiB of text per assistant message. */
const ANSWER_BODY = '答 '.repeat(512)

/** `count` consecutive plain Turns of six events each, starting at seq 0. */
function turns(count: number): SessionEvent[] {
  return Array.from({ length: count }, (_, turn) => plainTurn(
    SessionSeq(turn * 6),
    turn,
    `ask ${turn} ${'问'.repeat(64)}`,
    `${turn} ${ANSWER_BODY}`,
  )).flat()
}

/** Force a full GC the way DevTools' "Collect garbage" does; returns nothing. */
function forceGc(): void {
  v8.setFlagsFromString('--expose_gc')
  const gc = vm.runInNewContext('gc') as () => void
  v8.setFlagsFromString('--no-expose_gc')
  gc()
}

/** Heap after a forced GC — the DevTools-equivalent `JSHeapUsedSize` reading. */
function heapUsed(): number {
  forceGc()
  return v8.getHeapStatistics().used_heap_size
}

/** One sample: bytes one bare Session keeps, plus the harness-side leak check. */
async function sample(
  mock: RemoteMock,
  start: () => Promise<TestClient>,
  count: number,
): Promise<{ readonly retained: number; readonly leak: number }> {
  const client = await start()
  mock.load(sessionWorld)
  const base = heapUsed()
  let alive = 0
  let dead = 0
  {
    const events = turns(count)
    mock.stream(FOLLOW, followScript(history(events)))
    const session = new Session(SID, client.ctx.remote)
    await session.open()
    expect(session.getSnapshot().openState).toBe('open')
    // From here the Session is the transcript's only owner: drop the fixture's array and replace the mock's script
    // closure, so the forced GC before `alive` frees everything but the Session itself. Measuring first would cancel
    // the shared event objects out against the fixture and report only the Session's wrapper overhead.
    events.length = 0
    mock.stream(FOLLOW, followScript(ok({ cursor: -1, records: [], hasMore: false })))
    alive = heapUsed()
    await session.disconnect()
    await session.dispose()
    // `dead` sees a heap with neither the Session's transcript nor the fixture left, so `dead - base` stays near zero.
    dead = heapUsed()
  }
  return { retained: alive - dead, leak: dead - base }
}

/** One scale's pass: the printed table is the record (criterion 1). */
type MemoryRow = { scale: string; turns: number; readings: number[]; mean: number; leak: number }

/** Measured rows for one pass over every scale. */
async function measure(
  mock: RemoteMock,
  start: () => Promise<TestClient>,
): Promise<MemoryRow[]> {
  const rows: MemoryRow[] = []
  for (const scale of SCALES) {
    const readings: number[] = []
    let leak = 0
    for (let index = 0; index < SAMPLES; index++) {
      const result = await sample(mock, start, scale.turns)
      readings.push(result.retained)
      leak = Math.max(leak, result.leak)
    }
    const mean = readings.reduce((sum, value) => sum + value, 0) / readings.length
    rows.push({ scale: scale.name, turns: scale.turns, readings, mean, leak })
  }
  return rows
}

function printTable(rows: readonly MemoryRow[]): void {
  const mib = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  console.log('[tail-window memory] one hot session, forced-GC heap delta, mean of '
    + `${SAMPLES} samples (2026-12-26)`)
  for (const row of rows) {
    console.log(`[tail-window memory] ${row.scale.padEnd(6)} ${String(row.turns).padStart(4)} turns → `
      + `mean ${mib(row.mean)} (${(row.mean / row.turns / 1024).toFixed(2)} KiB/turn) `
      + `readings ${row.readings.map(mib).join(' / ')} leakCheck ${mib(row.leak)}`)
  }
}

describe('hot session memory baseline', () => {
  it('measures one retained Session at three transcript scales', async ({ mock, start }) => {
    const rows = await measure(mock, start)
    printTable(rows)
    const [small, medium, large] = rows
    if (small === undefined || medium === undefined || large === undefined) throw new Error('three scales are measured')
    // The reading must grow with the transcript: a flat table would mean the sample never measured the data.
    expect(medium.mean).toBeGreaterThan(small.mean)
    expect(large.mean).toBeGreaterThan(medium.mean)
    // …and the harness-side leak check must stay clear of the largest reading, or the method is broken.
    expect(large.leak).toBeLessThan(large.mean)
    // The cost tracks the Turns, not the harness: a per-Turn column that drifted by scale would invalidate the
    // derivation of N and of the warm budget from this table. The 10-Turn scale sits under the forced-GC noise
    // floor (its reading swings between −0.17 and +0.07 MiB across runs while the object graph is ~70 KiB), so the
    // consistency check runs on the two scales whose signal clears that floor.
    const perTurn = rows.slice(1).map(row => row.mean / row.turns)
    expect(Math.max(...perTurn) / Math.min(...perTurn)).toBeLessThan(1.5)
  }, COLD_BOOT_TIMEOUT_MS)
})

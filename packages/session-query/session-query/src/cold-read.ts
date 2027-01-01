/** One-shot cold session read through the handle-based persistence seam. */

import { interruptedTurnClosers, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId, SessionSeedEventState } from '@deepseek-ai/dsh-session'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type { SessionHandleReadResult } from '@deepseek-ai/dsh-session-persistence'
import { bootTrace } from './boot-trace.ts'

/** A stored session log balanced for read-only viewing. */
export interface ColdSessionLog {
  /** Aliasing state of the persisted events; synthetic closers are locally owned. */
  readonly eventState: SessionSeedEventState
  /** The stored header, fixed when the read handle opened. */
  readonly header: SessionHeader
  /** Exact fork-inherited event count paired with {@link header}. */
  readonly inheritedEventCount: SessionLogOffset
  /** How many of {@link events} are stored; the rest are the synthetic interrupted-turn closers appended in memory. */
  readonly persistedEventCount: SessionLogOffset
  /** Stored events plus deterministic in-memory closers for an interrupted final turn; nothing is written back. */
  readonly events: SessionEvent[]
}

/**
 * Read one complete stored session log without retaining write ownership.
 * The backend may import legacy history before returning the read handle.
 * Read the validated contiguous log, close the handle, and append
 * `interruptedTurnClosers` so a log whose writer crashed
 * mid-turn folds as a balanced transcript. Backend failures propagate
 * unmapped — each caller owns its error taxonomy.
 * @param persistence - the mounted persistence service.
 * @param sessionId - the stored session to read.
 * @param signal - optional cancellation for the open and read work.
 * @returns an adoptable seed in a caller-owned outer array, ready for in-place Session restoration.
 */
export async function readColdSessionLog(
  persistence: SessionPersistence,
  sessionId: SessionId,
  signal?: AbortSignal,
): Promise<ColdSessionLog> {
  const options = signal === undefined ? undefined : { signal }
  // revive-bigtx-resume-lag-1229 phase 0.5 拆段插桩：loadSource（decode 段）
  // 内部再分 open / read / closers 三相，与 jsonl 侧 stored-log 相拼出
  // 「20ms/event 藏在哪」的全分解；读数面 = boot-trace.jsonl observe-phase。
  const openStartedAt = Date.now()
  const handle = await persistence.open(sessionId, 'read', options)
  bootTrace('observe-phase', openStartedAt, { phase: 'open', sessionId })
  let read: SessionHandleReadResult
  const readStartedAt = Date.now()
  try {
    read = await handle.read(0, undefined, options)
  } catch (error: unknown) {
    try {
      await handle.close()
    } catch (_closeAfterReadFailed) {
      // The read failure is the actionable cause; a close failure on the same broken handle adds nothing.
    }
    throw error
  }
  bootTrace('observe-phase', readStartedAt, { phase: 'read', sessionId, events: read.events.length })
  const closeStartedAt = Date.now()
  await handle.close()
  bootTrace('observe-phase', closeStartedAt, { phase: 'close', sessionId })
  const { events } = read
  const closersStartedAt = Date.now()
  const closers = interruptedTurnClosers(events)
  bootTrace('observe-phase', closersStartedAt, { phase: 'closers', sessionId, events: events.length })
  return {
    eventState: read.eventState,
    header: handle.header,
    inheritedEventCount: handle.inheritedEventCount,
    persistedEventCount: SessionLogOffset(events.length),
    events: [...events, ...closers],
  }
}

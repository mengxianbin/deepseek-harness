/**
 * One line on every model dispatch, appended straight to disk
 * (death-obs-strengthen-1230, 2026-12-31).
 *
 * The exit account (`apps/cli/src/exit-journal.ts`) answers *how* the host
 * died; it cannot say what the host was doing when it died, and a hard kill
 * (`TerminateProcess` / `taskkill /F`) runs no in-process hook at all. The
 * 2026-12-30 five-death cluster (m-note `content/tech/ai/dsh/death-cluster-1230.md`)
 * left the last action unrecorded: the victim turn had started a step whose
 * request never went out. This journal closes that gap — a line right before
 * the loop hands the request to the transport, stamped to the millisecond, so
 * a sub-second death still has a caller to point at.
 *
 * The append is fire-and-forget `appendFile`: never a synchronous write (the
 * dispatch path must not block the event loop) and never the stdout pipe
 * (which may already be gone). Failure is fail-open — a journal that cannot be
 * written must never change how the request is dispatched.
 * @module @deepseek-ai/dsh-agent-loop/dispatch-journal
 */

import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

/** Account filename under the DSH home — sibling of the other host ledgers. */
export const DISPATCH_JOURNAL_FILENAME = 'dispatch-journal.log'

/** What one dispatch was about; every field is bounded so one line stays bounded. */
export interface DispatchJournalEntry {
  /** Session the request belongs to. */
  sessionId: string
  /** Turn being served. */
  turn: number
  /** Step inside that turn. */
  step: number
  /** Provider route the request is addressed to. */
  provider: string
  /** Model the request is addressed to. */
  model: string
  /** Sequential attempt number of this step's request. */
  attempt: number
}

/** Pad a clock component to `width` digits for the journal's stamp. */
function pad(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

/**
 * The journal line for one dispatch: local wall clock with milliseconds (the
 * exit account stops at seconds; a sub-second death needs the fraction), then
 * the caller facts a post-mortem asks for.
 * @param entry - What is being dispatched.
 * @param now - Dispatch instant; the default keeps production callers honest while tests pin it.
 * @returns one newline-terminated UTF-8 line.
 */
export function formatDispatchLine(entry: DispatchJournalEntry, now: Date = new Date()): string {
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1, 2)}-${pad(now.getDate(), 2)}`
    + ` ${pad(now.getHours(), 2)}:${pad(now.getMinutes(), 2)}:${pad(now.getSeconds(), 2)}`
    + `.${pad(now.getMilliseconds(), 3)}`
  return `[${stamp}] dispatch session=${entry.sessionId} turn=${entry.turn}`
    + ` step=${entry.step} provider=${entry.provider} model=${entry.model}`
    + ` attempt=${entry.attempt}\n`
}

/**
 * Append one already-formatted line to the account file.
 * @param line - The line to append, newline-terminated.
 * @param home - Harness-home override for tests; the default resolves at call time.
 * @returns a promise that always resolves — every failure is swallowed (fail-open).
 */
export async function appendDispatchLine(line: string, home?: string): Promise<void> {
  try {
    await appendFile(join(home ?? resolveDshHome(), DISPATCH_JOURNAL_FILENAME), line, { encoding: 'utf8' })
  } catch {
    /* fail-open: a journal write must never alter the dispatch itself. */
  }
}

/**
 * Record one dispatch. Fire-and-forget: the caller never awaits the disk.
 * Test suites drive the loop against a mock transport and must not write the
 * real ledger (same guard as `restart-signal` / `session-controller`), so an
 * unisolated vitest run records nothing while an isolated `DSH_HOME` does.
 * @param entry - What is being dispatched.
 */
export function noteDispatch(entry: DispatchJournalEntry): void {
  if (process.env.VITEST !== undefined && process.env.DSH_HOME === undefined) return
  void appendDispatchLine(formatDispatchLine(entry))
}

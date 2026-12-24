/**
 * Boot-trace append — the harness-side twin of dsh-web's
 * `dsh-web-shared/host/boot-slack` bootTrace (restart-frame-lag A案 S3): one
 * JSON line per labelled boot span into `$DSH_HOME/boot-trace.jsonl`, the
 * post-restart attribution read. Local copy on purpose: the two repos share
 * no package surface, so the JSONL line shape is the contract
 * (`{ at, boot, label, durMs, ...detail }`, same as the dsh-web writer).
 * Tracing is observational — a write failure is swallowed.
 *
 * @module @deepseek-ai/dsh-session-query/boot-trace
 */

import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Resolve the trace file path: `DSH_HOME` wins, platform home follows.
 * Mirrors the family's `resolveDshHome` minus `~` expansion (the env form
 * this file honours is the absolute one the host sets).
 * @returns absolute path of the boot-trace JSONL file.
 */
function traceFile(): string {
  const raw = process.env.DSH_HOME
  const home = raw !== undefined && raw.trim() !== '' ? raw.trim() : join(homedir(), '.dsh')
  return join(home, 'boot-trace.jsonl')
}

/**
 * Append one boot-trace line for a labelled span.
 * @param label - reader label (`session-query`, …).
 * @param startedAt - `Date.now()` at span start.
 * @param detail - extra counters (query shape, row counts, …).
 */
export function bootTrace(label: string, startedAt: number, detail?: Record<string, unknown>): void {
  try {
    const boot = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString()
    const line = JSON.stringify({
      at: Date.now(),
      boot,
      label,
      durMs: Date.now() - startedAt,
      ...detail,
    })
    appendFileSync(traceFile(), `${line}\n`)
  } catch {
    // Tracing is observational; a write failure must never fail a route.
  }
}

/**
 * Cold-read boot trace — restart-backfill-storm-1228 直证行：会话存储
 * **冷解码**（zstd → 解析 → 校验 → freeze，`decodeStoredLog` 真身）每累计
 * {@link BATCH_DECODES} 次解码追加一行 `$DSH_HOME/boot-trace.jsonl`，
 * 携带本批计数、累计计数与当场 heap/rss——「我在回灌」的直读行，也是
 * 中途夭折窗（既有 `backfill-pass` 行只在 pass 结束时打点，pass 没跑完
 * 就崩 = 零行）的补盲腿。
 *
 * Local copy of the JSONL line shape on purpose: the harness packages share
 * no trace package surface, so `{ at, boot, label, durMs, ...detail }` is
 * the contract (same as dsh-web's boot-slack writer and session-query's
 * boot-trace). Tracing is observational — a write failure is swallowed and
 * never fails a read.
 *
 * @module @deepseek-ai/dsh-session-persistence-jsonl/cold-read-trace
 */

import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Decodes per emitted batch: ~10 keeps post-convergence windows visible —
 * after the backfill backlog drained (12-29 实测 pass entries=0) a boot
 * often does only 10-40 decodes, and a 50-decode threshold left those
 * windows' ramps (窗F +1574MB) without a decode-level reading. A backfill's
 * first row still lands within seconds (its passes do 1400+ decodes).
 */
const BATCH_DECODES = 10

/** Running totals for the current batch (module scope: one host process). */
let batchDecodes = 0
let batchEvents = 0
let batchBytes = 0
let batchStartedAt = 0
let totalDecodes = 0
let totalEvents = 0

/**
 * Resolve the trace file path: `DSH_HOME` wins, platform home follows —
 * the same resolution the session-query copy honours.
 * @returns absolute path of the boot-trace JSONL file.
 */
function traceFile(): string {
  const raw = process.env.DSH_HOME
  const home = raw !== undefined && raw.trim() !== '' ? raw.trim() : join(homedir(), '.dsh')
  return join(home, 'boot-trace.jsonl')
}

/**
 * Append one boot-trace line for a labelled span.
 * @param label - reader label (`cold-read-batch`, …).
 * @param startedAt - `Date.now()` at span start.
 * @param detail - extra counters (batch/total reads, heap, rss, …).
 */
function bootTrace(label: string, startedAt: number, detail?: Record<string, unknown>): void {
  try {
    const at = Date.now()
    const boot = new Date(at - Math.round(process.uptime() * 1000)).toISOString()
    const line = JSON.stringify({
      at,
      boot,
      label,
      durMs: at - startedAt,
      ...detail,
    })
    appendFileSync(traceFile(), `${line}\n`)
  } catch {
    // Tracing is observational; a write failure must never fail a read.
  }
}

/**
 * Account one successful cold decode (full stored-log zstd decode + parse)
 * and emit a `cold-read-batch` line every {@link BATCH_DECODES} decodes.
 * @param events - events decoded in this read.
 * @param bytes - raw artifact bytes read for this decode.
 */
export function recordColdDecode(events: number, bytes: number): void {
  try {
    if (batchDecodes === 0) batchStartedAt = Date.now()
    batchDecodes += 1
    batchEvents += events
    batchBytes += bytes
    totalDecodes += 1
    totalEvents += events
    if (batchDecodes < BATCH_DECODES) return
    const mem = process.memoryUsage()
    bootTrace('cold-read-batch', batchStartedAt, {
      reads: batchDecodes,
      events: batchEvents,
      kb: Math.round(batchBytes / 1024),
      readsTotal: totalDecodes,
      eventsTotal: totalEvents,
      heapMB: Math.round(mem.heapUsed / 1048576),
      rssMB: Math.round(mem.rss / 1048576),
      bootMs: Math.round(process.uptime() * 1000),
    })
    batchDecodes = 0
    batchEvents = 0
    batchBytes = 0
  } catch {
    // Observational only — accounting must never fail a read either.
  }
}

/**
 * Emit one span line for a cold-read sub-phase (revive-bigtx-resume-lag-1229
 * phase 0.5): the split that locates where cold-read time lives inside the
 * load path. `open` / `read` / `stored-log` rows join the session-query-side
 * `decode` / `fold` rows under the same `observe-phase` label so one boot
 * yields the whole decomposition.
 * @param phase - sub-phase name (`open` | `read` | `stored-log`).
 * @param startedAt - `Date.now()` at span start.
 * @param sessionId - the session being read.
 * @param events - events involved in this span, when known.
 */
export function recordColdPhase(
  phase: string,
  startedAt: number,
  sessionId: string,
  events?: number,
): void {
  try {
    bootTrace('observe-phase', startedAt, {
      phase,
      sessionId,
      ...(events === undefined ? {} : { events }),
    })
  } catch {
    // Observational only — accounting must never fail a read either.
  }
}

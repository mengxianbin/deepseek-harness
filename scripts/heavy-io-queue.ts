/**
 * Fair queue registry for the machine-wide heavy-io gate (heavy-io-stage-split-1129).
 *
 * The lock itself stays a plain `mkdir` race — this registry only decides *who
* may try*. Every waiter registers one entry before polling; only the elected
 * head attempts the acquire. Election = round-robin across task streams plus
 * FIFO inside a stream (design: m-note content/tech/ai/dsh/heavy-io-stage-split-1129.md §三):
 *
 * - a stream has at most one live entry at a time (a stage chain re-registers
 *   after each release, landing at the queue tail), so rotation falls out of
 *   re-registration and a split big task never monopolizes the head;
 * - within a stream, entries serve in `seq` order, so stage order can never be
 *   reordered (stage chains carry dependencies);
 * - ties between streams break by arrival `seq` (first-registered first).
 *
 * Fail-open is the contract of every function here: a queue that cannot be
 * written or read degrades to the pre-queue arrival race (today's semantics),
 * never to a deadlock. The queue directory derives from the lock directory
 * (`<lockDir>.queue`) so it survives lock removal (the lock directory is
 * deleted wholesale on release) and so per-fixture lock dirs in the spec suite
 * get per-fixture queues — a shared machine queue would let real jobs park
 * spec waiters. `DSH_HEAVY_IO_QUEUE_DIR` overrides the location.
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** One waiter's registration record. */
export interface HeavyIoQueueEntry {
  /** File stem of the registration (`<entryId>.json`). */
  readonly entryId: string
  /** Task stream this waiter belongs to; stable across a stage chain's stages. */
  readonly streamId: string
  /** Process that registered; dead pids are pruned on listing (crash cleanup). */
  readonly pid: number
  /** Monotonic-ish arrival stamp (epoch ms); FIFO order inside a stream. */
  readonly seq: number
  readonly registeredAt: string
  readonly command: string
  /**
   * Observation only (session-row-redesign-1202 §七): the DSH session that
   * registered this waiter, copied from `DSH_SESSION_ID` at registration.
   * Absent when the variable is unset (empty counts as unset) — fail-soft,
   * and ⛔ never read by election, pruning or any queue decision.
   */
  readonly sessionId?: string
}

/**
 * Registration TTL. Pid liveness covers crashes; a recycled pid could keep a
 * dead registration "alive" forever, so age bounds the damage (24 h — far past
 * any legitimate queue wait, which today is minutes).
 */
const ENTRY_TTL_MS = 24 * 60 * 60 * 1_000

/** Rotation bookkeeping file inside the queue directory. */
const LAST_SERVED_FILE = 'streams.json'

/**
 * Resolve the queue directory for one lock directory.
 * @param env - Environment supplying the override.
 * @param lockDirectory - Lock directory the queue serves.
 * @returns the queue path (sibling of the lock by default).
 */
export function queueDirectory(env: NodeJS.ProcessEnv, lockDirectory: string): string {
  return env.DSH_HEAVY_IO_QUEUE_DIR ?? `${lockDirectory}.queue`
}

/**
 * Check whether a process id is alive (same semantics as heavy-io-gate's
 * export; duplicated here to keep this module free of a cycle back into the
 * gate it serves).
 * @param pid - Process id to probe.
 * @returns true when the process exists; permission errors count as alive.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function isQueueEntry(value: unknown): value is HeavyIoQueueEntry {
  return typeof value === 'object'
    && value !== null
    && 'entryId' in value
    && typeof (value as Record<string, unknown>).entryId === 'string'
    && 'streamId' in value
    && typeof (value as Record<string, unknown>).streamId === 'string'
    && 'pid' in value
    && typeof (value as Record<string, unknown>).pid === 'number'
    && 'seq' in value
    && typeof (value as Record<string, unknown>).seq === 'number'
    && 'registeredAt' in value
    && typeof (value as Record<string, unknown>).registeredAt === 'string'
}

/**
 * Register this process as one queue waiter.
 * @param directory - Queue directory (created if needed).
 * @param fields - Stream identity and the gated command for audit.
 * @returns the entry id, or undefined when registration failed (fail-open:
 *   the caller then falls back to the plain arrival race).
 */
export async function registerQueueEntry(
  directory: string,
  fields: { streamId: string; command: string },
): Promise<string | undefined> {
  try {
    await mkdir(directory, { recursive: true })
    const seq = Date.now()
    const entryId = `${String(process.pid)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    // Pure observation (session-row-redesign-1202 §七): DSH_SESSION_ID read
    // once here, written only — no queue decision ever reads it back, and an
    // unset/empty variable just omits the field (只写不读).
    const observedSessionId = process.env.DSH_SESSION_ID
    const entry: HeavyIoQueueEntry = {
      entryId,
      streamId: fields.streamId,
      pid: process.pid,
      seq,
      registeredAt: new Date().toISOString(),
      command: fields.command,
      ...(observedSessionId !== undefined && observedSessionId !== '' ? { sessionId: observedSessionId } : {}),
    }
    await writeFile(join(directory, `${entryId}.json`), JSON.stringify(entry))
    return entryId
  } catch {
    return undefined
  }
}

/**
 * Remove one registration (idempotent; the owner's normal exit path).
 * @param directory - Queue directory.
 * @param entryId - Registration to drop; undefined is a no-op.
 */
export async function removeQueueEntry(directory: string, entryId: string | undefined): Promise<void> {
  if (entryId === undefined) return
  try {
    await rm(join(directory, `${entryId}.json`), { force: true })
  } catch {
    // Fail-open: a leftover entry is pruned by pid liveness on the next listing.
  }
}

/**
 * List live queue entries, pruning dead-pid and over-TTL registrations on the way.
 * @param directory - Queue directory.
 * @returns entries sorted by (seq, entryId); empty when the queue is absent or unreadable (fail-open).
 */
export async function listQueueEntries(directory: string): Promise<HeavyIoQueueEntry[]> {
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return []
  }
  const entries: HeavyIoQueueEntry[] = []
  const now = Date.now()
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const path = join(directory, name)
    try {
      const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
      if (!isQueueEntry(parsed)) {
        await rm(path, { force: true })
        continue
      }
      const born = Date.parse(parsed.registeredAt)
      if (!isProcessAlive(parsed.pid) || (Number.isFinite(born) && now - born > ENTRY_TTL_MS)) {
        await rm(path, { force: true })
        continue
      }
      entries.push(parsed)
    } catch {
      // Unreadable mid-write or vanished: skip this round, retry next poll.
    }
  }
  entries.sort((a, b) => (a.seq - b.seq) || (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0))
  return entries
}

/**
 * Elect the queue head: the oldest entry of each stream (FIFO inside a
 * stream), then the stream served least recently (round-robin across
 * streams), ties broken by arrival order.
 * @param entries - Live entries, any order (re-sorted here).
 * @param lastServed - streamId → epoch ms of that stream's last acquire.
 * @returns the entry that may attempt the lock, or undefined when the queue is empty.
 */
export function pickQueueHead(
  entries: readonly HeavyIoQueueEntry[],
  lastServed: Readonly<Record<string, number>>,
): HeavyIoQueueEntry | undefined {
  if (entries.length === 0) return undefined
  const sorted = [...entries].sort((a, b) => (a.seq - b.seq) || (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0))
  // Per-stream oldest (insertion order is already global arrival order).
  const perStream = new Map<string, HeavyIoQueueEntry>()
  for (const entry of sorted) {
    if (!perStream.has(entry.streamId)) perStream.set(entry.streamId, entry)
  }
  let head: HeavyIoQueueEntry | undefined
  let headServed = Number.POSITIVE_INFINITY
  for (const candidate of perStream.values()) {
    const served = lastServed[candidate.streamId] ?? 0
    // Strict less-than: equal rotation stamps keep the earlier arrival (FIFO).
    if (served < headServed) {
      head = candidate
      headServed = served
    }
  }
  return head
}

/**
 * Read the rotation bookkeeping (streamId → last served epoch ms).
 * @param directory - Queue directory.
 * @returns the map; {} when absent/corrupt (fail-open = pure FIFO).
 */
export async function readLastServed(directory: string): Promise<Record<string, number>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(directory, LAST_SERVED_FILE), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const result: Record<string, number> = {}
    for (const [stream, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) result[stream] = value
    }
    return result
  } catch {
    return {}
  }
}

/**
 * Record that a stream just acquired the lock (rotation stamp).
 * Only the acquire path writes, so there is a single writer per acquisition.
 * @param directory - Queue directory.
 * @param streamId - Stream being served.
 */
export async function markServed(directory: string, streamId: string): Promise<void> {
  try {
    const current = await readLastServed(directory)
    const now = Date.now()
    const fresh: Record<string, number> = {}
    for (const [stream, at] of Object.entries(current)) {
      if (now - at <= ENTRY_TTL_MS) fresh[stream] = at
    }
    fresh[streamId] = now
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, LAST_SERVED_FILE), JSON.stringify(fresh))
  } catch {
    // Fail-open: rotation degrades to FIFO, never to a blocked gate.
  }
}

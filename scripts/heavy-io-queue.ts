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
 * 欠构建产物腿的优先判定（heavy-io-timeslice-1220 §3.7，**D1=A 推翻「无优先级
 * 插队」定稿**，T2 授权 = ask 回执 `d1-priority` note「Q12 A」，2026-12-20）。
 *
 * 口径 = 命令含 `build:artifacts`。executor 现行是**两腿合一过闸**
 * （`DEFAULT_BUILD_COMMAND = 'pnpm run build:artifacts && pnpm run build:check-split'`），
 * 所以整条欠构建构建一次性插队；分腿拆分不在本期范围（如实记，不装作只插前腿）。
 * ⛔ 不存在无留痕的优先通道：胜出方在闸侧必记 `jump` 行（判据 5，一条 grep
 * 可列出当日全部插队，沿 `#passthrough-audit-1124` 口径）。
 * @param command - The gated command of a queue entry.
 * @returns true when this entry is the欠构建产物腿优先类.
 */
export function isPriorityArtifactsCommand(command: string): boolean {
  return command.includes('build:artifacts')
}

/** Fair-queue head plus the priority-insert account when one happened. */
export interface HeadElection {
  /** The entry that may attempt the lock (fair rotation, or the priority pick). */
  readonly head: HeavyIoQueueEntry | undefined
  /**
   * Present only when the priority pick differs from what fair rotation would
   * have elected — the winner records the `jump` line from this account.
   */
  readonly jump?: {
    /** Live entries older than the priority pick (the ones it stepped past). */
    readonly bypassed: number
    /** Entry id the fair rotation would have served instead. */
    readonly fairEntryId: string
  }
}

/**
 * Elect the head with an optional priority class layered over fair rotation
 * (heavy-io-timeslice-1220 P4). With no predicate this is exactly
 * `pickQueueHead` — the rotation semantics of heavy-io-stage-split-1129 are
 * untouched; priority only *replaces* the answer while a priority entry is
 * queued, and it always reports what it bypassed so the insert stays auditable.
 * @param entries - Live queue entries, any order.
 * @param lastServed - Rotation bookkeeping (streamId → last acquire ms).
 * @param isPriority - Optional priority predicate (P4 = 欠构建产物腿).
 * @returns the elected head plus the jump account when an insert happened.
 */
export function electHead(
  entries: readonly HeavyIoQueueEntry[],
  lastServed: Readonly<Record<string, number>>,
  isPriority?: (entry: HeavyIoQueueEntry) => boolean,
): HeadElection {
  const fair = pickQueueHead(entries, lastServed)
  if (isPriority === undefined || entries.length === 0) return { head: fair }
  const byArrival = (a: HeavyIoQueueEntry, b: HeavyIoQueueEntry): number =>
    (a.seq - b.seq) || (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0)
  const priority = entries.filter(isPriority).sort(byArrival)
  if (priority.length === 0) return { head: fair }
  const chosen = priority[0]
  if (chosen === undefined) return { head: fair }
  if (fair === undefined || chosen.entryId === fair.entryId) return { head: fair ?? chosen }
  const bypassed = entries.filter(entry => entry.entryId !== chosen.entryId && entry.seq < chosen.seq).length
  return { head: chosen, jump: { bypassed, fairEntryId: fair.entryId } }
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

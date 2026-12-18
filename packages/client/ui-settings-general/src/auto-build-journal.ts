/**
 * The auto-build decision journal — the audited single append stream of the
 * build-dispatch single-source architecture (build-dispatch ⑤, 2026-11-13).
 *
 * One rotating file beside the manifest (`.dsh-build/auto-build.log`) carries
 * every build-relevant decision on the machine: host kicks, watchdog judgment
 * and kick lines, executor dispatch/terminal lines, and the state machine's
 * orphan start-marker recovery line (O-1103). It lives in its own module so
 * every writer — host, collector, executor — composes the SAME sink, and the
 * Python twin of this exact protocol lives in m-note's
 * `scripts/dsh/build-watchdog.py` `write_journal` (same lock directory, same
 * seq sidecar, same line shape), so a python watchdog and this module cannot
 * interleave or hand out duplicate sequence numbers.
 *
 * The five audit properties (裁决档 build-dispatch-single-source-1109 件⑤):
 *
 * 1. **Single writer protocol** — one append path, one short `mkdir` lock
 *    (`.dsh-build/auto-build.log.lock`, stale sweep + loud break), every line
 *    tagged `[writer]`. Four production writers seat here: `[host]` kicks,
 *    `[watchdog]` judgments (Python twin), `[exec]` the executor, `[collect]`
 *    the offhost collector's orphan clear — the second-writer tension recorded
 *    in `#stamp-recheck-offhost-1110` is seated INTO this seq stream, not
 *    worked around.
 * 2. **Monotonic `seq` per line** — `.dsh-build/auto-build.seq` increments
 *    under the lock; rotation does NOT reset it, so a rotated-away window shows
 *    as a visible seq jump: readers get "trustworthy before N, known-untrusted
 *    after" instead of "probably fine".
 * 3. **Heartbeat lines** — the executor emits `heartbeat …` every 60s while it
 *    holds the execution period; a silent window is then an *observed* silence.
 * 4. **Loud degradation, never silent** — a main-face write failure shouts one
 *    stderr line and lands the message on the independent fallback face
 *    `~/.dsh/auto-build-fallback.log` (data home, outside the repository). The
 *    old `catch {}` swallow is gone: swallowing a journal line dresses a write
 *    failure up as "no event happened".
 * 5. **Single-line atomic append** — embedded newlines fold to spaces before a
 *    single append call, so a torn write can only ever cost a tail (seq gap),
 *    never split one record across lines.
 *
 * Delivery: an uncontended write is synchronous (the common case keeps the
 * old observable semantics); contention queues onto an async chain whose waits
 * are timers, never busy-loops — the host event loop only ever spins through
 * the sub-millisecond critical section (availability gate ①).
 * @module @deepseek-ai/dsh-client-ui-settings-general/auto-build-journal
 */
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
  isDirLockBusy,
  releaseDirLockSync,
  tryAcquireDirLockSync,
  withDirLock,
} from './dir-lock.ts'
import { defaultRepositoryRoot } from './restart-stamp.ts'

/** Gitignored directory holding the per-tree build markers (mirrors the
 * state-machine-side constants). */
const STAMP_DIR = '.dsh-build'

/** Journal file beside the manifest; rotated past {@link JOURNAL_CAP_BYTES}. */
const JOURNAL_FILE = 'auto-build.log'

/** Journal rotation threshold: keep the last ~512KB of decisions. */
const JOURNAL_CAP_BYTES = 512 * 1024

/** Monotonic sequence sidecar inside the stamp directory (protocol ②). */
export const AUTO_BUILD_JOURNAL_SEQ_FILE = 'auto-build.seq'

/** Append lock directory inside the stamp directory (protocol ①). */
export const AUTO_BUILD_JOURNAL_LOCK_DIR = 'auto-build.log.lock'

/** Independent fallback face in the DSH data home (protocol ④). */
export const AUTO_BUILD_JOURNAL_FALLBACK_FILE = 'auto-build-fallback.log'

/** Which production writer emitted a line; rendered as `[writer]`. */
export type AutoBuildJournalWriter = 'host' | 'watchdog' | 'exec' | 'collect' | (string & {})

/** Injection seams for one journal sink. */
export interface AutoBuildJournalOptions {
  /** Writer tag; defaults to `'host'` (the package's original owner). */
  readonly writer?: AutoBuildJournalWriter
  /** Loud-degradation sink; defaults to one stderr line. */
  readonly warn?: (message: string) => void
  /** Fallback face; defaults to `<DSH data home>/auto-build-fallback.log`.
   * Test seam — production must stay on the data home so a broken stamp
   * directory can never take the escape face down with it. */
  readonly fallbackPath?: string
}

/** Line sink safe from any judgment/dispatch path, plus an explicit flush for
 * short-lived processes that must prove their lines landed before exit. */
export interface AutoBuildJournalSink {
  /** Queue one decision line (fire-and-forget; never throws). */
  (line: string): void
  /** Resolve once every queued line has settled (main face or fallback). */
  flush: () => Promise<void>
}

/** Fold a message onto one physical line (protocol ⑤). */
function foldMessage(message: string): string {
  return message.replace(/[\r\n]+/g, ' ')
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Read the shared sequence counter (absent/invalid sidecar = stream start). */
function readSeq(sidecarPath: string): number {
  try {
    const parsed = Number.parseInt(readFileSync(sidecarPath, 'utf8').trim(), 10)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
  } catch {
    return 0
  }
}

/** One fully locked append: allocate seq → rotate if owed → append the line.
 * All synchronous on purpose: the critical section is sub-millisecond and the
 * caller is either already off the fast path (async waiter) or a short-lived
 * non-host process. */
function appendLocked(path: string, sidecarPath: string, writer: string, body: string): void {
  const seq = readSeq(sidecarPath) + 1
  // Seq lands BEFORE the line: a crash between the two shows up as the next
  // line's seq skipping a number — a detectable break, never a silent loss.
  writeFileSync(sidecarPath, String(seq))
  if (existsSync(path)) {
    try {
      if (statSync(path).size > JOURNAL_CAP_BYTES) renameSync(path, `${path}.old`)
    } catch {
      // Rotation is best-effort observability hygiene (pre-existing semantics).
    }
  }
  appendFileSync(path, `${new Date().toISOString()} [${writer}] ${body} seq=${String(seq)}\n`, 'utf8')
}

/**
 * The durable, audited decision journal: one line per kick / dispatch / defer /
 * failure / heartbeat beside the manifest, protocol ①–⑤ above.
 * @param repositoryRoot - Harness tree whose stamp directory holds the journal.
 * @param options - Writer tag, loud sink, fallback seam.
 * @returns A line sink; writes never throw at their caller.
 */
export function defaultAutoBuildJournalLine(
  repositoryRoot: string = defaultRepositoryRoot(),
  options: AutoBuildJournalOptions = {},
): AutoBuildJournalSink {
  const writer = options.writer ?? 'host'
  const directory = join(repositoryRoot, STAMP_DIR)
  const path = join(directory, JOURNAL_FILE)
  const sidecarPath = join(directory, AUTO_BUILD_JOURNAL_SEQ_FILE)
  const lockPath = join(directory, AUTO_BUILD_JOURNAL_LOCK_DIR)
  const warn = options.warn ?? ((message: string): void => { process.stderr.write(`${message}\n`) })
  const fallbackPath = (): string =>
    options.fallbackPath ?? join(resolveDshHome(), AUTO_BUILD_JOURNAL_FALLBACK_FILE)

  /** Protocol ④: shout first, then land the line on the independent face. */
  const degrade = (body: string, error: unknown): void => {
    warn(`auto-build-journal: main face write failed (${errorText(error)}); landing on the fallback face — [${writer}] ${body}`)
    try {
      const target = fallbackPath()
      mkdirSync(dirname(target), { recursive: true })
      appendFileSync(target, `${new Date().toISOString()} [${writer}] FALLBACK ${body}\n`, 'utf8')
    } catch (fallbackError) {
      warn(`auto-build-journal: fallback face unwritable too (${errorText(fallbackError)}); line LOST after this shout — [${writer}] ${body}`)
    }
  }

  /** Uncontended fast path: whole protocol under one synchronous section. */
  const writeSync = (body: string): void => {
    try {
      // The lock lives inside this directory, so the parent must exist before
      // the first acquire; later calls hit the idempotent fast path.
      mkdirSync(directory, { recursive: true })
      tryAcquireDirLockSync(lockPath)
    } catch (error) {
      if (isDirLockBusy(error)) throw error // Hand the body to the async waiter.
      degrade(body, error)
      return
    }
    try {
      appendLocked(path, sidecarPath, writer, body)
    } catch (error) {
      degrade(body, error)
    } finally {
      releaseDirLockSync(lockPath)
    }
  }

  /** Contended path: wait on timers (never block the caller's loop), then append. */
  const writeContended = (body: string): Promise<void> =>
    withDirLock(
      lockPath,
      () => {
        try {
          appendLocked(path, sidecarPath, writer, body)
        } catch (error) {
          degrade(body, error)
        }
      },
      { warn },
    ).catch((error: unknown) => {
      degrade(body, error)
    })

  /** One FIFO queue per sink: sync fast path when idle, chained when busy. */
  let chain: Promise<void> | undefined
  const enqueue = (body: string): void => {
    const next: Promise<void> = (chain ?? Promise.resolve()).then(() => writeContended(body))
    chain = next
    void next.then(() => {
      if (chain === next) chain = undefined
    })
  }

  const sink = ((line: string): void => {
    const body = foldMessage(line)
    if (chain !== undefined) {
      enqueue(body)
      return
    }
    try {
      writeSync(body)
    } catch (error) {
      if (!isDirLockBusy(error)) return // Already degraded loudly inside writeSync.
      enqueue(body)
    }
  }) as AutoBuildJournalSink

  sink.flush = async (): Promise<void> => {
    for (;;) {
      const pending = chain
      if (pending === undefined) return
      await pending
      if (chain === pending) {
        chain = undefined
        return
      }
    }
  }

  return sink
}

// ── P2 拒建/失职分流 (prod-version-mgmt-1211) ──────────────────────────────
// Two readers over the same stamp directory: the refusal marker the executor
// writes when it declines a dirty tree, and the journal's own debt/response
// timeline that tells a queued build from a silent one.

/** Refusal marker file inside the stamp directory (P2 拒建): written when the
 * executor declines to bake a dirty tree, cleared when a build dispatches. */
export const AUTO_BUILD_REFUSAL_FILE = 'auto-build.refused'

/** Grace window before an unanswered journal debt reads as `missed` (P2
 * 失职分流): long enough to cover the watchdog's minute ticks plus a cold
 * executor start, short enough that a genuinely dead leg surfaces within the
 * same sitting. */
export const AUTO_BUILD_MISSED_GRACE_MS = 10 * 60 * 1000

/** One recorded build refusal. */
export interface AutoBuildRefusal {
  /** Instant the refusal was recorded (ISO 8601). */
  readonly at: string
  /** Machine reason; `dirty` = the working tree owed a commit first. */
  readonly reason: string
}

/**
 * Record a build refusal (atomic write; never throws at the caller — a
 * marker the lamp cannot read degrades to the plain NEED_BUILD copy, not to
 * a dead executor).
 * @param directory - Stamp directory (`.dsh-build`) holding the journal.
 * @param reason - Machine reason, e.g. `dirty`.
 */
export function writeAutoBuildRefusal(directory: string, reason: string): void {
  try {
    mkdirSync(directory, { recursive: true })
    const target = join(directory, AUTO_BUILD_REFUSAL_FILE)
    const tempPath = `${target}.tmp-${String(process.pid)}`
    writeFileSync(tempPath, JSON.stringify({ at: new Date().toISOString(), reason }))
    renameSync(tempPath, target)
  } catch (error) {
    process.stderr.write(`auto-build-journal: refusal marker write failed (${errorText(error)}); the lamp falls back to the plain build-gap copy\n`)
  }
}

/**
 * Drop the refusal marker (a dispatch happened or the tree went clean);
 * absence is the normal state, so a missing file is not an error.
 * @param directory - Stamp directory holding the marker.
 */
export function clearAutoBuildRefusal(directory: string): void {
  try {
    unlinkSync(join(directory, AUTO_BUILD_REFUSAL_FILE))
  } catch {
    // ENOENT (already clear) and any read-only oddity both mean: nothing to
    // clear — the reader fails soft to "not refused" either way.
  }
}

/**
 * Read the refusal marker; a malformed body reads as `undefined` (the plain
 * copy — never a half-named refusal).
 * @param directory - Stamp directory holding the marker.
 * @returns The refusal, or `undefined` when absent or unreadable.
 */
export function readAutoBuildRefusal(directory: string): AutoBuildRefusal | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(directory, AUTO_BUILD_REFUSAL_FILE), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const at: unknown = Reflect.get(parsed, 'at')
    const reason: unknown = Reflect.get(parsed, 'reason')
    if (typeof at !== 'string' || typeof reason !== 'string' || reason === '') return undefined
    return { at, reason }
  } catch {
    return undefined
  }
}

/** The journal's debt/response timeline behind the `missed` reason. */
export interface BuildOwedStatus {
  /** True when the newest debt line went unanswered past the grace window. */
  readonly missed: boolean
  /** The newest debt line's instant (ISO 8601); present whenever `missed`. */
  readonly debtAt?: string
}

/** Bytes read from the journal's tail — enough for minutes of ticks, bounded
 * so a multi-megabyte journal never loads whole. */
const JOURNAL_TAIL_BYTES = 256 * 1024

/** One journal line's parsed head: `ISO [writer] text`. */
const JOURNAL_LINE = /^(\S+) \[([^\]]+)\] (.*)$/u

/** Debt lines: the watchdog/host owing a build (kick or need-build). */
const DEBT_TEXT = /^(?:need-build|kick)\b/u

/** Executor responses: it answered the debt (dispatch, deliberate defer, a
 * busy/failed judge — any of these proves the leg is alive; a bare
 * `heartbeat` does NOT count, or a hung judgment would never surface). */
const RESPONSE_TEXT = /^(?:dispatch|defer|judge-unavailable|single-instance|failed-anchor)\b/u

/**
 * Read the tail of the auto-build journal and decide whether the newest build
 * debt went unanswered past the grace window (P2 失职分流): a debt followed
 * by any executor response — dispatch or deliberate defer — is queued work,
 * not silence. A missing or unreadable journal is NOT silence either (the
 * executor's own loud lines carry that failure); it answers `missed: false`.
 * @param directory - Stamp directory (`.dsh-build`) holding `auto-build.log`.
 * @param nowMs - Current epoch milliseconds (injected — the collector owns its clock).
 * @returns The debt timeline.
 */
export function readBuildOwedStatus(directory: string, nowMs: number): BuildOwedStatus {
  const text = readJournalTail(join(directory, JOURNAL_FILE))
  if (text === undefined) return { missed: false }
  let debtMs: number | undefined
  let debtAt: string | undefined
  let answered = false
  for (const line of text.split(/\r?\n/u)) {
    const match = JOURNAL_LINE.exec(line)
    if (match === null || match[1] === undefined || match[2] === undefined || match[3] === undefined) continue
    const [, iso, writer, body] = match
    const isDebt = (writer === 'watchdog' || writer === 'host') && DEBT_TEXT.test(body)
    const isResponse = writer === 'exec' && RESPONSE_TEXT.test(body)
    if (isDebt) {
      const at = Date.parse(iso)
      if (!Number.isFinite(at)) continue
      debtMs = at
      debtAt = iso
      answered = false
    } else if (isResponse && debtMs !== undefined) {
      answered = true
    }
  }
  if (debtMs === undefined || answered) return { missed: false }
  if (nowMs - debtMs <= AUTO_BUILD_MISSED_GRACE_MS) return { missed: false }
  return { missed: true, ...(debtAt === undefined ? {} : { debtAt }) }
}

/** Last `maxBytes` of the journal as text; `undefined` when unreadable. */
function readJournalTail(path: string): string | undefined {
  try {
    const fd = openSync(path, 'r')
    try {
      const size = fstatSync(fd).size
      const start = Math.max(0, size - JOURNAL_TAIL_BYTES)
      const buffer = Buffer.alloc(size - start)
      readSync(fd, buffer, 0, buffer.length, start)
      return buffer.toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

/**
 * Machine-wide advisory gate for heavy repository jobs.
 *
 * Workstation runs share one disk and one memory pool, so concurrent heavy jobs
 * (lint, typecheck, …) from separate sessions pile up and starve interactive work.
 * This gate serializes them through one advisory lock directory. Serialization is
 * strict: waiters queue without a bound and never proceed alongside a live holder
 * (2026-11-12 定稿 · 纯排队——内存余量永远优先留给活会话周转，不给 build 让路).
 * The only automatic breaks are a dead owner (crash recovery) and a directory
 * that stays ownerless past a short read backoff (acquirer crashed between
 * mkdir and owner.json — never a live claimant mid-write, 2026-11-13 竞态修复);
 * a live holder is trusted indefinitely, so a wedged-but-alive holder blocks
 * the queue until a human kills it (watchdog alarms at 45 min of hold time).
 *
 * Usage: `tsx scripts/heavy-io-gate.ts "<shell command>"`.
 * CI (`CI=true`) passes straight through — unless an active freeze holds the
 * command first (below). Full-cold commands (full-repo lint /
 * test matrices, 三级准入) require a short-lived ticket —
 * `~/.dsh/fullcheck-ticket.json`, five fields, TTL 300s (fullcheck-token-short-1127 ·
 * design: m-note content/tech/ai/dsh/fullcheck-token-1114.md §七) — and are
 * refused *before* queueing without a valid one (default-deny, 2026-11-14
 * fullcheck-token → short-lived hard cut 2026-11-27: the legacy static
 * `DSH_FULLCHECK_OK=1` env prefix is retired — a leaked held-env is not
 * permanent authorization); the check runs BEFORE the `DSH_HEAVY_IO=0` /
 * `DSH_HEAVY_IO_HELD=1` passthroughs, because a leaked held-env in a persistent
 * shell once ran two full lints unserialized for 2 h (2026-11-14 17:12/17:18).
 * Hot commands keep the off/held passthrough semantics unchanged.
 *
 * Freeze layer (heavy-freeze-1130): while the global state file
 * (`~/.dsh/heavy-io-hibernate`, `DSH_HEAVY_IO_FREEZE_STATE` overrides) exists,
 * every command that is not exempt is **held before any other admission rule**
 * — including CI / `DSH_HEAVY_IO=0` / `DSH_HEAVY_IO_HELD`, because a leaked
 * bypass env must not open the machine during a freeze (same lesson as the
 * 2026-11-14 held-env incident that pushed full-cold ahead of the
 * passthroughs). Holding is honest waiting inside the gated process: it never
 * takes the lock (builds keep flowing), never returns success, and times out
 * non-zero via `DSH_HEAVY_IO_FREEZE_TIMEOUT_MS` (0 = wait indefinitely).
 * Exemptions = build family (segment-wise allow ∪ deny over
 * `scripts/heavy-io-stages.json`), an allow token (`DSH_HEAVY_IO_ALLOW` +
 * `~/.dsh/heavy-io-allow/<token>`), or the state file's thaw password
 * (`DSH_HEAVY_IO_THAW`); deleting the state file is the global manual thaw.
 * Detail + failure semantics = `scripts/heavy-io-freeze.ts` (state read error
 * = frozen, fail-safe, loud `freeze-state-error` line).
 *
 * Queue release additionally requires a green memory floor
 * (heavy-admit-floor-1124 · 口子②): a waiter polls `os.freemem()` against the
 * floor — 10% of physical total, the same line as the dispatch pre-read
 * (16108MB → 1611MB here; `DSH_HEAVY_IO_FLOOR_MB` overrides it in MB so
 * fixtures can pin red/green) — and while the floor is red it stays queued
 * (`floor-red` history lines, own 60s rate limit): 处置 A = 留队等待至绿, never a
 * mid-queue refusal, so a floor-red wait can never pollute a caller's failure
 * accounting. Cheap in-process read only — ⛔ never a spawned subprocess.
 * The check sits inside the queue path only: CI/off/held passthroughs (the
 * audited 抢修口, pagein-storm-rootcause-1124 ruling ④) and the full-cold
 * refusal order are untouched, and a live holder still keeps the queue waiting
 * exactly as before (地板红管「不起新活」，不管已在跑的).
 *
 * A job may declare an ordered stage list (heavy-io-stage-split-1129): the gate
 * then runs one stage — or one atomic group of stages — per lock hold and
 * re-queues between them, so other jobs interleave instead of starving behind
 * a whole-task hold. Declaration comes from the command-family sidecar table
 * (`scripts/heavy-io-stages.json`) or an explicit `--stage-plan <file>` — a
 * mechanical declaration, never a verbal promise. Waiters elect their turn
 * through a fair queue (`./heavy-io-queue.ts`: round-robin across task streams
 * + FIFO inside a stream), and a broad command that was never declared gets a
 * one-shot `nudge` on the holder's own stderr — advice only: never a refusal,
 * never a kill, never a bypass of the floor / full-cold / passthrough order.
 *
 * Every transition also appends one observation line to a history.log kept
 * outside the lock directory (acquire / waiting / floor-red / stale-break /
 * release / passthrough / refused / stage / nudge, each with ISO time, pid and
 * command). Pure observation:
 * no gate decision reads it and every write failure is swallowed, so a full disk
 * costs at most the log line, never the gate.
 *
 * Passthrough lines carry the full five-field audit row — `pid` / `reason` /
 * `holderCmd` / `cmd` / ISO time (passthrough-audit-1124): who jumped the
 * queue, which bypass path the gate let it through on, whose live lock it
 * jumped past, and what ran. The `holderCmd` read is observation only and never
 * feeds a release decision.
 */
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { freemem, homedir, totalmem, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { killAuditRef, memorySnapshot, recordDie } from './die-log.ts'
import type { LockReleaseReason } from './die-log.ts'
import { isBroadCommand, parseGateArgv, resolveStagePlan } from './heavy-io-stage-plan.ts'
import type { StagePlan, StageSpec } from './heavy-io-stage-plan.ts'
import { freezeExemption, freezeStatePath, readFreezeState } from './heavy-io-freeze.ts'
import {
  listQueueEntries,
  markServed,
  pickQueueHead,
  queueDirectory,
  readLastServed,
  registerQueueEntry,
  removeQueueEntry,
} from './heavy-io-queue.ts'

const DEFAULT_POLL_INTERVAL_MS = 2_000

/**
 * Advisory nudge line for an undeclared holder (heavy-io-stage-split-1129).
 * This is NOT a kill threshold and NOT a refusal — it is the single number at
 * which a waiter starts telling the holder to split. It references the
 * documented per-block bound (m-note heavy-io-jobs.md 单块上界 258s) as an
 * advice line only; `DSH_HEAVY_IO_NUDGE_MS` overrides it (>=0, fixtures pin 0).
 * The watchdog tier budgets (`_TIER_*`) are a separate account and untouched.
 */
const DEFAULT_NUDGE_HOLD_MS = 258_000
// 纯排队（2026-11-12 定稿）：waiters queue without a bound. The former 45 min
// wait bound + fail-open let a waiter race a live holder (observed 2026-11-12
// 09:57Z); memory headroom belongs to interactive sessions, never to a build
// that lost the queue. A dead owner still breaks immediately (crash recovery);
// a live owner is trusted indefinitely — the 45 min watchdog alarm, not the
// gate, decides when a wedged holder needs a human.

/**
 * Resolve the default lock directory.
 * It must be stable across shells and sessions — `os.tmpdir()` is not: sandboxed
 * shells (for example dsh-win-bash) point TEMP at a per-session directory, which
 * would silently degrade the gate to per-session exclusion.
 * @param env - Environment of this process.
 * @returns the user-level lock directory shared by every session on the machine.
 */
export function defaultLockDirectory(env: NodeJS.ProcessEnv): string {
  if (process.platform === 'win32') return join(env.LOCALAPPDATA ?? tmpdir(), 'dsh-heavy-io-gate.lock')
  return join(env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'dsh-heavy-io-gate.lock')
}

/**
 * Resolve the default observation history file.
 * It sits outside the lock directory on purpose: releasing the lock removes
 * that directory wholesale, so a log inside it would evaporate with every run.
 * @param env - Environment of this process.
 * @returns the user-level history.log path shared by every run on the machine.
 */
export function defaultHistoryFile(env: NodeJS.ProcessEnv): string {
  if (process.platform === 'win32') return join(env.LOCALAPPDATA ?? tmpdir(), 'dsh-heavy-io-gate', 'history.log')
  return join(env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'dsh-heavy-io-gate', 'history.log')
}

/** Observation history path; `DSH_HEAVY_IO_HISTORY` overrides it (spec isolation). */
function historyFile(env: NodeJS.ProcessEnv): string {
  return env.DSH_HEAVY_IO_HISTORY ?? defaultHistoryFile(env)
}

/** 档1 信号 file name (freeze-phase3-1202, C 案回执 `yellow-landing-4`) — shared spelling with the dsh-task-fsm watcher writer. */
export const TIER1_SIGNAL_NAME = 'tier1-hold'

/**
 * 档1 黄信号 path (freeze-phase3-1202 §6.6.6「<1600M 30s → 闸级段边界协作停」):
 * sits beside the history log — the watcher's default seat matches, so the
 * writer needs no path config either; `DSH_HEAVY_IO_TIER1` overrides it (spec
 * isolation). Existence = hold the next segment; the human escape hatch is
 * deleting the file (same 人工接口 posture as the heavy-freeze state file —
 * a stuck signal blocks gates until a human or the watcher clears it, which
 * is the design's 「人 = 永远留接口」 direction, never a silent bypass).
 * @param env - Environment of this process.
 * @returns the signal file path.
 */
function tier1SignalFile(env: NodeJS.ProcessEnv): string {
  const explicit = env.DSH_HEAVY_IO_TIER1
  if (explicit !== undefined && explicit !== '') return explicit
  return join(dirname(historyFile(env)), TIER1_SIGNAL_NAME)
}

/** Repeat `waiting` lines are rate-limited so a 2s poll cannot flood the log. */
const HISTORY_WAITING_INTERVAL_MS = 60_000

/**
 * Backoff for an ownerless lock directory. `mkdir` is the claim primitive but
 * the winner writes owner.json only afterwards, so between the two there is a
 * window where the directory exists with no (or a half-written) owner record.
 * A reader that treated "owner unreadable" as stale would break a live holder
 * mid-acquire (observed 2026-11-13 12:39:55Z: stale-break on a 2.5 s-old live
 * holder, three trees inside the gate concurrently). Re-reading across this
 * backoff lets the winner finish its write; only a directory still ownerless
 * after all retries is an orphan (winner crashed inside the window).
 */
const OWNERLESS_READ_RETRIES = 3
const OWNERLESS_READ_BACKOFF_MS = 100

/**
 * Append one observation line to the history log (fail-soft).
 * Format: `<ISO time> <event> pid=<n> [fields…] cmd=<command>`; `cmd` is always
 * the last field so it may contain spaces and quotes.
 * Every failure path (full disk, missing permission, bad override path) is
 * swallowed here: history is pure observation and must never affect the gate.
 * @param file - History file path.
 * @param event - Event name (acquire / waiting / floor-red / tier1-hold / stale-break / release / passthrough /
 *   refused / stage / nudge / freeze-hold / freeze-pass / freeze-thaw / freeze-timeout / freeze-state-error).
 * @param command - The gated command.
 * @param fields - Extra key=value fields, rendered before `cmd`.
 */
function recordHistory(
  file: string,
  event: string,
  command: string,
  fields: Record<string, string | number | boolean> = {},
): void {
  try {
    const clean = (value: string): string => value.replace(/[\r\n]+/g, ' ')
    const parts = [new Date().toISOString(), event, `pid=${process.pid}`]
    for (const [key, value] of Object.entries(fields)) parts.push(`${key}=${clean(String(value))}`)
    parts.push(`cmd=${clean(command)}`)
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${parts.join(' ')}\n`, 'utf8')
  } catch (error) {
    // Observation only: a history write failure must never fail the gate. It
    // must not be silent either — a lost audit line is the exact defect this
    // log exists to close (passthrough-audit-1124), so report it on stderr and
    // still never throw (fail-open: 抢修优先, the command keeps running).
    try {
      process.stderr.write(`heavy-io-gate: history write failed (${event}): ${(error as Error).message}\n`)
    } catch {
      // stderr itself unavailable: even that must not take the gate down.
    }
  }
}

/** Record written into the lock directory by the current owner. */
export interface HeavyIoLockOwner {
  readonly pid: number
  readonly startedAt: string
  readonly command: string
  /**
   * Observation only (session-row-redesign-1202 §七): the DSH session that
   * held the lock, copied from `DSH_SESSION_ID` at acquire time. Absent when
   * the variable is unset (empty counts as unset) — fail-soft, and ⛔ never
   * read by any gate decision: lock, stale-break, nudge and queue paths all
   * ignore it, so a missing field changes nothing.
   */
  readonly sessionId?: string
  /** True when a stage plan declared this job (staged or single-quantum). */
  readonly declared?: boolean
  /** True while the holder is executing a declared stage chain. */
  readonly staged?: boolean
}

/** Optional acquire fields for staged / family-stable holds (heavy-io-stage-split-1129). */
export interface HeavyIoAcquireOptions {
  /**
   * Command written into owner.json instead of the logged command. Stage
   * chains and sink yields keep the ORIGINAL aggregate command here so the
   * watchdog's family classification (`_tier_family` reads owner.json) never
   * drifts to a per-stage shape — a cold `tsc -b …` stage must not inherit
   * the typecheck family's tight tHard budget just because the job yielded.
   */
  readonly ownerCommand?: string
  /** Declared by a stage plan (suppresses the admission nudge). */
  readonly declared?: boolean
  /** Currently executing a stage chain (informational, mirrors declared). */
  readonly staged?: boolean
}

function isOwnerRecord(value: unknown): value is HeavyIoLockOwner {
  return typeof value === 'object'
    && value !== null
    && 'pid' in value
    && typeof value.pid === 'number'
    && 'startedAt' in value
    && typeof value.startedAt === 'string'
    && 'command' in value
    && typeof value.command === 'string'
}

/**
 * Try to take the lock directory; `mkdir` is atomic, so exactly one caller wins.
 * The owner record is written immediately after the claim to keep the ownerless
 * window between the two calls as small as possible (readers back off across
 * it, see OWNERLESS_READ_RETRIES). If even that write fails (the claim was
 * broken underneath us during a stall, or the disk refused it), the claim is
 * not usable: drop it and report contention so the caller requeues instead of
 * running without an owner record.
 * @param directory - Lock directory path.
 * @param command - The gated command, recorded for waiters to report.
 * @param options - Stage-declaration fields (ownerCommand / declared / staged).
 * @returns the owner record on success, or undefined when another job holds the lock.
 */
export async function acquireHeavyIoLock(
  directory: string,
  command: string,
  options: HeavyIoAcquireOptions = {},
): Promise<HeavyIoLockOwner | undefined> {
  // Pure observation (session-row-redesign-1202 §七): read DSH_SESSION_ID
  // straight from this process — missing/empty simply omits the field, and no
  // judgment, lock or wait path ever reads it back (只写不读).
  const observedSessionId = process.env.DSH_SESSION_ID
  const owner: HeavyIoLockOwner = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    command: options.ownerCommand ?? command,
    ...(observedSessionId !== undefined && observedSessionId !== '' ? { sessionId: observedSessionId } : {}),
    ...(options.declared === true ? { declared: true } : {}),
    ...(options.staged === true ? { staged: true } : {}),
  }
  try {
    await mkdir(directory)
  } catch {
    return undefined
  }
  try {
    await writeFile(join(directory, 'owner.json'), JSON.stringify(owner))
  } catch {
    return undefined
  }
  return owner
}

/**
 * Read the current lock owner.
 * @param directory - Lock directory path.
 * @returns the owner record, or undefined when the lock is absent or unreadable.
 */
export async function readHeavyIoLock(directory: string): Promise<HeavyIoLockOwner | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(directory, 'owner.json'), 'utf8'))
    return isOwnerRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Check whether a process id is alive.
 * @param pid - Process id to probe.
 * @returns true when the process exists; permission errors count as alive.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Remove the lock directory when its owner is dead, or when an ownerless
 * directory stays ownerless across the backoff (acquirer crashed inside the
 * mkdir → owner.json window). A live owner is never broken, no matter how long
 * it has held the lock — the queue waits (纯排队); the 45 min watchdog alarm
 * escalates a wedged holder to a human instead of racing it. A directory that
 * vanishes while we inspect it (a holder released, or a rival broke it) is not
 * ours to remove: report "nothing broken" and let the caller retry the acquire.
 * @param directory - Lock directory path.
 * @returns true when a stale lock was removed and the caller may retry the acquire.
 */
export async function breakStaleHeavyIoLock(directory: string): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const owner = await readHeavyIoLock(directory)
    if (owner !== undefined) {
      if (isProcessAlive(owner.pid)) return false
      await rm(directory, { recursive: true, force: true })
      return true
    }
    // Owner unreadable: either the directory is gone (nothing to break) or a
    // winner is still inside the mkdir → writeFile window (do not break it).
    if (!(await directoryExists(directory))) return false
    if (attempt >= OWNERLESS_READ_RETRIES) {
      await rm(directory, { recursive: true, force: true })
      return true
    }
    await new Promise(done => setTimeout(done, OWNERLESS_READ_BACKOFF_MS))
  }
}

/**
 * Check whether the lock directory currently exists.
 * @param directory - Lock directory path.
 * @returns true when the path exists as a directory-like entry.
 */
async function directoryExists(directory: string): Promise<boolean> {
  try {
    await stat(directory)
    return true
  } catch {
    return false
  }
}

/**
 * Release the lock directory. Only the holder may call this.
 * @param directory - Lock directory path.
 */
export async function releaseHeavyIoLock(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true })
}

function runCommand(
  command: string,
  env: NodeJS.ProcessEnv,
  onSpawn?: (child: ChildProcess) => void,
): Promise<number> {
  return new Promise((finish, fail) => {
    const child = spawn(command, { shell: true, stdio: 'inherit', env: { ...env, DSH_HEAVY_IO_HELD: '1' } })
    onSpawn?.(child)
    child.on('error', fail)
    child.on('close', (code) => {
      finish(code ?? 1)
    })
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise(done => setTimeout(done, ms))
}

/**
 * Kill a still-running gated command's process tree (best effort).
 * Windows: `taskkill /T` walks the attached descendants of the shell the gate
 * spawned. The pid must belong to a child this gate spawned and still be alive
 * (callers check first) — killing after `close` would risk a recycled pid.
 * Detached grandchildren that already reparented are unreachable here; the
 * machine watchdog owns those stragglers.
 * @param pid - Process id of the spawned shell root.
 */
function killChildTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {
      // Best effort: a vanished tree already satisfies the goal.
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Best effort: a vanished tree already satisfies the goal.
    }
  }
}

/** Which bypass path skips the gate; undefined means the command must queue. */
function passthroughReason(env: NodeJS.ProcessEnv): 'ci' | 'off' | 'held' | undefined {
  if (env.CI === 'true') return 'ci'
  if (env.DSH_HEAVY_IO === '0') return 'off'
  if (env.DSH_HEAVY_IO_HELD === '1') return 'held'
  return undefined
}

/**
 * Full-cold command patterns (三级准入 · fullcheck-token, 2026-11-14).
 * 全-冷 = full-repository check matrices that historically flooded the queue
 * (2026-11-13: 27 full-lint acquires ≈ 9 h of hold time in one day). The list
 * mirrors guard-core's `_FULL_COLD_KEYS` (m-note `scripts/guard/guard-core.py`);
 * the two implementations are deliberately independent across repos — the
 * semantic source is `content/tech/ai/dsh/fullcheck-token-1114.md` §二, and a
 * new full-cold entry must land on both sides in the same batch.
 * Patterns match the *gated command string* (inner command of package.json
 * wrappers, lefthook forms, and the run-oxlint sink's argv join), not script
 * keys, so inner keys like `npm run lint:contracts-ready` are covered together
 * with the outer `pnpm run lint` form. Targeted forms (staged lint with a
 * config + file list, `vitest run --config …`, `vitest run <path>`) intentionally
 * do NOT match — they stay hot-path queue citizens.
 */
const FULL_COLD_PATTERNS: readonly RegExp[] = [
  // pnpm|npm|yarn run lint[:…] / pnpm lint — the lint family (outer + inner keys)
  /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?lint(?::|[\s]|$)/i,
  // full-repository oxlint sink: `run-oxlint.ts .` (bare dot = repo root arg)
  /run-oxlint\.ts\s+\./,
  // pnpm run test:all key form; the wrapper's expanded inner form
  // (`… && vitest run`) is caught by the bare-vitest pattern below
  /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?test:all(?::|[\s]|$)/i,
  // bare full suite: `… && vitest run` / `vitest run --coverage` — a following
  // --config flag or path argument means targeted (hot), so the lookahead
  // only accepts end-of-command or a trailing `&&` chain
  /vitest\s+run(?:\s+--coverage)?(?=\s*(?:&&|$))/,
  // check:all key form / run-gates.ts check-all (local full matrix)
  /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?check:all(?::|[\s]|$)/i,
  /run-gates\.ts\s+check-all\b/,
]

/**
 * Classify a gated command as full-cold (requires the fullcheck token).
 * @param command - The command string the gate is about to queue.
 * @returns true when the command belongs to the cold full-repo check tier.
 */
export function isFullColdCommand(command: string): boolean {
  return FULL_COLD_PATTERNS.some(pattern => pattern.test(command))
}

/**
 * Resolve the fullcheck ticket file path.
 * `DSH_FULLCHECK_TICKET` overrides the location (fixture/isolation seam, the
 * same convention as `DSH_HEAVY_IO_HISTORY`).
 * @param env - Environment of this process.
 * @returns the ticket file path to read.
 */
export function fullcheckTicketPath(env: NodeJS.ProcessEnv): string {
  return env.DSH_FULLCHECK_TICKET ?? join(homedir(), '.dsh', 'fullcheck-ticket.json')
}

/** The five required ticket fields (fullcheck-token-short-1127 · design §7.1). */
const FULLCHECK_TICKET_FIELDS = ['issuedAt', 'ttlSec', 'reason', 'actor', 'scope'] as const

/**
 * Short-lived fullcheck ticket verdict (fullcheck-token-short-1127 · design
 * m-note content/tech/ai/dsh/fullcheck-token-1114.md §7): the command is
 * authorized only while the ticket exists with all five fields and
 * `0 <= now - issuedAt <= ttlSec` (the lower bound is the fail-closed guard
 * against a future-dated ticket that would never expire; recorded §7.5).
 *
 * Every failure degrades to `{ ok: false, detail }` — this runs on the
 * default-deny path, so an error must read as "no ticket", never as an
 * exception that could be mistaken for a pass. Checked once at admission,
 * never revoked mid-flight.
 * @param env - Environment supplying the ticket path override.
 * @param nowSec - Epoch seconds to judge the window against (fixture seam).
 * @returns whether the ticket authorizes full-cold, plus the human detail.
 */
export async function fullcheckTicketStatus(
  env: NodeJS.ProcessEnv,
  nowSec: number = Date.now() / 1000,
): Promise<{ ok: boolean; detail: string }> {
  let raw: string
  try {
    raw = await readFile(fullcheckTicketPath(env), 'utf8')
  } catch {
    return { ok: false, detail: 'missing (never issued)' }
  }
  let ticket: unknown
  try {
    ticket = JSON.parse(raw)
  } catch {
    return { ok: false, detail: 'unreadable or not JSON' }
  }
  if (typeof ticket !== 'object' || ticket === null || Array.isArray(ticket)) {
    return { ok: false, detail: 'malformed (not an object)' }
  }
  const record = ticket as Record<string, unknown>
  for (const field of FULLCHECK_TICKET_FIELDS) {
    if (!(field in record)) return { ok: false, detail: `incomplete (missing ${field})` }
  }
  const issuedAt = Number(record.issuedAt)
  const ttlSec = Number(record.ttlSec)
  if (!Number.isFinite(issuedAt) || !Number.isFinite(ttlSec)) {
    return { ok: false, detail: 'invalid field type' }
  }
  if (ttlSec <= 0) return { ok: false, detail: 'invalid (ttlSec <= 0)' }
  const age = nowSec - issuedAt
  if (age < 0) return { ok: false, detail: `not yet valid (issuedAt ${Math.round(-age)}s in future)` }
  if (age > ttlSec) return { ok: false, detail: `expired ${Math.round(age - ttlSec)}s ago` }
  return { ok: true, detail: `valid (${Math.round(ttlSec - age)}s left)` }
}

/** Memory floor as a share of physical total — the dispatch pre-read line (FreeMB ≥10%). */
const DEFAULT_FLOOR_RATIO = 0.10

/**
 * Memory floor state at the moment a queued waiter would be released
 * (heavy-admit-floor-1124 · 口子② 放行前内存复核).
 * Floor = 10% of `os.totalmem()` (16108MB → 1611MB on this machine, matching
 * the board reading), overridable in MB via `DSH_HEAVY_IO_FLOOR_MB` so red/green
 * fixtures pin deterministically (huge value = always red, `0` = always green).
 * Cheap in-process reads only (`os.freemem()` / `os.totalmem()`) — ⛔ never a
 * spawned subprocess (spawn-to-read-memory is the availability-gate anti-pattern).
 * @param env - Environment supplying the floor override.
 * @returns whether the floor is green plus the readings behind the verdict.
 */
export function memoryFloorState(env: NodeJS.ProcessEnv): { green: boolean; freeMb: number; floorMb: number } {
  const totalMb = Math.round(totalmem() / (1024 * 1024))
  // Empty string must NOT read as 0 (Number('') === 0 would silently pin green).
  const raw = env.DSH_HEAVY_IO_FLOOR_MB
  const override = raw !== undefined && raw.trim() !== '' ? Number(raw) : Number.NaN
  const floorMb = Number.isFinite(override) && override >= 0
    ? Math.round(override)
    : Math.round(totalMb * DEFAULT_FLOOR_RATIO)
  const freeMb = Math.round(freemem() / (1024 * 1024))
  return { green: freeMb >= floorMb, freeMb, floorMb }
}

/**
 * Observation-only snapshot of the lock holder a passthrough jumps past.
 * This is a logging input, not a gate decision: it never influences whether the
 * command is released, and every failure degrades to `none` instead of throwing
 * (a passthrough must stay fail-open — 抢修优先).
 * @param env - Environment supplying the lock directory override.
 * @returns the live holder's command, or `none` when no owner record is readable.
 */
async function holderCommandForAudit(env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const directory = env.DSH_HEAVY_IO_LOCK_DIR ?? defaultLockDirectory(env)
    return (await readHeavyIoLock(directory))?.command ?? 'none'
  } catch {
    return 'none'
  }
}

/** What admission does with one command, judged without side effects. */
type AdmissionVerdict =
  | { readonly kind: 'ci' }
  | { readonly kind: 'off' }
  | { readonly kind: 'held' }
  | { readonly kind: 'refused'; readonly detail: string }
  | { readonly kind: 'queue' }

/**
 * Judge admission for one command — the single source used both by
 * `enterHeavyIoGate` and by main's staged-chain decision, so the order
 * (CI → full-cold ticket → off/held passthrough) exists exactly once.
 * The freeze layer (`freezeAwareAdmission`) wraps this function and holds
 * non-exempt commands first — this order itself stays frozen (heavy-freeze-1130).
 * No history writes and no throws: callers render the verdict.
 * @param command - The command string to judge.
 * @param env - Environment supplying CI / ticket / passthrough settings.
 * @returns the verdict with the ticket detail when refused.
 */
async function admissionVerdict(command: string, env: NodeJS.ProcessEnv): Promise<AdmissionVerdict> {
  // CI = 授权环境：全量检查是 CI 本职，一律透传（token 不适用）。
  if (env.CI === 'true') return { kind: 'ci' }
  // 三级准入（fullcheck-token 2026-11-14 → 短效硬切 2026-11-27
  // fullcheck-token-short-1127）：全-冷命令 default-deny——排队前拒绝（不是
  // 排队），history 留 refused 行供审计。授权载体 = 短效 ticket 文件
  //（五字段 + TTL 300s，准入时读一次）；旧静态 env DSH_FULLCHECK_OK=1 已退役
  // （leaked held-env ≠ 永久授权）。**置于 off/held 透传之前**：2026-11-14
  // 17:12/17:18 实证，持久壳 DSH_HEAVY_IO_HELD 泄漏曾让两棵全量 lint 以
  // reason=held 绕闸并发跑 2 小时（free 0.2G 打穿）——HELD/OFF 不得绕证；
  // 合法嵌套不受影响（ticket 文件全机同落点，子树各查各的仍同证）。
  if (isFullColdCommand(command)) {
    const ticket = await fullcheckTicketStatus(env)
    if (!ticket.ok) return { kind: 'refused', detail: ticket.detail }
  }
  const reason = passthroughReason(env)
  if (reason !== undefined) return { kind: reason }
  return { kind: 'queue' }
}

/**
 * Dedupe keys for freeze observations (process-scoped): one `freeze-pass`
 * line per exempt command, one `freeze-state-error` alarm per state file —
 * a hold loop polls every ~2s and must not flood the history log.
 */
const freezePassLogged = new Set<string>()
const freezeStateErrorLogged = new Set<string>()

/**
 * Freeze-aware admission (heavy-freeze-1130): the freeze layer runs BEFORE
 * `admissionVerdict`, so CI / off / held passthroughs cannot open the machine
 * while the state file exists. Non-exempt commands HOLD here — honest waiting
 * with rate-limited `freeze-hold` history + stderr lines, no lock taken, no
 * success returned; `DSH_HEAVY_IO_FREEZE_TIMEOUT_MS` (0 = forever) turns the
 * wait into a non-zero `freeze-timeout` exit instead of a green skip. The loop
 * re-reads the state every poll, so a manual thaw (file deleted) releases the
 * waiters in queue order via a `freeze-thaw` line; an exemption (build /
 * allow token / thaw password) passes through to the unchanged admission
 * order and is recorded once as `freeze-pass`.
 * @param command - The command string about to be admitted.
 * @param env - Environment supplying state / token / history / poll settings.
 * @returns the ordinary admission verdict once frozen state no longer applies.
 * @throws On hold timeout: `heavy-io-gate:`-prefixed message (exit 2 on the
 *   CLI paths, propagates non-zero in-process) — never a silent success.
 */
async function freezeAwareAdmission(command: string, env: NodeJS.ProcessEnv): Promise<AdmissionVerdict> {
  const history = historyFile(env)
  const stateFile = freezeStatePath(env)
  const startedAt = Date.now()
  let holdLoggedAt = 0
  let stderrLoggedAt = 0
  for (;;) {
    const freeze = await freezeExemption(command, env)
    if (!freeze.state.frozen) return admissionVerdict(command, env)
    if (freeze.state.stateError && !freezeStateErrorLogged.has(stateFile)) {
      freezeStateErrorLogged.add(stateFile)
      recordHistory(history, 'freeze-state-error', command, { detail: freeze.state.detail, stateFile })
      try {
        process.stderr.write(
          `heavy-io-gate: FREEZE STATE UNREADABLE (${freeze.state.detail}) — fail-safe: holding non-build commands (${stateFile})\n`,
        )
      } catch {
        // stderr unavailable: the audit line already carries the alarm.
      }
    }
    if (freeze.exempt !== null) {
      const key = `${freeze.exempt}:${command}`
      if (!freezePassLogged.has(key)) {
        freezePassLogged.add(key)
        recordHistory(history, 'freeze-pass', command, { reason: freeze.exempt, detail: freeze.detail })
      }
      return admissionVerdict(command, env)
    }
    const heldMs = Date.now() - startedAt
    const timeoutRaw = Number(env.DSH_HEAVY_IO_FREEZE_TIMEOUT_MS ?? 0)
    const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 0
    if (timeoutMs > 0 && heldMs >= timeoutMs) {
      recordHistory(history, 'freeze-timeout', command, { heldMs, stateFile, detail: freeze.state.detail })
      throw new Error(
        `heavy-io-gate: frozen — hold timeout after ${String(Math.round(heldMs))}ms, exit is non-zero by design (never a green skip): ${command}\n`
        + `  thaw = delete ${stateFile} · one-shot pass = DSH_HEAVY_IO_THAW=<thawPassword from that file> · `
        + 'exempt = build family or DSH_HEAVY_IO_ALLOW=<token> (~/.dsh/heavy-io-allow/<token>).\n',
      )
    }
    if (Date.now() - holdLoggedAt >= HISTORY_WAITING_INTERVAL_MS) {
      holdLoggedAt = Date.now()
      recordHistory(history, 'freeze-hold', command, { waitedMs: heldMs, detail: freeze.state.detail })
    }
    if (Date.now() - stderrLoggedAt >= HISTORY_WAITING_INTERVAL_MS) {
      stderrLoggedAt = Date.now()
      try {
        process.stderr.write(
          `heavy-io-gate: FROZEN — holding non-build command (waited ${String(Math.round(heldMs / 1000))}s): ${command}\n`
          + `  thaw = delete ${stateFile} · password = DSH_HEAVY_IO_THAW=<thawPassword> · `
          + 'build family + DSH_HEAVY_IO_ALLOW=<token> pass.\n',
        )
      } catch {
        // stderr unavailable: the history line already carries the hold.
      }
    }
    const pollRaw = Number(env.DSH_HEAVY_IO_POLL_MS ?? DEFAULT_POLL_INTERVAL_MS)
    const pollMs = Number.isFinite(pollRaw) && pollRaw >= 0 ? pollRaw : DEFAULT_POLL_INTERVAL_MS
    await sleep(pollMs + Math.floor(Math.random() * 500))
    if (!(await readFreezeState(env)).frozen) {
      recordHistory(history, 'freeze-thaw', command, { heldMs: Date.now() - startedAt })
      return admissionVerdict(command, env)
    }
  }
}

/** Lease handed out by `enterHeavyIoGate` (heavy-io-stage-split-1129). */
export interface HeavyIoLease {
  /**
   * Idempotent final release (every call also appends a die-log `release`
   * line carrying a non-empty `reason=正常收口|被杀|超时|stale-break`,
   * heavyio-silentdeath-1128 凡死必有死因留痕).
   */
  release: (reason?: LockReleaseReason) => Promise<void>
  /**
   * Stage boundary for in-process sinks: release this quantum, re-enter the
   * fair queue, and re-acquire under `nextCommand` (its acquire/release lines
   * then carry the stage's own command while owner.json keeps the original
   * aggregate command for family classification). Throws after `release` — a
   * finished lease never silently re-enters the gate.
   */
  yieldStage: (nextCommand: string) => Promise<void>
}

/** Stage-declaration options accepted by `enterHeavyIoGate`. */
export interface HeavyIoGateOptions extends HeavyIoAcquireOptions {
  /** Stream id for fair-queue rotation (default: this process). */
  readonly streamId?: string
}

/**
 * Queue for the machine-wide heavy lock and hold it until the lease is released.
 * Pure queue (2026-11-12 定稿): no wait bound, no fail-open — a waiter polls
 * until every live holder has released *and* the memory floor reads green
 * (heavy-admit-floor-1124 · 口子②, 处置 A 留队至绿); only a dead owner breaks early.
 * Between the two, the fair queue (`heavy-io-queue.ts`) elects who may try the
 * lock: round-robin across task streams, FIFO inside one.
 * When the lease is taken on `process.env` (the in-process sink default), the
 * holder marks `DSH_HEAVY_IO_HELD=1` so nested gate wrappers pass through;
 * every release restores the previous value so a stage chain's next group
 * queues instead of self-passthrough-ing.
 * @param command - Description recorded in history.log (and owner.json unless overridden).
 * @param env - Environment to read gate settings from; defaults to this process.
 * @param options - Stage-declaration fields (declared / staged / ownerCommand / streamId).
 * @returns an idempotent release handle with `yieldStage`, or undefined when the call passes through.
 */
export async function enterHeavyIoGate(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  options: HeavyIoGateOptions = {},
): Promise<HeavyIoLease | undefined> {
  const verdict = await freezeAwareAdmission(command, env)
  if (verdict.kind === 'ci') {
    recordHistory(historyFile(env), 'passthrough', command, {
      reason: 'ci',
      holderCmd: await holderCommandForAudit(env),
    })
    return undefined
  }
  if (verdict.kind === 'refused') {
    recordHistory(historyFile(env), 'refused', command, { reason: 'fullcheck-token' })
    throw new Error(
      `heavy-io-gate: full-cold command refused (fullcheck ticket ${verdict.detail}): ${command}\n`
      + 'Full-repo checks are cold-path only (design: m-note content/tech/ai/dsh/fullcheck-token-1114.md §七). '
      + 'Issue a short-lived ticket: python scripts/dsh/fullcheck-ticket-issue.py --reason "…" (TTL 300s, expired → re-issue). '
      + 'Legacy DSH_FULLCHECK_OK=1 env prefix is retired and no longer authorizes; '
      + 'iterate with staged lint / targeted tests instead.',
    )
  }
  if (verdict.kind === 'off' || verdict.kind === 'held') {
    recordHistory(historyFile(env), 'passthrough', command, {
      reason: verdict.kind,
      holderCmd: await holderCommandForAudit(env),
    })
    return undefined
  }
  const directory = env.DSH_HEAVY_IO_LOCK_DIR ?? defaultLockDirectory(env)
  const history = historyFile(env)
  const previousHeld = env === process.env ? process.env.DSH_HEAVY_IO_HELD : undefined
  await waitForHeavyIoLock(directory, command, env, options)
  if (env === process.env) process.env.DSH_HEAVY_IO_HELD = '1'
  // Admission nudge (heavy-io-stage-split-1129 · one-shot, zero timers): a
  // broad command that no channel declared. Advice only — the job has already
  // been admitted and runs to completion; nothing here refuses, kills, or
  // opens a bypass.
  if (options.declared !== true && isBroadCommand(options.ownerCommand ?? command)) {
    recordHistory(history, 'nudge', command, { reason: 'broad-undeclared' })
    try {
      process.stderr.write(
        `heavy-io-gate: nudge — broad command with no stage declaration: ${command}\n`
        + '  advice only: not refused, not killed, no bypass. Split it per command family '
        + '(scripts/heavy-io-stages.json) or pass --stage-plan <file>; an empty stages list '
        + 'declares a single-quantum unbreakable job.\n',
      )
    } catch {
      // stderr unavailable: the audit line already carries the nudge.
    }
  }
  let acquiredAt = Date.now()
  let currentCommand = command
  let held = true
  let finished = false
  const relinquish = async (reason: LockReleaseReason): Promise<void> => {
    if (!held) return
    held = false
    if (env === process.env) {
      if (previousHeld === undefined) delete process.env.DSH_HEAVY_IO_HELD
      else process.env.DSH_HEAVY_IO_HELD = previousHeld
    }
    await releaseHeavyIoLock(directory)
    const heldMs = Date.now() - acquiredAt
    recordHistory(history, 'release', currentCommand, { heldMs })
    // Die-log release line: history.log's release format is pinned by three
    // consumers (harness spec regexes / m-note build-watchdog / gate-run-probe),
    // so the release *reason* lives here instead — every lock removal stays
    // answerable without touching the frozen history grammar.
    const { freeMb, floorMb } = memorySnapshot(env)
    recordDie(env, 'release', currentCommand, { heldMs, reason, freeMb, floorMb })
  }
  return {
    release: async (reason: LockReleaseReason = '正常收口'): Promise<void> => {
      if (finished) return
      finished = true
      await relinquish(reason)
    },
    yieldStage: async (nextCommand: string): Promise<void> => {
      if (finished) throw new Error('heavy-io-gate: yieldStage after release — the lease is finished')
      if (!held) throw new Error('heavy-io-gate: yieldStage without a hold')
      await relinquish('正常收口')
      currentCommand = nextCommand
      await waitForHeavyIoLock(directory, nextCommand, env, options)
      if (env === process.env) process.env.DSH_HEAVY_IO_HELD = '1'
      acquiredAt = Date.now()
      held = true
    },
  }
}

/**
 * Wait until the lock directory is free (or its owner is dead), the memory
 * floor is green, then take it — via the fair queue: register one entry, and
 * only when elected head attempt the `mkdir` (heavy-io-stage-split-1129).
 * A queue we cannot write or read degrades to the plain arrival race (the
 * pre-queue semantics), never to a blocked gate.
 * Records acquire / waiting / floor-red / stale-break / nudge transitions to the history log.
 * @param directory - Lock directory path.
 * @param command - The gated command, reported to waiters and the log.
 * @param env - Environment supplying poll interval, floor, nudge and history overrides.
 * @param options - Stage-declaration fields forwarded to the owner record.
 * @returns the acquire timestamp (ms).
 */
async function waitForHeavyIoLock(
  directory: string,
  command: string,
  env: NodeJS.ProcessEnv,
  options: HeavyIoGateOptions = {},
): Promise<number> {
  const history = historyFile(env)
  const pollMs = Number(env.DSH_HEAVY_IO_POLL_MS ?? DEFAULT_POLL_INTERVAL_MS)
  const nudgeRaw = Number(env.DSH_HEAVY_IO_NUDGE_MS ?? DEFAULT_NUDGE_HOLD_MS)
  const nudgeMs = Number.isFinite(nudgeRaw) && nudgeRaw >= 0 ? nudgeRaw : DEFAULT_NUDGE_HOLD_MS
  const streamId = options.streamId ?? env.DSH_HEAVY_IO_STREAM ?? `pid-${String(process.pid)}`
  const queueDir = queueDirectory(env, directory)
  const entryId = await registerQueueEntry(queueDir, { streamId, command })
  const nudgedHolders = new Set<number>()
  const startedAt = Date.now()
  let waitingLoggedAt = 0
  let floorLoggedAt = 0
  let tier1LoggedAt = 0
  for (;;) {
    // 地板红 → 不放行（处置 A 留队至绿，heavy-admit-floor-1124 ②）：复核放在
    // acquire（放行点）之前，红窗内连无争用的首取也拦。独立事件名 + 独立 60s
    // 限流，不与 waiting 行字段序耦合（既有 spec 正则零回归）。读 = os.freemem()
    // 廉价读、零 spawn；读失败（抛不出的系统调用）不进此分支 = 天然 fail-open。
    const floor = memoryFloorState(env)
    if (!floor.green) {
      process.stderr.write(
        `heavy-io-gate: floor red (free ${floor.freeMb}MB < floor ${floor.floorMb}MB) — holding the queue\n`,
      )
      if (Date.now() - floorLoggedAt >= HISTORY_WAITING_INTERVAL_MS) {
        floorLoggedAt = Date.now()
        recordHistory(history, 'floor-red', command, {
          waitedMs: Date.now() - startedAt,
          freeMb: floor.freeMb,
          floorMb: floor.floorMb,
        })
      }
      await sleep(pollMs + Math.floor(Math.random() * 500))
      continue
    }
    // 档1 黄（freeze-phase3-1202, §6.6.6 C 案回执 `yellow-landing-4`）：信号在场 =
    // 下一段不放行（闸级段边界协作停——本函数是 admission 与 staged 每组重入的
    // 唯一共同缝，一处挂点全覆盖）。信号 = watcher 的持续判据（<1600M 满 30s 写 /
    // ≥1600M 满 30s 删），与地板红的瞬时读数互补：水位回抬但未持续时信号仍在 →
    // 继续 hold。放在地板检之后 = 重叠窗内 floor-red 遥测原样（纯增量行为）。
    // 读 = existsSync 廉价、零 spawn；无信号 = 常态直通（既有 spec 零回归）。
    if (existsSync(tier1SignalFile(env))) {
      process.stderr.write('heavy-io-gate: tier1-hold (soft-floor signal on) — holding the queue\n')
      if (Date.now() - tier1LoggedAt >= HISTORY_WAITING_INTERVAL_MS) {
        tier1LoggedAt = Date.now()
        recordHistory(history, 'tier1-hold', command, { waitedMs: Date.now() - startedAt })
      }
      await sleep(pollMs + Math.floor(Math.random() * 500))
      continue
    }
    // Fair-queue head election: only the elected head tries the lock (段内
    // 不重入 — a holder removed its entry at acquire, so it can never be its
    // own re-entrant head; a chain re-registers after each release). Fail-open:
    // no entryId / unreadable queue = "always head" = the arrival race.
    let isHead = true
    if (entryId !== undefined) {
      const head = pickQueueHead(await listQueueEntries(queueDir), await readLastServed(queueDir))
      isHead = head === undefined || head.entryId === entryId
    }
    if (isHead && await acquireHeavyIoLock(directory, command, options) !== undefined) {
      if (entryId !== undefined) {
        await markServed(queueDir, streamId)
        await removeQueueEntry(queueDir, entryId)
      }
      recordHistory(history, 'acquire', command)
      return startedAt
    }
    // Observation pre-read: breakStaleHeavyIoLock answers only yes/no (its
    // internal reads may already be past this point), so the owner record about
    // to be judged is captured here for the log. Non-heads never break: the
    // head (or the next listing, once a dead head is pruned) owns that turn.
    const heldForLog = await readHeavyIoLock(directory)
    if (isHead && await breakStaleHeavyIoLock(directory)) {
      if (heldForLog !== undefined) {
        const holderAgeMs = Date.now() - Date.parse(heldForLog.startedAt)
        const holderAlive = isProcessAlive(heldForLog.pid)
        recordHistory(history, 'stale-break', command, {
          holderPid: heldForLog.pid,
          holderAgeMs,
          holderAlive,
        })
        // Dual-insurance writeback (heavyio-silentdeath-1128): a watchdog/OOM
        // kill takes the holder's whole tree down via TerminateProcess — no
        // in-process hook ever runs, so the dead holder wrote no exit/release
        // line of its own. The next acquirer that breaks the stale lock answers
        // for it here: a `die` line (path=killed + holder pid/age + memory
        // snapshot at discovery + kill-audit cross-reference naming the killer
        // and its tier — fact correction 2026-11-28: the dominant killer is the
        // build-watchdog tiered reaper, not plain OOM) and the lock's `release`
        // line with reason=stale-break, so every removal of the lock carries a
        // non-empty reason on every path.
        const { freeMb, floorMb } = memorySnapshot(env)
        const holderStartMs = Date.parse(heldForLog.startedAt)
        const discoveredAtMs = Date.now()
        const crossRef = killAuditRef(env, holderStartMs, discoveredAtMs, [heldForLog.pid])
        recordDie(env, 'die', heldForLog.command, {
          path: 'killed',
          reason: 'stale-break',
          holderPid: heldForLog.pid,
          holderAgeMs,
          writerPid: process.pid,
          snapshotAt: 'discovery',
          freeMb,
          floorMb,
          ...crossRef,
        })
        recordDie(env, 'release', heldForLog.command, {
          heldMs: holderAgeMs,
          reason: 'stale-break',
          holderPid: heldForLog.pid,
          writerPid: process.pid,
          freeMb,
          floorMb,
        })
      } else {
        // An ownerless orphan directory was broken (crash inside the
        // mkdir → owner.json window): record the break anyway, so history can
        // answer for every removal of the lock directory.
        recordHistory(history, 'stale-break', command, {
          holderPid: 'none',
          holderAgeMs: 0,
          holderAlive: 'unknown',
        })
      }
      continue
    }
    const holder = await readHeavyIoLock(directory)
    // Waiter-side nudge (heavy-io-stage-split-1129 · one-shot per holder,
    // reuses this poll loop — zero new timers): an undeclared holder past the
    // advisory hold line gets told to split. Advice only — no refusal, no
    // kill, no bypass; the holder and this waiter both keep queueing exactly
    // as before. Declared holders (owner.declared=true, staged chains and
    // single-quantum declarations) are silent by construction.
    if (
      holder !== undefined
      && holder.declared !== true
      && !nudgedHolders.has(holder.pid)
      && Date.now() - Date.parse(holder.startedAt) > nudgeMs
    ) {
      nudgedHolders.add(holder.pid)
      const heldMs = Date.now() - Date.parse(holder.startedAt)
      recordHistory(history, 'nudge', holder.command, {
        reason: 'hold-timeout',
        holderPid: holder.pid,
        heldMs,
      })
      try {
        process.stderr.write(
          `heavy-io-gate: nudge — holder pid ${String(holder.pid)} held the gate ${String(Math.round(heldMs / 1000))}s with no stage declaration: ${holder.command}\n`
          + '  advice only: not refused, not killed, no bypass. Split it per command family '
          + '(scripts/heavy-io-stages.json) or pass --stage-plan <file>; an empty stages list '
          + 'declares a single-quantum unbreakable job.\n',
        )
      } catch {
        // stderr unavailable: the audit line already carries the nudge.
      }
    }
    process.stderr.write(
      `heavy-io-gate: waiting for ${holder?.command ?? 'another heavy job'} (pid ${holder?.pid ?? 'unknown'})\n`,
    )
    if (Date.now() - waitingLoggedAt >= HISTORY_WAITING_INTERVAL_MS) {
      waitingLoggedAt = Date.now()
      recordHistory(history, 'waiting', command, {
        waitedMs: Date.now() - startedAt,
        holderPid: holder?.pid ?? 'none',
        ...(holder !== undefined ? { holderCmd: holder.command } : {}),
      })
    }
    await sleep(pollMs + Math.floor(Math.random() * 500))
  }
}

/** Group consecutive stages that share an atomic-group id; ungrouped stages stand alone. */
function groupStages(stages: readonly StageSpec[]): StageSpec[][] {
  const groups: StageSpec[][] = []
  for (const stage of stages) {
    const last = groups[groups.length - 1]
    const leader = last?.[0]
    if (last !== undefined && leader !== undefined && stage.group !== undefined && leader.group === stage.group) {
      last.push(stage)
    } else {
      groups.push([stage])
    }
  }
  return groups
}

/** State shared between a staged chain and its signal handler. */
interface StagedRunState {
  lease: HeavyIoLease | undefined
  child: ChildProcess | undefined
  signalled: boolean
}

/**
 * Execute a declared stage chain (heavy-io-stage-split-1129): one lock hold per
 * atomic group, release + re-queue between groups, so other jobs insert at the
 * boundaries. Every stage appends a `stage` observation line (name / global idx
 * / group); a non-zero stage stops the chain with its own exit code because
 * stage order carries dependencies. The owner record keeps the ORIGINAL
 * aggregate command (family stability for the watchdog) while acquire/release
 * history lines carry each stage's command.
 * @param plan - The resolved declaration (≥1 stage).
 * @param originalCommand - The pre-expansion command recorded in owner.json.
 * @param env - Gate environment (lock / history / queue / floor settings).
 * @param state - Shared lease/child/signal state for the handler in `runStagedMain`.
 * @returns the exit code of the first failing stage, or 0.
 */
async function runStageChain(
  plan: StagePlan,
  originalCommand: string,
  env: NodeJS.ProcessEnv,
  state: StagedRunState,
): Promise<number> {
  const groups = groupStages(plan.stages)
  const total = plan.stages.length
  let position = 0
  for (const group of groups) {
    const leader = group[0]
    if (leader === undefined) continue
    const lease = await enterHeavyIoGate(leader.cmd, env, {
      declared: true,
      staged: true,
      ownerCommand: originalCommand,
    })
    state.lease = lease
    try {
      for (const stage of group) {
        position += 1
        recordHistory(historyFile(env), 'stage', stage.cmd, {
          name: stage.name,
          idx: `${String(position)}/${String(total)}`,
          group: stage.group ?? 'single',
        })
        const code = await runCommand(stage.cmd, env, (spawned) => { state.child = spawned })
        if (code !== 0) return code
      }
    } finally {
      state.lease = undefined
      await lease?.release()
    }
  }
  return 0
}

/**
 * Run a staged chain as the CLI main path: signal handling, death records and
 * the admission-refusal exit parity of the single-shot path (message without a
 * stack, exit 2 — the queue for that group was never entered).
 * @param plan - The resolved declaration (≥1 stage).
 * @param originalCommand - The pre-expansion command (audit + nudge wording).
 */
async function runStagedMain(plan: StagePlan, originalCommand: string): Promise<void> {
  const state: StagedRunState = { lease: undefined, child: undefined, signalled: false }
  const onSignal = (signal: NodeJS.Signals): void => {
    state.signalled = true
    if (state.child?.pid !== undefined && state.child.exitCode === null && state.child.signalCode === null) {
      killChildTree(state.child.pid)
    }
    const { freeMb, floorMb } = memorySnapshot(process.env)
    recordDie(process.env, 'exit', originalCommand, { path: 'killed', signal, freeMb, floorMb })
    void (state.lease?.release('被杀') ?? Promise.resolve()).finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : 143)
    })
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    const code = await runStageChain(plan, originalCommand, process.env, state)
    process.exitCode = code
    if (!state.signalled) {
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', originalCommand, { path: 'normal', exitCode: code, freeMb, floorMb })
    }
  } catch (error) {
    const message = (error as Error).message
    if (message.startsWith('heavy-io-gate:')) {
      process.stderr.write(`${message}\n`)
      process.exit(2)
    }
    if (!state.signalled) {
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', originalCommand, { path: 'spawn-error', error: message, freeMb, floorMb })
    }
    throw error
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await state.lease?.release()
  }
}

async function main(): Promise<void> {
  const { command, stagePlanFile } = parseGateArgv(process.argv.slice(2))
  if (command === '') throw new Error('heavy-io-gate: expected a shell command argument after --.')
  let plan: StagePlan
  try {
    plan = await resolveStagePlan(command, process.env, stagePlanFile)
  } catch (error) {
    // An explicit --stage-plan that cannot be read must not silently run
    // unstaged: print the message without a stack and exit 2.
    process.stderr.write(`${(error as Error).message}\n`)
    process.exit(2)
  }
  // Stage chain only on the queueing path: CI / off / held keep the historical
  // single-command passthrough, and the ORIGINAL command keeps its pre-queue
  // full-cold refusal (judged here, before any expansion — expansion can never
  // weaken admission: no escape hatch). The freeze layer wraps this judgment:
  // a hold timeout surfaces here as the same stackless exit 2 the refusal uses.
  let verdict: AdmissionVerdict
  try {
    verdict = await freezeAwareAdmission(command, process.env)
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    process.exit(2)
  }
  if (plan.stages.length > 0 && verdict.kind === 'queue') {
    await runStagedMain(plan, command)
    return
  }
  let lease: HeavyIoLease | undefined
  try {
    lease = await enterHeavyIoGate(command, process.env, { declared: plan.declared })
  } catch (error) {
    // Full-cold refusal (and any enter failure): print the message without a
    // stack dump and exit 2 — the queue was never entered.
    process.stderr.write(`${(error as Error).message}\n`)
    process.exit(2)
  }
  if (lease === undefined) {
    // Passthrough was recorded by enterHeavyIoGate — the "was this gated?"
    // question the history exists to answer. The exit line still applies:
    // 一切活儿都杜绝静默死 (heavyio-silentdeath-1128) — a passthrough run dies
    // just as silently, and its exit path + memory snapshot belong on record.
    try {
      const code = await runCommand(command, process.env)
      process.exitCode = code
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', command, { path: 'normal', exitCode: code, freeMb, floorMb })
    } catch (error) {
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', command, { path: 'spawn-error', error: (error as Error).message, freeMb, floorMb })
      throw error
    }
    return
  }
  let child: ChildProcess | undefined
  // Set once a signal has taken over the exit path: the post-await normal
  // exit line must not double-report a run the signal handler already
  // recorded as killed (the handler's line is the authoritative one).
  // Held as an object property, not a bare `let`: the handler mutates it from
  // a closure, so a plain flag stays narrowed to its initializer in this flow
  // and `if (!signalled)` trips oxlint no-unnecessary-condition (probe A).
  const signalState = { signalled: false }
  // Abnormal exit only: a signal means the gate is going down while the
  // command may still be attached — kill the tree before releasing so the
  // next queued job never overlaps surviving descendants (tsgolint respawn).
  // On normal `close` the tree is done; killing then would risk a recycled pid.
  const onSignal = (signal: NodeJS.Signals): void => {
    signalState.signalled = true
    if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      killChildTree(child.pid)
    }
    // Death record first (this process is about to exit for good), then the
    // lock leaves with reason=被杀 — both on the die-log, because history.log's
    // release grammar is frozen by three consumers.
    const { freeMb, floorMb } = memorySnapshot(process.env)
    recordDie(process.env, 'exit', command, { path: 'killed', signal, freeMb, floorMb })
    void lease.release('被杀').finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : 143)
    })
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    const code = await runCommand(command, process.env, (spawned) => { child = spawned })
    process.exitCode = code
    if (!signalState.signalled) {
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', command, { path: 'normal', exitCode: code, freeMb, floorMb })
    }
  } catch (error) {
    if (!signalState.signalled) {
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', command, { path: 'spawn-error', error: (error as Error).message, freeMb, floorMb })
    }
    throw error
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await lease.release()
  }
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) await main()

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
 * Full-scan admission (heavyio-admit-gate-1214 · 母判据 io-gate-rework-1212
 * §十一 S1–S4): after the full-cold ticket and before the passthroughs, a
 * full/aggregate command (S1 families) is admitted only inside the local
 * [05:00, 07:00) nightly window or with a fullcheck ticket, and only from a
 * mainline checkout (S4, reusing prepush detectCheckout); a classified form
 * whose recent probe peaks violate the q1 band (S2: p95 ≤1.3G · p99 ≤1.5G ·
 * width ≤3.5) defers the same way. Deferral is loud — a `nightly-defer`
 * history line plus an append-only queue ledger (q5: 转 nightly 队列, no
 * cancel op) — never a silent skip; install is exempt (q2: S5 water level).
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
 * (`DSH_HEAVY_IO_THAW`, hashed with the file's salt and compared to
 * `thawPasswordHash` — never against a stored plaintext);
 * deleting the state file is the global manual thaw. A state file still
 * carrying a legacy **plaintext** password is refused fail-closed and alarmed
 * with a loud `freeze-legacy-plaintext` line (thaw-password-hash-1130).
 * Detail + failure semantics = `scripts/heavy-io-freeze.ts` (state read error
 * = frozen, fail-safe, loud `freeze-state-error` line).
 *
 * Queue release no longer consults a memory reading: the admission check that
 * heavy-admit-floor-1124 · 口子② once added (poll `os.freemem()` against 10%
 * of physical total, 处置 A = 留队等待至绿) was retired by
 * heavyio-floor-retire-1207 — memory management belongs to the freeze system
 * now (档1 黄 段边界协作停 / 档2 杀 / E7·E4 冻醒), so the gate is back to the
 * 2026-11-12 pure-queue semantics: it watches the lock only, never the RAM.
 * CI/off/held passthroughs (the audited 抢修口, pagein-storm-rootcause-1124
 * ruling ④) and the full-cold refusal order are untouched, and a live holder
 * still keeps the queue waiting exactly as before.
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
 * never a kill, never a bypass of the full-cold / passthrough order.
 *
 * Every transition also appends one observation line to a history.log kept
 * outside the lock directory (acquire / waiting / tier1-hold / stale-break /
 * release / passthrough / refused / nightly-defer / stage / nudge, each with ISO
 * time, pid and command). Pure observation:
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
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { killAuditRef, memorySnapshot, recordDie } from './die-log.ts'
import type { LockReleaseReason } from './die-log.ts'
import { isBroadCommand, parseGateArgv, resolveStagePlan } from './heavy-io-stage-plan.ts'
import type { StagePlan, StageSpec } from './heavy-io-stage-plan.ts'
import { freezeExemption, freezeStatePath, readFreezeState } from './heavy-io-freeze.ts'
import {
  electHead,
  isPriorityTicketedEntry,
  listQueueEntries,
  markServed,
  queueDirectory,
  readLastServed,
  registerQueueEntry,
  removeQueueEntry,
} from './heavy-io-queue.ts'
import { detectCheckout } from './prepush-typecheck.ts'
import { recordShard, recordWait, shardEndingOf } from './heavy-io-timeslice.ts'
import { resolveRegimeThresholds } from './heavy-io-tiers.ts'
import { SELF_GATING_SCRIPT_PATHS } from './heavy-io-selfgate.ts'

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

/**
 * 时间片预算 N（heavy-io-timeslice-1220 §3.1/§3.3，P2）：持闸者**预算内可连续
 * 跑多个分片**（阶段边界不再每片放锁回队），**累计到预算才 yield**（release →
 * 回队尾 → 重新登记）——按次轮转升级为按时段轮转。
 * P3 起取值由档位表给出（`heavy-io-tiers.ts`：daily 30s / transition 120s /
 * nightly 24h），`DSH_HEAVY_IO_TIMESLICE_BUDGET_MS` 仍可覆盖，**0 = 退回按片
 * 轮转**（旧语义本体，stage 回归夹具与回退通道都用它）；实调待标定（分期 4）。
 * @param env - Environment of this process.
 * @returns budget in milliseconds.
 */
function timesliceBudgetMs(env: NodeJS.ProcessEnv): number {
  return resolveRegimeThresholds(env).budgetMs
}

/**
 * 票粒度（heavy-io-timeslice-1220 §3.2，P2）：**一个任务/会话一票**——
 * `options.streamId` > `DSH_HEAVY_IO_STREAM`（host/执行器按 taskRef 注入）
 * > `DSH_SESSION_ID` > `pid-<pid>` 兜底。空串按未设处理（与 owner.json 的
 * sessionId 同口径：绝不产生「空票」——空票会让同机所有会话挤进同一条流）。
 * @param env - Environment of this process.
 * @param options - Gate options carrying an explicit stream id.
 * @returns the stream id used for fair-queue rotation and P1 计量.
 */
function resolveStreamId(env: NodeJS.ProcessEnv, options: HeavyIoGateOptions): string {
  const candidates = [options.streamId, env.DSH_HEAVY_IO_STREAM, env.DSH_SESSION_ID]
  const explicit = candidates.find(value => value !== undefined && value !== '')
  return explicit ?? `pid-${String(process.pid)}`
}

/**
 * 身份票（heavyio-priority-ticket-1223）：闸环境 `DSH_HEAVY_IO_STREAM` 在场（非空）
 * 即持票 → 队 entry 带 `ticket` → P4 选举谓词 `isPriorityTicketedEntry` 认票得优先类。
 * 与 `resolveStreamId` 读**同一个变量、两种读法**：那边取值当流 ID（P2 票粒度），
 * 这边只取**在场性**当优先类凭据 —— 票值本身仍不参与判定。空串 = 未设 = 无票
 * （与「绝不产生空票」同口径）。executor 是本仓唯一注入方（自建腿 + linked 腿各一次）。
 * @param env - Environment of this process.
 * @returns the ticket value, or undefined when no identity ticket was injected.
 */
function resolveTicket(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.DSH_HEAVY_IO_STREAM
  return raw !== undefined && raw !== '' ? raw : undefined
}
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
 * @param event - Event name (acquire / waiting / tier1-hold / stale-break / release / passthrough /
 *   refused / stage / nudge / freeze-hold / freeze-pass / freeze-thaw / freeze-timeout /
 *   freeze-state-error / freeze-legacy-plaintext / jump).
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

/**
 * Lift POSIX `NAME=value ` assignments out of a shell command.
 *
 * `VAR=value cmd` is how the package keys and the sidecar stage commands carry
 * their environment, and sh honours it — but the gate spawns with `shell: true`,
 * which on Windows is cmd.exe, where it dies with `'VAR' is not recognized`
 * (heavy-test-split-1202 h11). Rather than rewrite every command into the
 * Windows-only `set VAR=value&& cmd` form (which then silently runs the wrong
 * mode under sh), the gate strips the assignments and hands them to `spawn`'s
 * `env`, which both shells honour: same variables, same process, no shell
 * dialect. Assignments are lifted from the start of the command and from the
 * start of every `&&` segment, so `npm run build && DSH_SNAPSHOT=refresh vitest …`
 * keeps applying the variable to the whole spawned process.
 *
 * The parse only fires on commands that actually carry an assignment: every
 * other gated command keeps its exact bytes and its exact spawn environment.
 * @param command - Shell command as declared by the package key or stage row.
 * @returns The command with the assignments removed and the variables they carried.
 * @throws Never — a segment that is nothing but assignments is left untouched so
 * the shell keeps reporting the real problem instead of running an empty line.
 */
export function splitEnvAssignments(command: string): { command: string; env: Record<string, string> } {
  const env: Record<string, string> = {}
  const segments = command.split('&&')
  const cleaned = segments.map((segment) => {
    let rest = segment
    for (;;) {
      const assignment = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(\S+)/.exec(rest)
      if (assignment === null) break
      // `noUncheckedIndexedAccess` types every capture group `string | undefined`.
      const [matched, name, value] = assignment
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- noUncheckedIndexedAccess widens captures (tsc needs the guard)
      if (matched === undefined || name === undefined || value === undefined) break
      const after = rest.slice(matched.length)
      // A trailing assignment with no command behind it is not an env prefix.
      if (after.trim() === '') break
      env[name] = value
      rest = after
    }
    return rest
  })
  if (Object.keys(env).length === 0) return { command, env }
  const stripped = cleaned.map(segment => segment.trim()).join(' && ')
  if (stripped === '') return { command, env: {} }
  return { command: stripped, env }
}

function runCommand(
  command: string,
  env: NodeJS.ProcessEnv,
  onSpawn?: (child: ChildProcess) => void,
): Promise<number> {
  const lifted = splitEnvAssignments(command)
  return new Promise((finish, fail) => {
    const child = spawn(lifted.command, { shell: true, stdio: 'inherit', env: { ...env, ...lifted.env, DSH_HEAVY_IO_HELD: '1' } })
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

/** Outcome of one shard run under the regime 单片上限 (P3). */
interface ShardRunResult {
  /** Exit code of the child (the post-kill code when `capKilled`). */
  readonly code: number
  /** True only when the cap timer killed a still-running child of this spawn. */
  readonly capKilled: boolean
  /** Wall time from spawn to close — the shard duration (① 的取数面). */
  readonly shardMs: number
}

/**
 * Run one shard (one stage, or the single gated command) with the regime's
 * 单片上限 S（heavy-io-timeslice-1220 P3，§3.3/§3.5「强杀只看单片」）:
 * `capMs = 0`（本期默认 —— D2 已裁「先记账再定杀线」，起标线待分期 4 回填后另裁）
 * = plain run, **zero behavior change**; `capMs > 0` = at expiry kill ONLY this
 * gate-spawned child tree（与信号处理器同一条 pid 纪律：活 child 才杀，先关了
 * 就是自然收口不记 cap）and report `capKilled` — the caller writes the die line
 * and releases the lease with `reason=超时`. ⛔ 不碰 watchdog 族 tOp/tHard、地板、
 * nudge（三者判定与顺序零改）。
 * @param command - Shell command to run.
 * @param env - Gate environment (spawn env + threshold overrides).
 * @param capMs - 单片上限 in ms (0 = no cap).
 * @param onSpawn - Receives the spawned child (callers keep their reference).
 * @returns exit code, cap flag, shard duration.
 */
function runShard(
  command: string,
  env: NodeJS.ProcessEnv,
  capMs: number,
  onSpawn?: (child: ChildProcess) => void,
): Promise<ShardRunResult> {
  const startedAt = Date.now()
  let spawned: ChildProcess | undefined
  let capKilled = false
  let timer: NodeJS.Timeout | undefined
  const settled = runCommand(command, env, (child) => {
    spawned = child
    onSpawn?.(child)
  }).then(code => ({ code, capKilled, shardMs: Date.now() - startedAt }))
  if (capMs > 0) {
    timer = setTimeout(() => {
      const child = spawned
      if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        capKilled = true
        killChildTree(child.pid)
      }
    }, capMs)
  }
  return settled.finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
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

/* ── full-scan admission (heavyio-admit-gate-1214 · 母判据 io-gate-rework-1212 §十一) ──
 * S1 command families: a gated command string matching a full/aggregate form
 * below is a full-scan candidate — admitted only by the nightly window or a
 * fullcheck ticket (S3), and only from a mainline checkout (S4). Patterns keep
 * FULL_COLD's string convention (outer keys + inner expanded forms both occur)
 * but answer a different question: full-cold = "cold full-repo check tier"
 * (ticket always required), full-scan = "whole-repo/aggregate form" (time and
 * token governed). Matching order = families first, so a chain containing a
 * full form stays full and a whitelist token never rescues one. install is
 * deliberately absent: q2 ruled its admission signal = the S5 water level in
 * the queue path (tier1-hold; frozen tier, zero touch). */

/** One S1 full/aggregate form: family tag (for the defer detail) + matcher. */
interface FullScanFamily {
  readonly family: string
  readonly pattern: RegExp
}

const FULL_SCAN_FAMILIES: readonly FullScanFamily[] = [
  // typecheck 族 — key form; (?![\w:-]) keeps typecheck:split / -contracts-ready out.
  { family: 'typecheck', pattern: /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?typecheck(?![\w:-])/i },
  // typecheck 族 — build.ts's own sink sees `scripts/build.ts --scope typecheck`
  { family: 'typecheck', pattern: /\bscripts\/build\.ts\s+--scope\s+typecheck\b/ },
  // typecheck 族 — aggregate graph (§十一.1: tsc -b/-p tsconfig.host/client.json 全图)
  { family: 'typecheck', pattern: /\btsc\s+(?:-b|-p)\s+tsconfig\.(?:host|client)\.json\b/ },
  // build 族 — scripts/build.ts with no --scope = whole scope (--profile/--serial
  // are build flavors, not scope limits, so they stay full).
  { family: 'build', pattern: /\bscripts\/build\.ts(?!\s*--scope)/ },
  // build 族 — the aggregate check leg; (?![\w-]) keeps `--scope check-split` out.
  { family: 'build', pattern: /\bscripts\/build\.ts\s+--scope\s+check(?![\w-])/ },
  // build 族 — whole-run key (`pnpm build`); `:`-suffixed keys (build:web …) stay out.
  { family: 'build', pattern: /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?build(?![\w:-])/i },
  // test 族 — the three whole-run keys (§十一.1 test:all · test:coverage · test:e2e).
  { family: 'test', pattern: /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?test:all(?![\w:-])/i },
  { family: 'test', pattern: /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?test:coverage(?![\w:-])/i },
  { family: 'test', pattern: /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?test:e2e(?![\w:-])/i },
  // test 族 — bare full-suite shapes (same lookahead as FULL_COLD's bare vitest).
  { family: 'test', pattern: /vitest\s+run(?:\s+--coverage)?(?=\s*(?:&&|$))/ },
  { family: 'test', pattern: /vitest\s+run\s+--config\s+vitest\.e2e\.config\b/ },
  // lint 族 — key form + full-repository oxlint sink (mirrors FULL_COLD).
  { family: 'lint', pattern: /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?lint(?::|[\s]|$)/i },
  { family: 'lint', pattern: /run-oxlint\.ts\s+\./ },
  // 其他 (§十一.1) — local full matrix + doc sync.
  { family: 'check-all', pattern: /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?check:all(?![\w:-])/i },
  { family: 'check-all', pattern: /run-gates\.ts\s+check-all\b/ },
  { family: 'doc-sync', pattern: /\b(?:pnpm|npm|yarn)\s+(?:run\s+)?doc-sync(?![\w:-])/i },
  { family: 'doc-sync', pattern: /run-gates\.ts\s+doc-sync\b/ },
]

/**
 * q2 supersession (裁定回执 2026-12-14): install never enters S1/S2 — its
 * admission signal is the S5 water level already carried by the queue path
 * (tier1-hold, frozen tier, zero touch here). Checked AFTER the families so a
 * chain that contains a full form (`pnpm install && pnpm run typecheck`) stays
 * full.
 */
const INSTALL_PATTERN = /\b(?:pnpm|npm|yarn)\s+install\b/i

/** Whitelisted split forms (§十一.1 放行形): pass S1, still band-governed (S2). */
const FULL_SCAN_WHITELIST: readonly { readonly key: string; readonly pattern: RegExp }[] = [
  { key: 'typecheck-split', pattern: /typecheck:split/ },
  { key: 'tsconfig-split', pattern: /tsconfig\.split\./ },
  { key: 'check-split', pattern: /--scope\s+check-split/ },
  { key: 'test-shard', pattern: /--shard\b/ },
  { key: 'lint-chunks', pattern: /lint-chunks\.mjs/ },
  { key: 'filter-single', pattern: /--filter\b/ },
  { key: 'stage-plan', pattern: /--stage-plan\b/ },
]

/* ── N1 非刚需黑名单（nightly-defer-expand-1215 · 黑名单 v1，段二回执 2026-12-17 照准;
 * 第 5 行 `oxlint-target-scan` = runnable-floor-admit-1221 件①甲案，Q3/Q4 回执 2026-12-21）──
 * 默认刚需、显式列非刚需：命中 = 白日转 nightly 队列。插入位 = `fullScanAdmission`
 * 尾部 backstop（既有 S1/S2 判定原样先跑，仅当其判「放行」才查本表）；逃生口 =
 * fullcheck 票 > 夜窗 [05:00,07:00) > defer（信号 N1，渲染与 S2/S3/S4 同款路径；
 * 票口只对既有四行开 = `N1_TICKET_ESCAPABLE`，第 5 行不给票逃）。
 * ⛔ 不进 `fullScanForm`（它兼 S1/S2 分类器与 band 配对仪器，混入 = 动 S2 分池语义）。
 * 判据面单源 = m-note content/tech/ai/dsh/nightly-defer-expand-1215.md §非刚需分类清单
 * （v1 四行）+ runnable-floor-admit-1221 §七（第 5 行，回执在案）（增列 = 改判据面，须同批补 spec）。 */

/**
 * Positional (non-flag) argument scan for the oxlint blacklist rows: skips
 * boolean flags, consumes the value of the known value-taking flags
 * (`--config/-c/--max-warnings/--formatter/--resolve-plugins-from`), drops
 * bare numerics, and stops at a chain separator. The heuristic prefers
 * under-counting (a miscounted value-flag can only keep a command essential =
 * today's semantics; over-deferring an essential command is the 打回 direction).
 *
 * 输入源旗类（driver-tier-admit-1230 · 1227 §二推荐②乙 逐项落码）：已知值旗表扩出
 * 输入源旗 `--files-from` / `--config-from` —— 其值是**输入清单不是目标位置参**，不
 * 计数（`--stdin` 为布尔旗，起首 `-` 支已跳过）。旧行为 = 值被误计为位置参、恰因
 * 巧合捡中 row5（1227 §〇环5 实证「本形恰因这个巧合被 row5 捡到」）；归一后 row5
 * 回到「真定向扫」语义，输入源形的白日 defer 由行10 档位判（N2 前置）承载 = 判定
 * 归位、准入结果不变（行10 同批补 `oxlint --files-from` 备选，保裸 oxlint 输入源形
 * 白日仍 defer）。
 * @param command - Full command string.
 * @param from - Offset to start scanning at (just past the oxlint token).
 * @returns the positional arguments seen (capped at 3 — enough for the ≥2 / ≥1 tests).
 */
function oxlintPositionals(command: string, from: number): string[] {
  const positionals: string[] = []
  let skipNext = false
  for (const token of command.slice(from).split(/\s+/)) {
    if (token === '') continue
    if (token === '&&' || token === '||' || token === ';' || token === '|') break
    if (skipNext) {
      skipNext = false
      continue
    }
    if (/^(?:--config|-c|--max-warnings|--formatter|--resolve-plugins-from|--files-from|--config-from)$/.test(token)) {
      skipNext = true
      continue
    }
    if (token.startsWith('-')) continue
    if (/^\d+$/.test(token)) continue
    positionals.push(token)
    if (positionals.length >= 3) break
  }
  return positionals
}

/**
 * N1 non-essential blacklist verdict (v1 四行 + 第 5 行 `oxlint-target-scan`,
 * runnable-floor-admit-1221 件①甲案 · Q3 回执 2026-12-21 = 甲): returns the
 * matched blacklist key, or undefined when the command stays essential (今天语义
 * 不变 —— 黑名单结构性防反例「刚需也拦」：不在表 = 刚需). Zero IO,
 * microsecond-cheap, runs on every would-be admission. v1 四行的 理由/数据锚/逃生口
 * lives in the design doc (nightly-defer-expand-1215 §非刚需分类清单); 第 5 行的
 * 判据面 = runnable-floor-admit-1221 §七 (Q3=甲 / Q4=不给票逃 回执在案); adding a
 * row = 判据面变更 and must land with a spec.
 * @param command - The gated command string to classify.
 * @returns the matched blacklist key, or undefined for an essential command.
 */
export function isNonEssentialCommand(command: string): string | undefined {
  // 1 vitest fast 全扫：带 spec/test 路径参数 = targeted dev-loop 刚需不列。
  if (
    /vitest\s+run\s+--config\s+vitest\.fast\.config\.ts\b/i.test(command)
    && !/\.(?:spec|test)\./i.test(command)
  ) {
    return 'vitest-fast-bare'
  }
  // 2 vitest web 扫：DSH_SNAPSHOT=refresh/record/replay（提交链快照形）与 e2e 专项不列。
  if (
    /vitest\s+run\s+--config\s+vitest\.web\.config\.ts\b/i.test(command)
    && !/DSH_SNAPSHOT=(?:refresh|record|replay)/i.test(command)
    && !/\be2e\b/i.test(command)
  ) {
    return 'vitest-web-scan'
  }
  // 3 run-oxlint.ts 多目录扫（≥2 位置参）：staged 提交反馈与裸 `.`（S1 lint 族已管）不列。
  if (!/\.oxlintrc\.staged\.json/.test(command)) {
    const oxScript = /run-oxlint\.ts\b/.exec(command)
    if (oxScript !== null && oxlintPositionals(command, oxScript.index + oxScript[0].length).length >= 2) {
      return 'oxlint-multi-dir'
    }
    // 4 `pnpm exec oxlint <path…>` / 裸 `oxlint <path…>` 目录扫（同 3 语义，≥1 位置参）。
    const oxExec = /(?:^|\s)oxlint(?:\s|$)/.exec(command)
    if (oxExec !== null && oxlintPositionals(command, oxExec.index + oxExec[0].length).length >= 1) {
      return 'oxlint-dir-scan'
    }
    // 5 run-oxlint.ts 定向扫（≥1 非 `.` 位置参；runnable-floor-admit-1221 件①甲案，
    //    Q3 回执 = 甲）：单目录/单文件定向形白日 defer 夜窗 —— 事故原形三重逃逸的收口行。
    //    裸 `.` 显式排除（S1 lint 族主导序，spec 钉 `run-oxlint.ts .` → undefined）；
    //    staged 由外层守卫排除（提交命门轻活 = 日常档正式成员，非档位豁免）；
    //    本行不入票口（Q4 回执 = 票面零扩权，见 N1_TICKET_ESCAPABLE）。
    if (oxScript !== null) {
      const target = oxlintPositionals(command, oxScript.index + oxScript[0].length)
      if (target.length >= 1 && target.some(positional => positional !== '.')) {
        return 'oxlint-target-scan'
      }
    }
  }
  return undefined
}

/**
 * N1 既有四行 = 票可逃面（fullcheck 票 > 夜窗 > defer 次序对这四行原样生效）。
 * 第 5 行 `oxlint-target-scan` 刻意不入本集：Q4 回执（2026-12-21，ask signal-face
 * / ticket-escape 批）= 新 defer 不给票逃、票面零扩权 —— 一张自签 5 分钟票不得
 * 打穿新闸；既有四行的票口一字不动（边界「不动 N1 既有四行语义」）。
 */
const N1_TICKET_ESCAPABLE: ReadonlySet<string> = new Set([
  'vitest-fast-bare',
  'vitest-web-scan',
  'oxlint-multi-dir',
  'oxlint-dir-scan',
])

/**
 * Band grouping key for S2: the SAME function classifies a candidate command
 * and a metrics row's `cmd`, so both sides compare in one pool. Whitelist
 * forms never reach here (see `fullScanForm`: they are model/budget-governed
 * faces whose q1 band was ruled on per-shard data the probe does not carry —
 * mixing instruments would over-block the daily driver). `undefined` =
 * unclassifiable → no band opinion (fail-open, 无账不判).
 * @param command - The command string to group.
 * @returns the band pool key, or undefined when the command has no pool.
 */
function fullScanBandKey(command: string): string | undefined {
  const config = /vitest\s+run\s+--config\s+([\w.-]+)/.exec(command)
  if (config !== null) return `vitest-config:${config[1]}`
  if (/vitest\s+run\b/.test(command)) {
    // Targeted spec/test-file runs stay hot-path queue citizens — no band
    // opinion (FULL_COLD's documented targeted exemption + q3 施工首步细分:
    // dev-loop `vitest run <path>` must keep today's semantics; the pool would
    // also be heterogeneous, where one heavy file poisons every light one).
    return /\.(?:spec|test)\./.test(command) ? undefined : 'vitest-broad'
  }
  if (/run-oxlint\.ts/.test(command)) {
    // lefthook's staged lint (`--config .oxlintrc.staged.json --fix <files>`)
    // is a hot-path queue citizen: the probe pool keyed on this script is
    // dominated by full-repo runs — a different instrument (q1 ruling extended
    // 2026-12-15, live-caught when this gate deferred its own commit's lint
    // hook). The full form never reaches the band: S1's `run-oxlint.ts \.`
    // family already defers it.
    return undefined
  }
  // pnpm-exec-band-key-1230: `exec`/`dlx` are launcher verbs, not package
  // names. Bare `pnpm exec <tool>` must pool under `<tool>` — the old capture
  // put every exec-form run into one heterogeneous key:exec pool whose
  // inflated p95 false-S2'd light forms (the tsdown batch shards: their own
  // pool p95 ≈927MB is in-band while key:exec read 1374+). `pnpm run X` is
  // untouched (run flag present → key:X, even a script literally named
  // `exec`); no target after the launcher → no pool (fail-open, 无账不判).
  const key = /(?:^|[\s&])(?:pnpm|npm|yarn)\s+(?:(run)\s+)?([\w:.-]+)/i.exec(command)
  if (key !== null) {
    // TS2345 fix-forward (admit-coord-refound-1230, surfaced by typecheck
    // scripts-misc.12): group 2 is a required match so target is always set —
    // the guard only satisfies noUncheckedIndexedAccess, behavior unchanged.
    const target = key[2]
    if (key[1] === undefined && target !== undefined && /^(?:exec|dlx)$/i.test(target)) {
      const tail = command.slice(key.index + key[0].length)
      const tool = tail.split(/\s+/).find(token => token !== '' && !token.startsWith('-'))
      return tool === undefined ? undefined : `key:${tool}`
    }
    return `key:${key[2]}`
  }
  const script = /(?:^|[\s&])((?:[\w.@-]+\/)*[\w.@-]+\.(?:ts|mjs|js))(?:\s+--scope\s+([\w-]+))?/.exec(command)
  if (script !== null) {
    return script[2] === undefined ? `script:${script[1]}` : `script:${script[1]}:${script[2]}`
  }
  return undefined
}

/** What full-scan admission thinks of one command (S1/S2 classification). */
export type FullScanForm =
  | { readonly kind: 'full'; readonly family: string }
  | { readonly kind: 'band'; readonly key: string }
  | null

/**
 * `.oxlintrc.staged.json` 命令形判定（lint-s1n2-pathmis-1222 · N1 同款外层守卫）：
 * 纯 staged lint 形 = 含 staged 配置且无链式分隔符（`&` / `;` / `|`）—— S1 family
 * 与 N2 档位行共用的整体排除面。位置参里的文件路径（`scripts/build.ts`、
 * `typecheck-split.ts` 等）是 lint 目标而非构建/拆分命令，白日双路关即此误配；
 * staged 提交反馈 = 矩阵 §三 row1 日常档正式成员。链式形不算纯 staged 形：
 * 含全形的链保持 full（「a chain containing a full form stays full」—— 不误放，
 * spec 钉的 wiring 形 `… staged … && run-oxlint.ts .` 照旧命中 S1 lint 族）。
 * ⛔ 非文件名白名单：只认 staged 配置 + 纯命令形，与 N1 的
 * `!/\.oxlintrc\.staged\.json/.test(command)` 同款外层判定，不放宽任何行语义。
 * @param command - The gated command string to classify.
 * @returns true when the command is a pure staged-lint form.
 */
export function isStagedLintForm(command: string): boolean {
  return /\.oxlintrc\.staged\.json/.test(command) && !/[&;|]/.test(command)
}

/**
 * Classify a gated command for full-scan admission (S1 families first, then
 * the q2 install exemption, then the whitelist/model-face exemption, then
 * whitelist/band grouping).
 * @param command - The command string the gate is about to queue.
 * @returns the S1 family hit, the S2 band key, or null (no opinion).
 */
export function fullScanForm(command: string): FullScanForm {
  // S1 匹配面外层守卫（N1 同款，lint-s1n2-pathmis-1222）：纯 staged lint 形整体
  // 跳过 family 扫描（位置参文件路径 ≠ 构建命令）；install / 白名单 / band 语义
  // 一字不动（S2 不在本单匹配面）。
  if (!isStagedLintForm(command)) {
    const family = FULL_SCAN_FAMILIES.find(entry => entry.pattern.test(command))
    if (family !== undefined) return { kind: 'full', family: family.family }
  }
  if (INSTALL_PATTERN.test(command)) return null
  // Whitelisted split faces (§十一.1 放行形): their q1 band was ruled on the
  // per-shard instrument (q1 worked example: typecheck:split p95 1215 达标),
  // while the probe carries whole-run tree peaks for the same form (tail-100
  // p95 ≈1433 = a different instrument, not a regression). §十一.1 S2 puts
  // model faces on the in-register model path — reserved seam, not consumed
  // here — so these forms keep their S1 pass + queue semantics (无损族日常
  // 分片不豁免 = they still queue; q3's band question stays with the model seam).
  if (FULL_SCAN_WHITELIST.some(entry => entry.pattern.test(command))) return null
  const key = fullScanBandKey(command)
  return key === undefined ? null : { kind: 'band', key }
}

/**
 * Admission clock. `DSH_FULLSCAN_NOW_MS` pins the judged instant (fixture
 * seam, same convention as `fullcheckTicketStatus`'s nowSec parameter);
 * production always reads the real clock.
 * @param env - Environment supplying the fixture override.
 * @returns epoch ms to judge S3 windows against.
 */
export function fullScanNowMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.DSH_FULLSCAN_NOW_MS)
  return env.DSH_FULLSCAN_NOW_MS !== undefined && env.DSH_FULLSCAN_NOW_MS !== '' && Number.isFinite(raw)
    ? raw
    : Date.now()
}

/**
 * S3 nightly window = local [05:00, 07:00) — the DSH-Nightly-Full-Build slot.
 * @param nowMs - Epoch ms to judge (from `fullScanNowMs`).
 * @returns whether now sits inside the nightly window.
 */
export function inNightlyWindow(nowMs: number): boolean {
  // q-nightly-window 乙（2026-12-31）：夜窗放宽至 [05:00,07:00) —— 占闸 92min 挤出旧 6 点窗致夜建连败（S3 拒跑）
  const hour = new Date(nowMs).getHours()
  return hour >= 5 && hour < 7
}

/**
 * Queue ledger path for deferred full-scan commands (q5 裁定 = 转 nightly
 * 队列; append-only, 排队无取消). `DSH_FULLSCAN_QUEUE` overrides the seat.
 * @param env - Environment supplying the queue path override.
 * @returns the JSONL ledger path.
 */
export function nightlyQueuePath(env: NodeJS.ProcessEnv): string {
  return env.DSH_FULLSCAN_QUEUE ?? join(homedir(), '.dsh', 'heavyio-nightly-queue.jsonl')
}

/** 前导 `cd /d <dir> && `（或 `cd <dir> && `）前缀 —— dir 交 worktree 处置，键只管同操作。
 * 单源迁入（nightqueue-lockchain-0101 件3）：原在 `nightly-queue-consume.ts`，闸侧 append
 * 查重要用**同一把键**，故迁到闸实现、消费方经 facade 再导出（specs 导入面不变）。
 * ⛔ 归一语义零改。 */
const CD_PREFIX = /^(?:cd\s+\/d\s+|cd\s+)\S+\s*&&\s+/i

/**
 * Strip a leading `cd /d <dir> && ` segment so the execution位 can move to main
 * (级 1 改判) and the merge key compares the operation itself.
 * @param command - Queue row command (or already-stripped body).
 * @returns the command without its leading cd segment.
 */
export function stripLeadingCd(command: string): string {
  return command.replace(CD_PREFIX, '')
}

/**
 * 规范化命令形（合并键，设计问② ·保守只并「可证同操作」）：
 * ① 剥前导 cd 前缀 ② 前导 env 赋值剥除（复用 `splitEnvAssignments` 单源）③ 空白折叠
 * ④ 剥纯执行器前缀 `{tsx , pnpm exec }`（可叠加剥）——⛔ `pnpm run`/`npm run` 绝不剥
 * （脚本键自带包装与闸语义），⛔ `node ` 不剥（运行参数可能携带 --max-old-space-size 类差异）。
 * @param command - The queue row command to normalize.
 * @returns the merge key (normalized command form).
 */
export function mergeKey(command: string): string {
  let rest = stripLeadingCd(command)
  rest = splitEnvAssignments(rest).command
  rest = rest.replace(/\s+/g, ' ').trim()
  for (;;) {
    const stripped = rest.replace(/^(?:tsx|pnpm\s+exec)\s+/, '')
    if (stripped === rest) break
    rest = stripped
  }
  return rest
}

/**
 * 队列行去重键（件3 · 白天 N1 续杯止血，nightqueue-lockchain-0101）=
 * `mergeKey(command) × lower(cwd)` —— 与消费方 `planNightlyConsumption` 的分组键同源同义
 * （同操作 × 同执行位）。⛔ 只用于「已有未消费行 → 不重复 append」，不参与合并语义。
 * @param command - Command line as written into the ledger.
 * @param cwd - Working directory the row was queued under.
 * @returns the dedup key.
 */
export function nightlyQueueRowKey(command: string, cwd: string): string {
  return `${mergeKey(command)} ${cwd.trim().toLowerCase()}`
}

/**
 * 活队列里是否已有同键（同命令同执行位）的未消费行 —— 件3 append 前查重。
 * fail-open 方向 = **查不出就照 append**（读失败/解析失败都不许丢 defer 账；
 * 多一行可由消费方合并销行，少一行 = 续杯账断）。torn line 跳过、不算命中。
 * @param queuePath - Queue ledger path (`nightlyQueuePath`).
 * @param command - Command about to be appended.
 * @param cwd - cwd about to be appended.
 * @returns true when an identical live row is already queued.
 */
export function nightlyQueueHasRow(queuePath: string, command: string, cwd: string): boolean {
  let content: string
  try {
    content = readFileSync(queuePath, 'utf8')
  } catch {
    return false // 队列不在场/不可读 = 查不出 → 照 append（fail-open 不丢 defer）
  }
  const key = nightlyQueueRowKey(command, cwd)
  for (const line of content.split('\n')) {
    if (line.trim() === '') continue
    try {
      const row = JSON.parse(line) as { command?: unknown; cwd?: unknown }
      if (typeof row.command !== 'string' || typeof row.cwd !== 'string') continue
      if (nightlyQueueRowKey(row.command, row.cwd) === key) return true
    } catch {
      // torn line = 不算活行（与消费方 parseQueueLine 同口径）
    }
  }
  return false
}

/**
 * Metrics path — same seat as the m-note probe (gate-run-probe.py:139), the
 * S2 data source ruled by 设计问② (前置 = #gate-probe-revive-1214).
 * @param env - Environment supplying the metrics path override.
 * @returns the gate-run-metrics.jsonl path.
 */
export function fullScanMetricsPath(env: NodeJS.ProcessEnv): string {
  return env.DSH_GATE_RUN_METRICS ?? join(homedir(), '.dsh', 'gate-run-metrics.jsonl')
}

/** q1 band (达标口径裁定 2026-12-14): p95 ≤1.3G · p99 ≤1.5G · width p95/p50 ≤3.5.
 * 单样本验收重立后 (admit-coord-refound-1230 段三, 2026-12-31 落码): 1331.2 升为
 * T 的 cap (只收紧不放松); p99/width 退水位参考读数、不再作 S2 触发 — 三数值零改。 */
const BAND_P95_MAX_MB = 1.3 * 1024
const BAND_P99_MAX_MB = 1.5 * 1024
const BAND_WIDTH_MAX = 3.5
/** Fewer rows than this = no band opinion (无账不判 ≠ 0, 方案档 §八.0). */
const BAND_MIN_ROWS = 10
/** Judge the recent tail only: pre-refactor peaks must not poison a fixed form. */
const BAND_TAIL_ROWS = 100
const BAND_WINDOW_DAYS = 14
/** 单样本验收参数 (段三参数裁定 2026-12-31, ask note「Q3 按推荐」= 乙案):
 * T(key) = min(U − B − M, 1331.2) · U = 2048 硬顶参照 (⛔ 不提顶) ·
 * M = max(BAND_SAFETY_MIN_MB, BAND_SAFETY_KAPPA · B) · B = 同代标定窗 p95 − p50。 */
const BAND_U_CEILING_MB = 2 * 1024
const BAND_SAFETY_MIN_MB = 100
const BAND_SAFETY_KAPPA = 0.5
/** 换代时刻 (末条旧代行 ts; 代理 = 换代合入 main 时间)。换代规程 = 谁换代谁更新此值
 * (band-epoch-recompute-1231 转设计输入收口后 = 人工维护)。只认新样本:
 * 此线之前的行不入标定、不作样本 (attribution-fork 裁定)。 */
const BAND_EPOCH_SINCE = '2026-12-24T08:32:04.128Z'

function quantileNearestRank(sorted: readonly number[], q: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
  // Callers gate on BAND_MIN_ROWS first, so the clamp always lands on a real
  // entry; `?? 0` only satisfies noUncheckedIndexedAccess for the empty edge.
  return sorted[index] ?? 0
}

/**
 * S2 单样本验收 verdict for one band key (admit-coord-refound-1230 · 段三参数裁定
 * 2026-12-31 落码): reads the probe's metrics rows, keeps the ones whose `cmd`
 * classifies into the same key, inside the recent window AND at/after the epoch
 * (只认新样本 — 旧样本不入标定、不作样本), calibrates B on the same-epoch tail
 * (n≥10 — 标定需样本量, 验收判定 n=1), and judges the LAST sample against
 * T = min(2048 − B − M, 1331.2) (乙案 = 只收紧不放松, 现行常数作 cap 不改).
 * Uncalibrated / no same-epoch sample / broken read all degrade to fail-open
 * (待标定态) — this runs on the default-deny path where a broken read must mean
 * fail-open, never a throw.
 * @param env - Environment supplying the metrics path override.
 * @param key - The band key from `fullScanForm`.
 * @returns whether the single sample is over T, plus the numbers for the detail line.
 */
export async function fullScanBandStatus(
  env: NodeJS.ProcessEnv,
  key: string,
): Promise<{ readonly violated: boolean; readonly detail: string }> {
  let raw: string
  try {
    raw = await readFile(fullScanMetricsPath(env), 'utf8')
  } catch {
    return { violated: false, detail: 'no metrics file (fail-open, 无账不判)' }
  }
  const floorMs = fullScanNowMs(env) - BAND_WINDOW_DAYS * 86_400_000
  const epochMs = Date.parse(BAND_EPOCH_SINCE)
  const sameEpoch: number[] = []
  for (const line of raw.split('\n')) {
    if (line === '') continue
    let row: { cmd?: unknown; peakWS_MB?: unknown; ts?: unknown }
    try {
      row = JSON.parse(line) as { cmd?: unknown; peakWS_MB?: unknown; ts?: unknown }
    } catch {
      continue // a torn line is not data
    }
    if (typeof row.cmd !== 'string' || typeof row.peakWS_MB !== 'number') continue
    if (fullScanBandKey(row.cmd) !== key) continue
    // 只认新样本: an absent/unparseable ts cannot prove the epoch, so the row is
    // unusable for calibration and as a sample (it may still sit in the file).
    if (typeof row.ts !== 'string') continue
    const tsMs = Date.parse(row.ts)
    if (!Number.isFinite(tsMs)) continue
    if (tsMs < floorMs) continue // clearly-stale rows drop from the window
    if (tsMs < epochMs) continue // pre-epoch rows never judge (换代不重算的重立面)
    sameEpoch.push(row.peakWS_MB)
  }
  const calib = sameEpoch.slice(-BAND_TAIL_ROWS)
  const sample = sameEpoch[sameEpoch.length - 1]
  if (sample === undefined || calib.length < BAND_MIN_ROWS) {
    return {
      violated: false,
      detail: `single-sample uncalibrated (${String(calib.length)}<${BAND_MIN_ROWS} same-epoch rows since ${BAND_EPOCH_SINCE}, fail-open 待标定)`,
    }
  }
  const sorted = [...calib].sort((left, right) => left - right)
  const p50 = quantileNearestRank(sorted, 0.5)
  const p95 = quantileNearestRank(sorted, 0.95)
  const p99 = quantileNearestRank(sorted, 0.99)
  const width = p50 > 0 ? p95 / p50 : Number.POSITIVE_INFINITY
  const spread = p95 - p50
  const safety = Math.max(BAND_SAFETY_MIN_MB, BAND_SAFETY_KAPPA * spread)
  const threshold = Math.min(BAND_U_CEILING_MB - spread - safety, BAND_P95_MAX_MB)
  const detail =
    `single=${sample.toFixed(0)} T=${threshold.toFixed(0)} (min(2048-B-M,1331.2) B=${spread.toFixed(0)} M=${safety.toFixed(0)}, ` +
    `calib n=${String(calib.length)} since ${BAND_EPOCH_SINCE}; water p95=${p95.toFixed(0)} p99=${p99.toFixed(0)} width=${width.toFixed(1)} ref-only, ` +
    `legacy band p95<=${BAND_P95_MAX_MB.toFixed(1)} p99<=${BAND_P99_MAX_MB} width<=${BAND_WIDTH_MAX})`
  return { violated: sample > threshold, detail }
}

/**
 * S4 checkout kind for the gate's own cwd — reuses prepush-typecheck's
 * `detectCheckout` semantics (gitDir === commonDir → mainline) instead of
 * re-deriving them (§十一.1 S4: 并入，不重造). A git that cannot answer
 * (non-repo dir, broken git) returns `unknown` and S4 simply does not apply;
 * S1/S3 still judge the command.
 * @returns mainline / worktree / unknown for the current working directory.
 */
function fullScanCheckoutKind(): 'mainline' | 'worktree' | 'unknown' {
  try {
    return detectCheckout(process.cwd()).kind
  } catch {
    return 'unknown'
  }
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

/**
 * full-scan admission core (heavyio-admit-gate-1214 · 母判据 io-gate-rework-1212
 * §十一 S1–S4). Judge one command against the four signals, side-effect free:
 * - S1 full form → ticket (explicit human authorization, any position) →
 *   S4 mainline-only → S3 nightly window [05:00,07:00).
 * - S2 band form → the q1 peak band on recent probe rows; window/ticket release.
 * - unclassified / install (q2) → no opinion (undefined → ordinary queueing).
 * Precedence = ticket > S4 > window > S3: the existing full-cold spec admits
 * a ticketed full command from a worktree cwd (heavy-io-gate.spec.ts:761/900)
 * and §十一.1 S3's 人工令牌 is the sanctioned override, while the nightly
 * window excuses nothing about position (the nightly task runs mainline).
 * No history writes and no throws: callers render the verdict.
 * @param command - The command string to judge.
 * @param env - Environment supplying clock / ticket / metrics / queue seats.
 * @returns a nightly-defer verdict, or undefined when admission may continue.
 */
async function fullScanAdmissionBase(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<AdmissionVerdict | undefined> {
  const form = fullScanForm(command)
  if (form === null) return undefined
  const nowMs = fullScanNowMs(env)
  const ticketOk = async (): Promise<boolean> => (await fullcheckTicketStatus(env, nowMs / 1000)).ok
  if (form.kind === 'full') {
    if (await ticketOk()) return undefined
    const checkout = fullScanCheckoutKind()
    if (checkout === 'worktree') {
      return {
        kind: 'nightly',
        signal: 'S4',
        detail: `worktree checkout — full-scan family '${form.family}' is mainline-only (prepush detectCheckout semantics); issue a fullcheck ticket to override`,
      }
    }
    if (inNightlyWindow(nowMs)) return undefined
    return {
      kind: 'nightly',
      signal: 'S3',
      detail: `full-scan family '${form.family}' outside the [05:00,07:00) nightly window and without a fullcheck ticket`,
    }
  }
  const band = await fullScanBandStatus(env, form.key)
  if (!band.violated) return undefined
  if (inNightlyWindow(nowMs)) return undefined
  if (await ticketOk()) return undefined
  return {
    kind: 'nightly',
    signal: 'S2',
    detail: `single-sample over T for '${form.key}': ${band.detail}`,
  }
}

/**
 * full-scan admission = **N2 档位前置（题②丙 · lint-admit-build-1228 · 母单五裁
 * 2026-12-28 照准：先归行/归档位，夜跑行白日一律 defer，再走 S1–S4/N1）** +
 * 既有 S1–S4 判定 + N1 非刚需 backstop (nightly-defer-expand-1215 · 段二回执
 * 2026-12-17 照准)。原 N2 尾置 backstop (runnable-floor-admit-1221 件② · B1 ·
 * Q3/Q4/Q5 回执 2026-12-21) 升为第一序；判定内容与信号字面零改（staged 外层守卫
 * 随 nightScopedFormRow 同在，N1 票口/夜窗语义原样后置）。 The freeze
 * layer (`admissionVerdict` 的 CI → 全冷票 → full-scan → 透传相对序) is untouched:
 * `fullScanAdmissionBase` (S1–S4, 含其 S2/S3/S4 信号一字不动) runs first and
 * its verdicts pass through unchanged; only when it would ADMIT does the
 * blacklist backstop ask `isNonEssentialCommand` — 既有四行 → 票 > 夜窗 > defer
 * (signal 'N1'); 第 5 行与 N2 档位面 → 夜窗 > defer、无票分支 (Q4 回执 = 票面零扩权).
 * Both render through the same nightly/queue path as S1–S4, so the history
 * grammar and queue ledger gain no new shape.
 * @param command - The command string to judge.
 * @param env - Environment supplying clock / ticket / metrics / queue seats.
 * @returns a nightly-defer verdict (S1–S4, N1 or N2), or undefined when admission may continue.
 */
export async function fullScanAdmission(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<AdmissionVerdict | undefined> {
  return fullScanAdmissionJudged(command, env, nightScopedFormRow(command, env))
}

/**
 * 判定序本体（档位判前置 · 判一次，driver-tier-admit-1230 · ②③）：夜跑行的档位判
 * 结果由调用方一次判好传入 —— `admissionVerdict` 复用同一结果驱动 N2 腿与史录 tier，
 * 同一命令不二次读矩阵；导出的 2 参 `fullScanAdmission` 是外部（spec/代理）包装，
 * 自行判一次后进本函数，语义与旧行为逐字一致。
 * @param command - The command string to judge.
 * @param env - Environment supplying clock / ticket / metrics / queue seats.
 * @param nightRow - 已判好的档位命中行（undefined = 无命中或识别 fail-open）。
 * @returns a nightly-defer verdict (S1–S4, N1 or N2), or undefined when admission may continue.
 */
async function fullScanAdmissionJudged(
  command: string,
  env: NodeJS.ProcessEnv,
  nightRow: string | undefined,
): Promise<AdmissionVerdict | undefined> {
  const nowMs = fullScanNowMs(env)
  // 丙前置：矩阵 §三 夜跑行先判——白日 defer（N2 信号原字面）；夜窗内命中 = 放行
  // 继续走既有序（S1–S4/N1 对夜窗形原样判定 = 今日语义）。
  if (nightRow !== undefined && !inNightlyWindow(nowMs)) {
    return {
      kind: 'nightly',
      signal: 'N2',
      detail: `duty-matrix §三 row ${nightRow} is 夜跑档 — daytime defer (N2 档位对齐 backstop; no ticket escape per runnable-floor-admit-1221)`,
    }
  }
  const verdict = await fullScanAdmissionBase(command, env)
  if (verdict !== undefined) return verdict
  const key = isNonEssentialCommand(command)
  if (key !== undefined) {
    // 票口只开给既有四行（Q4 回执 2026-12-21 = 新行不给票逃，票面零扩权）。
    if (N1_TICKET_ESCAPABLE.has(key) && (await fullcheckTicketStatus(env, nowMs / 1000)).ok) return undefined
    if (inNightlyWindow(nowMs)) return undefined
    return {
      kind: 'nightly',
      signal: 'N1',
      detail: N1_TICKET_ESCAPABLE.has(key)
        ? `non-essential blacklist '${key}' outside the [05:00,07:00) nightly window and without a fullcheck ticket (N1 backstop)`
        : `non-essential blacklist '${key}' outside the [05:00,07:00) nightly window (N1 backstop; not ticket-escapable per runnable-floor-admit-1221)`,
    }
  }
  return undefined
}

/* ── N2 档位对齐 backstop（runnable-floor-admit-1221 件② · B1 运行时读矩阵）──
 * 单源 = m-note `content/tech/ai/dsh/io-duty-matrix.md` §三 档位列（Q2 回执 = B1
 * 运行时读矩阵，不另造清单）：档位 = 夜跑过渡 / 夜跑常态 的行，白日一律 defer 夜窗
 * （Q5 回执 = defer 落既有夜队列，夜槽 leg2 消费 —— 夜槽无这些活的独立排程，队列
 * 是唯一夜送达通道）。本文件只嵌「行号 → 形态正则」结构映射（不是「哪些是夜跑」的
 * 第二份判定 —— 后者每轮现读活矩阵，翻档即刻生效；新夜跑行未入表 = spec 单源机检红）。
 * 识别失败（矩阵不可读 / 无 §三）= 响亮 stderr 行 + 不判（识别 fail-open —— 识别不了
 * 无从 defer；保守面由既有 S1–S4/N1/band 兜，与可用性评估④ 的 metrics band 保守侧分工）。 */

/** 行号 → 形态正则（结构映射；行号 = 矩阵 # 列原样字符串，含 14b 复合号）。 */
export const NIGHT_FORM_ROWS: Readonly<Record<string, RegExp>> = {
  '2': /typecheck:split|typecheck-split\.ts/,
  '3': /--scope\s+check-split|build:check-split/,
  '4': /--scope\s+artifacts|build:artifacts/,
  // 行4b = 分片形新行（artifacts-shard-run-1222，矩阵 §三 立行、档位日常）：新形 inner
  // `--scope shard` 与 pnpm 键 `build:artifacts:shard` 的结构映射（additive；行4 正则
  // 零改 —— scope 取名 `shard` 已使 inner 零命中行4）。行4b = 日常档 → 运行时永不入
  // 夜跑行集，本映射 = 结构单源完整性（spec「夜跑行 ⊆ 映射」反向不红）。
  '4b': /--scope\s+shard|build:artifacts:shard/,
  '6': /(?:^|[\s&])(?:pnpm|npm|yarn)\s+(?:run\s+)?build:check(?![\w-])|scripts\/build\.ts(?!\s*--scope)/,
  '8': /(?:^|[\s&])(?:pnpm|npm|yarn)\s+(?:run\s+)?test:coverage(?![\w:-])|run-slow-lane|test:slowlane|\bh06\b/,
  '9': /^(?!.*(?:DSH_SNAPSHOT=(?:refresh|record|replay)|\be2e\b|\.(?:spec|test)\.)).*(?:vitest\.web|--project=web)/,
  // 行10 形态扩（题②乙 · lint-admit-build-1228 · 母单五裁 2026-12-28）：驱动串之外
  // 补叶子输入源形——`run-oxlint.ts --files-from/--stdin` 与裸 `oxlint --stdin`（管道尾）
  // 同属行10「全仓 lint」作业面（输入源旗 = 批量输入语义）；row10 档位语义零改。
  // 本单补 `oxlint --files-from` 备选（driver-tier-admit-1230 · §二乙 输入源旗归位）：
  // 位置参计数器不再把 `--files-from` 的值计为目标后，裸 oxlint 输入源形的 N1 row4
  // 巧合网消失 → 由行10 档位判接住，**白日 defer 结果不变**（信号 N1→N2 = 判定归位）。
  '10': /lint-chunks\.mjs|run-oxlint\.ts\s+[^\n|&;]*--(?:files-from|stdin)\b|\boxlint\s+--(?:stdin|files-from)\b/,
  '12': /(?:^|[\s&])(?:pnpm|npm|yarn)\s+(?:run\s+)?check:all(?![\w-])/,
  '13': /run-slow-lane|test:slowlane/,
  '14b': /(?:^|[\s&])(?:pnpm|npm|yarn)\s+(?:run\s+)?build:lib(?::(?:host|client))?(?![\w-])/,
}

/**
 * 矩阵路径：env `DSH_IO_DUTY_MATRIX` 覆盖 > 从本文件向上找 sibling m-note 布局
 * （与 repos.yaml `../m-note` 同布局约定；主检出与 `.wt/<slug>` 深度不同，向上走
 * 即两侧同解）。返回 undefined = 找不到（识别 fail-open 的第一种形态）。
 * @param env - Environment supplying the matrix path override.
 * @returns the io-duty-matrix.md path, or undefined when no sibling layout exists.
 */
export function dutyMatrixPath(env: NodeJS.ProcessEnv): string | undefined {
  const override = env.DSH_IO_DUTY_MATRIX
  if (override !== undefined && override !== '') return override
  let directory = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(directory, 'm-note', 'content', 'tech', 'ai', 'dsh', 'io-duty-matrix.md')
    if (existsSync(candidate)) return candidate
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return undefined
}

/**
 * 解析矩阵 §三 表：档位列（第 6 格）主档位 = 夜跑* 的行号集。主档位 = 截断到首个
 * 全/半角括号再剥 `*` —— 行 7（日常）的档位随注里含「前态夜跑过渡」历史词面，
 * 整格 includes 会把它误判成夜跑档（spec 钉 `row 7 ∉ night`）。
 * @param text - Full io-duty-matrix.md content.
 * @returns the row ids whose 档位 starts with 夜跑.
 */
export function dutyMatrixNightRows(text: string): Set<string> {
  const rows = new Set<string>()
  const section = text.split(/^## §三.*$/m)[1]?.split(/^## §四.*$/m)[0] ?? ''
  for (const line of section.split('\n')) {
    if (!line.startsWith('|')) continue
    const cells = line.split('|')
    const id = cells[1]?.trim() ?? ''
    if (id === '' || id === '#' || /^-+$/.test(id)) continue
    const duty = (cells[6] ?? '').split(/[（(]/)[0]?.replace(/\*/g, '').trim() ?? ''
    if (duty.startsWith('夜跑')) rows.add(id)
  }
  return rows
}

/** mtime 缓存：一次准入一次 stat，翻档/改矩阵即失效重读（零轮询零定时器）。 */
let dutyMatrixCache: {
  readonly path: string
  readonly mtimeMs: number
  readonly rows: ReadonlySet<string>
} | undefined

/**
 * 现读活矩阵的夜跑档行集（识别层）。失败 = 响亮 stderr 行 + undefined（不判）——
 * 判定层零写史（fullScanAdmission 是无副作用判定），留痕通道 = stderr。
 * @param env - Environment supplying the matrix path override.
 * @returns the live night-tier row ids, or undefined when identification failed.
 */
function nightScopedRows(env: NodeJS.ProcessEnv): ReadonlySet<string> | undefined {
  const path = dutyMatrixPath(env)
  if (path === undefined) {
    console.warn('heavy-io-gate: N2 duty matrix not found (DSH_IO_DUTY_MATRIX / sibling m-note) — 档位面不判 (识别 fail-open)')
    return undefined
  }
  try {
    const mtimeMs = statSync(path).mtimeMs
    if (dutyMatrixCache?.path === path && dutyMatrixCache.mtimeMs === mtimeMs) return dutyMatrixCache.rows
    const rows = dutyMatrixNightRows(readFileSync(path, 'utf8'))
    dutyMatrixCache = { path, mtimeMs, rows }
    return rows
  } catch (error) {
    console.warn(`heavy-io-gate: N2 duty matrix unreadable (${String(error)}) — 档位面不判 (识别 fail-open)`)
    return undefined
  }
}

/**
 * N2 命中判定 = 命令落在「现读夜跑档行」的结构映射正则上。
 * @param command - The gated command string to judge.
 * @param env - Environment supplying the matrix path override.
 * @returns the matched row id (诊断用), or undefined when no night-tier row matches.
 */
function nightScopedFormRow(command: string, env: NodeJS.ProcessEnv): string | undefined {
  // N2 匹配面外层守卫（N1 同款，lint-s1n2-pathmis-1222）：纯 staged lint 形不入
  // 档位行判定（位置参文件路径 ≠ 夜跑档命令形态）。
  if (isStagedLintForm(command)) return undefined
  const rows = nightScopedRows(env)
  if (rows === undefined) return undefined
  for (const id of rows) {
    const pattern = NIGHT_FORM_ROWS[id]
    if (pattern !== undefined && pattern.test(command)) return id
  }
  return undefined
}

/* ── 驱动形入册判定清单（driver-tier-admit-1230 · 1227 §二推荐②乙「命令先归一到
 * 脚本身份」逐项落码）──
 * 判定输入 = **驱动形**（本清单脚本身份命中，边界感知 = heavy-io-selfgate 同款先例）
 * ∧ **命令形**（NIGHT_FORM_ROWS 矩阵行正则命中）——两者合成档位命中的史录条件，
 * 不再只看驱动串裸匹配（旧行10 `/lint-chunks\.mjs/` 串匹配只作准入判定面、不作史录面）。
 * 清单基底 = `SELF_GATING_SCRIPT_PATHS`（heavy-io-selfgate 单源，keep-in-sync 面共用），
 * 按 `git grep -n "enterHeavyIoGate(" -- 'scripts/*.ts'` 实调补两员：
 *   · `scripts/restart-signal/build-stamp.ts` —— 第 7 个自闸调用方（selfgate 清单漏册
 *     面归 #heavy-bareface-gate-1202，本清单按实调补齐；其文件零接触）；
 *   · `lint-chunks.mjs` —— 全仓 lint 三片驱动（未入库形在 `.tmp/`，毕业面归
 *     #test-lint-granularity-1214；名字唯一 → 任意路径拼法同判，见下）。
 * 语义边界：清单只定「这条史录是不是驱动形」（史录面 = acquire/defer 两态 tier 字段），
 * ⛔ 不参与准入判定 —— N2/S1–S4/N1 判定语义、带数值、票口全部零动。 */
export const DRIVER_FORM_REGISTRY: readonly string[] = [
  ...SELF_GATING_SCRIPT_PATHS,
  'scripts/restart-signal/build-stamp.ts',
  'lint-chunks.mjs',
]

function escapeRegExpLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 名字唯一、无同名他物的驱动：任意路径拼法同判（`.tmp/lint-chunks.mjs` 未入库形）。 */
const DRIVER_FORM_ANY_PATH: readonly RegExp[] = [/lint-chunks\.mjs/]

/** 边界感知匹配（selfgate 同款字符类）：`scripts/x.ts` 与裸 `x.ts` 两种拼法都入判。 */
const DRIVER_FORM_MATCHERS: readonly RegExp[] = DRIVER_FORM_REGISTRY.flatMap((path) => {
  const base = path.slice(path.lastIndexOf('/') + 1)
  const names = base === path ? [path] : [path, base]
  return names.map(
    name => new RegExp(`(?:^|[\\s"'(\`])${escapeRegExpLiteral(name)}(?:\\s|$|["'\`])`, 'u'),
  )
})

/**
 * 驱动形判定：命令是否调用入册驱动脚本（驱动形入册判定清单命中）。
 * 用途 = 档位命中的史录面（acquire/defer 两态 tier 字段的驱动形条件）；⛔ 不参与准入判定。
 * @param command - The gated command string.
 * @returns true when the command invokes a registered driver script.
 */
export function isDriverFormCommand(command: string): boolean {
  return DRIVER_FORM_MATCHERS.some(pattern => pattern.test(command))
    || DRIVER_FORM_ANY_PATH.some(pattern => pattern.test(command))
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
export type AdmissionVerdict =
  | { readonly kind: 'ci' }
  | { readonly kind: 'off' }
  | { readonly kind: 'held' }
  | { readonly kind: 'refused'; readonly detail: string }
  | { readonly kind: 'nightly'; readonly signal: string; readonly detail: string }
  | { readonly kind: 'queue' }

/**
 * 单次 admission 判定的产物（admission 判一次 · driver-tier-admit-1230 · ③）：
 * 判定结论 + 档位判命中行 —— 一次判定贯穿该腿，acquire/defer 两态史录共用同一结果。
 */
export interface JudgedAdmission {
  /** 判定结论（既有 AdmissionVerdict 语义零改）。 */
  readonly verdict: AdmissionVerdict
  /**
   * 档位判命中的矩阵行号（驱动形 ∧ 行命中才非空，见 `tierRecordOf`）；
   * 判定发生在 acquire 之前（enterHeavyIoGate 先判后锁）。
   */
  readonly tier: string | undefined
}

/**
 * 档位命中的史录值（档位判前置的落史面）：驱动形（入册清单）∧ 矩阵行命中 → 行号；
 * 其余一律 undefined（不落 tier 字段 = 非驱动形/无命中行的历史行逐字节不变）。
 * ⛔ 只作史录，不参与准入判定。
 * @param command - The gated command string.
 * @param nightRow - 已判好的档位命中矩阵行（undefined = 无命中 / 识别 fail-open）。
 * @returns the tier field value, or undefined when no driver-form tier hit exists.
 */
function tierRecordOf(command: string, nightRow: string | undefined): string | undefined {
  if (nightRow === undefined) return undefined
  return isDriverFormCommand(command) ? nightRow : undefined
}

/**
 * Judge admission for one command — the single source used both by
 * `enterHeavyIoGate` and by main's staged-chain decision, so the order
 * (CI → full-cold ticket → full-scan admission → off/held passthrough)
 * exists exactly once. The freeze layer (`freezeAwareAdmission`) wraps this
 * function and holds non-exempt commands first — this order itself stays
 * frozen (heavy-freeze-1130); the full-scan insert only sits between the
 * full-cold ticket and the passthroughs, leaving their relative order intact.
 * No history writes and no throws: callers render the verdict.
 *
 * 判一次 + 档位判前置（driver-tier-admit-1230 · ②③）：本函数是**单点判定** ——
 * 矩阵行的档位判在此判一次，结果随 `JudgedAdmission` 一并带出：N2 腿复用同一结果
 * （不二次读矩阵），acquire/defer 两态史录的 tier 字段也取自这一判。返回值从裸
 * verdict 升为 `{ verdict, tier }`，判定顺序与各 kind 语义逐字零改。
 * @param command - The command string to judge.
 * @param env - Environment supplying CI / ticket / passthrough settings.
 * @returns the judged admission (verdict + tier hit) with the ticket detail when refused.
 */
async function admissionVerdict(command: string, env: NodeJS.ProcessEnv): Promise<JudgedAdmission> {
  // CI = 授权环境：全量检查是 CI 本职，一律透传（token 不适用）。
  if (env.CI === 'true') return { verdict: { kind: 'ci' }, tier: undefined }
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
    if (!ticket.ok) return { verdict: { kind: 'refused', detail: ticket.detail }, tier: undefined }
  }
  // 档位判前置（driver-tier-admit-1230 · ②）：矩阵行在本点判一次 —— 早于任何
  // acquire（enterHeavyIoGate 先判后锁），结果同时喂 N2 腿与史录 tier（判一次）。
  const nightRow = nightScopedFormRow(command, env)
  // full-scan admission（heavyio-admit-gate-1214 · 母判据 §十一 S1–S4）：内容
  // 准入同样置于 off/held 透传之前——与全-冷同款教训（leaked bypass env ≠
  // 授权）。冻结三件的相对序不变，此处只在全-冷与透传之间插入一节。
  const scan = await fullScanAdmissionJudged(command, env, nightRow)
  if (scan !== undefined) return { verdict: scan, tier: tierRecordOf(command, nightRow) }
  const reason = passthroughReason(env)
  if (reason !== undefined) return { verdict: { kind: reason }, tier: undefined }
  return { verdict: { kind: 'queue' }, tier: tierRecordOf(command, nightRow) }
}

/**
 * Dedupe keys for freeze observations (process-scoped): one `freeze-pass`
 * line per exempt command, one `freeze-state-error` alarm per state file and
 * one `freeze-legacy-plaintext` alarm per state file — a hold loop polls every
 * ~2s and must not flood the history log.
 */
const freezePassLogged = new Set<string>()
const freezeStateErrorLogged = new Set<string>()
const freezeLegacyPlaintextLogged = new Set<string>()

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
 * @returns the ordinary judged admission (verdict + tier hit) once frozen state no longer applies.
 * @throws On hold timeout: `heavy-io-gate:`-prefixed message (exit 2 on the
 *   CLI paths, propagates non-zero in-process) — never a silent success.
 */
async function freezeAwareAdmission(command: string, env: NodeJS.ProcessEnv): Promise<JudgedAdmission> {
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
    if (freeze.state.legacyPlaintextRefused === true && !freezeLegacyPlaintextLogged.has(stateFile)) {
      freezeLegacyPlaintextLogged.add(stateFile)
      recordHistory(history, 'freeze-legacy-plaintext', command, { detail: freeze.state.detail, stateFile })
      try {
        process.stderr.write(
          `heavy-io-gate: FREEZE STATE CARRIES A LEGACY PLAINTEXT PASSWORD — refused, fail-closed (reading it grants nothing): ${stateFile}\n`
          + '  rotate to thawPasswordHash + thawPasswordSalt (scrypt), or delete the file to thaw. '
          + 'Non-exempt commands keep holding.\n',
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
        + `  thaw = delete ${stateFile} · one-shot pass = DSH_HEAVY_IO_THAW=<rotated password, human-held — the file stores only its hash> · `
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
          + `  thaw = delete ${stateFile} · password = DSH_HEAVY_IO_THAW=<rotated password, human-held — the file stores only its hash> · `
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
  /**
   * 已判一次的 admission 结果（admission 判一次 · driver-tier-admit-1230 · ③）：
   * 包装形 `main` 在 stage-chain 决策点已对同一命令判过一次，带进来 = 本腿沿用
   * 那次判定、不再二判（一次判定贯穿该腿）；缺省 = 本函数内判一次（self-gate 直调形）。
   * 两种形都先判后锁 —— 判定恒发生在 acquire 之前。
   */
  readonly preAdjudged?: JudgedAdmission
}

/**
 * Queue for the machine-wide heavy lock and hold it until the lease is released.
 * Pure queue (2026-11-12 定稿): no wait bound, no fail-open — a waiter polls
 * until every live holder has released; only a dead owner breaks early.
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
  // admission 判一次（driver-tier-admit-1230 · ③）：preAdjudged 在场 = 本腿沿用
  // main 入口那次判定（不二判）；缺省 = 在此判一次。两形都先判后锁 —— 判定恒在
  // acquire 之前（档位判前置 · ②），tier 结果随判定带出、供 defer/acquire 两态史录。
  const judged = options.preAdjudged ?? await freezeAwareAdmission(command, env)
  const verdict = judged.verdict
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
  if (verdict.kind === 'nightly') {
    // q5 裁定 = 转 nightly 队列（append-only，排队无取消）：落账 + 响亮 defer，
    // 绝不静默跳过——命令不跑是设计，账上留痕是义务。
    // 件3 · 白天 N1 续杯止血（nightqueue-lockchain-0101）：同 mergeKey × 同 cwd 已有
    // 未消费行 → **不重复 append**（auto-build 白天每 4–6 min 一圈被 defer 就 append 一条
    // 同命令 = 无限续杯，`scripts/build.ts --scope shard` 累 140 行即此形）。`nightly-defer`
    // 行照记 + `dedup=1` 字段留痕（⛔ 不新增行型），defer 账一条不少。
    const queue = nightlyQueuePath(env)
    const dedup = nightlyQueueHasRow(queue, command, process.cwd())
    if (!dedup) {
      try {
        appendFileSync(queue, `${JSON.stringify({
          ts: new Date(fullScanNowMs(env)).toISOString(),
          signal: verdict.signal,
          detail: verdict.detail,
          command,
          cwd: process.cwd(),
        })}\n`)
      } catch {
        // fail-open: the history line below already carries the defer.
      }
    }
    recordHistory(historyFile(env), 'nightly-defer', command, {
      signal: verdict.signal,
      detail: verdict.detail,
      queue,
      ...(dedup ? { dedup: 1 } : {}),
      // 档位命中随 defer 落史（驱动形 ∧ 行命中才带；判定在 acquire 前已一次判好）。
      ...(judged.tier !== undefined ? { tier: judged.tier } : {}),
    })
    throw new Error(
      `heavy-io-gate: full-scan command deferred to the nightly window (${verdict.signal}): ${command}\n`
      + `  ${verdict.detail}\n`
      + `  queued append-only (no cancel op): ${queue}\n`
      + '  options: run inside 05:00-07:00 · issue a fullcheck ticket '
      + '(python scripts/dsh/fullcheck-ticket-issue.py --reason "…", TTL 300s) · '
      + 'split into a whitelisted form (typecheck:split / build:check-split / --shard / lint chunks).\n',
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
  // P1/P2 计量与票粒度（heavy-io-timeslice-1220）：一任务一票，pid 仅兜底。
  const streamId = resolveStreamId(env, options)
  const previousHeld = env === process.env ? process.env.DSH_HEAVY_IO_HELD : undefined
  await waitForHeavyIoLock(directory, command, env, options, judged.tier)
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
  // 分片钟（P1/P2）：每次 yield 归零；连续持闸钟 = acquiredAt（预算 N 用）。
  let quantumStartedAt = acquiredAt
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
    // P1 计量（heavy-io-timeslice-1220 判据②：只记账，零行为）：单片时长 =
    // 本分片（上次 yield/拿到锁 → 现在），正常跑完 / 超时强杀两种结局都记；
    // heldMs 是连续持闸（预算 N 的账），两者在 P2 预算内会不同。
    recordShard(env, {
      streamId,
      command: currentCommand,
      durMs: Date.now() - quantumStartedAt,
      ending: shardEndingOf(reason),
    })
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
      // P2 时间片预算（heavy-io-timeslice-1220 §3.1/§3.5）：本片跑完先记账；
      // 连续持闸累计**未到 N** → 继续持闸（不放锁、不回队、不重新登记），
      // **到 N 才让位**（release → 回队尾 → 轮转下一位）——按次轮转 → 按时段轮转。
      const nowMs = Date.now()
      if (nowMs - acquiredAt < timesliceBudgetMs(env)) {
        recordShard(env, {
          streamId,
          command: currentCommand,
          durMs: nowMs - quantumStartedAt,
          ending: 'done',
        })
        currentCommand = nextCommand
        quantumStartedAt = nowMs
        return
      }
      // 预算尽：本片随 relinquish 记账（正常收口）→ 回队尾重新排队。
      await relinquish('正常收口')
      currentCommand = nextCommand
      // 同腿复用入口那次档位判（一次判定贯穿该腿 —— 不二次判、tier 随腿带过）。
      await waitForHeavyIoLock(directory, nextCommand, env, options, judged.tier)
      if (env === process.env) process.env.DSH_HEAVY_IO_HELD = '1'
      acquiredAt = Date.now()
      quantumStartedAt = acquiredAt
      held = true
    },
  }
}

/**
 * Wait until the lock directory is free (or its owner is dead), then take it —
 * via the fair queue: register one entry, and only when elected head attempt
 * the `mkdir` (heavy-io-stage-split-1129).
 * A queue we cannot write or read degrades to the plain arrival race (the
 * pre-queue semantics), never to a blocked gate.
 * Records acquire / waiting / tier1-hold / stale-break / nudge transitions to the history log.
 * @param directory - Lock directory path.
 * @param command - The gated command, reported to waiters and the log.
 * @param env - Environment supplying poll interval, nudge and history overrides.
 * @param options - Stage-declaration fields forwarded to the owner record.
 * @returns the acquire timestamp (ms).
 */
async function waitForHeavyIoLock(
  directory: string,
  command: string,
  env: NodeJS.ProcessEnv,
  options: HeavyIoGateOptions = {},
  // 档位判命中行（入口一次判定的产物，随腿带入）：acquire 行的 tier 字段 =
  // 判定发生在 acquire 之前的落史证明（档位判前置 · driver-tier-admit-1230 · ②）。
  tier: string | undefined = undefined,
): Promise<number> {
  const history = historyFile(env)
  const pollMs = Number(env.DSH_HEAVY_IO_POLL_MS ?? DEFAULT_POLL_INTERVAL_MS)
  const nudgeRaw = Number(env.DSH_HEAVY_IO_NUDGE_MS ?? DEFAULT_NUDGE_HOLD_MS)
  const nudgeMs = Number.isFinite(nudgeRaw) && nudgeRaw >= 0 ? nudgeRaw : DEFAULT_NUDGE_HOLD_MS
  const streamId = resolveStreamId(env, options)
  const queueDir = queueDirectory(env, directory)
  const entryId = await registerQueueEntry(queueDir, { streamId, command, ticket: resolveTicket(env) })
  const nudgedHolders = new Set<number>()
  const startedAt = Date.now()
  let waitingLoggedAt = 0
  let tier1LoggedAt = 0
  for (;;) {
    // 档1 黄（freeze-phase3-1202, §6.6.6 C 案回执 `yellow-landing-4`）：信号在场 =
    // 下一段不放行（闸级段边界协作停——本函数是 admission 与 staged 每组重入的
    // 唯一共同缝，一处挂点全覆盖）。信号 = watcher 的持续判据（<1600M 满 30s 写 /
    // ≥1600M 满 30s 删），与闸自身的读数无关（heavyio-floor-retire-1207 起闸不读
    // 内存，水位管理全归冻结）：读 = existsSync 廉价、零 spawn；无信号 = 常态直通
    // （既有 spec 零回归）。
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
    // P4（heavy-io-timeslice-1220，D1=A）：欠构建产物腿在队时优先得头名，
    // 胜出方记 `jump` 留痕（判据 5：一条 grep 列出当日全部插队）。
    // heavyio-priority-ticket-1223 起谓词**认票不认字面**：优先类 = entry 带
    // 身份票（`DSH_HEAVY_IO_STREAM` 在场），命令字符串不参与判定。
    let isHead = true
    let jump: { bypassed: number; fairEntryId: string } | undefined
    if (entryId !== undefined) {
      const election = electHead(
        await listQueueEntries(queueDir),
        await readLastServed(queueDir),
        isPriorityTicketedEntry,
      )
      isHead = election.head === undefined || election.head.entryId === entryId
      jump = election.jump
    }
    if (isHead && await acquireHeavyIoLock(directory, command, options) !== undefined) {
      if (entryId !== undefined) {
        await markServed(queueDir, streamId)
        await removeQueueEntry(queueDir, entryId)
      }
      // 插队留痕（沿 #passthrough-audit-1124 口径：优先通道必须可审）。
      if (jump !== undefined && jump.fairEntryId !== entryId) {
        recordHistory(history, 'jump', command, { reason: '欠构建产物腿', bypassed: jump.bypassed })
      }
      // P1 计量（heavy-io-timeslice-1220 判据②：只记账，零行为）：单轮排队
      // = 一次登记→拿锁（startedAt 落在 registerQueueEntry 之后）。
      recordWait(env, { streamId, command, waitMs: Date.now() - startedAt })
      recordHistory(history, 'acquire', command, tier !== undefined ? { tier } : {})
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
        // P1 计量（heavy-io-timeslice-1220 判据②：只记账，零行为）：死者进程
        // 已不在、没有自己的 release 路径，最后一片由发现者补记——stale-break
        // 属被杀类结局（同时落 alert-inbox 骨架）；streamId 无主记录 → pid 兜底。
        recordShard(env, {
          streamId: `pid-${String(heldForLog.pid)}`,
          command: heldForLog.command,
          durMs: holderAgeMs,
          ending: 'killed',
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
  /** Set when the regime 单片上限 killed a stage: release carries `reason=超时`. */
  capKilled: boolean
}

/**
 * Execute a declared stage chain (heavy-io-stage-split-1129): one lock hold per
 * atomic group, release + re-queue between groups, so other jobs insert at the
 * boundaries — **unless the regime budget N still covers the continuous hold**
 * (heavy-io-timeslice-1220 P2 §3.5: 按 N 让位，不按片让位；`budget=0` = 每组
 * 回队 = 旧按片语义). Every stage appends a `stage` observation line (name /
 * global idx / group); a non-zero stage stops the chain with its own exit code
 * because stage order carries dependencies, and the regime 单片上限 S may kill
 * that stage first (P3: die line `path=timeout reason=shard-cap` + release
 * `reason=超时`; S=0 本期默认不杀). The owner record keeps the ORIGINAL
 * aggregate command (family stability for the watchdog) while acquire/release
 * history lines carry each stage's command.
 * @param plan - The resolved declaration (≥1 stage).
 * @param originalCommand - The pre-expansion command recorded in owner.json.
 * @param env - Gate environment (lock / history / queue / nudge settings).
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
  const capMs = resolveRegimeThresholds(env).shardCapMs
  let position = 0
  let lease: HeavyIoLease | undefined
  const releaseCurrent = async (): Promise<void> => {
    const current = lease
    lease = undefined
    state.lease = undefined
    await current?.release(state.capKilled ? '超时' : undefined)
  }
  try {
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index]
      if (group === undefined) continue
      const leader = group[0]
      if (leader === undefined) continue
      // 首组 / 上一边界已放锁（yieldStage 的预算尽分支或 passthrough）→ 排队重拿。
      if (lease === undefined) {
        lease = await enterHeavyIoGate(leader.cmd, env, {
          declared: true,
          staged: true,
          ownerCommand: originalCommand,
        })
        state.lease = lease
      }
      for (const stage of group) {
        position += 1
        recordHistory(historyFile(env), 'stage', stage.cmd, {
          name: stage.name,
          idx: `${String(position)}/${String(total)}`,
          group: stage.group ?? 'single',
        })
        const shard = await runShard(stage.cmd, env, capMs, (spawned) => { state.child = spawned })
        if (shard.capKilled) {
          state.capKilled = true
          const { freeMb, floorMb } = memorySnapshot(env)
          recordDie(env, 'exit', stage.cmd, {
            path: 'timeout',
            reason: 'shard-cap',
            capMs,
            shardMs: shard.shardMs,
            freeMb,
            floorMb,
          })
        }
        if (shard.code !== 0) return shard.code
      }
      // 组边界 = 分片边界：**统一走 `yieldStage`**（P2 §3.5 预算判定的唯一落点）——
      // 预算内：记本片账、继续持锁不回队；预算尽：release → 回队尾 → 按下一组
      // leader 重拿（budget=0 恒走此支 = 按片轮转旧语义）。末组不 yield，直接放锁。
      if (index === groups.length - 1) {
        await releaseCurrent()
        continue
      }
      const nextLeader = groups[index + 1]?.[0]
      if (lease !== undefined && nextLeader !== undefined) {
        await lease.yieldStage(nextLeader.cmd)
      }
    }
    return 0
  } finally {
    // 提前 return（失败片）/ 抛出都必须放锁；幂等，已放则为空操作。
    await releaseCurrent()
  }
}

/**
 * Run a staged chain as the CLI main path: signal handling, death records and
 * the admission-refusal exit parity of the single-shot path (message without a
 * stack, exit 2 — the queue for that group was never entered).
 * @param plan - The resolved declaration (≥1 stage).
 * @param originalCommand - The pre-expansion command (audit + nudge wording).
 */
async function runStagedMain(plan: StagePlan, originalCommand: string): Promise<void> {
  const state: StagedRunState = { lease: undefined, child: undefined, signalled: false, capKilled: false }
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
    // cap-kill 的权威死因行已在杀时写（`exit path=timeout reason=shard-cap`），
    // 与信号处理器同款：不追加一条 path=normal 双记。
    if (!state.signalled && !state.capKilled) {
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', originalCommand, { path: 'normal', exitCode: code, freeMb, floorMb })
    }
  } catch (error) {
    const message = (error as Error).message
    if (message.startsWith('heavy-io-gate:')) {
      process.stderr.write(`${message}\n`)
      process.exit(2)
    }
    if (!state.signalled && !state.capKilled) {
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', originalCommand, { path: 'spawn-error', error: message, freeMb, floorMb })
    }
    throw error
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await state.lease?.release(state.capKilled ? '超时' : undefined)
  }
}

export async function main(): Promise<void> {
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
  // admission 判一次（driver-tier-admit-1230 · ③）：这里就是本腿的**单点判定** ——
  // 结果直接传给 enterHeavyIoGate（preAdjudged），包装形不再二判（旧行为 = main 判
  // 一次 + enter 再判一次 = 同命令双判）；staged 链各段 leader 进闸时判各自的段命令
  // （异命令 = 各判一次，非重复）。
  let judged: JudgedAdmission
  try {
    judged = await freezeAwareAdmission(command, process.env)
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    process.exit(2)
  }
  if (plan.stages.length > 0 && judged.verdict.kind === 'queue') {
    await runStagedMain(plan, command)
    return
  }
  let lease: HeavyIoLease | undefined
  try {
    lease = await enterHeavyIoGate(command, process.env, { declared: plan.declared, preAdjudged: judged })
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
  // P3 单片上限（heavy-io-timeslice-1220）：cap-kill 的权威死因行在杀时写，
  // 正常 exit 行不双记（与 signalState 同款对象属性写法，避 oxlint 收窄误报）。
  const killState = { capKilled: false }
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
    const capMs = resolveRegimeThresholds(process.env).shardCapMs
    const shard = await runShard(command, process.env, capMs, (spawned) => { child = spawned })
    if (shard.capKilled) {
      killState.capKilled = true
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', command, {
        path: 'timeout',
        reason: 'shard-cap',
        capMs,
        shardMs: shard.shardMs,
        freeMb,
        floorMb,
      })
    }
    process.exitCode = shard.code
    if (!signalState.signalled && !killState.capKilled) {
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', command, { path: 'normal', exitCode: shard.code, freeMb, floorMb })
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
    await lease.release(killState.capKilled ? '超时' : undefined)
  }
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) await main()

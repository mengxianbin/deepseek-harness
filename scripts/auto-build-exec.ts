/**
 * Auto-build executor — THE single build executor of the machine
 * (build-dispatch-single-source ①⑤, 2026-11-13; design:
 * m-note `content/tech/ai/dsh/build-dispatch-exec-1113.md`).
 *
 * Usage (tsx entry, cwd = the tree it builds):
 *
 *     node <harness>/node_modules/tsx/dist/cli.mjs <harness>/scripts/auto-build-exec.ts
 *
 * Everything that used to make the HOST one of two dispatchers now lives
 * here, in exactly one process at a time:
 *
 * 1. **Single instance = kernel handle for the whole execution period.** A
 *    Windows named pipe (`\\.\pipe\dsh-auto-build-exec-<rootHash>`) is held
 *    from before the re-judgment until after the build and journal flush; a
 *    second instance's `listen` fails `EADDRINUSE` and it journals
 *    `single-instance busy` and exits directly (0 — benign: someone is already
 *    doing the work). A dead holder's pipe is released by the kernel, so there
 *    is no stale heuristic to race (and no cold-start double-spawn window:
 *    2026-11-09 storm 洞① by construction). Per-tree name: parallel trees
 *    never contend with each other. This is NOT the heavy-io gate's business —
 *    the gate queues many initiators (纯排队串行, 2026-11-13), this handle
 *    enforces executor uniqueness; the two layers do not duplicate each other.
 * 2. **Re-judge, payload-free.** The kick (host token / watchdog tick /
 *    human run) carries nothing; this process re-reads the state machine's own
 *    collected judgment (`collectRestartSignal`, the offhost collector's single
 *    source) — N kicks = N re-reads of the same latest judgment. Stale or
 *    missing state → `judge-unavailable` LOUD, exit 2, the next watchdog tick
 *    retries; never a guess.
 * 3. **Stability window then ONE gated build.** `stableMs` (default 15s) of
 *    unchanged judgment facts before dispatch — a source still being edited
 *    defers (`defer unstable`) instead of building a half-edited tree. The
 *    build is the two-leg command (`build:artifacts` then `build:check-split`):
 *    artifacts first (stamps + bundles, gate-wrapped single quantum), then the
 *    check face as the 32-quantum split driver under its own gate lease
 *    (auto-build-check-split-1201) — each leg serializes machine-wide through
 *    the gate; no lock pre-probe here — the gate's queue is the coordination
 *    (协调不重复造).
 * 4. **Linked leg account follows execution authority** (裁决档 件①;
 *    fire-preclaim-1207 根修 = 中间态预记账): the pre-claim books
 *    `outcome=building` BEFORE the run (a killed build still lands in cooldown
 *    — the cooldown predicate covers `building` too), the terminal failure
 *    writes `failed` + `failures+1` + `failedAt` AFTER the `linked-build-failed`
 *    journal line, and the success/failure/stall updates and the four journal
 *    texts (`linked-build repo=` / `-failed` / `-done` / `-stall`, verbatim
 *    from the watchdog — the linked lamp's regex reads them, plus
 *    `linkedBuild` seat compatibility) all moved here from m-note's
 *    `build-watchdog.py`, which now judges and kicks only. The account file is
 *    read-modify-written under its own short mkdir lock (the watchdog still
 *    writes `driftLogged`, its episode dedup — field-partitioned, see design
 *    §七 偏差 5).
 * 5. **Failout + heartbeat + seq journal.** Stdio is captured to files (fd
 *    redirection, not pipes — a pipe dying with us must not fail a live
 *    build), a non-zero exit folds both tails into ONE `build-failed` line
 *    (a heavy-io gate DEFER — exit 2 plus the gate's marker — never ran the
 *    build at all: it lands `build-defer` instead and the run still exits 0,
 *    auto-build-exit2-defer-1217), exit 0 stays silent; for the WHOLE
 *    execution period a `heartbeat` line
 *    lands every `heartbeatMs` (⑤③ — the kernel handle defines the period);
 *    every line rides the shared seq protocol (⑤) as `[exec]`.
 *
 * 6. **Failed-branch version anchor** (build-fail-version-anchor-1209): past
 *    the failure cooldown the BUILD_FAILED branch compares the failure
 *    record's `sStart` against the live capture — unchanged content defers
 *    with a journal line instead of rebuilding the same failure. A
 *    killed/oom failure form, unreadable state, or a moved toolchain falls
 *    open to the retry; `rebuild.force` beside the record is the one-shot
 *    manual force-rebuild exit.
 *
 * Exit codes: `0` ran / deferred / another instance owns it · `1` a build
 * failed (own or linked) · `2` judgment (or cohort) unavailable — loud.
 *
 * Seams (tests substitute all of it): `collect`, `launch`, `runCaptured`,
 * `listCohort`, `acquireInstance`, marker probes, `journal`, `warn`, clock.
 * Environment: `DSH_AUTO_BUILD_STABLE_MS`, `DSH_AUTO_BUILD_HEARTBEAT_MS`, and
 * `DSH_RESTART_SIGNAL_STATE` — an isolation seam that points the re-judgment at
 * an alternate collector state file (spec/E2E only; production never sets it,
 * so `~/.dsh` stays the single state face).
 * @module auto-build-exec
 */
import { spawn, spawnSync } from 'node:child_process'
import type { SpawnOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { withDirLock } from '../packages/client/ui-settings-general/src/dir-lock.ts'
import { defaultAutoBuildJournalLine, clearAutoBuildRefusal, writeAutoBuildRefusal } from '../packages/client/ui-settings-general/src/auto-build-journal.ts'
import { readBuildingCapture } from '../packages/client/ui-settings-general/src/build-start-liveness.ts'
import { collectRestartSignal, type RestartSignalJudgment } from '../packages/client/ui-settings-general/src/restart-signal.ts'
import { defaultRepositoryRoot } from '../packages/client/ui-settings-general/src/restart-stamp.ts'
import { captureFaceHashes } from './restart-signal/build-stamp.ts'
import { currentToolchain, readFailedStamp, type FaceHashes } from './restart-signal/manifest.ts'
import { recordLease } from './heavy-io-timeslice.ts'
import { fullScanNowMs, inNightlyWindow, nightlyQueuePath } from './heavy-io-gate.ts'

/** Gitignored directory holding the per-tree build markers. */
const STAMP_DIR = '.dsh-build'

/** Build-failure record (the state machine reads it; the executor gates on its age). */
const FAILURE_FILE = 'restart-stamp.failed.json'

/** One-shot manual force-rebuild exit (build-fail-version-anchor-1209): a human
 * writes this sentinel beside the failure record to bypass the failed branch's
 * content-unchanged skip exactly once; the anchor consumes it on sight. */
const FORCE_FILE = 'rebuild.force'

/** Own baseline manifest (INIT cause-split defense). */
const MANIFEST_FILE = 'restart-stamp.json'

/** Build stdout capture file inside the stamp directory (failout). */
export const STDOUT_CAPTURE_FILE = 'auto-build.stdout.tmp'

/** Build stderr capture file inside the stamp directory (failout). */
export const STDERR_CAPTURE_FILE = 'auto-build.stderr.tmp'

/** auto-build-leg-rejudge-1216: pending marker a busy-rejected rejudge request
 *  leaves behind — pure audit trail, zero admission semantics. The rejecting
 *  run writes it; the next run that actually acquires the period honors it
 *  (journal + consume) before re-judging, so 「被拒的复判请求在管线结束后补判」
 *  is a visible, dated account line instead of interleaved log noise. */
export const REJECTED_REJUDGE_FILE = 'auto-build.rejected.json'

/** Bytes of each captured stream kept in a `build-failed` journal line. */
const FAILURE_TAIL_BYTES = 4 * 1024

/** Rolling cap per captured stream held in memory for the linked leg. */
const LINKED_CAPTURE_CAP_BYTES = 1024 * 1024

/** Journal tail folded from a failed linked build (watchdog口径 verbatim). */
const LINKED_JOURNAL_TAIL_CHARS = 1500

/**
 * Default build command: the shard-form artifacts leg (`build:artifacts:shard` =
 * `build.ts --scope shard` — artifacts gate graph under the分片 form, sink
 * self-held, one lock quantum per gate boundary, artifacts-shard-run-1222), then
 * the split check face (`build.ts --scope check-split` — sink self-held, 32
 * quanta with yieldStage between them). Two gate invocations = two lock quanta
 * groups, the same release/queue boundary the umbrella stage chain used; the
 * check leg no longer runs host/client full aggregates in one long hold (that
 * hold was the floor-tier kill loop, auto-build-check-split-1201). The check
 * leg is untouched by artifacts-shard-run-1222 (check-split face =
 * #checksplit-band-1222).
 */
const DEFAULT_BUILD_COMMAND = 'pnpm run build:artifacts:shard && pnpm run build:check-split'

/**
 * 身份票（heavyio-priority-ticket-1223）：executor 给**自建腿**与 **linked 腿**的
 * spawn env 注入 `DSH_HEAVY_IO_STREAM` —— 闸据此把该腿登记成带票 entry，P4 选举
 * 谓词认票得优先类（欠构建产物腿原意，D1=A）。两腿各注入一次 ⇒
 * `grep -c DSH_HEAVY_IO_STREAM scripts/auto-build-exec.ts` ≥ 2。
 * ⛔ 不往命令字面里加任何 build 字面：谓词不认字面，认票。
 * 夜窗让位（nightqueue-lockchain-0101 件1）：两处注入改走 `nightAwareStreamTicket()` ——
 * 夜窗 [05:00,07:00) 给**空票**（= 无票，公平轮转）、白日给本常量；词面仍在 ⇒ 上句 ≥2 照旧。
 */
const AUTO_BUILD_STREAM_TICKET = 'auto-build-exec'

/**
 * Default linked build command (autobuild-linked-leg-daily-1224 甲案): the
 * dsh-web stage split, in package.json order — first every workspace package
 * except the aggregate meta-package (the `build:stage-packages` body, verbatim
 * from dsh-web `package.json`), then the aggregate stage key (the ONLY stage
 * whose script carries the `build-stamp.mjs` wrapper — so the manifest `time`
 * moves LAST, after the packages it bundles were rebuilt; the stall reading
 * at ⑥ then sees a stamping build instead of `linked-build-stall`).
 *
 * Why not the `pnpm run build:stage-*` KEY form (same scripts, one hop): the
 * gate classifies the command STRING, a key carries no `--filter` literal, so
 * it lands the `key:build:stage-packages` band — whose probe pool is violated
 * (p95 2045MB > 1331.2, read 2026-12-24) and S2 defers it back to the nightly
 * window. The inlined body exposes `--filter` → FULL_SCAN_WHITELIST
 * 'filter-single' → `fullScanForm` = null (no S1 family, no S2 band opinion),
 * and no N1/N2 backstop row matches → daytime-runnable through the ordinary
 * queue. The old `pnpm build` whole-run key hit FULL_SCAN_FAMILIES 'build' →
 * S3 defer outside [05:00,06:00) on every daytime attempt (2026-12-23 实录
 * `auto-build.log:1199` + 660× `linked-skip` after the defer kept the anchor).
 *
 * ⛔ Keep the body byte-identical to dsh-web's `build:stage-packages` script —
 * that package.json is the source of truth for the split; this constant only
 * inlines it because the gate never sees through a pnpm key to its body.
 */
const DEFAULT_LINKED_COMMAND = 'pnpm -r --workspace-concurrency=2 --filter=!@linxin666/dsh-web-all build && pnpm run build:stage-aggregate'

/** Failure cooldown mirrored from the watchdog judgment (10 min after a fail). */
const FAILURE_COOLDOWN_MS = 10 * 60_000

/** Default stability window (design §四, unchanged from the old dispatcher). */
const DEFAULT_STABLE_MS = 15_000

/** Default heartbeat cadence while the execution period is held (⑤③). */
const DEFAULT_HEARTBEAT_MS = 60_000

/** Failures at/above which the give-up seat (`连败待人工`) is booked while the
 * source is unchanged — **0** (user ruling 2026-12-01: 「give up 阈值，我建议 0…
 * 构建条件 从来不应该是 次数，而是 待构建的 内容 变了」): any failure with an
 * unchanged HEAD parks the tree as give-up; a source change un-parks it. */
const LINKED_GIVEUP_AT_FAILURES = 0

/** Per-tree linked account file (schema kept; writers = this executor + the
 * watchdog's `driftLogged` dedup field, serialized by {@link LINKED_STATE_LOCK}). */
const LINKED_STATE_FILE = 'linked-build-state.json'

/** mkdir lock serializing every read-modify-write of the linked account. */
const LINKED_STATE_LOCK = 'linked-build-state.lock'

const LINKED_COOLDOWN_BASE_MS = 10 * 60_000
const LINKED_COOLDOWN_MAX_MS = 60 * 60_000

function envMillis(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return Math.max(parsed, min)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Separator-insensitive repository comparison (watchdog口径). */
function normalizeRepository(repository: string): string {
  return repository.replace(/\\/g, '/').replace(/\/+$/, '')
}

/** A child-process seam over one build spawn: terminal close and error. */
export interface ExecChild {
  on(event: 'error', listener: (error: Error) => void): void
  on(event: 'close', listener: (code: number | null) => void): void
}

/** Own-build launcher seam (the old dispatcher's seam, moved here). */
export type BuildLauncher = (commandLine: string, options: SpawnOptions) => ExecChild

/** Captured run result for the linked leg (watchdog `subprocess.run` mirror). */
export interface CapturedRun {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** One cohort row as `signal-cli --list-cohort` answers it. */
export interface CohortEntry {
  readonly repository?: unknown
  readonly manifest?: unknown
  readonly current?: unknown
}

/** One tree's seat of the linked account (schema mirrors the Python writer;
 * fields are mutable because the executor's RMW mutates one seat in place). */
export interface LinkedRepoState {
  failures?: number
  lastAttemptAt?: string | null
  outcome?: string | null
  /** Terminal-failure write time (fire-preclaim-1207 根修): set together with
   * `outcome='failed'`, nulled by the in-flight pre-claim (`building`) and by
   * success/stall zeroing — invariant `outcome==='failed' ⇔ failedAt!=null` for
   * accounts written by this executor. The watchdog hook's dedup token binds
   * THIS terminal moment (not the attempt start); pre-fix accounts lack the
   * field and fall back to `lastAttemptAt`. */
  failedAt?: string | null
  stall?: { readonly manifestTime: string } | null
  driftLogged?: unknown
  /** git HEAD at the last failed attempt (pre-claim writes it; every success
   * / stall zeroing clears it) — the alignment gate compares against this. */
  lastFailedHead?: string | null
  /** `'unknown'` while the git read itself fails: build dispatch is parked
   * (git is the prerequisite of any version-correct build) and the lamp face
   * may read this seat for its red. Cleared on the next readable HEAD. */
  align?: string | null
  /** Give-up seat (`连败待人工`): failures over {@link LINKED_GIVEUP_AT_FAILURES}
   * while the source is unchanged; a source change un-parks it. */
  giveUp?: boolean
}

/** The linked account document. */
export interface LinkedState {
  readonly version?: number
  readonly repos?: Record<string, LinkedRepoState>
}

/** The single-instance lease: holds the kernel handle for the execution period. */
export interface InstanceLease {
  /** Release the handle (kernel object disappears — a dead holder's too). */
  release: () => Promise<void>
}

/** Injection seams for one executor run. */
export interface AutoBuildExecOptions {
  /** Tree to judge and build; defaults to this script's own tree. */
  readonly repositoryRoot?: string
  /** Stamp directory; defaults to `<root>/.dsh-build`. */
  readonly stampDirectory?: string
  /** Fresh judgment source; defaults to the collector state file. */
  readonly collect?: () => Promise<RestartSignalJudgment>
  /** Own-build launcher; defaults to a hidden shell spawn with fd capture. */
  readonly launch?: BuildLauncher
  /** Linked-build runner (captured output); defaults to a piped shell spawn. */
  readonly runCaptured?: (commandLine: string, options: SpawnOptions) => Promise<CapturedRun>
  /** Cohort reader; defaults to `signal-cli --list-cohort` (DSH_HOME pinned). */
  readonly listCohort?: () => Promise<readonly CohortEntry[]>
  /** Git HEAD reader for the alignment gate; defaults to `git rev-parse HEAD`
   * in the linked tree (throw = unreadable, parked loudly — never guessed). */
  readonly readGitHead?: (repository: string) => string
  /** Single-instance acquire; defaults to the per-tree named pipe. */
  readonly acquireInstance?: () => Promise<InstanceLease | undefined>
  /** INIT in-flight probe; defaults to the O-1103 liveness read. */
  readonly buildingMarker?: () => boolean
  /** INIT cause-split probe: own manifest present? */
  readonly ownBaseline?: () => boolean
  /** Age of the failure marker in ms; `undefined` = marker absent. */
  readonly failedMarkerAgeMs?: () => number | undefined
  /** Live source stamps for the failed-branch version anchor
   * (build-fail-version-anchor-1209); defaults to this tree's capture — the
   * same capture a build's opening step records. `undefined` (or a throw) =
   * stamps unavailable → the anchor fails open to the retry. */
  readonly currentFaceHashes?: () => FaceHashes | undefined
  /** Own build command; defaults to the gate-wrapped umbrella build. */
  readonly command?: string
  /** Working-tree dirty probe (P2 拒建, prod-version-mgmt-1211); defaults to
   * `git status --porcelain` in this tree (any output = dirty; ignored files
   * never count). A throw fails open to clean — an unreadable git must not
   * wedge the build leg; the dirty gate only ever refuses, never enables. */
  readonly worktreeDirty?: () => boolean
  /** Linked build command (run inside the linked tree); defaults to
   * {@link DEFAULT_LINKED_COMMAND} — the dsh-web stage split (甲案, see the
   * constant's doc: the whole-run `pnpm build` key was S3-deferred on every
   * daytime attempt). */
  readonly linkedCommand?: string
  /** Stability window in ms (0 disables); default 15s. */
  readonly stableMs?: number
  /** Heartbeat cadence in ms; default 60s. */
  readonly heartbeatMs?: number
  /** Journal sink (seq protocol, `[exec]`); must expose `flush` in production. */
  readonly journal?: ((line: string) => void) & { readonly flush?: () => Promise<void> }
  /** Loud sink; defaults to one stderr line. */
  readonly warn?: (message: string) => void
  /** Clock; defaults to `Date.now`. */
  readonly now?: () => number
  /** Line sink for operator-facing stdout (tests capture/quiet it). */
  readonly say?: (line: string) => void
}

/* ── ① single instance: kernel handle (Windows named pipe) ───────────────── */

/** Per-tree instance name: parallel trees never contend with each other. */
export function instanceNameFor(repositoryRoot: string): string {
  const digest = createHash('sha1').update(normalizeRepository(repositoryRoot)).digest('hex').slice(0, 12)
  return `dsh-auto-build-exec-${digest}`
}

function pipePathFor(repositoryRoot: string): string {
  const name = instanceNameFor(repositoryRoot)
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`)
}

/**
 * Take the per-tree single-instance kernel handle (design §三.1).
 * Windows: a named pipe server — the kernel object exists exactly while this
 * process holds it, and a second `listen` answers `EADDRINUSE` immediately
 * (2026-11-13 probe: A-OK / B-ERR EADDRINUSE). POSIX: a unix socket with the
 * standard stale-file sweep (connect-refused → unlink → one retry).
 * @param repositoryRoot - Tree whose executor instance this guards.
 * @returns The lease when acquired, or `undefined` when another instance holds it.
 */
export async function acquireSingleInstance(repositoryRoot: string): Promise<InstanceLease | undefined> {
  const path = pipePathFor(repositoryRoot)
  const server: Server = createServer((socket) => { socket.end() })
  const listen = (target: string): Promise<void> =>
    new Promise<void>((done, fail) => {
      const onError = (error: Error): void => { server.off('listening', onListening); fail(error) }
      const onListening = (): void => { server.off('error', onError); done() }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(target)
    })
  try {
    await listen(path)
  } catch (error) {
    if (process.platform !== 'win32' && (error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      // Stale socket from a dead holder: prove it dead (connect refused), then sweep once.
      const { connect } = await import('node:net')
      const swept = await new Promise<boolean>((done) => {
        const probe = connect(path)
        probe.on('error', () => {
          probe.destroy()
          try { rmSync(path, { force: true }) } catch { /* fall through */ }
          done(true)
        })
        probe.on('connect', () => { probe.destroy(); done(false) })
      })
      if (swept) {
        try {
          await listen(path)
        } catch {
          return undefined
        }
      } else {
        return undefined
      }
    } else {
      return undefined
    }
  }
  // A post-listen error must never become an unhandled 'error' mid-build.
  server.on('error', (error: Error) => {
    process.stderr.write(`auto-build-exec: instance pipe error: ${error.message}\n`)
  })
  return {
    release: async (): Promise<void> =>
      new Promise<void>((done) => {
        try {
          server.close(() => { done() })
        } catch {
          done()
        }
      }),
  }
}

/* ── failout capture (moved verbatim from the old dispatcher) ────────────── */

interface CaptureFiles {
  readonly stdoutFd: number
  readonly stderrFd: number
  readonly stdoutPath: string
  readonly stderrPath: string
}

function openCaptureFiles(directory: string): CaptureFiles | undefined {
  const stdoutPath = join(directory, STDOUT_CAPTURE_FILE)
  const stderrPath = join(directory, STDERR_CAPTURE_FILE)
  let stdoutFd: number | undefined
  let stderrFd: number | undefined
  try {
    mkdirSync(directory, { recursive: true })
    stdoutFd = openSync(stdoutPath, 'w')
    stderrFd = openSync(stderrPath, 'w')
    return { stdoutFd, stderrFd, stdoutPath, stderrPath }
  } catch {
    if (stdoutFd !== undefined) {
      try { closeSync(stdoutFd) } catch { /* best-effort cleanup */ }
      removeCapture(stdoutPath)
    }
    return undefined
  }
}

function foldTail(path: string): string {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const { size } = fstatSync(fd)
    const length = Math.min(size, FAILURE_TAIL_BYTES)
    const buffer = Buffer.allocUnsafe(length)
    const read = readSync(fd, buffer, 0, length, size - length)
    return buffer.subarray(0, read).toString('utf8').replace(/\s+/g, ' ').trim()
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* best-effort close */ }
    }
  }
}

function removeCapture(...paths: string[]): void {
  for (const path of paths) {
    try {
      rmSync(path, { force: true })
    } catch {
      // Observability only: never propagate into the dispatch path.
    }
  }
}

/* ── default seams ───────────────────────────────────────────────────────── */

function defaultLaunch(commandLine: string, options: SpawnOptions): ExecChild {
  return spawn(commandLine, options)
}

/** Piped, memory-capped capture run for the linked leg (watchdog mirror). */
async function defaultRunCaptured(commandLine: string, options: SpawnOptions): Promise<CapturedRun> {
  const child = spawn(commandLine, { ...options, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const keep: (chunks: Buffer[], chunk: Buffer) => void = (chunks, chunk) => {
    chunks.push(chunk)
    let total = chunks.reduce((sum, part) => sum + part.length, 0)
    while (total > LINKED_CAPTURE_CAP_BYTES && chunks.length > 1) total -= chunks.shift()?.length ?? 0
  }
  const out: Buffer[] = []
  const err: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => { keep(out, chunk) })
  child.stderr.on('data', (chunk: Buffer) => { keep(err, chunk) })
  return new Promise<CapturedRun>((done, fail) => {
    child.on('error', fail)
    child.on('close', (code) => {
      done({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
    })
  })
}

/** `signal-cli --list-cohort`, DSH_HOME pinned to the data root (schtasks-birth
 * mirror of the watchdog: an install-root DSH_HOME yields an empty cohort). */
async function defaultListCohort(repositoryRoot: string): Promise<readonly CohortEntry[]> {
  const cli = join(repositoryRoot, 'scripts', 'restart-signal', 'signal-cli.ts')
  const env = { ...process.env, DSH_HOME: join(homedir(), '.dsh') }
  const run = await new Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>((done, fail) => {
    const child = spawn('node', [cli, '--list-cohort'], { cwd: repositoryRoot, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => { out.push(chunk) })
    child.stderr.on('data', (chunk: Buffer) => { err.push(chunk) })
    child.on('error', fail)
    child.on('close', (code) => {
      done({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
    })
  })
  if (run.code !== 0) {
    throw new Error(`signal-cli --list-cohort exited with ${String(run.code)} stderr=${run.stderr.trim().slice(-300)}`)
  }
  const parsed: unknown = JSON.parse(run.stdout)
  const cohort = (parsed as { cohort?: unknown }).cohort
  if (!Array.isArray(cohort)) throw new Error('signal-cli --list-cohort returned a non-list cohort')
  return cohort as CohortEntry[]
}

/* ── linked account (RMW under its own short lock) ──────────────────────── */

function linkedStatePath(stampDirectory: string): string {
  return join(stampDirectory, LINKED_STATE_FILE)
}

function loadLinkedState(stampDirectory: string): LinkedState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(linkedStatePath(stampDirectory), 'utf8'))
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed
  } catch {
    // Missing/corrupt account = empty book (watchdog `linked_state_load` mirror).
  }
  return { version: 1, repos: {} }
}

function saveLinkedState(stampDirectory: string, state: LinkedState): void {
  const path = linkedStatePath(stampDirectory)
  mkdirSync(stampDirectory, { recursive: true })
  const body = `${JSON.stringify(state, undefined, 2)}\n`
  const tempPath = `${path}.tmp-${String(process.pid)}`
  writeFileSync(tempPath, body, 'utf8')
  try {
    renameSync(tempPath, path)
  } catch {
    // Windows sharing violation against a concurrent reader: fall back to a
    // direct write so the account never stays unwritten (loud either way).
    try {
      rmSync(tempPath, { force: true })
      writeFileSync(path, body, 'utf8')
    } catch (error) {
      process.stderr.write(`auto-build-exec: linked account write failed: ${errorText(error)}\n`)
    }
  }
}

function repoKey(repos: Record<string, LinkedRepoState>, repository: string): string {
  return Object.keys(repos).find(candidate => normalizeRepository(candidate) === normalizeRepository(repository)) ?? repository
}

/** Unlocked read of one tree's seat (readers never mutate; writers serialize). */
function readRepoState(stampDirectory: string, repository: string): LinkedRepoState {
  const repos = loadLinkedState(stampDirectory).repos ?? {}
  const seat: unknown = repos[repoKey(repos, repository)]
  return typeof seat === 'object' && seat !== null ? seat : {}
}

/** Read-modify-write one field set of the account under the mkdir lock. */
async function mutateLinkedState(
  stampDirectory: string,
  mutate: (repo: LinkedRepoState) => void,
  repository: string,
): Promise<void> {
  // The lock lives inside the stamp directory — a tree that never journaled
  // (fresh worktree, mock journal in tests) must still be able to book an attempt.
  mkdirSync(stampDirectory, { recursive: true })
  await withDirLock(join(stampDirectory, LINKED_STATE_LOCK), () => {
    const state = loadLinkedState(stampDirectory)
    const repos = { ...(state.repos ?? {}) }
    const key = repoKey(repos, repository)
    const current: unknown = repos[key]
    const seat: LinkedRepoState = typeof current === 'object' && current !== null ? { ...(current as LinkedRepoState) } : {}
    mutate(seat)
    repos[key] = seat
    saveLinkedState(stampDirectory, { ...state, repos })
  })
}

function linkedCooldownMs(failures: number): number {
  if (failures <= 0) return 0
  return Math.min(LINKED_COOLDOWN_BASE_MS * 2 ** (failures - 1), LINKED_COOLDOWN_MAX_MS)
}

function isoAgeMs(stamp: string): number | undefined {
  const at = Date.parse(stamp)
  return Number.isFinite(at) ? Date.now() - at : undefined
}

/** The linked tree's manifest `time` (stall readings); absent = None. */
function linkedManifestTime(repository: string): string | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(join(repository, STAMP_DIR, MANIFEST_FILE), 'utf8'))
    const time: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, 'time') : undefined
    return typeof time === 'string' ? time : undefined
  } catch {
    return undefined
  }
}

/** Fold a captured tail the watchdog way (whitespace collapsed, 1500 chars total)
 * — face-by-face (auto-repair-tail-window-1207 defect ②; authorized direction
 * 「两面各取」): stdout and stderr each keep their OWN tail, so the
 * heavy-io gate's stderr queue noise (`floor red … holding the queue`) can never
 * push the build's real error out of the window — the old `stdout + '\n' +
 * stderr` → last-1500 fold let that noise evict the error every time (12-05
 * 14:24 evidence: tail was pure queue noise). A single-face run still gets the
 * whole budget; the own-leg failout already takes `stdout-tail=`/`stderr-tail=`
 * separately — this aligns the linked leg with that precedent. */
function foldJournalTail(capture: CapturedRun): string {
  const stdout = capture.stdout.replace(/\s+/g, ' ').trim()
  const stderr = capture.stderr.replace(/\s+/g, ' ').trim()
  if (stdout === '') return stderr.slice(-LINKED_JOURNAL_TAIL_CHARS)
  if (stderr === '') return stdout.slice(-LINKED_JOURNAL_TAIL_CHARS)
  const budget = Math.floor(LINKED_JOURNAL_TAIL_CHARS / 2)
  return `stdout: ${stdout.slice(-budget)} | stderr: ${stderr.slice(-budget)}`
}

/** Alignment-gate HEAD reader (production default): one synchronous
 * `git rev-parse HEAD` in the linked tree — milliseconds, one read per
 * dispatch decision, zero timers. A missing repo / failed command throws; the
 * gate parks the tree loudly (`linked-align-unknown`) instead of guessing —
 * git is the prerequisite of any version-correct build (user ruling
 * 2026-12-01: 「git 能力失效，重试 build 更没有意义了」). */
function defaultReadGitHead(repository: string): string {
  const result = spawnSync('git', ['-C', repository, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true })
  if (result.error !== undefined) throw new Error(`git rev-parse HEAD failed: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`git rev-parse HEAD exit=${String(result.status)} stderr=${result.stderr.trim()}`)
  const head = result.stdout.trim()
  if (head === '') throw new Error('git rev-parse HEAD returned an empty HEAD')
  return head
}

/* ── 2 re-judge → stability window → one gated build (own leg) ──────────── */

/** Decide from ONE fresh judgment. Build-worthy states must first survive the
 * stability window; linked-only NEED_BUILD and success-shaped states route to
 * the linked leg; everything else defers with its reason line. */
type Decision =
  | { readonly kind: 'build'; readonly reason: string }
  | { readonly kind: 'defer'; readonly line: string }
  | { readonly kind: 'linked' }

function factsEqual(left: RestartSignalJudgment['facts'], right: RestartSignalJudgment['facts']): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.currentHostFace === right.currentHostFace
    && left.configStamp === right.configStamp
    && left.ownFaceMoved === right.ownFaceMoved
}

/** The design's stability window (§四, unchanged parameters): re-read the
 * judgment after `stableMs`; a moved state or moved facts means the source is
 * still being edited — defer to the next tick instead of building a
 * half-edited tree. */
async function stabilityDecision(
  before: RestartSignalJudgment,
  o: NormalizedExec,
): Promise<Decision | 'stable'> {
  if (o.stableMs <= 0) return 'stable'
  await new Promise<void>((done) => { setTimeout(done, o.stableMs).unref() })
  let after: RestartSignalJudgment
  try {
    after = await o.collect()
  } catch (error) {
    return { kind: 'defer', line: `defer unstable (re-judge failed: ${errorText(error)})` }
  }
  // Either axis flipping breaks the window: a client-face gap appearing
  // mid-build self-heals on the next tick exactly like a host-face one.
  const beforeKey = `${before.host.state}/${before.client.state}`
  const afterKey = `${after.host.state}/${after.client.state}`
  if (beforeKey !== afterKey || !factsEqual(after.facts, before.facts)) {
    return { kind: 'defer', line: `defer unstable from=${beforeKey} to=${afterKey}` }
  }
  return 'stable'
}

/** The failed-branch version anchor's verdict: defer with the skip line, or fall through to the retry. */
type AnchorVerdict = { readonly skip: true; readonly line: string } | { readonly skip: false }

/**
 * The failed-branch version anchor (build-fail-version-anchor-1209): past the
 * cooldown, a retry only owes itself when the content to build changed —
 * the user ruling behind the linked leg's align gate ("构建条件 从来不应该是
 * 次数，而是 待构建的内容 变了"), now on the own leg.
 *
 * Skip requires EVERY gate: the one-shot manual force exit consumed, a
 * readable failure record, a plain build failure (a killed/oom form carries
 * an abnormal exit code — its death was not the content's fault, so it stays
 * on the cooldown path), an unchanged toolchain fingerprint (风险①: the
 * runtime lives outside every stamped file), and live face hashes identical
 * to the record's `sStart` — `repo` + `host` + `client`, the exact capture a
 * build's opening step records. Holder kills (闸杀/floor 杀) never leave a
 * failure record at all: that state lands here as "record unreadable" and
 * fails open too. Any missing/unreadable state falls open to today's retry:
 * the anchor may only ever save a build, never block one.
 *
 * @param o - Normalized executor seams (stamp directory, journal, hash source).
 * @returns `{ skip: true, line }` to defer with the journal line, or `{ skip: false }` to retry.
 */
function failedVersionAnchor(o: NormalizedExec): AnchorVerdict {
  const forcePath = join(o.stampDirectory, FORCE_FILE)
  if (existsSync(forcePath)) {
    rmSync(forcePath, { force: true })
    o.journal(`failed-anchor force-consumed file=${forcePath} (manual force rebuild; bypassing the content-unchanged skip once)`)
    return { skip: false }
  }
  const failed = readFailedStamp(o.repositoryRoot)
  if (failed === undefined) return { skip: false }
  if (failed.exitCode !== 1) return { skip: false }
  if (failed.toolchain !== currentToolchain()) return { skip: false }
  let current: FaceHashes | undefined
  try {
    current = o.currentFaceHashes()
  } catch {
    current = undefined
  }
  if (current === undefined) return { skip: false }
  if (current.repo !== failed.sStart.repo || current.host !== failed.sStart.host || current.client !== failed.sStart.client) {
    return { skip: false }
  }
  return {
    skip: true,
    line: `defer state=BUILD_FAILED content-unchanged repo=${current.repo.slice(0, 12)} host=${current.host.slice(0, 12)} client=${current.client.slice(0, 12)} (same content as the failed run; force rebuild = write ${FORCE_FILE} in ${o.stampDirectory})`,
  }
}

async function decide(fresh: RestartSignalJudgment, o: NormalizedExec): Promise<Decision> {
  const host = fresh.host
  const client = fresh.client
  // Build-gate states are global (one build queue, one start capture): any
  // face in flight — or the last build failed — gates the whole executor,
  // exactly as the seven-state machine's single BUILDING/BUILD_FAILED did.
  if (host.state === 'BUILDING' || client.state === 'BUILDING') {
    return { kind: 'defer', line: 'defer state=BUILDING (build in flight)' }
  }
  if (host.state === 'BUILD_FAILED' || client.state === 'BUILD_FAILED') {
    const ageMs = o.failedMarkerAgeMs()
    if (ageMs !== undefined && ageMs < FAILURE_COOLDOWN_MS) {
      return { kind: 'defer', line: `defer state=BUILD_FAILED (failure marker age ${String(Math.round(ageMs / 1000))}s < cooldown)` }
    }
    // Past the cooldown the retry itself is the recovery: the new build's
    // opening clears the failure marker (P0 build-stamp semantics).
    // build-fail-version-anchor-1209: the retry still owes a content check —
    // the failure record's start stamps vs the live capture. Unchanged ⇒ the
    // retry would reproduce the same failure ⇒ skip (the lamp stays red; the
    // defer line is the audit). Unreadable/abnormal states fall through to
    // the retry — fail-open, the anchor never blocks a build. The anchor runs
    // BEFORE stabilityDecision: a skipped pass never burns the window.
    const anchor = failedVersionAnchor(o)
    if (anchor.skip) return { kind: 'defer', line: anchor.line }
    const stable = await stabilityDecision(fresh, o)
    return stable === 'stable' ? { kind: 'build', reason: 'failed-retry' } : stable
  }
  // Host bootstrap (the old INIT state, now NEED_BUILD['init']): a foreign
  // build in flight defers; a present own manifest means INIT can only name a
  // linked tree's baseline — no build here fixes it.
  if (host.state === 'NEED_BUILD' && host.reasons?.includes('init')) {
    // Bootstrap defenses moved with the execution authority (old dispatcher
    // INIT branch): a foreign build in flight defers; a present own manifest
    // means INIT can only name a linked tree's baseline — no build here fixes it.
    if (o.buildingMarker()) return { kind: 'defer', line: 'defer state=INIT (build marker in flight)' }
    if (o.ownBaseline()) return { kind: 'defer', line: 'defer init-linked-baseline' }
    const stable = await stabilityDecision(fresh, o)
    return stable === 'stable' ? { kind: 'build', reason: 'init-bootstrap' } : stable
  }
  // Host source gap (构建触发口径 = 主仓面, linked-split 2026-11-01): linked-only
  // drift owes no build of THIS tree — straight to the per-tree leg.
  if (host.state === 'NEED_BUILD') {
    // 构建触发口径 = 主仓面 (linked-split 2026-11-01): linked-only drift owes
    // no build of THIS tree — straight to the per-tree leg.
    if (fresh.facts?.ownFaceMoved === false) return { kind: 'linked' }
    const stable = await stabilityDecision(fresh, o)
    return stable === 'stable' ? { kind: 'build', reason: 'need-build' } : stable
  }
  // Client-face gap (the old CLIENT_UPDATED state, and a never-built client
  // face alike — NEED_BUILD['init'] on the client axis): client-face source
  // moved owes a build of THIS tree. Falling to the default 'linked' leg
  // never built here and save doesn't build either (2026-11-05 Q2 乙), so
  // client-only edits waited for the nightly/manual build — the 2026-11-14
  // 实录 (kicks with zero dispatch). Facts are host-face-only, so the
  // stability window catches state flips but not in-flight client edits: a
  // mid-edit build self-heals on the next tick (watchdog kicks every minute
  // until the state returns OK).
  if (client.state === 'NEED_BUILD') {
    // client-only-build-gap-1114 (A案, ask 回执 client-only-build「2 A」2026-12-04):
    // client-face source moved owes a build of THIS tree. Falling to the default
    // 'linked' leg never built here and save doesn't build either (2026-11-05 Q2 乙),
    // so client-only edits waited for the nightly/manual build — the 2026-11-14 实录
    // (kicks with zero dispatch). Facts are host-face-only, so the stability window
    // catches state flips but not in-flight client edits: a mid-edit build self-heals
    // on the next tick (watchdog kicks every minute until the state returns OK).
    const stable = await stabilityDecision(fresh, o)
    return stable === 'stable' ? { kind: 'build', reason: 'client-moved' } : stable
  }
  // OK / NEED_ACTIVATE: own face agrees — the linked leg owns the rest.
  return { kind: 'linked' }
}

/** The heavy-io gate's deferral marker (heavy-io-gate.ts prints
 * `heavy-io-gate: full-scan command deferred to the nightly window (S…)` on
 * stderr and exits 2 — the command was QUEUED, never run). */
const GATE_DEFER_MARKER = 'deferred to the nightly window'

/** Gate-defer detection needs BOTH readings: exit 2 alone would swallow a real
 * exit-2 failure, the marker alone would swallow any build that happens to
 * print the same words (auto-build-exit2-defer-1217 判据② 反向夹具钉死). The
 * tails are the ones already folded for the journal — zero extra IO. */
function isGateDefer(code: number | null, stdoutTail: string, stderrTail: string): boolean {
  return code === 2
    && (stdoutTail.includes(GATE_DEFER_MARKER) || stderrTail.includes(GATE_DEFER_MARKER))
}

/** `runOwnBuild`'s third outcome: a gate defer. Distinct from 0 (built) and 1
 * (failed) so the close handler can journal `build-defer` without falling into
 * the `build-done` audit branch; the caller still maps it to exit 0 (benign —
 * `runAutoBuildExec` documents `0 = ran/deferred/owned elsewhere`). */
const OWN_BUILD_DEFERRED = 2

/** One gated own-tree build: failout capture, terminal journal line
 * (failout判据 4 verbatim). The period heartbeat lives in `runAutoBuildExec`. */
async function runOwnBuild(reason: string, o: NormalizedExec): Promise<number> {
  const command = o.command
  const capture = openCaptureFiles(o.stampDirectory)
  const options: SpawnOptions = {
    shell: true,
    // Windows: NOT detached — a detached console-less cmd lets its console
    // grandchild allocate a fresh, focus-stealing console window (2026-11-01
    // popup finding); staying attached lets windowsHide's hidden console cover
    // the whole tree. Elsewhere detached keeps the build outliving this run.
    detached: process.platform !== 'win32',
    // Failout: file descriptors, NOT pipes — a pipe's read end dies with this
    // process on a hard kill and the surviving build would crash writing into
    // it (false BUILD_FAILED). Unwritable stamp dir degrades to 'ignore'.
    stdio: capture === undefined ? 'ignore' : ['ignore', capture.stdoutFd, capture.stderrFd],
    windowsHide: true,
    // 身份票注入（自建腿，heavyio-priority-ticket-1223）：闸据此把本腿登记为
    // 带票 entry → P4 选举谓词认票得优先类（跳过公平轮转的排队顺位）。
    env: { ...process.env, DSH_HEAVY_IO_STREAM: nightAwareStreamTicket() },
    cwd: o.repositoryRoot,
  }
  o.journal(`dispatch reason=${reason} cmd=${command}`)
  o.say(`auto-build-exec: dispatch reason=${reason} cmd=${command}`)
  const child = o.launch(command, options)
  if (capture !== undefined) {
    // The parent keeps no fd copies: the child inherited its own handles, and
    // holding ours would pin the capture files open on Windows.
    try { closeSync(capture.stdoutFd) } catch { /* already closed */ }
    try { closeSync(capture.stderrFd) } catch { /* already closed */ }
  }
  const exit = await new Promise<number>((done) => {
    let spawnFailed = false
    let settled = false
    child.on('error', (error: Error) => {
      if (settled) return
      settled = true
      spawnFailed = true
      if (capture !== undefined) removeCapture(capture.stdoutPath, capture.stderrPath)
      o.warn(`auto-build-exec: dispatch failed: ${error.message}`)
      o.journal(`dispatch-error ${error.message}`)
      done(1)
    })
    // The failout line: non-zero exit folds both stream tails (4KB each,
    // whitespace-collapsed to ONE line) plus cmd and exit code into the
    // journal; exit 0 adds no noise (成功零噪声) and drops the captures.
    child.on('close', (code: number | null) => {
      if (settled) return
      settled = true
      if (spawnFailed) return
      if (code === 0) {
        if (capture !== undefined) removeCapture(capture.stdoutPath, capture.stderrPath)
        done(0)
        return
      }
      const stdoutTail = capture === undefined ? '' : foldTail(capture.stdoutPath)
      const stderrTail = capture === undefined ? '' : foldTail(capture.stderrPath)
      if (capture !== undefined) removeCapture(capture.stdoutPath, capture.stderrPath)
      const tails = `stdout-tail=${stdoutTail} stderr-tail=${stderrTail}`
      // Gate defer (auto-build-exit2-defer-1217): the gate queued the build for
      // the nightly window instead of running it — a benign deferral, so it is
      // journaled as `build-defer` and the run exits 0 (which keeps the
      // watchdog's kick-failed alarm chain out of it). Everything else keeps
      // the verbatim `build-failed` line — no real failure is ever swallowed.
      if (isGateDefer(code, stdoutTail, stderrTail)) {
        o.journal(`build-defer exit=${code ?? 'null'} cmd=${command} ${tails}`)
        o.say(`auto-build-exec: build deferred exit=${code ?? 'null'}`)
        done(OWN_BUILD_DEFERRED)
        return
      }
      o.journal(`build-failed exit=${code ?? 'null'} cmd=${command} ${tails}`)
      o.say(`auto-build-exec: build failed exit=${code ?? 'null'}`)
      done(1)
    })
  })
  if (exit === OWN_BUILD_DEFERRED) {
    // The `build-defer` line above IS the terminal record: no `build-done`
    // (nothing was built — that audit line would be a false green) and no
    // second terminal line.
    return 0
  }
  if (exit === 0) {
    o.journal(`build-done exit=0 cmd=${command}`)
    o.say('auto-build-exec: build done')
    return 0
  }
  return 1
}

/* ── 4 linked leg: the per-tree dispatch account moved here ──────────────── */

/** Gate-wrapped linked command run inside the patient tree (watchdog
 * `dispatch_linked_build` command line, moved verbatim). */
function linkedCommandLine(o: NormalizedExec): string {
  const tsxCli = join(o.repositoryRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const gate = join(o.repositoryRoot, 'scripts', 'heavy-io-gate.ts')
  return `node "${tsxCli}" "${gate}" "${o.linkedCommand}"`
}

/** 身份票取值（件1 · 夜窗让位，nightqueue-lockchain-0101）：夜窗 [05:00,07:00) 内注入
 * **空票**（空 = 无票，与闸侧「绝不产生空票」同口径）→ 夜窗全员走公平轮转，auto-build 的
 * 欠建腿不再无限插队夜建 leg1 与夜队列消费方（2027-01-01 夜窗实测 `jump` 77 次、`bypassed`
 * 最多 8，consume 首条 exec 拖到 start 后 56.5 min）。白日照旧带票 = 欠建腿优先语义零改；
 * 时钟走闸自身的 fixture 缝（与 `deferRetryReady` 同源），窗值与判据面零改。
 * ⛔ 只改「注入什么」，不碰选举谓词 `isPriorityTicketedEntry`（认票不认字面，不打补丁）。
 * @param env - Environment supplying the clock seam (`DSH_FULLSCAN_NOW_MS`).
 * @returns 票值：夜窗内 `''`（= 无票），其余时间 `AUTO_BUILD_STREAM_TICKET`。
 */
export function nightAwareStreamTicket(env: NodeJS.ProcessEnv = process.env): string {
  return inNightlyWindow(fullScanNowMs(env)) ? '' : AUTO_BUILD_STREAM_TICKET
}

/** Does the nightly queue ledger still hold an entry for THIS command in THIS
 * tree? One synchronous read of the append-only ledger the gate appends to and
 * the nightly consumer drains (consumed rows are removed after the consumed
 * mirror lands — presence here = still queued). Match is command + cwd: a
 * stale entry queued under an OLDER command must never block the current one
 * (it will still run its own night — the queue is append-only by design,
 * #nightly-consume-gap-1219). Any read/parse problem counts as STILL QUEUED
 * (fail-closed against a duplicate append): the false-"held" side only delays
 * the retry until the window opens, which re-enables dispatch by itself.
 * @param command - The exact gated command line (o.linkedCommand).
 * @param repo - The linked tree the entry's cwd names.
 * @param env - Environment supplying the ledger seat (DSH_FULLSCAN_QUEUE seam).
 * @returns true when a matching live entry exists (or the ledger is unreadable).
 */
function nightlyQueueHolds(command: string, repo: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const raw = readFileSync(nightlyQueuePath(env), 'utf8')
    const target = normalizeRepository(repo)
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      try {
        const row = JSON.parse(line) as { command?: unknown; cwd?: unknown }
        if (row.command === command && typeof row.cwd === 'string' && normalizeRepository(row.cwd) === target) return true
      } catch { /* a torn line is not a live entry */ }
    }
    return false
  } catch {
    return true // missing/unreadable ledger = still queued (never a duplicate append)
  }
}

/** defer-retry readiness (autobuild-linked-leg-daily-1224 乙案): a defer seat may
 * re-dispatch when the nightly window is open (the gate admits instead of
 * appending a queue row) or when its queued entry is gone (consumed). Clock
 * reads through the gate's own fixture seam (`DSH_FULLSCAN_NOW_MS`) so the
 * window predicate has ONE implementation on both sides.
 * @param o - Normalized exec options (linkedCommand = the queued command).
 * @param repo - The linked tree.
 * @returns true when dispatching now cannot append a duplicate entry.
 */
function deferRetryReady(o: NormalizedExec, repo: string): boolean {
  if (inNightlyWindow(fullScanNowMs(process.env))) return true
  return !nightlyQueueHolds(o.linkedCommand, repo, process.env)
}

async function runLinkedLeg(o: NormalizedExec): Promise<number> {
  let cohort: readonly unknown[]
  try {
    cohort = await o.listCohort()
  } catch (error) {
    o.journal(`linked-cohort-failed error=${errorText(error)}`)
    return 2
  }
  let exitCode = 0
  for (const entry of cohort) {
    if (typeof entry !== 'object' || entry === null) continue
    const repoValue: unknown = Reflect.get(entry, 'repository')
    if (typeof repoValue !== 'string') continue
    const repo = repoValue
    // Own tree is the main judgment leg's business — per-tree leg = linked only.
    if (normalizeRepository(repo) === normalizeRepository(o.repositoryRoot)) continue
    const manifestValue: unknown = Reflect.get(entry, 'manifest')
    const currentValue: unknown = Reflect.get(entry, 'current')
    const manifest = typeof manifestValue === 'object' && manifestValue !== null ? manifestValue : undefined
    const current = typeof currentValue === 'object' && currentValue !== null ? currentValue : undefined
    // No manifest = notices face (L-1101 ①): that tree's own bootstrap owes it.
    if (manifest === undefined || current === undefined) continue
    const sEnd: unknown = Reflect.get(manifest, 'sEnd')
    const baseline: unknown = typeof sEnd === 'object' && sEnd !== null ? Reflect.get(sEnd, 'host') : undefined
    const curr: unknown = Reflect.get(current, 'host')
    if (typeof baseline !== 'string' || typeof curr !== 'string') continue
    const timeValue: unknown = Reflect.get(manifest, 'time')
    const manifestTime = typeof timeValue === 'string' ? timeValue : undefined
    if (baseline === curr) continue

    // 收敛护栏解除: manifest `time` moved since the stall record = a stamping
    // build landed on it — the stall record is void (same value the watchdog
    // writes; both sides RMW under the account lock, design §七 偏差 5).
    let seat = readRepoState(o.stampDirectory, repo)
    if (seat.stall !== undefined && seat.stall !== null && manifestTime !== undefined && seat.stall.manifestTime !== manifestTime) {
      await mutateLinkedState(o.stampDirectory, (target) => { target.stall = null }, repo)
      seat = readRepoState(o.stampDirectory, repo)
    }
    // ② 收敛护栏: still stalled — already alarmed once, stay quiet.
    if (seat.stall !== undefined && seat.stall !== null) continue
    // ③ per-tree failure cooldown: 10min × 2^(failures−1) capped at 60min.
    //    fire-preclaim-1207: the predicate covers `building` too — a killed
    //    build leaves the in-flight pre-claim behind and must still land in
    //    cooldown; `building` with failures=0 takes the base floor (same
    //    linkedCooldownMs(1), zero new thresholds) or the extension would be
    //    a no-op on a first-ever attempt.
    if ((seat.outcome === 'failed' || seat.outcome === 'building') && typeof seat.lastAttemptAt === 'string') {
      const ageMs = isoAgeMs(seat.lastAttemptAt)
      const failures = typeof seat.failures === 'number' && Number.isFinite(seat.failures) ? seat.failures : 0
      const cooldownFailures = seat.outcome === 'building' ? Math.max(failures, 1) : failures
      if (ageMs !== undefined && ageMs < linkedCooldownMs(cooldownFailures)) continue
    }

    // ④ alignment gate (linked-build-retry-align-1201): the dispatch condition
    //    is "the content to build changed", never a retry count — compare this
    //    tree's HEAD against the one booked at its last failure. One synchronous
    //    read per dispatch decision; no timer, no queue, and a skip costs one
    //    spawn LESS (availability gate §二: net-positive on gate occupancy).
    let head: string
    try {
      head = o.readGitHead(repo)
    } catch (error) {
      // Git unreadable = the prerequisite of a version-correct build is gone:
      // PARK the build (user ruling 2026-12-01 「git 能力失效，重试 build 更没有
      // 意义了」) — not a permanent stop: the next readable HEAD resumes on its
      // own. Book `align=unknown` for the lamp face; lastAttemptAt untouched.
      await mutateLinkedState(o.stampDirectory, (target) => { target.align = 'unknown' }, repo)
      o.journal(`linked-align-unknown repo=${repo} error=${errorText(error)}`)
      continue
    }
    if (typeof seat.lastFailedHead === 'string' && seat.lastFailedHead === head) {
      // defer-retry unlock (autobuild-linked-leg-daily-1224 乙案): `outcome=null`
      // behind a KEPT `lastFailedHead` IS the gate-defer signature — the exact
      // field pair linked-defer-fail-1219 deliberately preserves (clearing the
      // anchor would re-append a DUPLICATE entry to the append-only nightly
      // queue). The source-unchanged skip may NOT swallow that seat, or the
      // tree waits forever even after the queue entry is consumed (the 2026-12-23
      // 实录: 660× `linked-skip`, one dispatch never reached the gate). Re-dispatch
      // is safe exactly when the queued entry for THIS command in THIS tree is
      // GONE (consumed — matched by command+cwd, so a stale entry of an OLDER
      // command never blocks the current one) or the nightly window is open (the
      // gate then admits instead of appending). Otherwise the entry is still
      // queued: wait — lastAttemptAt still does not advance.
      if (seat.outcome === null) {
        if (!deferRetryReady(o, repo)) {
          o.journal(`linked-skip deferred-pending repo=${repo} head=${head} (still queued for the nightly window; waits for queue consumption or the [05:00,06:00) window)`)
          continue
        }
        // Queued entry gone / window open → fall through to the dispatch below:
        // the give-up bookkeeping never applies to a defer seat (defer ≠ 连败),
        // pre-claim re-books every alignment seat it needs.
      } else {
        // Source unchanged since the last failure: ZERO tolerance — no spawn, no
        // gate queue, lastAttemptAt does NOT advance. Failures over the give-up
        // threshold book the `连败待人工` seat (un-parked by a source change).
        const failuresNow = typeof seat.failures === 'number' && Number.isFinite(seat.failures) ? seat.failures : 0
        const wantGiveUp = failuresNow > LINKED_GIVEUP_AT_FAILURES
        const wantAlignClear = seat.align !== undefined && seat.align !== null
        if ((wantGiveUp && seat.giveUp !== true) || wantAlignClear) {
          await mutateLinkedState(o.stampDirectory, (target) => {
            if (wantGiveUp) target.giveUp = true
            if (wantAlignClear) target.align = null
          }, repo)
          if (wantGiveUp && seat.giveUp !== true) {
            o.journal(`linked-give-up repo=${repo} failures=${failuresNow} (source unchanged; parked until the source changes)`)
          }
        }
        o.journal(`linked-skip source-unchanged repo=${repo} head=${head}`)
        continue
      }
    }
    // HEAD moved = the content to build changed → un-park the give-up / align
    // seats right away (the cooldown above keeps its cadence unchanged; the
    // pre-claim below books the new failure HEAD).
    if (seat.giveUp === true || (seat.align !== undefined && seat.align !== null)) {
      await mutateLinkedState(o.stampDirectory, (target) => {
        target.giveUp = false
        target.align = null
      }, repo)
    }

    // ⑤ in-flight pre-claim BEFORE the run: books the INTERMEDIATE state
    //    `building` (fire-preclaim-1207 根修 — the old pre-claim wrote `failed`
    //    before the run, so the watchdog hook fired on start regardless of the
    //    build outcome). A killed build still lands in cooldown: the account
    //    keeps `building` behind and the cooldown predicate covers it.
    //    `failures+1` and `failedAt` move to the TERMINAL failure write below.
    await mutateLinkedState(o.stampDirectory, (target) => {
      // Machine facts keep WALL time (the watchdog's _utc_stamp mirror) —
      // the injected clock only drives windows/heartbeats, never the account.
      target.lastAttemptAt = new Date().toISOString()
      target.outcome = 'building'
      target.failedAt = null
      // The alignment anchor: this attempt is dispatched FOR this HEAD — a
      // later failure compares against it; success zeroing clears it.
      target.lastFailedHead = head
      target.giveUp = false
      target.align = null
    }, repo)
    o.journal(`linked-build repo=${repo} reason=linked-drift`)
    o.say(`auto-build-exec: linked-build repo=${repo}`)

    // 身份票注入（linked 腿 = 欠建腿，heavyio-priority-ticket-1223）：与自建腿
    // 同票，闸据此把 linked 构建也登记为带票 entry → P4 优先类（只治排队顺位，
    // 不改 linked 腿的命令形态 / defer-skip / 灯文案 —— 那些归 1224）。
    const result = await o.runCaptured(linkedCommandLine(o), {
      cwd: repo,
      env: { ...process.env, DSH_HEAVY_IO_STREAM: nightAwareStreamTicket() },
    })
    if (result.code !== 0) {
      // Gate defer (linked-defer-fail-1219): the heavy-io gate QUEUED this build
      // for the nightly window instead of running it — a benign deferral, so it is
      // journaled as `linked-build-defer` with NO failure booked: `failures`
      // untouched, `failedAt` stays null (the pre-claim's), giveUp never fires,
      // and the in-flight `building` pre-claim resolves to `outcome=null` (no
      // seat — the lamp falls back to the plain owed-build copy instead of a
      // permanent false "building", and the watchdog's fire hook only opens on
      // `failed`). `lastFailedHead` keeps the pre-claim's HEAD: dispatch is
      // content-change driven (align-1201) and a re-kick would append a DUPLICATE
      // queue entry (the gate's queue is append-only) — the defer-retry unlock
      // above re-dispatches this seat only once that entry is consumed or the
      // window opens (autobuild-linked-leg-daily-1224 乙案), so the anchor stays
      // kept without wedging the tree. Exit code: this leg's
      // exitCode stays 0 = `ran/deferred/owned elsewhere` (runAutoBuildExec
      // @returns doc) — the same benign mapping the own-leg defer takes. The
      // same two-reading test (`isGateDefer`: exit 2 ∧ marker) gates it, so a
      // REAL exit-2 failure (no marker) falls through to the verbatim
      // `linked-build-failed` below — no real failure is ever swallowed
      // (auto-build-exit2-defer-1217 判据② 反向夹具钉死).
      if (isGateDefer(result.code, result.stdout, result.stderr)) {
        o.journal(`linked-build-defer repo=${repo} exit=${String(result.code)} output-tail=${foldJournalTail(result)}`)
        await mutateLinkedState(o.stampDirectory, (target) => {
          target.outcome = null
        }, repo)
        continue
      }
      // Terminal failure lands the journal line FIRST (the watchdog hook reads
      // the account's `failed` and then classifies THIS line's tail — journal
      // before account closes that race), then books the terminal state.
      o.journal(`linked-build-failed repo=${repo} exit=${String(result.code)} output-tail=${foldJournalTail(result)}`)
      await mutateLinkedState(o.stampDirectory, (target) => {
        target.outcome = 'failed'
        target.failures = (typeof target.failures === 'number' && Number.isFinite(target.failures) ? target.failures : 0) + 1
        target.failedAt = new Date().toISOString()
      }, repo)
      exitCode = 1
      continue
    }

    // ⑥ stall reading: run succeeded but the manifest `time` did not move —
    //    the build did not stamp the tree; stop dispatching it (防无限重建).
    const timeAfter = linkedManifestTime(repo)
    if (timeAfter === undefined || manifestTime === undefined || timeAfter === manifestTime) {
      await mutateLinkedState(o.stampDirectory, (target) => {
        target.outcome = 'ok'
        target.failures = 0
        target.stall = { manifestTime: manifestTime ?? 'unknown' }
        // Success zeroing clears the alignment seats too (schema keeps keys).
        target.lastFailedHead = null
        target.align = null
        target.giveUp = false
        target.failedAt = null
      }, repo)
      o.journal(`linked-build-stall repo=${repo} manifestTime=${manifestTime ?? 'unknown'} (manifest time did not move; stop dispatching this tree)`)
      continue
    }
    await mutateLinkedState(o.stampDirectory, (target) => {
      target.outcome = 'ok'
      target.failures = 0
      // A stamping success explicitly clears any stall seat: the tree is
      // dispatchable again on the next drift (schema keeps the key present).
      target.stall = null
      // Success zeroing clears the alignment seats too (schema keeps keys).
      target.lastFailedHead = null
      target.align = null
      target.giveUp = false
      target.failedAt = null
    }, repo)
    o.journal(`linked-build-done repo=${repo} manifestTime=${timeAfter}`)
  }
  return exitCode
}

/* ── one execution period ───────────────────────────────────────────────── */

/** Shape of {@link REJECTED_REJUDGE_FILE}: one busy-episode account. `firstAt`
 *  is the first rejection of the episode (the pending age anchor), `count` how
 *  many kicks were rejected inside it. */
export interface RejectedRejudgeMarker {
  readonly firstAt: string
  readonly lastAt: string
  readonly count: number
  readonly lastPid: number
  readonly name: string
}

/**
 * auto-build-leg-rejudge-1216: record that a kicked rejudge request was
 * rejected by the single-instance gate — the rejection semantics themselves
 * stay byte-identical (still one journal line, still exit without
 * re-judging); this only turns the swallowed request into a durable pending
 * marker the watchdog can observe. Fail-open: an unwritable marker must never
 * break the rejection path.
 * @param stampDirectory - The tree's `.dsh-build` directory.
 * @param name - Single-instance pipe name the rejection came from.
 * @param pid - pid of the rejected (second) executor.
 * @param at - Injection seam for tests; defaults to now.
 */
export function noteRejectedRejudge(stampDirectory: string, name: string, pid: number, at: Date = new Date()): void {
  try {
    const path = join(stampDirectory, REJECTED_REJUDGE_FILE)
    mkdirSync(stampDirectory, { recursive: true })
    let firstAt = at.toISOString()
    let count = 1
    if (existsSync(path)) {
      try {
        const prior = JSON.parse(readFileSync(path, 'utf8')) as Partial<RejectedRejudgeMarker>
        if (typeof prior.firstAt === 'string') firstAt = prior.firstAt
        if (typeof prior.count === 'number' && Number.isFinite(prior.count)) count = prior.count + 1
      } catch { /* corrupt marker = restart the episode; the fresh write wins */ }
    }
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify({ firstAt, lastAt: at.toISOString(), count, lastPid: pid, name } satisfies RejectedRejudgeMarker))
    renameSync(tmp, path)
  } catch { /* audit must never alter the rejection path (fail-open) */ }
}

/**
 * auto-build-leg-rejudge-1216: honor a pending rejected-rejudge marker right
 * after the period is acquired — consume it and report how long the rejected
 * request waited, so 「管线结束后补判」 lands as one dated journal line; the
 * ordinary ② re-judgment that follows IS the re-judge (no second code path).
 * @param stampDirectory - The tree's `.dsh-build` directory.
 * @returns Seconds the marker waited, or `undefined` when none was present.
 */
export function consumeRejectedRejudge(stampDirectory: string): number | undefined {
  try {
    const path = join(stampDirectory, REJECTED_REJUDGE_FILE)
    if (!existsSync(path)) return undefined
    const marker = JSON.parse(readFileSync(path, 'utf8')) as Partial<RejectedRejudgeMarker>
    rmSync(path, { force: true })
    const firstAtMs = Date.parse(typeof marker.firstAt === 'string' ? marker.firstAt : '')
    return Number.isFinite(firstAtMs) ? Math.max(0, Math.round((Date.now() - firstAtMs) / 1000)) : undefined
  } catch { return undefined /* consume is best-effort; the re-judge never depends on it */ }
}


interface NormalizedExec extends AutoBuildExecOptions {
  readonly repositoryRoot: string
  readonly stampDirectory: string
  readonly journal: ((line: string) => void) & { readonly flush?: () => Promise<void> }
  readonly warn: (message: string) => void
  readonly say: (line: string) => void
  readonly now: () => number
  readonly collect: () => Promise<RestartSignalJudgment>
  readonly launch: BuildLauncher
  readonly runCaptured: (commandLine: string, options: SpawnOptions) => Promise<CapturedRun>
  readonly listCohort: () => Promise<readonly CohortEntry[]>
  readonly readGitHead: (repository: string) => string
  readonly acquireInstance: () => Promise<InstanceLease | undefined>
  readonly buildingMarker: () => boolean
  readonly ownBaseline: () => boolean
  readonly failedMarkerAgeMs: () => number | undefined
  readonly currentFaceHashes: () => FaceHashes | undefined
  /** P2 拒建 gate: true = the working tree owes a commit, not a bake. */
  readonly worktreeDirty: () => boolean
  readonly command: string
  readonly linkedCommand: string
  readonly stableMs: number
  readonly heartbeatMs: number
}

/**
 * Run one executor pass to completion: single-instance → re-judgment →
 * stability → own build or linked leg → flush. Never throws for expected
 * degradation paths; returns the process exit code.
 * @param options - Injection seams; production defaults resolve from this tree.
 * @returns 0 ran/deferred/owned elsewhere · 1 a build failed · 2 judgment unavailable.
 */
export async function runAutoBuildExec(options: AutoBuildExecOptions = {}): Promise<number> {
  const repositoryRoot = options.repositoryRoot ?? defaultRepositoryRoot()
  const stampDirectory = options.stampDirectory ?? join(repositoryRoot, STAMP_DIR)
  const journal = options.journal ?? defaultAutoBuildJournalLine(repositoryRoot, { writer: 'exec' })
  const warn = options.warn ?? ((message: string): void => { process.stderr.write(`${message}\n`) })
  const say = options.say ?? ((line: string): void => { process.stdout.write(`${line}\n`) })
  const now = options.now ?? Date.now
  const env = process.env
  const o: NormalizedExec = {
    ...options,
    repositoryRoot,
    stampDirectory,
    journal,
    warn,
    say,
    now,
    collect: options.collect ?? ((): Promise<RestartSignalJudgment> => collectRestartSignal(
      env.DSH_RESTART_SIGNAL_STATE === undefined ? {} : { statePath: env.DSH_RESTART_SIGNAL_STATE },
    )),
    launch: options.launch ?? defaultLaunch,
    runCaptured: options.runCaptured ?? defaultRunCaptured,
    listCohort: options.listCohort ?? ((): Promise<readonly CohortEntry[]> => defaultListCohort(repositoryRoot)),
    readGitHead: options.readGitHead ?? defaultReadGitHead,
    acquireInstance: options.acquireInstance ?? ((): Promise<InstanceLease | undefined> => acquireSingleInstance(repositoryRoot)),
    buildingMarker: options.buildingMarker ?? ((): boolean => readBuildingCapture(repositoryRoot)),
    worktreeDirty: options.worktreeDirty ?? ((): boolean => {
      try {
        const status = spawnSync('git', ['status', '--porcelain'], {
          cwd: repositoryRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        })
        if (status.error !== undefined) return false
        return status.stdout.trim() !== ''
      } catch {
        return false
      }
    }),
    ownBaseline: options.ownBaseline ?? ((): boolean => {
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(stampDirectory, MANIFEST_FILE), 'utf8'))
        return typeof parsed === 'object' && parsed !== null && Reflect.get(parsed, 'version') === 1
      } catch {
        return false
      }
    }),
    failedMarkerAgeMs: options.failedMarkerAgeMs ?? ((): number | undefined => {
      try {
        return now() - statSync(join(stampDirectory, FAILURE_FILE)).mtimeMs
      } catch {
        return undefined
      }
    }),
    currentFaceHashes: options.currentFaceHashes ?? ((): FaceHashes | undefined => {
      try {
        return captureFaceHashes(repositoryRoot)
      } catch {
        return undefined
      }
    }),
    command: options.command ?? DEFAULT_BUILD_COMMAND,
    linkedCommand: options.linkedCommand ?? DEFAULT_LINKED_COMMAND,
    stableMs: options.stableMs ?? envMillis(env.DSH_AUTO_BUILD_STABLE_MS, DEFAULT_STABLE_MS, 0),
    heartbeatMs: options.heartbeatMs ?? envMillis(env.DSH_AUTO_BUILD_HEARTBEAT_MS, DEFAULT_HEARTBEAT_MS, 1_000),
  }

  // ① second instance:抢不到直接退 — one journal line of evidence, exit 0.
  const lease = await o.acquireInstance()
  if (lease === undefined) {
    const name = instanceNameFor(repositoryRoot)
    o.journal(`single-instance busy name=${name} selfPid=${String(process.pid)} (another executor holds the execution period; exit without re-judging)`)
    // auto-build-leg-rejudge-1216: rejection semantics unchanged (above line +
    // exit 0, still no re-judge) — only leave the pending marker so the
    // swallowed request stays visible and can be honored after the release.
    noteRejectedRejudge(stampDirectory, name, process.pid)
    o.say(`auto-build-exec: single-instance busy (${name}); exiting`)
    await journal.flush?.()
    return 0
  }

  let code = 0
  // ⑤③ heartbeat for the WHOLE execution period (judge wait → stability →
  // build → linked leg): a silent window is then an OBSERVED silence, and the
  // kernel handle above is exactly what defines "the period".
  const periodStartedAt = now()
  let heartbeat: ReturnType<typeof setInterval> | undefined
  if (o.heartbeatMs > 0) {
    heartbeat = setInterval(() => {
      journal(`heartbeat elapsedSec=${String(Math.round((now() - periodStartedAt) / 1000))} execution=period`)
    }, o.heartbeatMs)
    heartbeat.unref()
  }
  try {
    say(`auto-build-exec: instance acquired pid=${String(process.pid)} root=${repositoryRoot}`)
    // auto-build-leg-rejudge-1216: a busy-rejected rejudge request from the
    // previous period is honored here — consume its marker and book the wait;
    // the ② re-judgment right below IS the promised post-release re-judge.
    const rejectedWaitSec = consumeRejectedRejudge(stampDirectory)
    if (rejectedWaitSec !== undefined) {
      journal(`rejudge-pending honored waitSec=${String(rejectedWaitSec)} (rejected request re-judged after period release)`)
    }
    // ② re-judge from the state machine's single source; stale/absent = LOUD, never a guess.
    let fresh: RestartSignalJudgment
    try {
      fresh = await o.collect()
    } catch (error) {
      journal(`judge-unavailable error=${errorText(error)}`)
      say(`auto-build-exec: judge unavailable: ${errorText(error)}`)
      await journal.flush?.()
      return 2
    }
    say(`auto-build-exec: judge state=${fresh.host.state}`)
    const decision = await decide(fresh, o)
    switch (decision.kind) {
      case 'defer':
        journal(decision.line)
        say(`auto-build-exec: ${decision.line}`)
        code = 0
        break
      case 'build': {
        // P2 拒建 (prod-version-mgmt-1211): a dirty tree owes a commit, not a
        // bake — baking uncommitted state would bake a hash nothing tracks,
        // and the next commit immediately moves it again. The marker is what
        // the judgment reads to say 被 dirty 拦 instead of guessing 失职; a
        // dispatch clears it, so a stale refusal can never outlive a build.
        if (o.worktreeDirty()) {
          const line = 'defer reason=dirty-refused (working tree dirty; commit first — the machine refuses to bake uncommitted state)'
          journal(line)
          say(`auto-build-exec: ${line}`)
          writeAutoBuildRefusal(o.stampDirectory, 'dirty')
          code = 0
          break
        }
        clearAutoBuildRefusal(o.stampDirectory)
        code = await runOwnBuild(decision.reason, o)
        break
      }
      case 'linked':
        // Own face agrees; the per-tree leg decides (and journals) per repo —
        // a clean cohort legitimately ends with no new line beyond the judge say.
        code = await runLinkedLeg(o)
        break
    }
  } finally {
    // Stop the heartbeat, release the kernel handle first (a queued watchdog
    // kick may now start), then flush every journal line this process owed
    // before it disappears.
    if (heartbeat !== undefined) clearInterval(heartbeat)
    // P1 计量（heavy-io-timeslice-1220 判据②：只记账，零行为）：执行期 = 租约
    // 整段持有（periodStartedAt → 现在），到点让位等动作属 P3，本期不带。
    recordLease(process.env, {
      name: instanceNameFor(repositoryRoot),
      durMs: now() - periodStartedAt,
    })
    await lease.release()
    await journal.flush?.()
  }
  say(`auto-build-exec: exit=${String(code)}`)
  return code
}

async function main(_args: readonly string[]): Promise<number> {
  // Schtasks/scheduler births carry the install root in DSH_HOME (env-key-catalog
  // 读表须知 3) — pin the data root exactly like the collector and the watchdog,
  // or the re-judgment would look for the state file where no collector writes it.
  // The isolation seam (DSH_RESTART_SIGNAL_STATE) bypasses the state path anyway.
  if (process.env.DSH_RESTART_SIGNAL_STATE === undefined) process.env.DSH_HOME = join(homedir(), '.dsh')
  return runAutoBuildExec()
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code },
    (error: unknown) => {
      const message = errorText(error)
      // Fatal = the run died outside every designed degradation path: shout on
      // stderr AND land a journal line if the default face answers at all.
      process.stderr.write(`auto-build-exec: FATAL ${message}\n`)
      try {
        const sink = defaultAutoBuildJournalLine(undefined, { writer: 'exec' })
        sink(`exec-fatal error=${message}`)
        void sink.flush().catch(() => { /* stderr above already shouted */ })
      } catch {
        // stderr above already carried the shout.
      }
      process.exitCode = 1
    },
  )
}

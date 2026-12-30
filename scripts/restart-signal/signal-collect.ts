/**
 * Restart-signal off-host collector: the ONE process that computes the
 * five-state-per-axis judgment (prod-version-mgmt-1211 P1, 7→5) — the host
 * never spawns signal-cli again (负载外移, offhost-1110).
 *
 * Each run re-reads the stamp CLI single source (`signal-cli.ts`, spawned
 * exactly here), the host's persisted runtime capture (R — what the running
 * dsh web process loaded, written once at route registration), the fresh
 * manifest/baseline read, and the build markers, judges through the same pure
 * `judgeRestartSignal` (two axes over one five-state vocabulary), and
 * atomically writes the DSH-home state file with its collection instant. The
 * host route only reads that file (fresh / stale / unavailable semantics live
 * there).
 *
 * Lifecycle: scheduled by the schtasks task `DSH-Restart-Signal-Collect`
 * (every 1 minute — the 60s edge of the design's 30–60s band; registered
 * single-source by `--register`, conhost --headless the same shape the
 * taskbot node tasks use). Failures are loud: a non-zero exit (task
 * LastResult) plus one journal line in `restart-signal-collect.log`; nothing
 * is ever silently swallowed. Missing host runtime capture = the one expected
 * pre-activation failure (the off-host chain only starts after the human
 * restarts dsh web) and fails the same loud way.
 *
 * Usage:
 *   node scripts/restart-signal/signal-collect.ts             # collect once, write the state file
 *   node scripts/restart-signal/signal-collect.ts --register  # (re)register the schtasks task (single source)
 *   node scripts/restart-signal/signal-collect.ts --check     # collect to memory + print summary, no write
 *
 * Exit codes: 0 = collected (and wrote, unless --check) / registered;
 * 1 = collection failed; 2 = registration failed.
 * @module scripts/restart-signal/signal-collect
 */

import { execFile, execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  RESTART_SIGNAL_RUNTIME_FILE,
  RESTART_SIGNAL_RUNTIME_SCHEMA,
  RESTART_SIGNAL_STATE_FILE,
  RESTART_SIGNAL_STATE_SCHEMA,
  collectPipelineSeats,
  combineHostFace,
  judgeRestartSignal,
  readBuildStartCaptureTime,
  type RestartSignalInputs,
  type RestartSignalJudgment,
} from '../../packages/client/ui-settings-general/src/restart-signal.ts'
import {
  classifyConfigParts,
  defaultRepositoryRoot,
  movedConfigParts,
  readConfigFile,
  readRestartStamp,
  type RestartConfigPart,
  type RestartManifestComponent,
  type RestartStamp,
} from '../../packages/client/ui-settings-general/src/restart-stamp.ts'
import { readAutoBuildRefusal, readBuildOwedStatus } from '../../packages/client/ui-settings-general/src/auto-build-journal.ts'
import { readBuildingCapture } from '../../packages/client/ui-settings-general/src/build-start-liveness.ts'
import {
  formatVersionLabel,
  resolveVersion,
  type LinkedBuildSeat,
  type RestartBuildRelease,
  type RestartConfigLoad,
  type RestartVersionLabel,
} from '../../packages/client/ui-settings-general/src/restart.ts'
// The Include dialect parser — the same one the loader reads entries and
// patches with (P3 parse 探针: 复用 parseEntryYaml/parsePatchList 语义).
// This file also runs under bare `node` (the schtask minute collector and the
// post-merge/post-commit event hooks), which resolves no workspace package
// name from `scripts/` unless the ROOT declares it — hence the root
// devDependency (`workspace:*`, the 96-entry precedent) added with this batch;
// without it the collector surface died with ERR_MODULE_NOT_FOUND
// (prod-version-mgmt-1211 收口实测 2026-12-14). Node then lands on the
// package's compiled `lib/` (strip-safe); tsc/vitest/tsx keep resolving the
// tsconfig-paths source.
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { readStartStamp } from './manifest.ts'
import type { CurrentStamp } from './signal-cli.ts'
import { combineVersionHash } from './version-label.ts'

const execFileAsync = promisify(execFile)

/** Gitignored directory holding the per-tree build markers (mirrors the package-side constant). */
const STAMP_DIR = '.dsh-build'

/** Build-failure record file name inside the stamp directory (mirrors the package-side constant). */
const FAILURE_FILE = 'restart-stamp.failed.json'

/** Per-tree linked build account the watchdog writes (build-dispatch read face;
 * this collector only ever reads it — the writer stays the single source). */
const LINKED_STATE_FILE = 'linked-build-state.json'

/** The harness tree's build journal: the linked dispatch/terminal event lines
 * (`linked-build repo=…` → `linked-build-failed|done|stall repo=…`) that prove
 * whether a claimed attempt is still in flight. Read-only, best-effort. */
const LINKED_JOURNAL_FILE = 'auto-build.log'

/** Journal beside the collector's state file: one line per run (ok or FAIL),
 * rotated past this size — the loud half of "崩了要响亮失败不静默", since a
 * schtasks run has no console to shout into. */
const RUN_JOURNAL_FILE = 'restart-signal-collect.log'

/** Journal rotation threshold (auto-build-journal pattern, half the size). */
const RUN_JOURNAL_CAP_BYTES = 256 * 1024

/** The scheduled task this collector rides (`--register` is its single source). */
export const COLLECT_TASK_NAME = 'DSH-Restart-Signal-Collect'

/** Task cadence in minutes: schtasks' smallest period, the 60s edge of the design band. */
export const COLLECT_TASK_MINUTES = 1

/** The collect lock: serializes the minute schtask against event-triggered runs
 * (signal-event-trigger-1213, design §三 路④) — without it an older read can
 * land after a newer one and regress the served state (the race this closes). */
const COLLECT_LOCK_FILE = 'restart-signal-collect.lock'

/** How long a runner waits on a live holder before failing loud. */
const COLLECT_LOCK_WAIT_MS = 15_000

/** A holder older than this (or with a dead pid) is stealable. */
const COLLECT_LOCK_STALE_MS = 5 * 60_000

/** Lock poll cadence while waiting. */
const COLLECT_LOCK_POLL_MS = 250

/** Branches whose commit/merge IS a main-branch code-version event (路④ gate). */
export const MAINLINE_EVENT_BRANCHES: readonly string[] = ['master', 'main', 'dev']

/** True when `branch` counts as a main-branch code-update event; worktree and
 * feature branches skip (polling 路① still covers whatever they later merge). */
export function isMainlineEventBranch(branch: string): boolean {
  return MAINLINE_EVENT_BRANCHES.includes(branch)
}

/** Windows-safe liveness: EPERM = alive-but-foreign, anything else = dead. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The branch the invoking checkout sits on (hook cwd), or null when unreadable. */
export function currentBranchCwd(): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

/** A held collect lock; `release()` is idempotent and only unlinks what this
 * process still owns (a stealer's file survives it). */
export interface CollectLockHandle {
  release(): void
}

/**
 * Single-writer lock over one collect run (async — the wait is a timer, not a
 * spin). Create-exclusive first; on EEXIST steal only when the owner is dead or
 * wedged past `staleMs` (unreadable content falls back to file mtime so a
 * half-written fresh lock is never stolen), otherwise poll until `waitMs` and
 * give up — `null` makes the caller fail loud while the next minute tick still
 * covers the state.
 * @param dataHome - Lock lives beside the state file (`~/.dsh`).
 * @param options - Test seams: timings and a fake clock.
 * @returns The held handle, or null when the wait timed out.
 */
export async function acquireCollectLock(
  dataHome: string,
  options: { readonly waitMs?: number; readonly staleMs?: number; readonly pollMs?: number; readonly now?: () => number } = {},
): Promise<CollectLockHandle | null> {
  const waitMs = options.waitMs ?? COLLECT_LOCK_WAIT_MS
  const staleMs = options.staleMs ?? COLLECT_LOCK_STALE_MS
  const pollMs = options.pollMs ?? COLLECT_LOCK_POLL_MS
  const now = options.now ?? Date.now
  const path = join(dataHome, COLLECT_LOCK_FILE)
  mkdirSync(dataHome, { recursive: true })
  const deadline = now() + waitMs
  for (;;) {
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: new Date(now()).toISOString() }), { flag: 'wx' })
      return {
        release: () => {
          try {
            const owner = JSON.parse(readFileSync(path, 'utf8')) as { pid?: number }
            if (owner.pid === process.pid) unlinkSync(path)
          } catch {
            // Already gone (stolen after our stale window) — nothing to release.
          }
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    let owner: { pid?: number; startedAt?: string } | null = null
    try {
      owner = JSON.parse(readFileSync(path, 'utf8')) as { pid?: number; startedAt?: string }
    } catch {
      owner = null
    }
    let dead: boolean
    let wedged: boolean
    if (owner === null) {
      // Unreadable (empty/partial): only a stale mtime is stealable.
      try {
        wedged = now() - statSync(path).mtimeMs > staleMs
      } catch {
        wedged = true
      }
      dead = false
    } else {
      const startedAt = owner.startedAt === undefined ? Number.NaN : Date.parse(owner.startedAt)
      dead = owner.pid === undefined || !pidAlive(owner.pid)
      wedged = Number.isNaN(startedAt) || now() - startedAt > staleMs
    }
    if (dead || wedged) {
      try {
        unlinkSync(path)
      } catch {
        // Raced another stealer — loop and re-contend.
      }
      continue
    }
    if (now() >= deadline) return null
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
}

/** Registration pins the LONG-LIFE main-tree script + absolute interpreter (duty-inventory
 * precedent): running `--register` from a worktree still registers the main checkout,
 * so a worktree removal never leaves a dead task behind. */
const MAIN_SCRIPT = 'D:\\tech\\deepseek-harness\\scripts\\restart-signal\\signal-collect.ts'

/** Absolute node interpreter (taskbot schtasks precedent). */
const NODE_EXE = 'D:\\Programs\\nodejs\\node.exe'

/** conhost --headless wrapper (taskbot / token-report precedent): a console app
 * must not flash a window every minute from the scheduler. */
const CONHOST_EXE = 'C:\\Windows\\System32\\conhost.exe'

/**
 * The data root both sides of this chain share. The machine-level `DSH_HOME`
 * setx carries the INSTALL root (env-key catalog 同名两义), while the host
 * boots with `DSH_HOME` cleared by `start.py` so `resolveDshHome()` lands on
 * `~/.dsh` — a schtasks-born run inherits the install-root value and MUST pin
 * the data root the same way `build-watchdog.py` pins it, or the state file
 * would be written where the host never looks.
 * @returns The pinned DSH data home.
 */
export function pinnedDataHome(): string {
  return join(homedir(), '.dsh')
}

/** One collector-written state row: judgment + collection instant + tree. */
export interface CollectedState {
  /** Collection instant (ISO 8601). */
  readonly collectedAt: string
  /** Repository tree this run judged (display/forensics). */
  readonly repositoryRoot: string
  /** The judgment. */
  readonly judgment: RestartSignalJudgment
}

/** Injection seams for one collection; production uses the main tree, `~/.dsh`, and the CLI spawn. */
export interface CollectRunOptions {
  /** DSH data home holding the runtime capture; defaults to the pinned `~/.dsh`. */
  readonly dshHome?: string
  /** Harness tree to judge; defaults to the tree owning this module. */
  readonly repositoryRoot?: string
  /** HKCU\\Environment query; defaults to `reg query`. */
  readonly registryQuery?: () => string
  /** Current-stamp gatherer; defaults to spawning `signal-cli.ts` (the only allowed spawn site). */
  readonly runStampCli?: (repositoryRoot: string, components: readonly RestartManifestComponent[]) => Promise<readonly CurrentStamp[]>
  /** Clock; defaults to now. */
  readonly now?: () => Date
}

/** Validate a parsed runtime capture (R); a malformed capture fails the run loudly. */
function parseRuntimeCapture(text: string, path: string): RestartStamp {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error)
    throw new Error(`runtime capture is not JSON (${path}): ${cause}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`runtime capture has a non-object body (${path})`)
  }
  if (Reflect.get(parsed, 'schema') !== RESTART_SIGNAL_RUNTIME_SCHEMA) {
    throw new Error(`runtime capture schema mismatch (${path}): ${String(Reflect.get(parsed, 'schema'))}`)
  }
  const state: unknown = Reflect.get(parsed, 'state')
  if (state !== 'INIT' && state !== 'BASELINE') throw new Error(`runtime capture has no readable state (${path})`)
  const sCfg: unknown = Reflect.get(parsed, 'sCfg')
  if (typeof sCfg !== 'string') throw new Error(`runtime capture has no sCfg (${path})`)
  const capturedAt: unknown = Reflect.get(parsed, 'capturedAt')
  if (typeof capturedAt !== 'string' || !Number.isFinite(Date.parse(capturedAt))) {
    throw new Error(`runtime capture has no readable capturedAt (${path})`)
  }
  const hostFaceHash: unknown = Reflect.get(parsed, 'hostFaceHash')
  if (hostFaceHash !== undefined && typeof hostFaceHash !== 'string') {
    throw new Error(`runtime capture has a malformed hostFaceHash (${path})`)
  }
  const reasons = parseStringArray(Reflect.get(parsed, 'reasons'), path, 'reasons')
  const notices = parseStringArray(Reflect.get(parsed, 'notices'), path, 'notices')
  const componentsRaw: unknown = Reflect.get(parsed, 'components')
  if (!Array.isArray(componentsRaw)) throw new Error(`runtime capture has no components array (${path})`)
  const components = componentsRaw.map((value, index) => parseComponent(value, path, index))
  // P2 seats: optional (a pre-P2 capture lacks them — the classification then
  // fails soft to the plain restart copy), strict when present.
  const sCfgPartsRaw: unknown = Reflect.get(parsed, 'sCfgParts')
  let sCfgParts: readonly RestartConfigPart[] | undefined
  if (sCfgPartsRaw !== undefined) {
    if (!Array.isArray(sCfgPartsRaw)) throw new Error(`runtime capture has a malformed sCfgParts (${path})`)
    sCfgParts = sCfgPartsRaw.map((value, index) => parseConfigPart(value, path, index))
  }
  const sCfgAppliedAt: unknown = Reflect.get(parsed, 'sCfgAppliedAt')
  if (sCfgAppliedAt !== undefined && (typeof sCfgAppliedAt !== 'string' || !Number.isFinite(Date.parse(sCfgAppliedAt)))) {
    throw new Error(`runtime capture has a malformed sCfgAppliedAt (${path})`)
  }
  return {
    state,
    reasons,
    notices,
    hostFaceHash: hostFaceHash === undefined ? undefined : hostFaceHash,
    sCfg,
    ...(sCfgParts === undefined ? {} : { sCfgParts }),
    ...(sCfgAppliedAt === undefined ? {} : { sCfgAppliedAt }),
    capturedAt,
    components,
  }
}

/** Validate one P2 config part from the runtime capture. */
function parseConfigPart(value: unknown, path: string, index: number): RestartConfigPart {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`runtime capture config part #${String(index)} is not an object (${path})`)
  }
  const partPath: unknown = Reflect.get(value, 'path')
  const section: unknown = Reflect.get(value, 'section')
  const hash: unknown = Reflect.get(value, 'hash')
  if (typeof partPath !== 'string' || partPath === '') throw new Error(`runtime capture config part #${String(index)} has no path (${path})`)
  if (section !== undefined && typeof section !== 'string') throw new Error(`runtime capture config part #${String(index)} has a malformed section (${path})`)
  if (typeof hash !== 'string' || hash === '') throw new Error(`runtime capture config part #${String(index)} has no hash (${path})`)
  return { path: partPath, ...(section === undefined ? {} : { section }), hash }
}

function parseStringArray(value: unknown, path: string, seat: string): readonly string[] {
  if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string')) {
    throw new Error(`runtime capture has a malformed ${seat} (${path})`)
  }
  return value
}

function parseComponent(value: unknown, path: string, index: number): RestartManifestComponent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`runtime capture component #${String(index)} is not an object (${path})`)
  }
  const repository: unknown = Reflect.get(value, 'repository')
  const kind: unknown = Reflect.get(value, 'kind')
  const time: unknown = Reflect.get(value, 'time')
  const builtFaces = parseStringArray(Reflect.get(value, 'builtFaces'), path, `component #${String(index)} builtFaces`)
  const midBuildDirty: unknown = Reflect.get(value, 'midBuildDirty')
  const hostFaceHash: unknown = Reflect.get(value, 'hostFaceHash')
  const clientFaceHash: unknown = Reflect.get(value, 'clientFaceHash')
  if (typeof repository !== 'string') throw new Error(`runtime capture component #${String(index)} has no repository (${path})`)
  if (kind !== 'harness' && kind !== 'dsh-web') throw new Error(`runtime capture component #${String(index)} has no kind (${path})`)
  if (typeof time !== 'string') throw new Error(`runtime capture component #${String(index)} has no time (${path})`)
  if (typeof midBuildDirty !== 'boolean') throw new Error(`runtime capture component #${String(index)} has no midBuildDirty (${path})`)
  if (hostFaceHash !== null && typeof hostFaceHash !== 'string') throw new Error(`runtime capture component #${String(index)} has a malformed hostFaceHash (${path})`)
  if (clientFaceHash !== null && typeof clientFaceHash !== 'string') throw new Error(`runtime capture component #${String(index)} has a malformed clientFaceHash (${path})`)
  // Release identity seats (P1): optional (a pre-P1 capture lacks them), strict when present.
  const commit: unknown = Reflect.get(value, 'commit')
  const dirty: unknown = Reflect.get(value, 'dirty')
  if (commit !== undefined && commit !== null && typeof commit !== 'string') {
    throw new Error(`runtime capture component #${String(index)} has a malformed commit (${path})`)
  }
  if (dirty !== undefined && typeof dirty !== 'boolean') {
    throw new Error(`runtime capture component #${String(index)} has a malformed dirty (${path})`)
  }
  // Build-frozen label (E案生效版本): display seat, fail-soft — absent or
  // malformed drops to absent (the effective seat hides; a label never takes
  // the whole collect down — 不撒谎), validated through the shared wire
  // validator so an R the wire would reject can never enter the chain.
  const versionLabel = resolveVersion(Reflect.get(value, 'versionLabel'))
  return {
    repository, kind, time, builtFaces, midBuildDirty, hostFaceHash, clientFaceHash,
    ...(commit === undefined ? {} : { commit }),
    ...(dirty === undefined ? {} : { dirty }),
    ...(versionLabel === undefined ? {} : { versionLabel }),
  }
}

/**
 * Read the host's persisted runtime capture (R). The host writes it once at
 * route registration; before the first restart onto the off-host code there is
 * none — and that is a loud, expected failure, not something to guess around
 * (a fresh B compared against a fresh R could never raise NEED_ACTIVATE['built']).
 * @param path - Absolute runtime-capture path.
 * @throws When the file is missing or malformed.
 */
export function readRuntimeCapture(path: string): RestartStamp {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error)
    throw new Error(`runtime capture absent: ${cause} — the host has not persisted R yet (restart dsh web to activate off-host collection)`)
  }
  return parseRuntimeCapture(text, path)
}

/** Parse the stamp CLI's stdout into current stamps (moved verbatim with the spawn). */
function parseCliStamps(text: string): CurrentStamp[] {
  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('restart-signal: stamp CLI returned a non-object body')
  }
  const stamps: unknown = Reflect.get(parsed, 'stamps')
  if (!Array.isArray(stamps)) throw new Error('restart-signal: stamp CLI response has no stamps array')
  return stamps.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error('restart-signal: stamp CLI reported a non-object stamp')
    }
    const kind: unknown = Reflect.get(entry, 'kind')
    if (kind !== 'harness' && kind !== 'dsh-web') throw new Error('restart-signal: stamp CLI reported an unknown kind')
    const host: unknown = Reflect.get(entry, 'host')
    const client: unknown = Reflect.get(entry, 'client')
    if (typeof host !== 'string' || typeof client !== 'string') throw new Error('restart-signal: stamp CLI reported a non-string face stamp')
    // Version seats (display only): optional so an older CLI stays readable,
    // strict when present — the CLI is this machine's own writer.
    const branch: unknown = Reflect.get(entry, 'branch')
    const commitTime: unknown = Reflect.get(entry, 'commitTime')
    const dirty: unknown = Reflect.get(entry, 'dirty')
    if (branch !== undefined && branch !== null && typeof branch !== 'string') {
      throw new Error('restart-signal: stamp CLI reported a malformed branch')
    }
    if (commitTime !== undefined && commitTime !== null && typeof commitTime !== 'number') {
      throw new Error('restart-signal: stamp CLI reported a malformed commitTime')
    }
    if (dirty !== undefined && typeof dirty !== 'boolean') {
      throw new Error('restart-signal: stamp CLI reported a malformed dirty')
    }
    return {
      repository: String(Reflect.get(entry, 'repository')),
      kind, host, client,
      ...(branch === undefined ? {} : { branch }),
      ...(commitTime === undefined ? {} : { commitTime }),
      ...(dirty === undefined ? {} : { dirty }),
    }
  })
}

/**
 * The single production gatherer spawn: run the stamp CLI against every
 * repository whose manifest carries a host- OR client-face baseline (a
 * component with neither owes no stamp; a `null` baseline on one face
 * contributes the combination's `ABSENT` token on both sides). This call site
 * IS the boundary the machine check guards — signal-cli runs here, in the
 * external collector, and nowhere in the host package.
 * @param repositoryRoot - Harness repository tree holding the CLI.
 * @param components - Fresh manifest components naming the in-scope repositories.
 * @returns Current per-repository stamps.
 * @throws When the CLI exits non-zero or prints an unreadable body.
 */
export async function runStampCli(
  repositoryRoot: string,
  components: readonly RestartManifestComponent[],
): Promise<readonly CurrentStamp[]> {
  const cli = join(repositoryRoot, 'scripts', 'restart-signal', 'signal-cli.ts')
  const args: string[] = [cli]
  for (const component of components) {
    if (component.hostFaceHash === null && component.clientFaceHash === null) continue
    args.push('--stamp', `${component.repository}:${component.kind}`)
  }
  if (args.length === 1) return []
  const { stdout } = await execFileAsync(process.execPath, args, {
    cwd: repositoryRoot,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    // Pin the data root for the child too (watchdog precedent): whatever DSH_HOME
    // spelling the scheduler birth gave this run, downstream resolution lands on
    // the shared data home, never an install-root coincidence.
    env: { ...process.env, DSH_HOME: pinnedDataHome() },
  })
  return parseCliStamps(stdout)
}

/** Separator- and case-insensitive repository key for account/journal matching
 * (Windows trees; the account keys and journal `repo=` values come from the
 * same manifest components the judgment names, but matching stays forgiving). */
function normalizeLinkedRepo(repository: string): string {
  return repository.replace(/\\/g, '/').toLowerCase()
}

/** The watchdog's linked-build event vocabulary as seen on one journal line
 * (`-failed` / `-done` / `-stall` / bare dispatch), or `undefined` when the
 * line names no linked-build event. Regex-scanned anywhere in the line so a
 * future seq prefix (build-dispatch-single-source-1109 audit five) does not
 * break recognition — an unrecognized format simply yields no events and the
 * derivation fails open. */
function linkedEventOf(line: string): { readonly kind: 'dispatch' | 'failed' | 'closed'; readonly repo: string } | undefined {
  const match = /linked-build(-failed|-done|-stall)? repo=(\S+)/.exec(line)
  if (match === null) return undefined
  const suffix = match[1]
  return {
    kind: suffix === '-failed' ? 'failed' : suffix === undefined ? 'dispatch' : 'closed',
    repo: match[2] ?? '',
  }
}

/** Last linked-build event for one tree in the journal, oldest line first —
 * a `dispatch` with no terminal line after it is the journal's in-flight
 * witness (kept for pre-fix accounts, whose pre-claim wrote `outcome=failed`
 * before the run; since fire-preclaim-1207 the account itself carries the
 * intermediate `building` state, so the journal is corroborating evidence).
 * @param repositoryRoot - Harness tree whose `.dsh-build` holds the journal.
 * @param linkedRepo - The tree the lamp names.
 * @returns the last event kind; `'none'` when the journal is absent/unreadable or names no event for the tree.
 */
function lastLinkedEvent(repositoryRoot: string, linkedRepo: string): 'dispatch' | 'failed' | 'closed' | 'none' {
  let journal: string
  try {
    journal = readFileSync(join(repositoryRoot, STAMP_DIR, LINKED_JOURNAL_FILE), 'utf8')
  } catch {
    return 'none'
  }
  const target = normalizeLinkedRepo(linkedRepo)
  let last: 'dispatch' | 'failed' | 'closed' | 'none' = 'none'
  for (const line of journal.split('\n')) {
    const event = linkedEventOf(line)
    if (event === undefined || normalizeLinkedRepo(event.repo) !== target) continue
    last = event.kind
  }
  return last
}

/** One tree's failure account as this collector needs it: `undefined` when the
 * account file is missing, unreadable, or records neither a failed attempt,
 * an in-flight one, nor a gate defer (`outcome ∉ {failed, building}` and no
 * defer signature — fail-open: the plain linked copy keeps the lamp);
 * `failures: undefined` when the count itself is malformed (blocks the
 * `failed` copy but not `building`/`deferred`). The defer seat
 * (autobuild-linked-leg-daily-1224 丙案, 复用既有字段) = `outcome:null` WITH
 * the kept `lastFailedHead` — exactly the field pair linked-defer-fail-1219
 * preserves on a defer; a null outcome without an anchor = never dispatched →
 * no seat, as before. */
function readLinkedAccount(
  repositoryRoot: string,
  linkedRepo: string,
): { readonly failures: number | undefined; readonly outcome: string | null; readonly deferred: boolean } | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(repositoryRoot, STAMP_DIR, LINKED_STATE_FILE), 'utf8'))
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const repos: unknown = Reflect.get(parsed, 'repos')
  if (typeof repos !== 'object' || repos === null || Array.isArray(repos)) return undefined
  const target = normalizeLinkedRepo(linkedRepo)
  const key = Object.keys(repos).find(candidate => normalizeLinkedRepo(candidate) === target)
  if (key === undefined) return undefined
  const entry: unknown = Reflect.get(repos, key)
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
  const outcome: unknown = Reflect.get(entry, 'outcome')
  // `building` = the in-flight pre-claim (fire-preclaim-1207); `failed` = the
  // terminal write; `deferred` = the gate-defer signature above. Anything else
  // (ok/null-without-anchor/foreign) confirms no seat.
  const lastFailedHead: unknown = Reflect.get(entry, 'lastFailedHead')
  const deferred = outcome === null && typeof lastFailedHead === 'string'
  if (!deferred && outcome !== 'failed' && outcome !== 'building') return undefined
  const failures: unknown = Reflect.get(entry, 'failures')
  return {
    outcome,
    deferred,
    failures: typeof failures === 'number' && Number.isInteger(failures) && failures >= 0 && Number.isSafeInteger(failures)
      ? failures
      : undefined,
  }
}

/**
 * The data-confirmed machine build state for the tree the lamp names
 * (linked-lamp-twostate-1111), fail-open to `undefined` at every step:
 * missing/malformed account → no seat; the journal's terminal `done`/`stall`
 * line contradicts a stale account → no seat; a `dispatch` line (no terminal
 * after it) → `building` — that also covers pre-fix accounts whose pre-claim
 * wrote `outcome=failed` before the run; a terminal `failed` line → `failed`
 * with the account count (journal evidence wins; the count trails by the
 * ms between the line and the account write); the gate-defer signature →
 * `deferred` (autobuild-linked-leg-daily-1224 丙案 — checked BEFORE the journal
 * witness: only the next dispatch's pre-claim or a terminal write can clear
 * that signature, so no later event can contradict it, and the journal
 * vocabulary does not recognize `-defer` lines anyway); with no journal
 * witness at all the account alone stands — `building` reads as `building`,
 * `failed` as `failed`. Never guesses — an unconfirmed state falls back to
 * the plain linked copy.
 * @param repositoryRoot - Harness tree whose `.dsh-build` holds both files.
 * @param linkedRepo - The tree the lamp names (first drifted component).
 * @returns the confirmed pair, or `undefined` when nothing is confirmed.
 */
export function readLinkedBuild(repositoryRoot: string, linkedRepo: string): LinkedBuildSeat | undefined {
  const account = readLinkedAccount(repositoryRoot, linkedRepo)
  if (account === undefined) return undefined
  // deferred seat first: 「已排队等夜窗」 — the S3-defer scenario used to fall
  // to the plain copy whose tail claims 「构建失败待修」 (a lie while the entry
  // merely waits in the queue). deferred ≠ failed: the failure copy only comes
  // from `linkedBuildFailures` below.
  if (account.deferred) return { linkedBuild: 'deferred' }
  const event = lastLinkedEvent(repositoryRoot, linkedRepo)
  if (event === 'dispatch') return { linkedBuild: 'building' }
  if (event === 'closed') return undefined
  if (event === 'failed') return account.failures === undefined ? undefined : { linkedBuild: 'failed', linkedBuildFailures: account.failures }
  // No journal witness: the account alone stands — an in-flight pre-claim
  // reads as `building`, the terminal write as `failed`.
  if (account.outcome === 'building') return { linkedBuild: 'building' }
  return account.failures === undefined ? undefined : { linkedBuild: 'failed', linkedBuildFailures: account.failures }
}

/**
 * Compute one judgment — the host-side gather chain, moved out of the host
 * wholesale (manifest read, markers + orphan liveness, stamp-CLI combination,
 * pure judgment). Nothing here differs from what `collectRestartSignal` used
 * to do in the host process, except that R is read from the host's persisted
 * capture instead of this process's memory (a collector-start `restartStamp()`
 * would only ever mirror fresh B and erase the NEED_ACTIVATE['built'] branch).
 * @param options - Seams; production uses this tree, the pinned data home, and the CLI spawn.
 * @returns The judgment plus the tree it judged.
 */
export async function computeJudgment(options: CollectRunOptions = {}): Promise<CollectedState> {
  const dshHome = options.dshHome ?? pinnedDataHome()
  const repositoryRoot = options.repositoryRoot ?? defaultRepositoryRoot()
  const runtime = readRuntimeCapture(join(dshHome, RESTART_SIGNAL_RUNTIME_FILE))
  const fresh = readRestartStamp({
    repositoryRoot,
    dshHome,
    ...(options.registryQuery === undefined ? {} : { registryQuery: options.registryQuery }),
  })
  // O-1103 liveness: the same read the host-side compute made — a dead build's
  // marker is cleared (journal line in the tree's auto-build journal) so the
  // judgment recovers in this pass instead of staying BUILDING forever.
  const building = readBuildingCapture(repositoryRoot)
  // BUILDING 按面拆 (prod-version-mgmt-1211 P1): the start capture names the
  // faces this build rebuilds, so only those axes show BUILDING. A faceless
  // capture (pre-P1 writer) or one racing this read away reads as covering
  // both — the old global BUILDING, conservatively.
  const buildingFaces: readonly ('host' | 'client')[] | undefined = building
    ? readStartStamp(repositoryRoot)?.faces ?? ['host', 'client']
    : undefined
  const buildingStartedAt = building ? readBuildStartCaptureTime(repositoryRoot) : undefined
  const failed = existsSync(join(repositoryRoot, STAMP_DIR, FAILURE_FILE))
  const configStamp = fresh.sCfg
  const nowIso = (options.now ?? ((): Date => new Date()))().toISOString()
  // P2/P3 采集 (prod-version-mgmt-1211): the refusal marker and the journal's
  // debt timeline 分流 被 dirty 拦 vs 失职 (both ride the INIT branch too — a
  // bootstrap build can be refused or missed alike); the parts diff
  // classifies the config action and scopes the parse probe to what actually
  // moved, so a parser divergence on an unchanged file can never light the
  // lamp (the judge gates the failure behind the config mismatch as well).
  const buildRefused = readAutoBuildRefusal(join(repositoryRoot, STAMP_DIR)) !== undefined
  const buildMissed = readBuildOwedStatus(join(repositoryRoot, STAMP_DIR), Date.parse(nowIso)).missed
  const movedParts = movedConfigParts(runtime.sCfgParts, fresh.sCfgParts)
  const configAction = movedParts.length > 0 ? classifyConfigParts(movedParts) : undefined
  const configLoadFailed = probeMovedConfig(movedParts)
  if (fresh.state === 'INIT') {
    // One inputs object feeds both the judgment and the pipeline seat
    // (version-lamp-selfconsistency-1224) — 同源 by construction.
    const initInputs: RestartSignalInputs = {
      runtime, fresh, configStamp, buildingFaces, buildingStartedAt, failed,
      currentHostFace: undefined, currentClientFace: undefined,
      buildRefused, buildMissed,
    }
    return {
      collectedAt: nowIso,
      repositoryRoot,
      judgment: {
        ...attachFacts(judgeRestartSignal(initInputs), { currentHostFace: undefined, configStamp }),
        pipeline: collectPipelineSeats(initInputs, { collectedAt: nowIso }),
      },
    }
  }
  // The stamp gather serves BOTH axes: a component carrying only a client-face
  // baseline still owes a current client stamp (and vice versa).
  const needsStamp = fresh.components.some(component => component.hostFaceHash !== null || component.clientFaceHash !== null)
  // 构建触发口径 = 主仓面: this tree's own component (always present at BASELINE —
  // INIT owns the missing-own case) and its current stamp decide ownFaceMoved.
  const own = fresh.components.find(component => normalizeRepository(component.repository) === normalizeRepository(repositoryRoot))
  let ownFaceMoved: boolean | undefined = own !== undefined && own.hostFaceHash === null ? false : undefined
  let linkedRepos: readonly string[] | undefined
  let currentHostFace: string | undefined
  let currentClientFace: string | undefined
  let stamps: readonly CurrentStamp[] | undefined
  if (needsStamp) {
    try {
      // The CLI always launches from this module's own harness tree (it lives
      // there); the components it stamps may name other repositories.
      stamps = await (options.runStampCli ?? runStampCli)(defaultRepositoryRoot(), fresh.components)
      const byRepository = new Map(stamps.map(stamp => [normalizeRepository(stamp.repository), stamp]))
      currentHostFace = combineHostFace(
        fresh.components.map(component => [component.repository, component.hostFaceHash === null
          ? 'ABSENT'
          : byRepository.get(normalizeRepository(component.repository))?.host ?? 'ABSENT'] as const),
      )
      // 跨仓补齐: the current CLIENT face mirrors the host combination over the
      // client baselines — a null-baseline component contributes `ABSENT` on
      // both sides (dsh-web's constant `client: 'n/a'` never enters the
      // combination raw, so its always-null baseline stays equal on both sides).
      currentClientFace = combineHostFace(
        fresh.components.map(component => [component.repository, component.clientFaceHash === null
          ? 'ABSENT'
          : byRepository.get(normalizeRepository(component.repository))?.client ?? 'ABSENT'] as const),
      )
      if (own !== undefined && own.hostFaceHash !== null) {
        ownFaceMoved = byRepository.get(normalizeRepository(own.repository))?.host !== own.hostFaceHash
      }
      // A (build-scope-rework-1105): every non-own component whose current stamp
      // exists and moved past its own baseline — the linked trees that owe a build.
      linkedRepos = fresh.components
        .filter(component => normalizeRepository(component.repository) !== normalizeRepository(repositoryRoot)
          && component.hostFaceHash !== null)
        .filter((component) => {
          const stamp = byRepository.get(normalizeRepository(component.repository))
          return stamp !== undefined && stamp.host !== component.hostFaceHash
        })
        .map(component => component.repository)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`collect: restart-signal stamp gathering failed: ${message}\n`)
      stamps = undefined
      currentHostFace = undefined
      currentClientFace = undefined
      ownFaceMoved = undefined
      linkedRepos = undefined
    }
  } else {
    currentHostFace = undefined
    currentClientFace = undefined
  }
  // One inputs object feeds both the judgment and the pipeline seat
  // (version-lamp-selfconsistency-1224) — 同源 by construction: the panel's
  // conditions read exactly the operands the lamp judged on.
  const inputs: RestartSignalInputs = {
    runtime, fresh, configStamp, buildingFaces, buildingStartedAt, failed,
    currentHostFace, currentClientFace, ownFaceMoved, linkedRepos,
    buildRefused, buildMissed,
    ...(configLoadFailed === undefined ? {} : { configLoadFailed }),
    ...(configAction === undefined ? {} : { configAction }),
  }
  const judgment = attachLinkedBuild(attachFacts(judgeRestartSignal(inputs),
    { currentHostFace, configStamp, ownFaceMoved }), repositoryRoot)
  // Display seats, attached post-judge — never judgment inputs: the served
  // build identity the browser merges against its own baked identity, the
  // version label, and the configuration-load receipt. Each leg fails soft to
  // absent on its own (不撒谎).
  const release = releaseOf(fresh)
  const version = collectVersion(fresh.components, stamps)
  const effectiveVersion = collectEffectiveVersion(runtime, repositoryRoot)
  const buildVersion = collectBuildVersion(fresh, repositoryRoot)
  const configLoad = buildConfigLoadSeat(configStamp, runtime, movedParts, configLoadFailed)
  const pipeline = collectPipelineSeats(inputs, { collectedAt: nowIso })
  return {
    collectedAt: nowIso,
    repositoryRoot,
    judgment: {
      ...judgment,
      ...(release === undefined ? {} : { release }),
      ...(version === undefined ? {} : { version }),
      ...(effectiveVersion === undefined ? {} : { effectiveVersion }),
      ...(buildVersion === undefined ? {} : { buildVersion }),
      configLoad,
      pipeline,
    },
  }
}

/** Attach the machine facts a judgment consumed — the change-sensitive consumers
 * (auto-build throttle trigger scope) read them off the served judgment, so the
 * collector's file must carry exactly what the host-side compute used to publish. */
function attachFacts(
  judgment: ReturnType<typeof judgeRestartSignal>,
  facts: { readonly currentHostFace: string | undefined; readonly configStamp: string; readonly ownFaceMoved?: boolean | undefined },
): ReturnType<typeof judgeRestartSignal> {
  return { ...judgment, facts }
}

/**
 * Attach the data-confirmed linked build state AFTER the pure judgment
 * (linked-lamp-twostate-1111) — the same post-judge spread `facts` rides, so
 * `judgeRestartSignal` and every axis input stay untouched. Only the HOST
 * axis's linked-only NEED_BUILD that names a tree consults the account/journal
 * (linked drift is a host-face concept); any unreadable/contradictory/
 * unconfirmed reading leaves the judgment verbatim (the plain linked copy),
 * never a guessed seat.
 * @param judgment - The judged output.
 * @param repositoryRoot - Harness tree holding `.dsh-build`.
 * @returns The judgment, optionally carrying the confirmed pair on its host axis.
 */
function attachLinkedBuild(judgment: RestartSignalJudgment, repositoryRoot: string): RestartSignalJudgment {
  const host = judgment.host
  if (host.state !== 'NEED_BUILD' || host.linkedRepo === undefined) return judgment
  const seat = readLinkedBuild(repositoryRoot, host.linkedRepo)
  return seat === undefined ? judgment : { ...judgment, host: { ...host, ...seat } }
}

/**
 * The served build identity off the harness component (the only tree whose
 * builds bake the client artifacts): `undefined` on a manifest that predates
 * the field or carries no identity — the browser then keeps its server-side
 * judgment (fail-soft, 不撒谎).
 * @param fresh - The fresh manifest read.
 * @returns The release seat, or `undefined` when unreadable.
 */
function releaseOf(fresh: RestartStamp): RestartBuildRelease | undefined {
  const harness = fresh.components.find(component => component.kind === 'harness')
  if (harness?.commit === undefined || harness.commit === null || harness.commit === '') return undefined
  // builtAt (display only — 时间只给人读): the manifest write time, for the
  // panel's "loaded before build" note. The wire validator drops a bad time
  // without taking the release down.
  return { commit: harness.commit, dirty: harness.dirty === true, builtAt: harness.time }
}

/** First parse failure over the MOVED configuration files (P3 加载失败):
 * only moved parts are probed — an unchanged file is one the host already
 * loaded (or never will), so a parser divergence there must not light the
 * lamp. A file that vanished between enumeration and probe is skipped (the
 * next collect sees the deletion). */
function probeMovedConfig(moved: readonly RestartConfigPart[]): { readonly file: string; readonly reason: string } | undefined {
  const seen = new Set<string>()
  for (const part of moved) {
    if (part.path.startsWith('env:')) continue
    if (seen.has(part.path)) continue
    seen.add(part.path)
    const content = readConfigFile(part.path)
    if (content === undefined) continue
    const failure = probeConfigFile(part.path, content.toString('utf8'))
    if (failure !== undefined) return failure
  }
  return undefined
}

/**
 * Parse one configuration file the way its loader reads it (P3 parse 探针,
 * 复用 parseEntryYaml/parsePatchList 语义): JSON files as JSON; patch lists
 * through the Include dialect with the patch-list shape (a top-level array
 * of mappings — the parseLoadList contract); every other file — entry lists,
 * settings documents, the lockfile — through the Include dialect parser
 * itself. The boot loader remains the deep per-field validator; this probe
 * only answers "can this file be parsed at all", which is the question
 * behind the `config-invalid` reason (照灯重启 = 拒启宿主死亡).
 * @param path - Normalized file path.
 * @param content - File text.
 * @returns The first failure, or `undefined` when the file parses.
 */
function probeConfigFile(path: string, content: string): { readonly file: string; readonly reason: string } | undefined {
  try {
    if (path.endsWith('.json')) {
      JSON.parse(content)
      return undefined
    }
    const parsed = parseEntryYaml(content)
    if (path.endsWith('cordis.patch.yml')) {
      if (!Array.isArray(parsed)) {
        return { file: path, reason: 'patch list must be a top-level YAML array of loader patch entries' }
      }
      if (!parsed.every(entry => typeof entry === 'object' && entry !== null && !Array.isArray(entry))) {
        return { file: path, reason: 'every patch entry must be a mapping (a loader patch entry)' }
      }
    }
    return undefined
  } catch (error) {
    return { file: path, reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The configuration-load receipt (P3 配置加载结果上 wire): `failed` only
 * when the config stamp actually moved (the same gate the judge applies —
 * and with only moved parts probed, an absent failure here is structural),
 * `pending-*` from the classifier, `applied` with R's restamp instant when
 * the comparison agrees. Always present on a BASELINE collect.
 */
function buildConfigLoadSeat(
  configStamp: string,
  runtime: RestartStamp,
  moved: readonly RestartConfigPart[],
  loadFailure: { readonly file: string; readonly reason: string } | undefined,
): RestartConfigLoad {
  if (configStamp !== runtime.sCfg) {
    if (loadFailure !== undefined) return { status: 'failed', file: loadFailure.file, reason: loadFailure.reason }
    return { status: classifyConfigParts(moved) === 'refresh' ? 'pending-refresh' : 'pending-restart' }
  }
  return { status: 'applied', ...(runtime.sCfgAppliedAt === undefined ? {} : { at: runtime.sCfgAppliedAt }) }
}

/** One component's validated version-gather row. */
interface VersionRow {
  readonly repository: string
  readonly branch: string
  readonly commitTime: number
  readonly dirty: boolean
  readonly host: string
  readonly client: string
}

/**
 * Gather the version label's parts (display only — 时间只给人读, the judgment
 * itself compares hashes): EVERY in-scope component must contribute a stamp
 * with a branch and a committer time, else the label hides entirely (不撒谎).
 * The representative repository is the newest committer time (its branch and
 * instant label the build); the hash combines every repository's host/client
 * face stamps (sorted lines, sha256 → first 8 hex); `dirty` is any repository.
 * @param components - Fresh manifest components naming the in-scope repositories.
 * @param stamps - Current stamps from the CLI gather; `undefined` when it did not run.
 * @returns The label parts, or `undefined` when any leg is unreadable.
 */
function collectVersion(
  components: readonly RestartManifestComponent[],
  stamps: readonly CurrentStamp[] | undefined,
): RestartVersionLabel | undefined {
  if (stamps === undefined) return undefined
  const byRepository = new Map(stamps.map(stamp => [normalizeRepository(stamp.repository), stamp]))
  const rows: VersionRow[] = []
  for (const component of components) {
    const stamp = byRepository.get(normalizeRepository(component.repository))
    if (stamp === undefined) return undefined
    if (stamp.branch === undefined || stamp.branch === null || stamp.branch === '') return undefined
    if (stamp.commitTime === undefined || stamp.commitTime === null || !Number.isFinite(stamp.commitTime)) return undefined
    if (stamp.commitTime <= 0) return undefined
    rows.push({
      repository: normalizeRepository(component.repository),
      branch: stamp.branch,
      commitTime: stamp.commitTime,
      dirty: stamp.dirty === true,
      host: stamp.host,
      client: stamp.client,
    })
  }
  if (rows.length === 0) return undefined
  const representative = rows.reduce((newest, row) => (row.commitTime > newest.commitTime ? row : newest))
  // The ONE combine (E案生效版, prod-version-mgmt-1211 分期3): the source seat
  // folds through the same `combineVersionHash` the host-effective seat and
  // the build-time bake use, so a lexicographic equality across the three
  // seats means "same code" by construction. Byte-equivalent to the previous
  // inline sha256 (rows already carry normalized repositories, string faces,
  // sorted-after-map line format) — the existing label vectors stand.
  const hash = combineVersionHash(rows.map(row => ({
    repository: row.repository, hostFaceHash: row.host, clientFaceHash: row.client,
  })))
  if (hash === undefined) return undefined
  return {
    branch: representative.branch,
    time: new Date(representative.commitTime * 1000).toISOString(),
    hash,
    dirty: rows.some(row => row.dirty),
  }
}

/** Separator-insensitive repository comparison (moved with the compute chain). */
function normalizeRepository(repository: string): string {
  return repository.replace(/\\/g, '/')
}

/**
 * The host effective version (E案生效版本, prod-version-mgmt-1211 分期3): the
 * label of the build THIS host process actually loaded. The git seats
 * (`branch`/`time`/`dirty`) come verbatim from the `versionLabel` block
 * frozen into the manifest R read at process start — never recomputed from
 * live git, so a commit after the build can never move this number — while
 * the hash re-folds R's OWN component faces through `combineVersionHash`, so
 * the hash always names the faces actually loaded: a linked tree that
 * rebuilt between that build and this restart forks the hash and the panel
 * splits (correct divergence), and a static tree re-folds exactly the block
 * the page baked (page 号 == host 号 ⟺ 同一构建, by construction).
 *
 * Fail-soft per leg (不撒谎): a pre-E manifest without the block, an `INIT`
 * capture (own component dropped), or an unreadable component set all answer
 * `undefined` and the seat hides.
 * @param runtime - The host's persisted runtime capture (R).
 * @param repositoryRoot - The tree this judgment names; its component carries the block.
 * @returns The formatted label, or `undefined` when any leg is unreadable.
 */
function collectEffectiveVersion(runtime: RestartStamp, repositoryRoot: string): string | undefined {
  const own = runtime.components.find(component => normalizeRepository(component.repository) === normalizeRepository(repositoryRoot))
  const block = own?.versionLabel
  if (block === undefined) return undefined
  const hash = combineVersionHash(runtime.components.map(component => ({
    repository: component.repository,
    hostFaceHash: component.hostFaceHash,
    clientFaceHash: component.clientFaceHash,
  })))
  if (hash === undefined) return undefined
  return formatVersionLabel({ branch: block.branch, time: block.time, hash, dirty: block.dirty })
}

/**
 * The build version (三号直显, prod-version-mgmt-1211 分期4): the label of the
 * NEWEST build this tree holds on disk — the `versionLabel` block the opening
 * step froze into the CURRENT manifest (`fresh`, re-read every collect), not
 * the one R froze at process start. The two seats are deliberately different
 * sources: R names the build this host process LOADED, `fresh` names the build
 * last COMPLETED, so a build finished after the last restart makes the two
 * numbers fork and the panel prints a third row (that fork is the row's whole
 * reason to exist).
 *
 * The block is already the build-time COMBINED label (the opening step folds
 * every in-scope component through `combineVersionHash` before freezing it),
 * so this formats it verbatim — no re-fold, one label per build by
 * construction. Fail-soft per leg (不撒谎): a pre-E manifest without the
 * block, a malformed block (`resolveVersion` drops it at the manifest read),
 * or a missing own component (INIT) all answer `undefined` and the row hides.
 * @param fresh - The fresh manifest read this collection just made.
 * @param repositoryRoot - The tree this judgment names; its component carries the block.
 * @returns The formatted label, or `undefined` when any leg is unreadable.
 */
function collectBuildVersion(fresh: RestartStamp, repositoryRoot: string): string | undefined {
  const own = fresh.components.find(component => normalizeRepository(component.repository) === normalizeRepository(repositoryRoot))
  const block = own?.versionLabel
  if (block === undefined) return undefined
  return formatVersionLabel(block)
}

/**
 * Atomically write the collected state where the host reads it: temp file +
 * rename, so a host stat can never catch a half-written body.
 * @param path - Absolute state-file path.
 * @param state - The row to persist.
 */
export function writeStateFile(path: string, state: CollectedState): void {
  mkdirSync(dirname(path), { recursive: true })
  const body = JSON.stringify({
    schema: RESTART_SIGNAL_STATE_SCHEMA,
    collectedAt: state.collectedAt,
    repositoryRoot: state.repositoryRoot,
    judgment: state.judgment,
  })
  const tempPath = `${path}.tmp-${String(process.pid)}`
  writeFileSync(tempPath, body)
  renameSync(tempPath, path)
}

/** Append one line to the collector's run journal (rotated; best-effort observability). */
export function writeRunJournal(dataHome: string, line: string): void {
  const path = join(dataHome, RUN_JOURNAL_FILE)
  try {
    mkdirSync(dataHome, { recursive: true })
    if (existsSync(path) && statSync(path).size > RUN_JOURNAL_CAP_BYTES) renameSync(path, `${path}.old`)
    appendFileSync(path, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // Observability only: the exit code and stderr still carry the verdict.
  }
}

/** The settings patch mirroring duty-inventory's register (IgnoreNew so a slow
 * run never overlaps the next minute; PT10M is the kill switch). The ISO
 * duration strings are load-bearing: assigning TimeSpan objects writes an
 * unparseable XML value (duty-inventory 2026-11-03 实发). */
function settingsPayload(taskName: string): string {
  return [
    `$t = Get-ScheduledTask -TaskName '${taskName}' -ErrorAction Stop`,
    '$s = $t.Settings',
    '$s.StartWhenAvailable = $true',
    '$s.DisallowStartIfOnBatteries = $false',
    '$s.StopIfGoingOnBatteries = $false',
    "$s.MultipleInstances = 'IgnoreNew'",
    "$s.ExecutionTimeLimit = 'PT10M'",
    `Set-ScheduledTask -TaskName '${taskName}' -Settings $s | Out-Null`,
  ].join('\n')
}

/**
 * (Re)register the schtasks task — single source of the collector's
 * lifecycle, run from wherever but always pinning the main-tree script
 * (duty-inventory `--register` pattern), then verifying the written XML on
 * every face that matters.
 * @returns 0 when registered and verified; 2 otherwise (loud prints).
 */
export function registerCollectTask(): number {
  const action = `${CONHOST_EXE} --headless ${NODE_EXE} ${MAIN_SCRIPT}`
  if (!existsSync(MAIN_SCRIPT)) {
    process.stderr.write(`register REFUSED: main-tree script missing ${MAIN_SCRIPT} (merge to the main checkout first)\n`)
    return 2
  }
  if (!existsSync(NODE_EXE)) {
    process.stderr.write(`register REFUSED: node interpreter missing ${NODE_EXE}\n`)
    return 2
  }
  if (action.length > 261) {
    process.stderr.write(`register REFUSED: /tr over the 261-char limit (${action.length})\n`)
    return 2
  }
  try {
    execFileSync('schtasks', ['/create', '/f', '/tn', COLLECT_TASK_NAME, '/sc', 'MINUTE', '/mo', String(COLLECT_TASK_MINUTES), '/tr', action], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`register: schtasks /create FAILED: ${message}\n`)
    return 2
  }
  try {
    execFileSync('pwsh', ['-NoProfile', '-Command', settingsPayload(COLLECT_TASK_NAME)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`register: settings patch FAILED: ${message}\n`)
    return 2
  }
  let xml = ''
  try {
    xml = execFileSync('schtasks', ['/query', '/tn', COLLECT_TASK_NAME, '/xml'], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch {
    // falls through to the failed checks below
  }
  const checks: Record<string, boolean> = {
    'conheadless-node': xml.includes(CONHOST_EXE) && xml.includes('--headless') && xml.includes(NODE_EXE),
    'script=main-tree': xml.includes(MAIN_SCRIPT),
    'interval=PT1M': xml.includes('<Interval>PT1M</Interval>'),
    'ignore-new': xml.includes('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>'),
    'batteries-not-gate': xml.includes('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>')
      && xml.includes('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>'),
    'start-when-available': xml.includes('<StartWhenAvailable>true</StartWhenAvailable>'),
  }
  const bad = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name)
  process.stdout.write(`register action=${action}\n`)
  process.stdout.write(`register verify: ${bad.length === 0 ? 'ALL OK' : `FAILED ${bad.join(',')}`}\n`)
  if (bad.length === 0) writeRunJournal(pinnedDataHome(), `register: action=${action} verify=ALL-OK`)
  return bad.length === 0 ? 0 : 2
}

/** The default flow: pin the data root, compute, write, journal one line. */
async function collectOnce(checkOnly: boolean): Promise<number> {
  const dataHome = pinnedDataHome()
  // Watchdog precedent (build-watchdog.py): override whatever the scheduler
  // birth gave us so every resolveDshHome() downstream lands on `~/.dsh` —
  // the root the booted host reads its state file from.
  process.env.DSH_HOME = dataHome
  if (checkOnly) {
    // Memory-only face: no state write, so no single-writer lock needed.
    const state = await computeJudgment({ dshHome: dataHome })
    process.stdout.write(`${JSON.stringify(state, undefined, 2)}\n`)
    return 0
  }
  // One writer at a time (event hook vs minute schtask): without this an older
  // read can land after a newer one and regress the served state.
  const lock = await acquireCollectLock(dataHome)
  if (lock === null) {
    writeRunJournal(dataHome, 'lock-timeout: another collect run held the lock past the wait window (event/minute overlap)')
    process.stderr.write('collect: lock timeout — another run holds the collect lock\n')
    return 1
  }
  try {
    const state = await computeJudgment({ dshHome: dataHome })
    writeStateFile(join(dataHome, RESTART_SIGNAL_STATE_FILE), state)
    // `state=` stays the HOST axis (the probe's original comparison); the client
    // axis rides as its own seat so a client-only build's BUILDING is visible to
    // the historical pairing (per-face BUILDING, prod-version-mgmt-1211 P1).
    writeRunJournal(dataHome, `ok state=${state.judgment.host.state} client=${state.judgment.client.state} tree=${state.repositoryRoot} collectedAt=${state.collectedAt}`)
    process.stdout.write(`${JSON.stringify({ host: state.judgment.host.state, client: state.judgment.client.state, collectedAt: state.collectedAt, path: join(dataHome, RESTART_SIGNAL_STATE_FILE) })}\n`)
    return 0
  } finally {
    lock.release()
  }
}

function main(args: readonly string[]): number | Promise<number> {
  if (args.includes('--register')) return registerCollectTask()
  const checkOnly = args.includes('--check')
  if (args.includes('--trigger=event')) {
    // 路④ gate (signal-event-trigger-1213): only a mainline checkout's commit/
    // merge is a code-version event; the sh layer already filtered, this is the
    // authoritative check for direct invocations. Skip = stdout, no journal
    // (worktree commits would otherwise flood the run journal).
    const branch = currentBranchCwd()
    if (branch === null || !isMainlineEventBranch(branch)) {
      process.stdout.write(`event-trigger skip branch=${branch ?? 'unreadable'}\n`)
      return 0
    }
  }
  return collectOnce(checkOnly)
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
  const args = process.argv.slice(2)
  Promise.resolve()
    .then(() => main(args))
    .then(
      (code) => { process.exitCode = code },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        process.stderr.write(`collect: ${message}\n`)
        writeRunJournal(pinnedDataHome(), `FAIL ${message}`)
        process.exitCode = 1
      },
    )
}

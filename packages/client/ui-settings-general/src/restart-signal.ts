/**
 * Restart-signal state machine: the five-state-per-axis judgment over the
 * S/B/R stamp comparison (prod-version-mgmt-1211 P1, 7→5 breaking), plus the
 * off-host gather that feeds it (offhost-1110).
 *
 * The judgment is a pure function of machine facts — the process-start
 * runtime stamp (R), a fresh manifest read (B), the current configured-source
 * stamp, build-in-flight/failure markers with their faces, and the current
 * source face stamps (S) — and carries no wall-clock input: timestamps inside
 * the manifests are display data, never judgment inputs (design §二).
 *
 * Two axes share one vocabulary (`OK` / `NEED_BUILD` / `BUILDING` /
 * `BUILD_FAILED` / `NEED_ACTIVATE`):
 *
 * - **host** — precedence inside the axis (a transient build state cannot emit
 *   a noisy source judgment, and a half-built tree never sends the user to a
 *   white restart — R4): `BUILDING` (start capture covers the host face) →
 *   `NEED_BUILD['init']` (own baseline missing — the old `INIT` folded in) →
 *   `BUILD_FAILED` → `NEED_BUILD['unavailable']` (stamps unreadable, never a
 *   silent `OK`) → `NEED_BUILD['source']` → `NEED_ACTIVATE` with reasons
 *   `config`/`built` collected together (双因都列, config first) → `OK`.
 * - **client** — `BUILDING` (capture covers the client face) →
 *   `NEED_BUILD['init']` (baseline missing or no component ever built a
 *   client face) → `BUILD_FAILED` (global: the failure record is one build) →
 *   `NEED_BUILD['unavailable']` → `NEED_BUILD['source']` (combined client
 *   face across EVERY in-scope repository — 跨仓补齐, the old check read only
 *   the harness component) → `OK`. Activation against the served build is
 *   judged in the BROWSER (the wire carries the build `release`; the page
 *   compares it with its own baked identity), because only the page knows
 *   which bundle it loaded.
 *
 * Linked-split (口径拆分, 2026-11-01): `init` can only come from this tree's
 * own manifest being missing (`readRestartStamp` keeps linked absences in
 * `notices`); a `NEED_BUILD['source']` lamp still fires when ANY in-scope
 * face moved — linked drift really is unbuilt source, so the lamp stays
 * honest — but the host judgment carries `ownFaceMoved` so the build
 * dispatcher's trigger scope (构建触发口径) can be this tree's face alone;
 * and the R/B restart comparison keeps every component including linked ones,
 * because the plugin `lib` this process loaded comes from those trees
 * ("linked just rebuilt, process not reloaded" must keep raising
 * `NEED_ACTIVATE['built']`).
 *
 * **Gathering runs outside the host** (负载外移, offhost-1110):
 * the external collector (`scripts/restart-signal/signal-collect.ts`,
 * scheduled as the schtasks task `DSH-Restart-Signal-Collect` on the 60s
 * edge of the design's 30–60s band) is the only process that spawns
 * `scripts/restart-signal/signal-cli.ts`; it re-reads the stamp CLI single
 * source together with this host's persisted runtime capture
 * (`restart-signal-runtime.json`, written once at route registration),
 * judges, and atomically writes `~/.dsh/restart-signal-state.json` carrying
 * its collection instant. This module — and every host request path — only
 * reads that one small file:
 *
 * - stat by `mtime+size`; a changed key is a new collection → parse, publish
 *   the refreshed judgment to the observer roster, and notify the refresh
 *   listeners (which is what makes the host emit `restart-signal/changed`);
 * - a file younger than {@link STATE_FRESH_MS} answers directly (新鲜即读);
 * - a file older than the freshness bound never answers for itself — the
 *   last fresh judgment serves instead (过期回上次值), and with none yet the
 *   collect rejects with {@link RestartSignalStateUnavailableError} so the
 *   route answers its unavailable 504 (响亮，不静默);
 * - `invalidateRestartSignalCache` (the push sensor's move signal) drops the
 *   mtime key, so the next collect re-reads the file instead of answering
 *   from the pre-move read.
 *
 * The host never spawns the stamp CLI: this package's `src` contains no
 * spawn call and no stamp-CLI invocation of any kind — the stamp CLI belongs
 * to the external collector alone (the machine check greps the src tree for
 * the old spawn chain and must find nothing).
 * @module @deepseek-ai/dsh-client-ui-settings-general/restart-signal
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { hotAppliedPart, movedConfigParts, restartStamp, type RestartConfigPart, type RestartStamp } from './restart-stamp.ts'
import {
  resolveRestartSignal,
  type ConfigActivationAction,
  type LinkedBuildState,
  type RestartBuildRelease,
  type RestartConfigLoad,
  type RestartPipeline,
  type RestartSignalAxisView,
  type RestartSignalReason,
  type RestartSignalState,
  type RestartVersionLabel,
} from './restart.ts'

/** Gitignored directory holding the per-tree build markers (mirrors the scripts-side constant). */
const STAMP_DIR = '.dsh-build'

/** Build-start capture file name inside the stamp directory (mirrors the scripts-side constant). */
const START_CAPTURE_FILE = 'restart-stamp.start.json'

/** Build-failure record file name inside the stamp directory (mirrors the scripts-side constant). */
const FAILURE_FILE = 'restart-stamp.failed.json'

/** State file the external collector writes into the DSH home (仓外运行态). */
export const RESTART_SIGNAL_STATE_FILE = 'restart-signal-state.json'

/** Runtime-capture file this host writes into the DSH home at registration; the
 * collector reads it to compare "what this process loaded" (R) against a fresh
 * baseline — R lives in this process's memory and exists nowhere else, so this
 * file is how the off-host judgment keeps its NEED_ACTIVATE['built'] branch honest. */
export const RESTART_SIGNAL_RUNTIME_FILE = 'restart-signal-runtime.json'

/** Schema id pinning the collector-written file's shape; a mismatch reads as a
 * hard failure (loud) instead of a silently wrong judgment. `/3` = the P2/P3
 * seats on top of the five-state-per-axis judgment
 * (prod-version-mgmt-1211): `refused`/`missed` NEED_BUILD reasons, the
 * `config-invalid` NEED_ACTIVATE reason, the `configAction` axis seat, and
 * the `configLoad` receipt — a pre-v3 reader refuses the file (its route 500s
 * and every browser keeps its last badge — the documented wire-mismatch
 * degradation), and a v3 reader refuses a pre-v3 file the same way. `/2` was
 * the P1 five-state wire. */
export const RESTART_SIGNAL_STATE_SCHEMA = 'restart-signal-state/3'

/** Schema id of the host runtime capture (mirrors the collector-side constant). */
export const RESTART_SIGNAL_RUNTIME_SCHEMA = 'restart-signal-runtime/1'

/** Freshness bound for one collected state file: the collector's 30–60s
 * cadence plus one late tick. A younger file is served directly; an older one
 * never answers for itself. This bound replaces the 15s result-cache TTL the
 * 1107 cache/timeout fix introduced — that fix's semantics (timeout fallback,
 * 504 with none) stay untouched in the route. */
export const STATE_FRESH_MS = 90_000

/**
 * No servable judgment exists: the state file is absent, or every read so far
 * was stale and none is fresh yet. The route maps this to its unavailable
 * 504 (the "no previous judgment" branch the 12s deadline already had) —
 * never a hang, never a silently stale answer.
 */
export class RestartSignalStateUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RestartSignalStateUnavailableError'
  }
}

/** Everything the judgment consumes; every field is a machine fact. */
export interface RestartSignalInputs {
  /** The process-start runtime stamp (R). */
  readonly runtime: RestartStamp
  /** A fresh manifest read (B): combined baselines, per-repo components, INIT reasons. */
  readonly fresh: RestartStamp
  /** Current configured-source stamp (S_cfg), enumerated like the runtime snapshot was. */
  readonly configStamp: string
  /** Faces the in-flight build covers (from the start capture); `undefined`
   * when no build is running. A face absent from the list is not being
   * rebuilt, so that axis keeps judging its source instead of showing
   * BUILDING (BUILDING 按面拆, prod-version-mgmt-1211 P1). */
  readonly buildingFaces: readonly ('host' | 'client')[] | undefined
  /** Build-start capture time (ISO 8601) while a build is running; display data
   * behind the BUILDING lamp's timer tooltip (build-timer-tooltip-1101), never
   * a judgment input — the lamp itself still keys on the capture's existence. */
  readonly buildingStartedAt?: string | undefined
  /** True while a build-failure record sits in the harness tree: the last build failed. */
  readonly failed: boolean
  /** Combined current host-face source stamp across every in-scope repository;
   * `undefined` when stamps were unavailable. */
  readonly currentHostFace: string | undefined
  /** Combined current client-face source stamp across every in-scope
   * repository (跨仓补齐 — the old input read only the harness component);
   * `undefined` when stamps were unavailable. */
  readonly currentClientFace: string | undefined
  /** Whether THIS tree's own host face moved past its own manifest baseline — the
   * build-trigger scope (构建触发口径 = 主仓面). `undefined` when the own component or
   * its current stamp was unavailable (conservative: the dispatcher keeps its
   * pre-split dispatch behaviour); `false` names linked-only drift, which no
   * build of this tree can clear. */
  readonly ownFaceMoved?: boolean | undefined
  /** Linked repositories whose current host stamp moved past their own manifest
   * baselines (build-scope-rework-1105 A): names the drift in the NEED_BUILD
   * detail and rides the wire as `linkedRepo` so the lamp copy can point at the
   * tree that owes a build. `undefined` on judgment paths that do not collect it
   * (the detail then keeps its pre-A wording). */
  readonly linkedRepos?: readonly string[] | undefined
  /** True while the auto-build executor's refusal marker sits in the stamp
   * directory: the tree is dirty and the executor refused to bake it
   * (P2 拒建, prod-version-mgmt-1211). The NEED_BUILD axis appends the
   * `refused` reason so the copy names 被 dirty 拦 instead of the machine's
   * 失职. `undefined` = not collected (pre-P2 paths keep their wording). */
  readonly buildRefused?: boolean | undefined
  /** True while a build has been owed on the journal longer than the grace
   * window with no executor response (P2 失职分流): the NEED_BUILD axis
   * appends `missed`. Only meaningful when `buildRefused` is not true — a
   * refusal IS the executor answering. `undefined` = not collected. */
  readonly buildMissed?: boolean | undefined
  /** The parse probe's first failure over the changed configuration files
   * (P3 加载失败): `{file, reason}`. Consulted ONLY when the config stamp
   * moved — an unchanged file is one the host already loaded, so a probe
   * divergence there is the probe's problem, not the lamp's. Swaps the
   * `config` reason for `config-invalid`, 压住 the restart suggestion until
   * the file is fixed. `undefined` = probe clean or not collected. */
  readonly configLoadFailed?: { readonly file: string; readonly reason: string } | undefined
  /** How the moved configuration parts want to take effect (P2 刷新粗分):
   * `refresh` when every moved part is a hot-loaded `ui-*` settings section,
   * `restart` otherwise. Absent when the runtime capture carries no config
   * parts (pre-P2 R) — the axis then omits the `configAction` seat and the
   * copy falls back to the plain restart line. */
  readonly configAction?: ConfigActivationAction | undefined
}

/** The machine facts a judgment was computed from (P3 observation seam: change-sensitive
 * consumers — the auto-build throttle — distinguish a moved source from a repeated
 * identical judgment without a second stamp channel). */
export interface RestartSignalFacts {
  /** Combined current host-face source stamp; `undefined` when stamps were unavailable. */
  readonly currentHostFace: string | undefined
  /** Current configured-source stamp. */
  readonly configStamp: string
  /** Whether this tree's own host face moved past its own baseline — the build
   * dispatcher reads it off the fresh judgment to keep the dispatch trigger on
   * the 主仓面; `undefined` when unavailable (conservative dispatch). */
  readonly ownFaceMoved?: boolean | undefined
}

/** One axis's judgment: the state machine's output for that face. */
export interface RestartSignalAxisJudgment {
  readonly state: RestartSignalState
  /** Present only on `NEED_BUILD` / `NEED_ACTIVATE`: why the axis sits there
   * (dual causes ride BOTH entries, config first — 双因都列). */
  readonly reasons?: readonly RestartSignalReason[]
  /** Present only on a linked-only host `NEED_BUILD` (ownFaceMoved=false): the
   * drifted linked repository path the lamp copy names — first of the drifted
   * set, the full set riding `detail` (build-scope-rework-1105 A). Display data. */
  readonly linkedRepo?: string
  /** Present only on `BUILDING` when the start capture carried a readable
   * time: the build-start instant (ISO 8601) the browser renders as the
   * timer tooltip's start stamp and elapsed age (build-timer-tooltip-1101). */
  readonly startedAt?: string
  /** Present only on a linked-only `NEED_BUILD` whose named tree carries a
   * data-confirmed machine build state (linked-lamp-twostate-1111); display
   * data attached by the collector AFTER the pure judgment (the same
   * post-judge spread `facts` rides) — `judgeRestartSignal` never produces
   * it, so the state semantics are untouched. */
  readonly linkedBuild?: LinkedBuildState
  /** Present only beside `linkedBuild: 'failed'`: the per-tree failure count.
   * Pair-sanitized by {@link resolveLinkedBuildSeat} (a `failed` without a
   * readable count rides neither half). */
  readonly linkedBuildFailures?: number
  /** Present only on a host `NEED_ACTIVATE` whose reasons carry `config`
   * (P2 刷新粗分): the classified activation action — the collector computes
   * it from the moved config parts, the judge only copies it across, so the
   * pure judgment keeps consuming machine facts alone. */
  readonly configAction?: ConfigActivationAction
  /** Human-readable facts behind this axis's judgment; log and test surface, never copy text. */
  readonly detail: string
}

/** One judgment: the state machine's full output — two axes plus display seats. */
export interface RestartSignalJudgment {
  readonly host: RestartSignalAxisJudgment
  readonly client: RestartSignalAxisJudgment
  /** The build identity the collector read off the harness manifest; the
   * browser merges it against its baked identity to complete the client
   * axis's NEED_ACTIVATE (attached post-judge, display/merge data). */
  readonly release?: RestartBuildRelease
  /** Version label parts gathered across the in-scope repositories (attached
   * post-judge; display only — 时间只给人读). Absent when any leg unreadable. */
  readonly version?: RestartVersionLabel
  /** Host effective version (E案生效版本, prod-version-mgmt-1211 分期3): the
   * formatted label of the build THIS host process actually loaded, folded
   * from R's frozen `versionLabel` block + R's component faces by the
   * collector (this route recomputes nothing). Absent when any leg is
   * unreadable — the seat hides rather than guesses (不撒谎, fail-soft). */
  readonly effectiveVersion?: string
  /** Build version (三号直显, prod-version-mgmt-1211 分期4): the formatted
   * label of the NEWEST build on disk — the collector formats the
   * `versionLabel` block of this tree's component in the FRESH manifest read
   * (never R's, so a build finished after the last restart still shows here).
   * Absent when the block is missing or malformed — the row hides rather than
   * guesses (不撒谎, fail-soft). */
  readonly buildVersion?: string
  /** Configuration load receipt (P3 配置加载结果上 wire): attached post-judge
   * by the collector from the parse probe + the parts diff — machine facts
   * only. Absent on an INIT run (no config judgment there) or a runtime
   * capture without config parts. */
  readonly configLoad?: RestartConfigLoad
  /** The pipeline display seat (version-lamp-selfconsistency-1224): attached
   * POST-judge by the collector from the same inputs the judgment consumed —
   * display only, `judgeRestartSignal` never produces it, and `judgmentKey`
   * deliberately does not key on it (its per-tick `collectedAt` would ring the
   * push bell every collection while every visible change already accompanies
   * a keyed seat). Absent on judgment paths that do not collect it. */
  readonly pipeline?: RestartPipeline
  /** Human-readable facts behind the judgment (both axes + linked notices);
   * log and test surface, never copy text. */
  readonly detail: string
  /** Machine facts this judgment consumed; attached by every production collect. */
  readonly facts?: RestartSignalFacts
}

/** One row of the collector-written state file: the judgment plus its collection instant. */
export interface RestartSignalStateEntry {
  /** Collection instant (ISO 8601) the collector stamped the write with. */
  readonly collectedAt: string
  /** The judgment this collection landed on. */
  readonly judgment: RestartSignalJudgment
  /** Repository tree the collection ran against; display/forensics only. */
  readonly repositoryRoot: string | undefined
}

/**
 * Combine per-repository host-face stamps into one hash, mirroring the
 * runtime stamp's own combination (restart-stamp.ts) so a current-stamp
 * combination is directly comparable to the cached R and the fresh B.
 * Production use moved to the external collector with the rest of the gather;
 * kept here as the same combination the R stamp hashes.
 * @param rows - Per-repository `(normalized repository path, host face stamp)` pairs, in component order.
 * @returns sha256 hex over the same line format the runtime stamp hashes.
 */
export function combineHostFace(rows: readonly (readonly [string, string])[]): string {
  const combined = rows.map(([repository, host]) => `${repository.replace(/\\/g, '/')}=${host}`).join('\n')
  return createHash('sha256').update(combined).digest('hex')
}

/**
 * Judge the five-state-per-axis restart signal from its machine facts. Pure:
 * no I/O, no clock, deterministic for identical inputs. Linked-manifest
 * notices from the fresh read ride the combined `detail` — recorded, never
 * lamp-locking (linked-split 2026-11-01).
 * @param inputs - R, fresh B, S_cfg, build markers with faces, and current source stamps.
 * @returns Both axes' states with their reasons, and the facts behind them.
 */
export function judgeRestartSignal(inputs: RestartSignalInputs): RestartSignalJudgment {
  const host = judgeHostAxis(inputs)
  const client = judgeClientAxis(inputs)
  const notices = inputs.fresh.notices
  const detail = notices.length === 0
    ? `host: ${host.detail} | client: ${client.detail}`
    : `host: ${host.detail} | client: ${client.detail} | ${notices.join('; ')}`
  return { host, client, detail }
}

/** A face this judgment covers; the two axes share the build markers. */
type JudgmentFace = 'host' | 'client'

/** The BUILDING seat for one face: the capture covers it and the start time
 * (when readable) rides as the timer tooltip's stamp. */
function buildingAxis(inputs: RestartSignalInputs, face: JudgmentFace): RestartSignalAxisJudgment {
  const startedAt = inputs.buildingStartedAt
  return {
    state: 'BUILDING',
    ...(startedAt === undefined ? {} : { startedAt }),
    detail: `build-start capture present at ${STAMP_DIR}/${START_CAPTURE_FILE} (faces: ${(inputs.buildingFaces ?? []).join('+')}; judging ${face})`,
  }
}

/** Whether the in-flight build covers this face. */
function coversFace(inputs: RestartSignalInputs, face: JudgmentFace): boolean {
  return inputs.buildingFaces !== undefined && inputs.buildingFaces.includes(face)
}

/** The host axis: the five-state chain with the old `INIT` folded into
 * `NEED_BUILD['init']` and the old `NEED_RESTART` folded into `NEED_ACTIVATE`
 * with a reasons list (config first, dual causes both listed). */
function judgeHostAxis(inputs: RestartSignalInputs): RestartSignalAxisJudgment {
  if (coversFace(inputs, 'host')) return buildingAxis(inputs, 'host')
  if (inputs.fresh.state === 'INIT') {
    // P2 分流 rides the bootstrap branch too: an executor refusal (dirty
    // tree) or a journal silence both explain why no baseline ever landed.
    const initReasons: RestartSignalReason[] = ['init']
    if (inputs.buildRefused === true) initReasons.push('refused')
    else if (inputs.buildMissed === true) initReasons.push('missed')
    return {
      state: 'NEED_BUILD',
      reasons: initReasons,
      detail: `baseline manifest missing: ${inputs.fresh.reasons.join('; ')}`,
    }
  }
  if (inputs.failed) {
    return { state: 'BUILD_FAILED', detail: `build-failure record present at ${STAMP_DIR}/${FAILURE_FILE}` }
  }
  if (inputs.currentHostFace === undefined) {
    return {
      state: 'NEED_BUILD',
      reasons: ['unavailable'],
      detail: 'current source stamps unavailable (git or stamp CLI failed); conservatively reporting the build gap',
    }
  }
  if (inputs.currentHostFace !== inputs.fresh.hostFaceHash) {
    // The lamp may name linked drift (unbuilt source is unbuilt source — honest),
    // but ownFaceMoved=false pins the gap on a linked tree: the build trigger
    // (构建触发口径) stays on this tree's face, and the dispatcher defers instead
    // of rebuilding this tree forever (linked-split 2026-11-01, second loop).
    if (inputs.ownFaceMoved === false) {
      // A (build-scope-rework-1105): name the drifted trees — the full set in
      // the log-surface detail, the first as `linkedRepo` for the copy seat.
      // Without linkedRepos (judgment paths that do not collect them) the
      // pre-A detail and an absent linkedRepo both stay exactly as before.
      const drifted = inputs.linkedRepos ?? []
      const named = drifted.length === 0 ? '' : `; drifted: ${drifted.join(', ')}`
      return {
        state: 'NEED_BUILD',
        reasons: ['source'],
        ...(drifted.length === 0 ? {} : { linkedRepo: drifted[0] }),
        detail: 'linked repository source moved past its build baseline while this tree agrees with its own; no build of this tree can clear it (build trigger scope: this tree only)'.concat(named),
      }
    }
    // P2 分流 (拒建 vs 失职): the refusal marker names the executor's own
    // answer (dirty tree — commit first), the journal silence names its
    // absence (owed too long, no response). Either appends after `source`
    // (双因都列), so the base gap stays visible under the explanation.
    const ownReasons: RestartSignalReason[] = ['source']
    if (inputs.buildRefused === true) ownReasons.push('refused')
    else if (inputs.buildMissed === true) ownReasons.push('missed')
    return { state: 'NEED_BUILD', reasons: ownReasons, detail: 'host-face source moved past the last build baseline' }
  }
  // NEED_ACTIVATE: collect every cause instead of returning on the first, so a
  // configuration change and a newer build light the same lamp together
  // (双因都列; config keeps its documented priority over built —
  // restart-signal-lamp-1029:25).
  const reasons: RestartSignalReason[] = []
  const causes: string[] = []
  if (inputs.configStamp !== inputs.runtime.sCfg) {
    if (inputs.configLoadFailed !== undefined) {
      // P3 加载失败: the changed file does not parse — the independent reason
      // replaces `config` so the restart suggestion stays 压住 until the file
      // is fixed (restarting a host onto a broken config is the documented
      // death path). The configAction seat stays absent: there is nothing
      // classified to activate.
      reasons.push('config-invalid')
      causes.push(`configuration file failed to load (${inputs.configLoadFailed.file}: ${inputs.configLoadFailed.reason}); fix the file before restarting`)
    } else {
      reasons.push('config')
      causes.push('configured sources changed since the process captured its runtime stamp')
    }
  }
  if (inputs.runtime.state === 'INIT' || inputs.runtime.hostFaceHash !== inputs.fresh.hostFaceHash) {
    reasons.push('built')
    causes.push(inputs.runtime.state === 'INIT'
      ? 'the process started before any baseline existed; a build has since established one'
      : 'the build baseline moved past what this process loaded')
  }
  if (reasons.length > 0) {
    return {
      state: 'NEED_ACTIVATE',
      reasons,
      // P2 刷新粗分: the classified action rides only beside a plain `config`
      // reason — a config-invalid lamp has nothing to activate, and a
      // built-only lamp's activation is the build's, not the config's.
      ...(reasons.includes('config') && inputs.configAction !== undefined ? { configAction: inputs.configAction } : {}),
      detail: causes.join('; '),
    }
  }
  return { state: 'OK', detail: 'source, build baseline, runtime stamp, and configuration all agree' }
}

/** Combine every in-scope component's client-face baseline into one hash
 * (跨仓补齐 — the old judgment read only the harness component). Returns
 * `undefined` when NO component carries a client-face baseline: the client
 * face was never built anywhere, which the axis reports as `init`. */
function combinedClientBaseline(fresh: RestartStamp): string | undefined {
  if (fresh.components.every(component => component.clientFaceHash === null)) return undefined
  return combineHostFace(fresh.components.map(component => [component.repository, component.clientFaceHash ?? 'ABSENT'] as const))
}

/** The client axis: build-gap states over the COMBINED client face of every
 * in-scope repository. Activation against the served build is the browser's
 * merge (the wire carries the release), so a stamp-clean server answers `OK`. */
function judgeClientAxis(inputs: RestartSignalInputs): RestartSignalAxisJudgment {
  if (coversFace(inputs, 'client')) return buildingAxis(inputs, 'client')
  if (inputs.fresh.state === 'INIT') {
    return {
      state: 'NEED_BUILD',
      reasons: ['init'],
      detail: `baseline manifest missing: ${inputs.fresh.reasons.join('; ')}`,
    }
  }
  if (inputs.failed) {
    return { state: 'BUILD_FAILED', detail: `build-failure record present at ${STAMP_DIR}/${FAILURE_FILE}` }
  }
  const baseline = combinedClientBaseline(inputs.fresh)
  if (baseline === undefined) {
    return {
      state: 'NEED_BUILD',
      reasons: ['init'],
      detail: 'no in-scope manifest carries a client-face baseline; the client face has never been built',
    }
  }
  if (inputs.currentClientFace === undefined) {
    return {
      state: 'NEED_BUILD',
      reasons: ['unavailable'],
      detail: 'current client-face stamps unavailable (git or stamp CLI failed); conservatively reporting the build gap',
    }
  }
  if (inputs.currentClientFace !== baseline) {
    return { state: 'NEED_BUILD', reasons: ['source'], detail: 'client-face source moved past the last build baseline' }
  }
  return { state: 'OK', detail: 'client face agrees with the combined build baseline; activation against the served build is judged in the browser' }
}

/** The pipeline display seat for both axes (version-lamp-selfconsistency-1224,
 * 乙案): every judge operand's CURRENT truth value plus the node display
 * values, computed from the exact {@link RestartSignalInputs} the judgment
 * consumed — 同源, post-judge, display only (never read back by a judgment).
 *
 * Conditions evaluate independently and unshort-circuited (短路前全算), so the
 * panel can light several at once (C6+C7 双因并列) and `agree` is the exact
 * negation of the axis's other conditions — the OK path's own operands.
 * `baked-mismatch` (the browser half) is deliberately NOT computed here: only
 * the page knows its baked identity.
 *
 * Node freeze instants: current = this collection, baseline = the own
 * component's manifest time (components[0] — the inputs carry no repository
 * root to match, and component order is own-first), runtime = R's capture.
 * A source with no hash omits its node entirely — the panel prints `—`
 * instead of guessing.
 *
 * Three axes (panel-v2-1227 拆轴): the host/client nodes speak the code
 * layer, and the configuration comparison rides its own `pipeline.config`
 * seat — 现读 ↔ 生效戳 ① plus the two activation lanes (可热轨 / 不可热轨)
 * whose items are the MOVED parts, owner-tagged (`ui-*` settings section =
 * client, everything else = host) and grouped by the same single-source hot
 * predicate the restamp adoption gate uses (谎C 判热单源).
 * @param inputs - the same machine facts the judgment consumed.
 * @param meta - this collection's instant (ISO 8601) behind the current nodes.
 * @returns both axes' pipeline seats plus `pipeline.config`; never throws (display data).
 */
export function collectPipelineSeats(
  inputs: RestartSignalInputs,
  meta: { readonly collectedAt: string },
): RestartPipeline {
  const freshMissing = inputs.fresh.state === 'INIT'
  const buildFailed = inputs.failed
  // Host axis operands — the same expressions judgeHostAxis reads, in the
  // order the pipeline shows them (① source, ② runtime; config = its own axis).
  const hostBuilding = inputs.buildingFaces !== undefined && inputs.buildingFaces.includes('host')
  const hostStampsUnavailable = inputs.currentHostFace === undefined
  const hostSourceMoved = !hostStampsUnavailable && inputs.currentHostFace !== inputs.fresh.hostFaceHash
  const configMoved = inputs.configStamp !== inputs.runtime.sCfg
  const runtimeMoved = inputs.runtime.state === 'INIT' || inputs.runtime.hostFaceHash !== inputs.fresh.hostFaceHash
  // The host axis speaks the code layer alone now (panel-v2-1227): the config
  // comparison rides `pipeline.config`, so it no longer negates host `agree`.
  const hostAgree = !(hostBuilding || freshMissing || buildFailed || hostStampsUnavailable
    || hostSourceMoved || runtimeMoved)
  // Client axis operands — the combined baseline folds every null component
  // row to `ABSENT`, exactly as judgeClientAxis compares it.
  const clientBuilding = inputs.buildingFaces !== undefined && inputs.buildingFaces.includes('client')
  const clientBaseline = combinedClientBaseline(inputs.fresh)
  const baselineMissing = clientBaseline === undefined
  const clientStampsUnavailable = inputs.currentClientFace === undefined
  const clientSourceMoved = !baselineMissing && !clientStampsUnavailable
    && inputs.currentClientFace !== clientBaseline
  const clientAgree = !(clientBuilding || freshMissing || buildFailed || baselineMissing
    || clientStampsUnavailable || clientSourceMoved)
  // The own component's manifest time stamps both baselines (own-first order —
  // see the doc comment); an unreadable time simply leaves the node without one.
  const ownTime = inputs.fresh.components[0]?.time
  const stamp = (hash: string | undefined, at: string | undefined): { hash: string; at?: string } | undefined =>
    hash === undefined || hash === '' ? undefined : { hash, ...(at === undefined ? {} : { at }) }
  const currentHost = stamp(inputs.currentHostFace, meta.collectedAt)
  const baselineHost = stamp(inputs.fresh.hostFaceHash, ownTime)
  const runtimeNode = stamp(inputs.runtime.hostFaceHash, inputs.runtime.capturedAt)
  const currentClient = stamp(inputs.currentClientFace, meta.collectedAt)
  const baselineClient = stamp(clientBaseline, ownTime)
  // ABSENT repositories (dsh-web 的恒 null 行): named so the panel can say
  // 不可得 / 不适用 instead of folding them into a silent OK (判据②).
  const absent = inputs.fresh.components
    .filter(component => component.clientFaceHash === null)
    .map(component => component.repository)
  // The CONFIG axis (panel-v2-1227 · 独立轴): the 现读 ↔ 生效戳 comparison ①
  // plus the moved parts grouped into the two activation lanes. Owner tags
  // follow the hot predicate's own single source (谎C 判热单源): a hot
  // `ui-*` settings section is the page's face, every other unit the host's.
  const loadFailed = inputs.configLoadFailed !== undefined
  const configAction = inputs.configAction
  const movedParts = movedConfigParts(inputs.runtime.sCfgParts, inputs.fresh.sCfgParts)
  const configItem = (part: RestartConfigPart): { path: string; section?: string; owner: 'host' | 'client' } => ({
    path: part.path,
    ...(part.section === undefined ? {} : { section: part.section }),
    owner: part.section !== undefined && part.section.startsWith('ui-') ? 'client' : 'host',
  })
  const hotItems = movedParts.filter(part => hotAppliedPart(part)).map(configItem)
  const restartItems = movedParts.filter(part => !hotAppliedPart(part)).map(configItem)
  // A lane waits while the config moved and this lane carries the pending
  // mode; an unclassified move waits on BOTH lanes (honest: something waits
  // and the parts cannot be named), and no move leaves both applied.
  const laneStatus = (waiting: boolean): 'applied' | 'pending' =>
    configMoved && (configAction === undefined || waiting) ? 'pending' : 'applied'
  const configCurrent = stamp(inputs.configStamp, meta.collectedAt)
  const configEffective = stamp(inputs.runtime.sCfg, inputs.runtime.sCfgAppliedAt ?? inputs.runtime.capturedAt)
  return {
    host: {
      nodes: {
        ...(currentHost === undefined ? {} : { current: currentHost }),
        ...(baselineHost === undefined ? {} : { baseline: baselineHost }),
        ...(runtimeNode === undefined ? {} : { runtime: runtimeNode }),
      },
      conditions: {
        building: hostBuilding,
        'fresh-missing': freshMissing,
        'build-failed': buildFailed,
        'stamps-unavailable': hostStampsUnavailable,
        'source-moved': hostSourceMoved,
        'runtime-moved': runtimeMoved,
        agree: hostAgree,
      },
    },
    client: {
      nodes: {
        ...(currentClient === undefined ? {} : { current: currentClient }),
        ...(baselineClient === undefined ? {} : { baseline: baselineClient }),
      },
      conditions: {
        building: clientBuilding,
        'fresh-missing': freshMissing,
        'build-failed': buildFailed,
        'baseline-missing': baselineMissing,
        'stamps-unavailable': clientStampsUnavailable,
        'source-moved': clientSourceMoved,
        agree: clientAgree,
      },
      ...(absent.length === 0 ? {} : { absent }),
    },
    config: {
      nodes: {
        ...(configCurrent === undefined ? {} : { current: configCurrent }),
        ...(configEffective === undefined ? {} : { effective: configEffective }),
      },
      conditions: {
        moved: configMoved,
        'load-failed': loadFailed,
        agree: !configMoved && !loadFailed,
      },
      lanes: {
        hot: { items: hotItems, status: laneStatus(configAction === 'refresh') },
        restart: { items: restartItems, status: laneStatus(configAction === 'restart') },
      },
      ...(configAction === undefined ? {} : { action: configAction }),
    },
  }
}

/**
 * Read the build-start capture time behind the BUILDING lamp, for the timer
 * tooltip only (build-timer-tooltip-1101); the lamp itself keys on the
 * capture's existence. A malformed or unreadable capture degrades to
 * `undefined` — the plain Building copy — instead of failing the judgment.
 * Production reads it in the external collector while gathering; kept as a
 * pure file read for that consumer and for tests.
 * @param repositoryRoot - Harness repository tree holding `.dsh-build`.
 * @returns The capture time (ISO 8601) or `undefined` when unreadable.
 */
export function readBuildStartCaptureTime(repositoryRoot: string): string | undefined {
  let text: string
  try {
    text = readFileSync(join(repositoryRoot, STAMP_DIR, START_CAPTURE_FILE), 'utf8')
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  if (record.kind !== 'harness-start' || record.version !== 1) return undefined
  const time = record.time
  return typeof time === 'string' && Number.isFinite(Date.parse(time)) ? time : undefined
}

/** Injection seams for one state read: the DSH home (or a direct path) holding
 * the collector's state file. Production resolves the DSH home. */
export interface RestartSignalOptions {
  /** DSH home whose state file answers; defaults to `resolveDshHome()`. */
  readonly dshHome?: string
  /** Direct state-file path; wins over `dshHome`. Tests substitute a fixture file. */
  readonly statePath?: string
}

/** Resolve the state file one collect reads. */
function statePathOf(options: RestartSignalOptions): string {
  if (options.statePath !== undefined) return options.statePath
  // Cross-process isolation seam (build-dispatch E2E 机检⑦): a shell-exported
  // absolute path wins over the data root, so a subprocess judge (the executor
  // kicked through the watchdog) reads exactly the isolated state the E2E
  // wrote — production never sets it and falls through to the data root.
  const override = process.env.DSH_RESTART_SIGNAL_STATE
  if (override !== undefined && override !== '') return override
  return join(resolveDshHome(options.dshHome), RESTART_SIGNAL_STATE_FILE)
}

/** Validate one parsed state-file body; a malformed file is a hard failure
 * (loud), never a silently wrong answer. */
function parseStateEntry(text: string, path: string): RestartSignalStateEntry {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error)
    throw new Error(`restart-signal state file is not JSON (${path}): ${cause}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`restart-signal state file has a non-object body (${path})`)
  }
  const schema: unknown = Reflect.get(parsed, 'schema')
  if (schema !== RESTART_SIGNAL_STATE_SCHEMA) {
    throw new Error(`restart-signal state file schema mismatch (${path}): ${String(schema)}`)
  }
  const collectedAt: unknown = Reflect.get(parsed, 'collectedAt')
  if (typeof collectedAt !== 'string' || !Number.isFinite(Date.parse(collectedAt))) {
    throw new Error(`restart-signal state file has no readable collectedAt (${path})`)
  }
  const judgment = parseStateJudgment(Reflect.get(parsed, 'judgment'))
  if (judgment === undefined) {
    throw new Error(`restart-signal state file has a malformed judgment (${path})`)
  }
  const repositoryRoot: unknown = Reflect.get(parsed, 'repositoryRoot')
  return { collectedAt, judgment, repositoryRoot: typeof repositoryRoot === 'string' ? repositoryRoot : undefined }
}

/** Shape-check the collector's judgment against the same vocabulary the wire
 * validator uses (shared {@link resolveRestartSignal} — one vocabulary, two
 * readers), plus the judgment-only `detail`/`facts` seats. */
function parseStateJudgment(value: unknown): RestartSignalJudgment | undefined {
  const view = resolveRestartSignal(value)
  // Narrow for Reflect.get: the wire validator already proved the body an
  // object with both axes, but TypeScript cannot carry that across the call.
  if (view === undefined || typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const detail: unknown = Reflect.get(value, 'detail')
  if (typeof detail !== 'string') return undefined
  // Per-axis judgment detail: required on the /2 state file (the pure judge
  // always writes it) but stripped from the wire view — read it off the raw
  // body and re-attach, so the judgment type keeps its log/test surface.
  const host = parseStateAxisJudgment(Reflect.get(value, 'host'), view.host)
  if (host === undefined) return undefined
  const client = parseStateAxisJudgment(Reflect.get(value, 'client'), view.client)
  if (client === undefined) return undefined
  const facts = parseStateFacts(Reflect.get(value, 'facts'))
  if (facts === 'invalid') return undefined
  return {
    host,
    client,
    ...(view.release === undefined ? {} : { release: view.release }),
    ...(view.version === undefined ? {} : { version: view.version }),
    // Effective-version seat rides the shared wire validator (non-empty string
    // passes through, anything else is absent — fail-soft, 不撒谎).
    ...(view.effectiveVersion === undefined ? {} : { effectiveVersion: view.effectiveVersion }),
    // Build-version seat: the same shared validator, one row further down.
    ...(view.buildVersion === undefined ? {} : { buildVersion: view.buildVersion }),
    // Configuration-load receipt (P3): shared validator, fail-soft to absent.
    ...(view.configLoad === undefined ? {} : { configLoad: view.configLoad }),
    // Pipeline display seat: rides the shared wire validator — an absent or
    // malformed seat drops only itself, the judgment stands (fail-soft).
    ...(view.pipeline === undefined ? {} : { pipeline: view.pipeline }),
    detail,
    ...(facts === undefined ? {} : { facts }),
  }
}

/** Re-attach the judgment-only `detail` seat to one already wire-validated
 * axis; a missing or non-string detail fails the whole judgment (loud) — the
 * /2 collector always writes it, so its absence means a malformed file. */
function parseStateAxisJudgment(raw: unknown, axis: RestartSignalAxisView): RestartSignalAxisJudgment | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const detail: unknown = Reflect.get(raw, 'detail')
  if (typeof detail !== 'string') return undefined
  return { ...axis, detail }
}

/** Shape-check the optional facts seat; `undefined` = absent, `'invalid'` = malformed. */
function parseStateFacts(value: unknown): RestartSignalFacts | undefined | 'invalid' {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'invalid'
  const configStamp: unknown = Reflect.get(value, 'configStamp')
  if (typeof configStamp !== 'string') return 'invalid'
  const rawHost: unknown = Reflect.get(value, 'currentHostFace')
  if (rawHost !== undefined && typeof rawHost !== 'string') return 'invalid'
  const ownFaceMoved: unknown = Reflect.get(value, 'ownFaceMoved')
  if (ownFaceMoved !== undefined && typeof ownFaceMoved !== 'boolean') return 'invalid'
  return {
    currentHostFace: rawHost === undefined ? undefined : rawHost,
    configStamp,
    ...(ownFaceMoved === undefined ? {} : { ownFaceMoved }),
  }
}

/** Identity of one judgment for change detection: only the seats that can move
 * a listener's mind, in a fixed order, so a rewritten-but-identical file never
 * re-fires the roster or the push leg. */
function judgmentKey(judgment: RestartSignalJudgment): string {
  const axis = (seat: RestartSignalAxisJudgment): unknown[] => [
    seat.state,
    seat.reasons ?? null,
    seat.startedAt ?? null,
    seat.linkedRepo ?? null,
    // linked-lamp-twostate-1111: the pair moves a listener's mind (plain
    // linked line → building/failed), so it keys the change detection and the
    // push bell rings on the transition.
    seat.linkedBuild ?? null,
    seat.linkedBuildFailures ?? null,
    // P2 刷新粗分: a reclassified activation action changes the host copy
    // (restart → refresh), so it keys the change detection like the rest.
    seat.configAction ?? null,
    seat.detail,
  ]
  return JSON.stringify([
    axis(judgment.host),
    axis(judgment.client),
    judgment.release ?? null,
    judgment.version ?? null,
    // E案生效版本: a moved effective number is new information to a listener
    // (the panel row changes), so it keys the change detection like `version`.
    judgment.effectiveVersion ?? null,
    // 三号直显 (分期4): a moved build number changes the panel's `Build` row,
    // so it keys the change detection in the effective leg's own position
    // (right after it, the rest of the order untouched — a new number is a
    // new push either way).
    judgment.buildVersion ?? null,
    // P3 配置加载回执: a receipt transition (pending → applied, or a newly
    // named failure) is a new state a listener's mind must change on.
    judgment.configLoad ?? null,
    judgment.detail,
    judgment.facts === undefined
      ? null
      : [judgment.facts.currentHostFace ?? null, judgment.facts.configStamp, judgment.facts.ownFaceMoved ?? null],
  ])
}

/** Path of the file the current reader is keyed on; a path switch (fixture
 * swap) resets the whole read state so one store never answers for another. */
let readPath: string | undefined

/** `mtimeMs|size` of the last parsed file; a change is a new collection. */
let readKey: string | undefined

/** The most recent FRESH judgment this process served — the stale-file
 * fallback (过期回上次值) and the route's timeout fallback alike. */
let lastJudgment: RestartSignalJudgment | undefined

/** Key of the judgment last published, so identical rewrites stay quiet. */
let publishedKey: string | undefined

let inFlight: Promise<RestartSignalJudgment> | undefined

/** Host-side observers of every fresh judgment (P3: the auto-build throttle and the
 * restart disposition both ride the route/polling stream instead of running
 * a second collector). Listener failures are isolated to one stderr line. */
const judgmentListeners = new Set<(judgment: RestartSignalJudgment) => void>()

/** Host-side observers of a refreshed state read — the route registration maps
 * this onto the allowlisted `restart-signal/changed` push (语义随迁 ②: the
 * host still rings the bell when, and only when, the judgment moved). */
const refreshListeners = new Set<(judgment: RestartSignalJudgment) => void>()

/**
 * Observe every fresh judgment the state machine delivers (once per new state
 * file read whose judgment moved, on every collect path: recheck route,
 * polling, client calls).
 * @param listener - Called with the judgment carrying its machine facts.
 * @returns Unsubscribe handle.
 */
export function onRestartSignalJudgment(listener: (judgment: RestartSignalJudgment) => void): () => void {
  judgmentListeners.add(listener)
  return () => { judgmentListeners.delete(listener) }
}

/**
 * Observe refreshed state reads (a new collection whose judgment moved): the
 * push leg's source. Fires at most once per collector write, never on a
 * repeated identical judgment.
 * @param listener - Called with the refreshed judgment.
 * @returns Unsubscribe handle.
 */
export function onRestartSignalStateRefresh(listener: (judgment: RestartSignalJudgment) => void): () => void {
  refreshListeners.add(listener)
  return () => { refreshListeners.delete(listener) }
}

function publishJudgment(judgment: RestartSignalJudgment): void {
  for (const listener of judgmentListeners) {
    try {
      listener(judgment)
    } catch (error) {
      process.stderr.write(`ui-settings-general: restart-signal judgment listener failed: ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
  for (const listener of refreshListeners) {
    try {
      listener(judgment)
    } catch (error) {
      process.stderr.write(`ui-settings-general: restart-signal refresh listener failed: ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
}

/**
 * Read the collector's state file and answer the freshest servable judgment.
 * Concurrent callers coalesce into one read (the 单飞合并 contract survives
 * the move: repeated call paths stay idempotent per design 设计 §三).
 *
 * A changed `mtime+size` is a new collection: it is parsed, published to the
 * observer roster (and the refresh listeners — the push bell), and, while
 * fresh, becomes the served judgment. An unchanged key answers the stored
 * judgment verbatim without touching the file again. A stale file never
 * adopts: the last fresh judgment serves, and without one the read rejects
 * with {@link RestartSignalStateUnavailableError} — never a hang, never a
 * silently stale answer.
 * @param options - State-file seams; production resolves the DSH home.
 * @returns The fresh (or stale-fallback) judgment.
 * @throws {@link RestartSignalStateUnavailableError} when nothing servable exists;
 *   a malformed or unreadable file rejects with a plain error (route → 500).
 */
export function collectRestartSignal(options: RestartSignalOptions = {}): Promise<RestartSignalJudgment> {
  inFlight ??= readState(options).finally(() => { inFlight = undefined })
  return inFlight
}

async function readState(options: RestartSignalOptions): Promise<RestartSignalJudgment> {
  const path = statePathOf(options)
  if (readPath !== path) {
    readPath = path
    readKey = undefined
    lastJudgment = undefined
    publishedKey = undefined
  }
  let mtimeMs: number
  let size: number
  try {
    const info = await stat(path)
    mtimeMs = info.mtimeMs
    size = info.size
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new RestartSignalStateUnavailableError(`restart-signal state file absent: ${path} (collector not written yet?)`)
    }
    throw error
  }
  const key = `${String(mtimeMs)}|${String(size)}`
  if (key === readKey) {
    if (lastJudgment !== undefined) return lastJudgment
    throw new RestartSignalStateUnavailableError(`restart-signal state file still stale: ${path}`)
  }
  const entry = parseStateEntry(await readFile(path, 'utf8'), path)
  readKey = key
  const fresh = Date.now() - mtimeMs <= STATE_FRESH_MS
  if (!fresh) {
    // 过期回上次值: a stale collection never publishes and never adopts.
    if (lastJudgment !== undefined) return lastJudgment
    throw new RestartSignalStateUnavailableError(
      `restart-signal state file stale (age ${String(Math.round((Date.now() - mtimeMs) / 1000))}s > ${String(STATE_FRESH_MS)}ms) and no previous judgment: ${path}`,
    )
  }
  const identity = judgmentKey(entry.judgment)
  if (publishedKey !== identity) {
    publishedKey = identity
    publishJudgment(entry.judgment)
  }
  lastJudgment = entry.judgment
  return entry.judgment
}

/**
 * Drop the state-file mtime key so the next collect re-reads the file
 * instead of answering from the pre-move read. The push sensor calls this
 * when its fingerprint or build-marker delta proved a move
 * (restart-signal-poll-host): the file the collector writes after that move
 * — and every page pull `restart-signal/changed` pokes — must be read anew.
 * The last fresh judgment stays (it is the stale-file fallback, not an answer
 * the move discredited: the move is about freshness, which the mtime key
 * now carries).
 */
export function invalidateRestartSignalCache(): void {
  readKey = undefined
}

/**
 * The most recent FRESH judgment this process served, however old — the
 * recheck route's timeout answers from it so a hung read can never hang the
 * request (an old truth beats a hang, never a fresher-than-truth guess).
 * @returns The stored judgment; `undefined` before the first fresh read.
 */
export function lastRestartSignalJudgment(): RestartSignalJudgment | undefined {
  return lastJudgment
}

/**
 * Persist this process's runtime capture (R) where the external collector can
 * read it: one atomic write at route registration, never per request. R is a
 * process-start fact — the host face this process loaded plus the S_cfg of its
 * capture moment — and without this file the collector could only ever compare
 * a fresh baseline against itself, erasing the NEED_ACTIVATE['built'] branch entirely.
 *
 * Failures are loud on stderr and never take the registration down (the route
 * serves whatever the collector manages to write; a collector that finds no
 * runtime capture fails loudly on its own side).
 * @param dshHome - DSH home to write into; defaults to `resolveDshHome()`.
 */
export function persistRestartSignalRuntime(dshHome?: string): void {
  // Test workers inherit the real home unless a spec sandboxes it (the
  // DSH_HOME override pattern restart-stamp specs use): never let a suite
  // clobber the production capture — a sandboxed run opts back in. Same
  // guard as session-controller's fork-ledger write (commands.ts).
  if (process.env.VITEST !== undefined && process.env.DSH_HOME === undefined) return
  try {
    const stamp = restartStamp(dshHome === undefined ? {} : { dshHome })
    const target = join(dshHome ?? resolveDshHome(), RESTART_SIGNAL_RUNTIME_FILE)
    mkdirSync(dirname(target), { recursive: true })
    const tempPath = `${target}.tmp-${String(process.pid)}`
    writeFileSync(tempPath, JSON.stringify({ schema: RESTART_SIGNAL_RUNTIME_SCHEMA, ...stamp }))
    renameSync(tempPath, target)
  } catch (error) {
    process.stderr.write(`ui-settings-general: restart-signal runtime capture persist failed: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}

/** Drop the read state, both rosters, and the coalescing slot; tests only. */
export function resetRestartSignalForTest(): void {
  inFlight = undefined
  readPath = undefined
  readKey = undefined
  lastJudgment = undefined
  publishedKey = undefined
  judgmentListeners.clear()
  refreshListeners.clear()
}

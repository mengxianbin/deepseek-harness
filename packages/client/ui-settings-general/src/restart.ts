/** Restart capability contract shared by the Host route and the browser button. */

/** Browser fetch route asking the Host to dispatch its configured restart command. */
export const RESTART_PATH = '/api/restart'

/** Page-global name carrying the Host's restart-capability marker. */
export const RESTART_GLOBAL = '__DSH_RESTART__'

/** Capability marker the Host injects into the served page when a restart command is configured. */
export interface RestartCapability {
  /** True when the Host configured a restart command the browser may dispatch. */
  readonly configured: boolean
}

/**
 * Validate the injected restart declaration; an absent or malformed value
 * disables the capability instead of failing the page.
 * @param value - raw `__DSH_RESTART__` page global.
 * @returns whether the Host announced a configured restart command.
 */
export function resolveRestartCapability(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Reflect.get(value, 'configured') === true
}

/** Browser fetch route serving the Host's externally-collected restart-signal
 * state (intent naming, offhost-1110): the answer is the latest
 * judgment the off-host collector wrote to the DSH-home state file — the route
 * itself recomputes nothing. */
export const RESTART_SIGNAL_STATE_PATH = '/api/restart-signal/state'

/**
 * The five-state restart signal, judged per axis (prod-version-mgmt-1211 P1,
 * 7→5 breaking): `OK` (that axis agrees), `NEED_BUILD` (source moved past the
 * build baseline, or no baseline yet — the old `INIT` folds in as the `init`
 * reason), `BUILDING` (a build covering that face is running), `BUILD_FAILED`
 * (the last build failed), `NEED_ACTIVATE` (a newer build or a configuration
 * change awaits activation — the old `NEED_RESTART`; on the client axis the
 * activation is a page refresh). The informational twin `CLIENT_UPDATED` is
 * gone: a client-face gap is a `NEED_BUILD` like any other, and a stale page
 * against a newer build is the client axis's `NEED_ACTIVATE`.
 */
export type RestartSignalState = 'OK' | 'NEED_BUILD' | 'BUILDING' | 'BUILD_FAILED' | 'NEED_ACTIVATE'

/** Which face of the product a judgment describes. */
export type RestartSignalAxis = 'host' | 'client'

/**
 * Why an axis sits where it sits; the seat is a LIST so dual causes both show
 * (双因都列 — a configuration change and a newer build light the same lamp
 * together, in that priority order).
 *
 * - `init` — `NEED_BUILD`: no build baseline yet (never built / manifest missing).
 * - `source` — `NEED_BUILD`: source moved past the build baseline.
 * - `unavailable` — `NEED_BUILD`: current stamps unreadable; conservatively a gap.
 * - `config` — `NEED_ACTIVATE` (host): configuration changed since R.
 * - `built` — `NEED_ACTIVATE`: a newer build awaits activation (host restart,
 *   client refresh).
 * - `refused` — `NEED_BUILD` (host): the auto-build executor refused to bake
 *   this tree because its working tree is dirty (P2 拒建, prod-version-mgmt-1211):
 *   the copy names 被 dirty 拦 — commit first — instead of the machine's 失职.
 * - `missed` — `NEED_BUILD` (host): a build has been owed (watchdog debt line)
 *   for longer than the grace window with no executor response on the journal
 *   (P2 失职分流): the auto-build leg is not answering, not merely queued.
 * - `config-invalid` — `NEED_ACTIVATE` (host): a changed configuration FILE
 *   fails its parse probe (P3 加载失败) — the independent reason that压住 the
 *   restart suggestion until the file is fixed: restarting a host onto a
 *   broken config is the documented death path.
 */
export type RestartSignalReason =
  | 'init' | 'source' | 'unavailable' | 'config' | 'built'
  | 'refused' | 'missed' | 'config-invalid'

/** Every legal signal state, for response validation. */
export const RESTART_SIGNAL_STATES: readonly RestartSignalState[] = [
  'OK', 'NEED_BUILD', 'BUILDING', 'BUILD_FAILED', 'NEED_ACTIVATE',
]

/** Every legal reason, for response validation. */
export const RESTART_SIGNAL_REASONS: readonly RestartSignalReason[] = [
  'init', 'source', 'unavailable', 'config', 'built',
  'refused', 'missed', 'config-invalid',
]

/** One axis's seat on the wire: state plus the display seats that hang off it. */
export interface RestartSignalAxisView {
  readonly state: RestartSignalState
  /** Present only on `NEED_BUILD` / `NEED_ACTIVATE`: why the axis sits there;
   * absent on the other states (the state alone carries them). */
  readonly reasons?: readonly RestartSignalReason[]
  /** Present only on `BUILDING` when the start capture carried a readable
   * time: build start (ISO 8601), rendered locally as the timer tooltip —
   * `HH:mm 起 · 已 <elapsed>` (build-timer-tooltip-1101). */
  readonly startedAt?: string
  /** Present only on a linked-only host `NEED_BUILD` (own face agrees, a linked
   * tree drifted): the drifted linked repository path the copy names, so the
   * lamp points at the tree that owes a build instead of sending the user to
   * a main-tree build that cannot clear it (build-scope-rework-1105 A). */
  readonly linkedRepo?: string
  /** Present only on a linked-only `NEED_BUILD` whose named tree carries a
   * data-confirmed machine build state (linked-lamp-twostate-1111): `building`
   * = the watchdog dispatched a build for that tree and no terminal journal
   * line followed; `failed` = the per-tree account records the last attempt
   * failed; `deferred` = the heavy-io gate queued the build for the nightly
   * window (autobuild-linked-leg-daily-1224 丙案 — 「已排队等夜窗」, never the
   * failure copy). Absent when the account/journal do not confirm any of the
   * three — the copy falls back to the plain linked line instead of guessing
   * (不撒谎). */
  readonly linkedBuild?: LinkedBuildState
  /** Present only beside `linkedBuild: 'failed'`: the per-tree failure account
   * count the copy names. The pair is sanitized as one seat: `failed` without
   * a readable count drops `linkedBuild` too. */
  readonly linkedBuildFailures?: number
  /** Present only on a host `NEED_ACTIVATE` whose `reasons` carry `config`
   * (P2 刷新粗分, prod-version-mgmt-1211): how the changed configuration
   * wants to take effect — `refresh` = every moved part is a hot-loaded
   * `ui-*` settings section (a page refresh finishes it), `restart` = at
   * least one moved part needs the host process restarted. The copy picks the
   * action from this seat instead of assuming restart; absent when the
   * judgment could not classify (old runtime capture) or `config` is not
   * among the reasons — the copy then falls back to the plain restart line. */
  readonly configAction?: ConfigActivationAction
}

/** How a configuration change wants to take effect (P2 刷新粗分). */
export type ConfigActivationAction = 'restart' | 'refresh'

/** A data-confirmed machine build state for the linked tree the lamp names.
 * `deferred` = queued for the nightly window (the gate's S3 defer), the
 * seat that keeps 「已排队等夜窗」 apart from a real failure. */
export type LinkedBuildState = 'building' | 'failed' | 'deferred'

/**
 * The build identity the Host currently serves, read from the harness build
 * manifest (written by every build). The browser compares it against its own
 * build-time identity (the `DSH_CLIENT_COMMIT_HASH` / `DSH_CLIENT_GIT_DIRTY`
 * defines baked into the page bundle) to judge its axis's `NEED_ACTIVATE` —
 * hash comparison only; nothing here reads a clock.
 */
export interface RestartBuildRelease {
  /** Build-time HEAD of the harness tree (short form), as the manifest recorded it. */
  readonly commit: string
  /** Whether that build ran on a dirty tree. */
  readonly dirty: boolean
  /** Manifest write time of that build (ISO 8601) — display only
   * (时间只给人读): the panel's "loaded before build" note compares the
   * page's load instant against it; no judgment ever reads it. Absent on a
   * manifest that predates the field. */
  readonly builtAt?: string
}

/**
 * The version label's parts — display only (时间只给人读, prod-version-mgmt-1211
 * 判据: judgment compares hashes, never time). The renderer formats
 * `<branch><YYMMDD.HHMMSS>-<hash8>` and appends `*` when `dirty`.
 */
export interface RestartVersionLabel {
  /** Branch of the representative repository (the newest committer time). */
  readonly branch: string
  /** Newest commit instant across the in-scope repositories (ISO 8601). */
  readonly time: string
  /** Combined source hash over the in-scope repositories' face stamps — first 8 hex. */
  readonly hash: string
  /** Whether any in-scope repository is dirty; the renderer marks `*`. */
  readonly dirty: boolean
}

/**
 * The version label the face hover and the panel header print:
 * `<branch><YYMMDD.HHMMSS>-<hash8>` with a trailing `*` on a dirty
 * tree — display only (时间只给人读; the judgment itself compares hashes).
 * The FULL branch name rides the label since the 2026-12-13 改判 (原话
 * 「把 分支首字母 前缀 改成 完整分支名，然后用 - 分隔 … 比如
 * master-261213.120507-abcdef」): the numbers fold into the panel, so
 * length stopped mattering and the reader can spot an odd branch without a
 * per-number hover. Lives beside its parts type so the scripts side (E案生效
 * 号、构建期烤入) formats through the ONE formatter — no second
 * implementation to drift.
 * @param version - the version-label parts (source / effective / baked).
 * @returns the formatted label.
 */
export function formatVersionLabel(version: RestartVersionLabel): string {
  const date = new Date(version.time)
  const pad2 = (value: number): string => String(value).padStart(2, '0')
  const stamp = `${String(date.getFullYear()).slice(2)}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`
    + `.${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
  return `${version.branch}-${stamp}-${version.hash}${version.dirty ? '*' : ''}`
}

/** One restart-signal answer as the browser store carries it: two axes plus display seats. */
export interface RestartSignalView {
  readonly host: RestartSignalAxisView
  readonly client: RestartSignalAxisView
  /** The build the Host serves; absent on a manifest that predates the field
   * (the client axis then keeps its server-side judgment — fail-soft). */
  readonly release?: RestartBuildRelease
  /** Version label parts; absent when any gather leg was unreadable (不撒谎). */
  readonly version?: RestartVersionLabel
  /** Host effective version — the label of the build this host process
   * ACTUALLY LOADED (E案生效版本, prod-version-mgmt-1211 分期3), already
   * formatted by {@link formatVersionLabel} (e.g. `master-261212.111902-36f0aff2`,
   * trailing `*` on a dirty tree). The page's own baked twin rides the
   * `DSH_CLIENT_VERSION_LABEL` define and the newest on-disk build rides the
   * `buildVersion` seat; since 分期4 the panel prints all three numbers as
   * their own rows instead of merging the two effective legs. Absent whenever
   * any leg is unreadable — the row hides rather than guesses (不撒谎,
   * fail-soft). */
  readonly effectiveVersion?: string
  /** Build version (三号直显, prod-version-mgmt-1211 分期4): the label of the
   * NEWEST build this tree holds on disk — the `versionLabel` block frozen
   * into the manifest the collector read FRESH this run, already formatted by
   * {@link formatVersionLabel}. It is the third machine source beside the
   * host-effective seat (what this process loaded) and the page leg (what
   * this bundle baked): a build finished after the last restart forks it from
   * the host number and the panel prints the `Build` row. Absent on a pre-E
   * manifest or a malformed block — the row hides rather than guesses
   * (不撒谎, fail-soft). */
  readonly buildVersion?: string
  /** Configuration load outcome (P3, attached post-judge by the collector);
   * absent when the collector could not compute it (an INIT run or an old
   * runtime capture without config parts) — the receipt row hides. */
  readonly configLoad?: RestartConfigLoad
  /** The pipeline display seat (version-lamp-selfconsistency-1224, 乙案): both
   * axes' judgment operands — node display values plus every condition's
   * current truth — attached post-judge by the collector from the SAME inputs
   * the judgment consumed (同源). Display only: no judgment reads it back, and
   * the version numbers it sits beside stay display seats too (号不参与判定).
   * Absent on a pre-pipeline collector or a malformed body (fail-soft — the
   * panel then hides the whole pipeline section instead of guessing). */
  readonly pipeline?: RestartPipeline
}

/** The two optional seats {@link resolveLinkedBuildSeat} adjudicates as one pair. */
export interface LinkedBuildSeat {
  readonly linkedBuild: LinkedBuildState
  readonly linkedBuildFailures?: number
}

/**
 * The configuration load's outcome, attached post-judge by the collector
 * (P3 配置加载结果上 wire, prod-version-mgmt-1211) — machine facts only:
 *
 * - `applied` — the fresh S_cfg agrees with R's (restamped on the hot write
 *   path or unchanged since capture); `at` is the restamp instant when one
 *   happened (display).
 * - `pending-restart` — the configuration moved and at least one moved part
 *   is not on the hot write surface: the host process must restart.
 * - `pending-refresh` — every moved part is a patch file on the hmr watch
 *   face the host applied (or watches): the page refresh finishes it. The
 *   trigger face IS that watch face — `settings.yaml` is read by nobody at
 *   runtime, so it classifies as `pending-restart` (残余① 词面处置,
 *   config-stamp-residuals-1228).
 * - `failed` — a changed configuration file failed its parse probe; `file`
 *   and `reason` name it, and the judgment swaps the `config` reason for
 *   `config-invalid` so the restart suggestion stays压住 until the file is
 *   fixed.
 *
 * The pair `failed`+`file`+`reason` sanitizes as one seat (a `failed`
 * without both halves rides neither — the copy falls back to the plain
 * config line, never a half-named file).
 */
export interface RestartConfigLoad {
  readonly status: 'applied' | 'pending-restart' | 'pending-refresh' | 'failed'
  /** The failing configuration file (only beside `status: 'failed'`). */
  readonly file?: string
  /** The parse failure's reason (only beside `status: 'failed'`). */
  readonly reason?: string
  /** Restamp instant (ISO 8601) behind an `applied` seat; display only. */
  readonly at?: string
}

/**
 * Sanitize the linked-build pair as ONE seat (linked-lamp-twostate-1111),
 * fail-open to `undefined`: an unknown `linkedBuild` value, or `failed`
 * without a readable non-negative integer count, drops both — the copy then
 * falls back to the plain linked line, never a half-rendered new state.
 * `building` and `deferred` carry no count. Single source: the wire validator
 * (`resolveRestartSignal`) and the collector's state-file parser share it.
 * @param value - raw `linkedBuild` value (the pair's other seat read alongside).
 * @param failures - raw `linkedBuildFailures` value.
 * @returns the validated pair, or `undefined` when either half is unusable.
 */
export function resolveLinkedBuildSeat(value: unknown, failures: unknown): LinkedBuildSeat | undefined {
  if (value !== 'building' && value !== 'failed' && value !== 'deferred') return undefined
  if (value === 'building') return { linkedBuild: 'building' }
  if (value === 'deferred') return { linkedBuild: 'deferred' }
  if (typeof failures !== 'number' || !Number.isInteger(failures) || failures < 0 || !Number.isSafeInteger(failures)) return undefined
  return { linkedBuild: 'failed', linkedBuildFailures: failures }
}

/** Shape-check one axis seat; `undefined` = absent (no axis at all), `'invalid'` = malformed.
 * Exported for the collector's state-file parser, which shares the wire's
 * validation so one vocabulary can never drift between the two readers. */
export function resolveRestartSignalAxis(value: unknown): RestartSignalAxisView | undefined | 'invalid' {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'invalid'
  const state: unknown = Reflect.get(value, 'state')
  if (typeof state !== 'string' || !RESTART_SIGNAL_STATES.includes(state as RestartSignalState)) return 'invalid'
  const rawReasons: unknown = Reflect.get(value, 'reasons')
  let reasons: readonly RestartSignalReason[] | undefined
  if (rawReasons !== undefined) {
    if (!Array.isArray(rawReasons)) return 'invalid'
    // An empty list carries no cause: fail open to absent (the state stands).
    if (rawReasons.length === 0) reasons = undefined
    else {
      if (!rawReasons.every(reason => typeof reason === 'string' && RESTART_SIGNAL_REASONS.includes(reason as RestartSignalReason))) return 'invalid'
      reasons = rawReasons as readonly RestartSignalReason[]
    }
  }
  // An unreadable build-start time fails the axis (the badge keeps its
  // previous state) rather than rendering a broken timer string.
  const startedAt: unknown = Reflect.get(value, 'startedAt')
  if (startedAt !== undefined && (typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt)))) return 'invalid'
  // The linked-drift repository name is copy data: an empty or non-string
  // value fails the axis the same way (never render a broken repo seat).
  const linkedRepo: unknown = Reflect.get(value, 'linkedRepo')
  if (linkedRepo !== undefined && (typeof linkedRepo !== 'string' || linkedRepo === '')) return 'invalid'
  // The linked-build pair is display data: a missing or malformed half fails
  // open to no new state (the plain linked line keeps the lamp honest).
  const linkedBuild = resolveLinkedBuildSeat(Reflect.get(value, 'linkedBuild'), Reflect.get(value, 'linkedBuildFailures'))
  // The config-activation action (P2 刷新粗分): copy data on a config-carrying
  // NEED_ACTIVATE — a present-but-unknown value fails the axis loud (the
  // badge keeps its previous state), an absent value is the fail-soft leg
  // every pre-P2 collector sends.
  const configAction: unknown = Reflect.get(value, 'configAction')
  if (configAction !== undefined && configAction !== 'restart' && configAction !== 'refresh') return 'invalid'
  return {
    state: state as RestartSignalState,
    ...(reasons === undefined ? {} : { reasons }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(linkedRepo === undefined ? {} : { linkedRepo }),
    ...(linkedBuild === undefined ? {} : linkedBuild),
    ...(configAction === undefined ? {} : { configAction }),
  }
}

/** Shape-check the release seat; malformed = absent (fail-soft, server judgment stands). */
function resolveRelease(value: unknown): RestartBuildRelease | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const commit: unknown = Reflect.get(value, 'commit')
  if (typeof commit !== 'string' || commit === '') return undefined
  const dirty: unknown = Reflect.get(value, 'dirty')
  if (typeof dirty !== 'boolean') return undefined
  // builtAt (display only): an unreadable time drops just the seat — the
  // release (and its hash comparison) stands without the clock leg.
  const builtAt: unknown = Reflect.get(value, 'builtAt')
  return {
    commit,
    dirty,
    ...(typeof builtAt === 'string' && Number.isFinite(Date.parse(builtAt)) ? { builtAt } : {}),
  }
}

/** Shape-check the configuration-load receipt (P3); `undefined` = absent or
 * malformed (fail-soft — the receipt row hides, the judgment's own reason
 * still carries the config state). The `failed` trio sanitizes as one seat:
 * without both a file and a reason the whole seat drops. */
export function resolveConfigLoadSeat(value: unknown): RestartConfigLoad | undefined {
  if (value === undefined || typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const status: unknown = Reflect.get(value, 'status')
  if (status !== 'applied' && status !== 'pending-restart' && status !== 'pending-refresh' && status !== 'failed') return undefined
  const file: unknown = Reflect.get(value, 'file')
  const reason: unknown = Reflect.get(value, 'reason')
  const at: unknown = Reflect.get(value, 'at')
  if (status === 'failed') {
    if (typeof file !== 'string' || file === '' || typeof reason !== 'string' || reason === '') return undefined
    return { status, file, reason }
  }
  if (file !== undefined || reason !== undefined) return undefined
  return {
    status,
    ...(typeof at === 'string' && Number.isFinite(Date.parse(at)) ? { at } : {}),
  }
}

/** Shape-check the version seat; malformed = absent (the label simply hides).
 * Exported for the build-frozen `versionLabel` readers (E案生效版本): the
 * start-stamp / manifest parse and the R parse share this one validator with
 * the wire, so a block the wire would reject can never enter the chain. */
export function resolveVersion(value: unknown): RestartVersionLabel | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const branch: unknown = Reflect.get(value, 'branch')
  const time: unknown = Reflect.get(value, 'time')
  const hash: unknown = Reflect.get(value, 'hash')
  const dirty: unknown = Reflect.get(value, 'dirty')
  if (typeof branch !== 'string' || branch === '') return undefined
  if (typeof time !== 'string' || !Number.isFinite(Date.parse(time))) return undefined
  if (typeof hash !== 'string' || !/^[0-9a-f]{6,16}$/u.test(hash)) return undefined
  if (typeof dirty !== 'boolean') return undefined
  return { branch, time, hash, dirty }
}

/** One pipeline node's display values: the hash it shows plus the instant it
 * froze (display only — 时间只给人读, never a judgment input). The panel prints
 * the hash's first eight characters with a local `YYMMDD.HHMMSS` stamp. */
export interface RestartPipelineNode {
  /** The full stamp/hash behind the node (the panel truncates to 8 for display). */
  readonly hash: string
  /** The instant this node froze (ISO 8601); absent when the source carries none. */
  readonly at?: string
}

/** The host pipeline's condition truths — one boolean per judge operand,
 * evaluated independently (post-judge display data, never read back).
 * The config comparison moved to the `pipeline.config` seat's own conditions
 * (panel-v2-1227): this axis speaks the code layer alone. */
export interface RestartPipelineHostConditions {
  readonly building: boolean
  readonly 'fresh-missing': boolean
  readonly 'build-failed': boolean
  readonly 'stamps-unavailable': boolean
  readonly 'source-moved': boolean
  readonly 'runtime-moved': boolean
  readonly agree: boolean
}

/** The client pipeline's SERVER-side condition truths (the browser half —
 * `baked-mismatch` — is the page's own and never rides this wire). */
export interface RestartPipelineClientConditions {
  readonly building: boolean
  readonly 'fresh-missing': boolean
  readonly 'build-failed': boolean
  readonly 'baseline-missing': boolean
  readonly 'stamps-unavailable': boolean
  readonly 'source-moved': boolean
  readonly agree: boolean
}

/** The host axis's pipeline seat: three code-layer nodes (current / baseline
 * / runtime) plus its seven conditions — the config node and its comparison
 * live on the `pipeline.config` seat now (panel-v2-1227 拆轴). A node the
 * source could not fill (no stamp, no baseline) is absent — the panel prints
 * `—` rather than guessing. */
export interface RestartPipelineHost {
  readonly nodes: {
    readonly current?: RestartPipelineNode
    readonly baseline?: RestartPipelineNode
    readonly runtime?: RestartPipelineNode
  }
  readonly conditions: RestartPipelineHostConditions
}

/** The client axis's pipeline seat: the two server-side nodes (current /
 * baseline) plus its seven conditions, and — when any in-scope repository
 * never built a client face — the `ABSENT` repositories whose lamp impact is
 * zero but whose status is 不可得 / 不适用 (the panel says so instead of
 * folding them into a silent OK). The browser half's nodes (page baked-in,
 * served release) are assembled by the page from its own identity and the
 * `release` seat. */
export interface RestartPipelineClient {
  readonly nodes: {
    readonly current?: RestartPipelineNode
    readonly baseline?: RestartPipelineNode
  }
  readonly conditions: RestartPipelineClientConditions
  /** Repositories whose manifest carries `clientFaceHash=null` (folded
   * `ABSENT` on both sides of the comparison). Non-empty rides; an empty set
   * is omitted so the panel's ABSENT block only appears where it is true. */
  readonly absent?: readonly string[]
}

/** One moved configuration part as the config axis shows it (panel-v2-1227):
 * the unit path (`settings.yaml` sections carry their section too) plus the
 * side of the app it belongs to — `client` for a hot `ui-*` settings section
 * (the page consumes it), `host` for every other unit. Display data. */
export interface RestartPipelineConfigItem {
  readonly path: string
  readonly section?: string
  readonly owner: 'host' | 'client'
}

/** One activation lane of the config axis (panel-v2-1227 · 按生效方式分双泳道):
 * the moved parts that take effect this way, and whether this lane still
 * waits — `pending` = the change is waiting on THIS lane, `applied` = this
 * lane already carries its truth (or nothing moved at all). */
export interface RestartPipelineConfigLane {
  readonly items: readonly RestartPipelineConfigItem[]
  readonly status: 'applied' | 'pending'
}

/** The config axis's condition truths (panel-v2-1227): the 现读 ↔ 生效戳
 * comparison (①) split out of the host axis, the parse-probe failure, and
 * their exact negation. Post-judge display data, never read back. */
export interface RestartPipelineConfigConditions {
  readonly moved: boolean
  readonly 'load-failed': boolean
  readonly agree: boolean
}

/** The CONFIG axis seat (panel-v2-1227 · 独立轴): the configuration
 * activation chain on its own axis — 现读 ↔ 生效戳 comparison ①, the two
 * activation lanes (可热轨 / 不可热轨) carrying the owner-tagged moved parts,
 * and the overall classified action when one was classifiable. */
export interface RestartPipelineConfig {
  readonly nodes: {
    /** The fresh configured-source read (S_cfg) this collection judged. */
    readonly current?: RestartPipelineNode
    /** The runtime's effective stamp (R's sCfg) the process actually runs on. */
    readonly effective?: RestartPipelineNode
  }
  readonly conditions: RestartPipelineConfigConditions
  readonly lanes: {
    readonly hot: RestartPipelineConfigLane
    readonly restart: RestartPipelineConfigLane
  }
  /** The classified activation action (P2 刷新粗分) when the moved parts
   * were classifiable; absent on an old runtime capture or no move. */
  readonly action?: ConfigActivationAction
}

/** Both axes' pipeline display seat plus the config axis
 * (version-lamp-selfconsistency-1224 乙案 · panel-v2-1227 三轴拆分). */
export interface RestartPipeline {
  readonly host: RestartPipelineHost
  readonly client: RestartPipelineClient
  /** The CONFIG axis — split out of the host nodes so each axis speaks one
   * layer: code (host/client) vs configuration (panel-v2-1227). */
  readonly config: RestartPipelineConfig
}

/** The host axis's exact condition vocabulary (wire contract — a missing or
 * extra key fails the whole seat, fail-soft to no pipeline at all). The config
 * comparison left for the `pipeline.config` seat's own vocabulary. */
const PIPELINE_HOST_CONDITIONS = [
  'building', 'fresh-missing', 'build-failed', 'stamps-unavailable',
  'source-moved', 'runtime-moved', 'agree',
] as const

/** The config axis's exact condition vocabulary (panel-v2-1227). */
const PIPELINE_CONFIG_CONDITIONS = ['moved', 'load-failed', 'agree'] as const

/** The client axis's exact condition vocabulary (server half only). */
const PIPELINE_CLIENT_CONDITIONS = [
  'building', 'fresh-missing', 'build-failed', 'baseline-missing',
  'stamps-unavailable', 'source-moved', 'agree',
] as const

/** Shape-check one axis's condition map: an object carrying EXACTLY the axis's
 * vocabulary, every value a boolean. Anything else = `undefined` (fail-soft).
 * The exact-vocabulary check is what makes the record-to-interface claims at
 * the call sites below honest (each axis names every key it expects). */
function resolvePipelineConditions(
  value: unknown,
  vocabulary: readonly string[],
): Readonly<Record<string, boolean>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== vocabulary.length) return undefined
  const conditions: Record<string, boolean> = {}
  for (const key of vocabulary) {
    const entry = record[key]
    if (typeof entry !== 'boolean') return undefined
    conditions[key] = entry
  }
  return conditions
}

/** Shape-check one axis's node map: an object whose keys are all in `allowed`
 * and whose values are nodes (non-empty hash string, optional readable time).
 * A missing node is legal (the source had nothing to show); a broken one fails
 * the whole seat (structure bad = the pipeline hides, never a half-render). */
function resolvePipelineNodes(
  value: unknown,
  allowed: readonly string[],
): Record<string, RestartPipelineNode> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const nodes: Record<string, RestartPipelineNode> = {}
  for (const [key, entry] of Object.entries(record)) {
    if (!allowed.includes(key)) return undefined
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
    const node = entry as Record<string, unknown>
    const hash = node.hash
    if (typeof hash !== 'string' || hash === '') return undefined
    const at = node.at
    if (at !== undefined && (typeof at !== 'string' || !Number.isFinite(Date.parse(at)))) return undefined
    nodes[key] = { hash, ...(at === undefined ? {} : { at }) }
  }
  return nodes
}

/** Shape-check one config lane (items + status); `undefined` = malformed. */
function resolveConfigLane(value: unknown): RestartPipelineConfigLane | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const status = record.status
  if (status !== 'applied' && status !== 'pending') return undefined
  const rawItems = record.items
  if (!Array.isArray(rawItems)) return undefined
  const items: RestartPipelineConfigItem[] = []
  for (const raw of rawItems as readonly unknown[]) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const item = raw as Record<string, unknown>
    const path = item.path
    if (typeof path !== 'string' || path === '') return undefined
    const owner = item.owner
    if (owner !== 'host' && owner !== 'client') return undefined
    const section = item.section
    if (section !== undefined && typeof section !== 'string') return undefined
    items.push({ path, ...(section === undefined ? {} : { section }), owner })
  }
  if (Object.keys(record).length !== 2) return undefined
  return { items, status }
}

/** Shape-check the config axis seat's lanes map (EXACTLY hot + restart). */
function resolveConfigLanes(value: unknown): RestartPipelineConfig['lanes'] | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== 2) return undefined
  const hot = resolveConfigLane(record.hot)
  const restart = resolveConfigLane(record.restart)
  if (hot === undefined || restart === undefined) return undefined
  return { hot, restart }
}

/** Shape-check the pipeline display seat; `undefined` = absent or malformed
 * (fail-soft — the panel hides the section, the judgment itself stands).
 * Single source: the wire validator (`resolveRestartSignal`) and the
 * collector's state-file parser share it, so the two readers cannot drift. */
export function resolvePipelineSeat(value: unknown): RestartPipeline | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const host = record.host
  if (typeof host !== 'object' || host === null || Array.isArray(host)) return undefined
  const hostRecord = host as Record<string, unknown>
  const hostNodes = resolvePipelineNodes(hostRecord.nodes, ['current', 'baseline', 'runtime'])
  const hostConditions = resolvePipelineConditions(hostRecord.conditions, PIPELINE_HOST_CONDITIONS)
  if (hostNodes === undefined || hostConditions === undefined) return undefined
  const client = record.client
  if (typeof client !== 'object' || client === null || Array.isArray(client)) return undefined
  const clientRecord = client as Record<string, unknown>
  const clientNodes = resolvePipelineNodes(clientRecord.nodes, ['current', 'baseline'])
  const clientConditions = resolvePipelineConditions(clientRecord.conditions, PIPELINE_CLIENT_CONDITIONS)
  if (clientNodes === undefined || clientConditions === undefined) return undefined
  // The config axis (panel-v2-1227): required alongside host/client — a
  // pre-split seat has no config axis and hides the whole pipeline (the
  // documented wire-mismatch degradation), never a half-render.
  const config = record.config
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return undefined
  const configRecord = config as Record<string, unknown>
  const configNodes = resolvePipelineNodes(configRecord.nodes, ['current', 'effective'])
  const configConditions = resolvePipelineConditions(configRecord.conditions, PIPELINE_CONFIG_CONDITIONS)
  const configLanes = resolveConfigLanes(configRecord.lanes)
  if (configNodes === undefined || configConditions === undefined || configLanes === undefined) return undefined
  const configAction = configRecord.action
  if (configAction !== undefined && configAction !== 'restart' && configAction !== 'refresh') return undefined
  // Absent repositories: validate into a typed list (the panel never sees an
  // `any[]`); an empty list is omitted so the ABSENT block only appears true.
  let absentRepos: readonly string[] | undefined
  const absent = clientRecord.absent
  if (absent !== undefined) {
    if (!Array.isArray(absent)) return undefined
    const repos: string[] = []
    for (const repo of absent as readonly unknown[]) {
      if (typeof repo !== 'string' || repo === '') return undefined
      repos.push(repo)
    }
    if (repos.length > 0) absentRepos = repos
  }
  return {
    // The vocabulary check above pinned every key of each fixed-key interface.
    host: {
      nodes: hostNodes,
      conditions: hostConditions as unknown as RestartPipelineHostConditions,
    },
    client: {
      nodes: clientNodes,
      conditions: clientConditions as unknown as RestartPipelineClientConditions,
      ...(absentRepos === undefined ? {} : { absent: absentRepos }),
    },
    config: {
      nodes: configNodes,
      conditions: configConditions as unknown as RestartPipelineConfigConditions,
      lanes: configLanes,
      ...(configAction === undefined ? {} : { action: configAction }),
    },
  }
}

/**
 * Validate a recheck response; an absent or malformed body leaves the
 * previous badge state in place instead of failing the page.
 * @param value - raw JSON body of a `POST /api/restart-signal/state` response.
 * @returns the validated view, or `undefined` when malformed.
 */
export function resolveRestartSignal(value: unknown): RestartSignalView | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const host = resolveRestartSignalAxis(Reflect.get(value, 'host'))
  const client = resolveRestartSignalAxis(Reflect.get(value, 'client'))
  if (host === undefined || client === undefined || host === 'invalid' || client === 'invalid') return undefined
  const release = resolveRelease(Reflect.get(value, 'release'))
  const version = resolveVersion(Reflect.get(value, 'version'))
  // Host effective version seat: a non-empty string passes through verbatim,
  // anything else (absent / empty / malformed) falls to absent — fail-soft, the
  // panel hides the seat instead of rendering a half-truth (不撒谎).
  const effectiveVersion: unknown = Reflect.get(value, 'effectiveVersion')
  // Build version seat (三号直显, 分期4): the exact same fail-soft leg, one
  // row further down the panel — an absent or unusable build number hides the
  // `Build` row, never a guessed one.
  const buildVersion: unknown = Reflect.get(value, 'buildVersion')
  // Configuration-load receipt (P3): fail-soft to absent, same leg as release.
  const configLoad = resolveConfigLoadSeat(Reflect.get(value, 'configLoad'))
  // Pipeline display seat (version-lamp-selfconsistency-1224): fail-soft to
  // absent — an old collector simply carries no pipeline and the panel hides
  // the section; a malformed one hides it too (never a half-rendered flow).
  const pipeline = resolvePipelineSeat(Reflect.get(value, 'pipeline'))
  return {
    host,
    client,
    ...(release === undefined ? {} : { release }),
    ...(version === undefined ? {} : { version }),
    ...(typeof effectiveVersion === 'string' && effectiveVersion !== '' ? { effectiveVersion } : {}),
    ...(typeof buildVersion === 'string' && buildVersion !== '' ? { buildVersion } : {}),
    ...(configLoad === undefined ? {} : { configLoad }),
    ...(pipeline === undefined ? {} : { pipeline }),
  }
}

/**
 * Merge the browser's own build identity into the client axis — the missing
 * half the server cannot know (prod-version-mgmt-1211 P1, 待核①): the server
 * judges stamps, but only the page knows which bundle it loaded. A server
 * build state (`NEED_BUILD` / `BUILDING` / `BUILD_FAILED`) stands verbatim;
 * on a stamp-clean `OK` the page compares its baked
 * `DSH_CLIENT_COMMIT_HASH` / `DSH_CLIENT_GIT_DIRTY` against the served
 * build `release` and reports `NEED_ACTIVATE['built']` when they differ
 * (hash comparison only). Every missing half — no release seat (a manifest
 * predating the field), no baked commit (a partial/dev build) — fails soft
 * to the server's judgment: never a guessed lamp (不撒谎).
 * @param view - The server's validated answer.
 * @param page - This page's build-time identity, read from the baked defines.
 * @returns The view with the client axis completed.
 */
export function mergeClientRelease(
  view: RestartSignalView,
  page: { readonly commit: string | undefined; readonly dirty: boolean },
): RestartSignalView {
  if (view.client.state !== 'OK') return view
  const release = view.release
  if (release === undefined || page.commit === undefined || page.commit === '') return view
  if (page.commit === release.commit && page.dirty === release.dirty) return view
  return { ...view, client: { state: 'NEED_ACTIVATE', reasons: ['built'] } }
}

/**
 * Whether either axis sits in a state that keeps the recheck cadence alive:
 * build gaps and builds keep polling so the next state lands within one
 * cadence even when the host push leg is missed (restart-badge-blindspot-1103),
 * and an activation keeps the attestation (host fork window 90s) and the
 * BUILDING timer walking; any other pair stops the refresh.
 * @param view - The current view.
 * @returns true when the cadence must continue.
 */
export function restartSignalActive(view: RestartSignalView): boolean {
  return [view.host.state, view.client.state]
    .some(state => state === 'NEED_BUILD' || state === 'BUILDING' || state === 'NEED_ACTIVATE')
}

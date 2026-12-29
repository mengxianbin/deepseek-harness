/**
 * Restart-signal runtime stamp (R): the read-only baseline the host process
 * captures once at plugin startup.
 *
 * The capture reads this tree's build manifest plus every linked plugin
 * repository's manifest (capability-gated: a linked repository participates
 * only when it ships the matching stamp script), combines their host-face
 * components into the host face hash this process loaded, and snapshots the
 * configured-source fingerprint (S_cfg) of the same moment. A missing OWN
 * manifest — first start, cleaned tree, never built — reads as state `INIT`
 * ("未建基线"), which the state machine reports without acting; a missing
 * LINKED manifest never locks the lamp: it stays out of `reasons`, drops its
 * component from the combination, and rides the separate `notices` field
 * through judgment detail instead (linked-split, 2026-11-01 — INIT names only
 * conditions this tree's own bootstrap build can clear). This module defines
 * and reads only, it renders no UI and triggers no rebuild or
 * restart.
 *
 * S_cfg enumeration (design §二 + P2 扩充, prod-version-mgmt-1211): the fixed
 * set of setx environment variables under `HKCU\Environment`, the HOME-level
 * three-piece (`cordis.yml`, `cordis.patch.yml`, `settings.yaml` at the DSH
 * home root), each profile's `cordis.yml`, `cordis.patch.yml`, `settings.yaml`
 * (the profile-home settings file the settings package loads) and
 * `pnpm-lock.yaml` (P2: a dependency change must demand the restart that
 * picks it up; `package.json` stays OUT by design), plus the program-root
 * `data-root.local.json` / `data-root.json` contents (F' 配置插层,
 * dsh-home-configfile-1113 —— 改数据根配置必须触发重启提示，否则运行中的进程仍读旧根).
 * The key list is explicit: a newly setx'd variable must be added here.
 *
 * Since P2 the enumeration is PARTED ({@link RestartConfigPart}): every unit
 * carries its own path + hash, and `settings.yaml` splits per top-level
 * section so a section move stays distinguishable from a file move inside the
 * comparison — 刷新粗分. What may classify as `refresh` is NOT that split: the
 * activation action follows the hmr watch face alone, because `settings.yaml`
 * is read by nobody at runtime (残余① 词面空转, config-stamp-residuals-1228)
 * — only a patch file hmr watches and reconciles can a page refresh finish.
 * `sCfg` stays one combined hash over the same parts, so the judgment's
 * comparison is unchanged in shape.
 * @module @deepseek-ai/dsh-client-ui-settings-general/restart-stamp
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readlinkSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDshHome, findProgramRoot, DATA_ROOT_CONFIG_FILES } from '@deepseek-ai/dsh-home-paths'
import { parseYaml } from '@deepseek-ai/dsh-settings'
import { resolveVersion, type ConfigActivationAction, type RestartVersionLabel } from './restart.ts'

/** Directory holding the per-tree build stamp, in both repositories. */
const STAMP_DIR = '.dsh-build'

/** Manifest file name inside the stamp directory. */
const MANIFEST_FILE = 'restart-stamp.json'

/**
 * Stamp scripts whose presence marks a linked repository as stamp-capable.
 * `scripts/build-stamp.mjs` is the dsh-web P0 runner shape (commit `88004b22`).
 */
const CAPABILITY_MARKERS: readonly string[] = ['scripts/restart-signal/build-stamp.ts', 'scripts/restart-stamp.mjs', 'scripts/build-stamp.mjs']

/** Explicit setx inventory whose persisted values enter the S_cfg snapshot. */
const CONFIG_ENV_KEYS: readonly string[] = [
  'DSH_DIR',
  'DSH_NODE_MODULES',
  'DSH_REMOTE_PUBLIC_BASE_URL',
  'DSH_HOME',
  'DSH_OXLINT_THREADS',
  'DSH_WEB_RESTART_COMMAND',
  'DSH_COVERAGE_MAX_WORKERS',
]

/** Per-profile files whose content enters the S_cfg snapshot (P2 扩充:
 * `pnpm-lock.yaml` joins — a dependency change must demand the restart that
 * picks it up; `package.json` stays out by the row's own spec). */
const PROFILE_CONFIG_FILES: readonly string[] = ['cordis.yml', 'cordis.patch.yml', 'settings.yaml', 'pnpm-lock.yaml']

/** Home-level (DSH-home root) files whose content enters the S_cfg snapshot
 * (P2 扩充: the home three-piece — the same names a profile carries, at the
 * home root, where the loader reads them before any profile resolves). */
const HOME_CONFIG_FILES: readonly string[] = ['cordis.yml', 'cordis.patch.yml', 'settings.yaml']

/** One repository's build manifest, as the host reads it. */
export interface RestartManifestComponent {
  /** Absolute path of the repository tree the manifest belongs to. */
  readonly repository: string
  /** Which stamp machinery wrote the manifest. */
  readonly kind: 'harness' | 'dsh-web'
  /** Manifest write time (ISO 8601); display only. */
  readonly time: string
  /** Faces the last build of that tree rebuilt. */
  readonly builtFaces: readonly string[]
  /** Whether a built face's stamp moved during that build. */
  readonly midBuildDirty: boolean
  /** Host-face baseline component; `null` until a host build ran there. */
  readonly hostFaceHash: string | null
  /** Client-face baseline component; `null` until a client build ran there. */
  readonly clientFaceHash: string | null
  /**
   * Public commit identity the last client-inclusive build baked (7-char
   * prefix); `null`/absent until one records it. A host-only build carries the
   * previous value forward, so this always describes the served artifacts.
   */
  readonly commit?: string | null
  /** Dirty marker baked with that identity (`true` only when dirty). */
  readonly dirty?: boolean
  /**
   * Build-frozen version label the opening step captured (E案生效版本,
   * prod-version-mgmt-1211 分期3): `{branch, time, hash, dirty}`. R freezes it
   * with the rest of this component at process start, so the host-effective
   * seat labels the build this process actually loaded — never a later one.
   * Absent on pre-E manifests or a capture whose git legs were unreadable
   * (the seat hides — fail-soft, 不撒谎).
   */
  readonly versionLabel?: RestartVersionLabel
}

/**
 * The R stamp read at process start: the combined host face hash this process
 * loaded and the configured-source snapshot of the capture moment.
 */
export interface RestartStamp {
  /** `BASELINE` when this tree's own manifest exists; `INIT` (未建基线) when it is missing. */
  readonly state: 'INIT' | 'BASELINE'
  /** Missing-OWN-manifest reasons; empty at `BASELINE`. Linked absences never enter here. */
  readonly reasons: readonly string[]
  /** Linked-manifest notices: downgraded from `reasons` so a linked repository's
   * missing bookkeeping records itself without locking the lamp; surfaced through
   * the judgment's `detail`. Empty when every in-scope manifest is present. */
  readonly notices: readonly string[]
  /** Combined host face hash of all in-scope components; absent at `INIT`. */
  readonly hostFaceHash: string | undefined
  /** S_cfg snapshot taken with this read (combined over {@link sCfgParts}). */
  readonly sCfg: string
  /** The parted S_cfg enumeration behind `sCfg` (P2): every unit's path +
   * hash, `settings.yaml` split per top-level section. Absent on a runtime
   * capture written before P2 — consumers treat that as "no parts" and fall
   * back to the whole-stamp comparison and the plain restart copy. */
  readonly sCfgParts?: readonly RestartConfigPart[]
  /** When the S_cfg segment was last re-photographed by the hot write path
   * (P2 热写后重拍): ISO 8601, display data behind the `applied` receipt.
   * Absent when the capture was never restamped. */
  readonly sCfgAppliedAt?: string
  /** Capture time (ISO 8601). */
  readonly capturedAt: string
  /** Raw per-repository manifest reads behind the combined hash. */
  readonly components: readonly RestartManifestComponent[]
}

/** One enumerated configuration unit of the S_cfg snapshot (P2): a whole
 * file's content hash, or — for `settings.yaml` — one top-level section's
 * hash (刷新粗分 needs to tell a hot `ui-*` section move from a cold file
 * move). `path` is `/`-normalized absolute; env keys ride as `env:<KEY>`
 * paths and never carry a section. */
export interface RestartConfigPart {
  readonly path: string
  readonly section?: string
  readonly hash: string
}

/** Injection seam for one capture; production defaults come from this process. */
export interface RestartStampOptions {
  /** Repository tree this host process runs from; defaults to the tree owning this module. */
  readonly repositoryRoot?: string
  /** DSH home holding the profiles; defaults to `resolveDshHome()`. */
  readonly dshHome?: string
  /** HKCU\\Environment query; defaults to `reg query`. */
  readonly registryQuery?: () => string
}

let cached: RestartStamp | undefined

/**
 * Walk up from `startDir` to the directory holding `pnpm-workspace.yaml`.
 * @param startDir - Absolute directory to start from.
 * @returns The repository root, or `undefined` when none exists above.
 */
function findRepositoryRoot(startDir: string): string | undefined {
  let current = resolve(startDir)
  for (;;) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * The repository tree owning this module: the nearest directory above it
 * holding `pnpm-workspace.yaml`.
 * @returns The absolute repository root.
 * @throws If no workspace root exists above this module.
 */
export function defaultRepositoryRoot(): string {
  // import.meta.url points at this module's file: source under src/, built under lib/.
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const root = findRepositoryRoot(moduleDir)
  if (root === undefined) throw new Error(`restart-stamp: no repository root above ${moduleDir}`)
  return root
}

// 批3（restart-frame-lag）：进程内记忆化——`reg query` 冷 spawn（实测 170–235ms，
// 启动期 AV/冷缓存下更重）每次 restamp 都白跑一遍：P2 合并语义里 env 部件恒取 R
// 捕获时值（冷部件不被 fresh 覆盖），进程内重复查询对结果零影响。R 的本义 = 进程
// 启动时捕获，进程内 env 不变 = 与跨进程语义一致。
let registryQueryCache: string | undefined

function defaultRegistryQuery(): string {
  if (registryQueryCache !== undefined) return registryQueryCache
  try {
    registryQueryCache = execFileSync('reg', ['query', 'HKCU\\Environment'], { encoding: 'utf8', windowsHide: true })
  } catch {
    // No readable HKCU\Environment: the snapshot simply omits the variables.
    registryQueryCache = ''
  }
  return registryQueryCache
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Read one repository's manifest exactly as THIS host's R read does (both
 * manifest kinds, same validation). Exported for the build-frozen label
 * capture (E案生效版本): the opening step folds linked components through
 * this same reader, so the frozen block's component faces can never drift
 * from what `readRestartStamp` will freeze into R.
 * @param repository - Repository tree whose `.dsh-build/restart-stamp.json` to read.
 * @returns The validated component, or `undefined` when absent or malformed.
 */
export function readManifest(repository: string): RestartManifestComponent | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(repository, STAMP_DIR, MANIFEST_FILE), 'utf8')) as {
      version?: unknown
      kind?: unknown
      time?: unknown
      builtFaces?: unknown
      midBuildDirty?: unknown
      hostFaceHash?: unknown
      clientFaceHash?: unknown
      commit?: unknown
      dirty?: unknown
      versionLabel?: unknown
    }
    if (parsed.version !== 1) return undefined
    if (parsed.kind !== 'harness' && parsed.kind !== 'dsh-web') return undefined
    if (typeof parsed.time !== 'string' || !Array.isArray(parsed.builtFaces) || typeof parsed.midBuildDirty !== 'boolean') return undefined
    if (typeof parsed.hostFaceHash !== 'string' && parsed.hostFaceHash !== null) return undefined
    if (typeof parsed.clientFaceHash !== 'string' && parsed.clientFaceHash !== null) return undefined
    // Release identity: optional (pre-P1 manifests), strict when present.
    if (parsed.commit !== undefined && typeof parsed.commit !== 'string' && parsed.commit !== null) return undefined
    if (parsed.dirty !== undefined && typeof parsed.dirty !== 'boolean') return undefined
    // Build-frozen label (E案生效版本): display seat, fail-soft — absent or
    // malformed reads as absent through the shared wire validator, never a
    // failed baseline read (不撒谎: the seat hides, the manifest stands).
    const versionLabel = resolveVersion(parsed.versionLabel)
    return {
      repository,
      kind: parsed.kind,
      time: parsed.time,
      builtFaces: parsed.builtFaces.map(String),
      midBuildDirty: parsed.midBuildDirty,
      hostFaceHash: parsed.hostFaceHash,
      clientFaceHash: parsed.clientFaceHash,
      ...(parsed.commit === undefined ? {} : { commit: parsed.commit }),
      ...(parsed.dirty === undefined ? {} : { dirty: parsed.dirty }),
      ...(versionLabel === undefined ? {} : { versionLabel }),
    }
  } catch {
    return undefined
  }
}

function isStampCapable(repository: string): boolean {
  return CAPABILITY_MARKERS.some(marker => existsSync(join(repository, marker)))
}

function walkToGitRoot(packageDir: string): string | undefined {
  let current = resolve(packageDir)
  for (;;) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * Linked plugin repositories declared as `link:` dependencies of any profile;
 * each qualifies only when its tree ships a stamp script (capability gate),
 * so repositories without the machinery never force `INIT`.
 * @param dshHome - DSH home whose `profiles/*` to scan.
 * @returns Absolute repository roots, deduplicated, excluding this tree.
 */
export function linkedStampRepositories(dshHome: string): string[] {
  const roots = new Set<string>()
  let profileDirs: string[]
  try {
    const entries = readdirSyncProfiles(dshHome)
    profileDirs = entries
  } catch {
    profileDirs = []
  }
  for (const profileDir of profileDirs) {
    let manifest: Record<string, unknown>
    try {
      manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
    } catch {
      continue
    }
    for (const section of ['dependencies', 'devDependencies'] as const) {
      const dependencies = manifest[section]
      if (typeof dependencies !== 'object' || dependencies === null) continue
      for (const value of Object.values(dependencies as Record<string, string>)) {
        if (typeof value !== 'string' || !value.startsWith('link:')) continue
        const packageDir = resolve(profileDir, value.slice('link:'.length))
        const repository = walkToGitRoot(packageDir)
        if (repository === undefined || !isStampCapable(repository)) continue
        roots.add(repository)
      }
    }
  }
  return [...roots].sort()
}

function readdirSyncProfiles(dshHome: string): string[] {
  return readdirSync(join(dshHome, 'profiles'), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => join(dshHome, 'profiles', entry.name))
}

function registryValues(query: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const line of query.split(/\r?\n/)) {
    const match = /^\s+(\S+)\s+REG_\w+\s+(.*)$/.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) values.set(match[1], match[2])
  }
  return values
}

/**
 * The parted S_cfg enumeration (P2): fixed HKCU environment keys, the home
 * three-piece, every profile's `cordis.yml`, `cordis.patch.yml`,
 * `settings.yaml` (split per top-level section) and `pnpm-lock.yaml`, plus
 * the program-root `data-root*.json` contents (F' 配置插层,
 * dsh-home-configfile-1113 —— 只加不减：data-root 配置变更必须移动 S_cfg
 * 才会触发重启提示). A file that cannot be read contributes no part — the
 * same absence rule the combined stamp always had; a `settings.yaml` that
 * does not parse falls back to ONE whole-file part (the parse probe reports
 * the failure as the `config-invalid` reason — the stamp never throws).
 * @param dshHome - DSH home holding the profiles.
 * @param registryQuery - HKCU\\Environment query result.
 * @param programRoot - Program root holding `data-root*.json`; defaults to the discovered root
 *   (undefined skips the layer, e.g. npm-packaged form).
 * @returns The configuration parts, in enumeration order.
 */
export function computeConfigParts(dshHome: string, registryQuery: string, programRoot?: string): RestartConfigPart[] {
  const parts: RestartConfigPart[] = []
  const env = registryValues(registryQuery)
  for (const key of CONFIG_ENV_KEYS) {
    const value = env.get(key)
    if (value !== undefined) parts.push({ path: `env:${key}`, hash: sha256(value) })
  }
  const root = programRoot ?? findProgramRoot()
  if (root !== undefined) {
    for (const file of DATA_ROOT_CONFIG_FILES) {
      // `/`-normalized part paths (the isHotAppliedSurface contract): native
      // `\` separators would never match `/profiles/` on Windows and every
      // hot write would misclassify as restart.
      const path = join(root, file).replace(/\\/gu, '/')
      const content = readConfigFile(path)
      if (content !== undefined) parts.push(...configFileParts(path, content))
    }
  }
  for (const file of HOME_CONFIG_FILES) {
    const path = join(dshHome, file).replace(/\\/gu, '/')
    const content = readConfigFile(path)
    if (content !== undefined) parts.push(...configFileParts(path, content))
  }
  for (const profileDir of profileDirectories(dshHome)) {
    for (const file of PROFILE_CONFIG_FILES) {
      const path = join(profileDir, file).replace(/\\/gu, '/')
      const content = readConfigFile(path)
      if (content !== undefined) parts.push(...configFileParts(path, content))
    }
  }
  return parts
}

/** The S_cfg snapshot: the combined hash over {@link computeConfigParts}
 * (P2: one format over the parted enumeration; the judgment compares this
 * string exactly as before). */
export function computeConfigStamp(dshHome: string, registryQuery: string, programRoot?: string): string {
  return combineConfigParts(computeConfigParts(dshHome, registryQuery, programRoot))
}

/** `/`-normalized part identity: path plus section, so a section split can
 * never collide with a whole-file part of the same path. */
function configPartKey(part: RestartConfigPart): string {
  return `${part.path}#${part.section ?? ''}`
}

/** One part's contribution to the combined stamp's line set. */
function configPartLine(part: RestartConfigPart): string {
  return part.section === undefined ? `${part.path}=${part.hash}` : `${part.path}#${part.section}=${part.hash}`
}

/** Combine parts into the S_cfg string: sha256 over the sorted line set. */
function combineConfigParts(parts: readonly RestartConfigPart[]): string {
  return sha256(parts.map(configPartLine).sort().join('\n'))
}

/** Whole-file parts for one configuration file; `path` normalized on the way in. */
function configFileParts(path: string, content: Buffer): RestartConfigPart[] {
  const normalized = path.replace(/\\/g, '/')
  if (path.endsWith('settings.yaml')) return settingsSectionParts(normalized, content)
  return [{ path: normalized, hash: createHash('sha256').update(content).digest('hex') }]
}

/**
 * Split one `settings.yaml` into per-top-level-section parts (P2 刷新粗分):
 * each top-level key hashes its own subtree, so a `ui-*` section move is
 * distinguishable from a cold section or file move. Any parse failure,
 * non-object document, or empty document falls back to ONE whole-file part —
 * the stamp never throws, and the collector's parse probe reports the
 * breakage as `config-invalid` on its own.
 * @param path - Already-normalized file path.
 * @param content - File bytes.
 * @returns Section parts, or a single whole-file part.
 */
function settingsSectionParts(path: string, content: Buffer): RestartConfigPart[] {
  const wholeFile = (): RestartConfigPart[] => [{ path, hash: createHash('sha256').update(content).digest('hex') }]
  let parsed: unknown
  try {
    parsed = parseYaml(content.toString('utf8'))
  } catch {
    return wholeFile()
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return wholeFile()
  const entries = Object.entries(parsed as Record<string, unknown>)
  if (entries.length === 0) return wholeFile()
  try {
    return entries.map(([section, value]) => ({ path, section, hash: sha256(JSON.stringify(value)) }))
  } catch {
    // A structure JSON.stringify cannot walk (a circular anchor edge): the
    // whole-file part keeps the stamp honest without the section split.
    return wholeFile()
  }
}

/**
 * Read one configuration file, following a single link hop when the runtime
 * position itself cannot be opened: the repo-managed profile patches sit
 * behind junctions whose target is a file, a shape plain reads reject with
 * ENOENT while the loader's linked-path resolution reads fine. The
 * fingerprint must see the same bytes the loader sees, or an edit to the
 * primary profile patch never moves S_cfg.
 * @param path - Runtime position of the configuration file.
 * @returns The file bytes, or `undefined` when neither the path nor one link hop opens.
 */
export function readConfigFile(path: string): Buffer | undefined {
  try {
    return readFileSync(path)
  } catch {
    try {
      return readFileSync(readlinkSync(path))
    } catch {
      return undefined
    }
  }
}

function profileDirectories(dshHome: string): string[] {
  try {
    return readdirSyncProfiles(dshHome).sort()
  } catch {
    return []
  }
}

/**
 * Read the runtime stamp (R) for this process: combine every in-scope
 * manifest's host-face component and snapshot S_cfg at the same moment.
 * Linked-split (2026-11-01): only this tree's own manifest drives `INIT`
 * (the bootstrap build can only ever write it); a linked repository without a
 * manifest contributes a `notices` entry and no component instead of a
 * `reasons` entry, so it records itself without locking the lamp.
 * @param options - Injection seams; production uses this tree and the resolved DSH home.
 * @returns The R stamp; `state: 'INIT'` when this tree's own manifest is missing.
 */
export function readRestartStamp(options: RestartStampOptions = {}): RestartStamp {
  const repositoryRoot = options.repositoryRoot ?? defaultRepositoryRoot()
  const dshHome = options.dshHome ?? resolveDshHome()
  const query = (options.registryQuery ?? defaultRegistryQuery)()
  const reasons: string[] = []
  const notices: string[] = []
  const components: RestartManifestComponent[] = []

  const own = readManifest(repositoryRoot)
  if (own === undefined) reasons.push(`harness manifest missing: ${join(repositoryRoot, STAMP_DIR, MANIFEST_FILE)}`)
  else components.push(own)

  for (const repository of linkedStampRepositories(dshHome)) {
    if (repository === repositoryRoot) continue
    const component = readManifest(repository)
    // Downgraded to a notice: no build of this tree ever writes another
    // repository's manifest, so a linked absence must not lock the lamp
    // (linked-split 2026-11-01; the pre-split form pushed this into reasons
    // and INIT'd the whole machine — the 2026-11-01 storm's first loop).
    if (component === undefined) notices.push(`linked manifest missing: ${repository}`)
    else components.push(component)
  }

  const sCfgParts = computeConfigParts(dshHome, query)
  const sCfg = combineConfigParts(sCfgParts)
  const capturedAt = new Date().toISOString()
  if (reasons.length > 0) {
    return { state: 'INIT', reasons, notices, hostFaceHash: undefined, sCfg, sCfgParts, capturedAt, components }
  }
  const combined = components
    .map(component => `${component.repository.replace(/\\/g, '/')}=${component.hostFaceHash ?? 'ABSENT'}`)
    .join('\n')
  return { state: 'BASELINE', reasons: [], notices, hostFaceHash: sha256(combined), sCfg, sCfgParts, capturedAt, components }
}

/**
 * The process-start capture: the first call performs the read, later calls
 * return the same snapshot, so every consumer sees one R for one process.
 * @param options - Injection seams forwarded to the first call.
 * @returns The cached R stamp.
 */
export function restartStamp(options: RestartStampOptions = {}): RestartStamp {
  cached ??= readRestartStamp(options)
  return cached
}

/** Drop the cached R; tests only. */
export function resetRestartStampForTest(): void {
  cached = undefined
}

/**
 * The hot write surface (P2 热写后重拍 + 残余①② 收口,
 * config-stamp-residuals-1228): the patch files `hmr` watches and reconciles
 * WITHOUT a restart — `hmr/index.ts` builds its `basePatchFiles` from the
 * profile patch, the HOME `cordis.patch.yml`, the profile's
 * `cordis.local.patch.yml` and every `--patch` overlay, and a change there
 * runs `reconcileProfile` → `app-boot/config-reload`. Narrowed to what the
 * fingerprint carries, that surface is exactly the `cordis.patch.yml` files:
 * each profile's and the home root's (残余2 home patch 扩面).
 *
 * `settings.yaml` is deliberately OFF this surface (残余① 词面空转): no chain
 * re-reads it — the settings write path owns `cordis.local.patch.yml`
 * (config-editor `documentPath`), the home document is renamed away once by
 * `importLegacyDocument`, and neither hmr nor the loader watches either file —
 * so a `settings.yaml` move can never be finished by a page refresh and must
 * keep demanding the restart that re-photographs it. Cold everything else:
 * `cordis.yml`, `pnpm-lock.yaml`, `data-root*`, env.
 * (Renamed from `isHotSettingsSurface`: after 残余① the surface holds no
 * settings file, so the old name would itself be the lying word-face.)
 * @param path - `/`-normalized part path.
 * @returns true when the application hot-applies (or has just reconciled) this path.
 */
function isHotAppliedSurface(path: string): boolean {
  return path.endsWith('/cordis.patch.yml')
}

/**
 * The single hot-application predicate (谎C 判热单源, config-stamp-truth-1225):
 * whether one fingerprint part is a surface the application applies without a
 * restart. BOTH legs route through this one function — the restamp adoption
 * gate below and the config③ {@link classifyConfigParts} — so the two can
 * never disagree about what a write applied. Whole-file patch parts (profile
 * and home `cordis.patch.yml`, hmr's watch face) are hot; everything else —
 * `settings.yaml` (any section, home or profile), `cordis.yml`, the lockfile,
 * `env:` parts, an unsectioned parse-fallback part — is cold, because no
 * runtime chain loads it without a restart (残余①).
 * @param part - One fingerprint part.
 * @returns true when the part is hot-applied (its move owes no restart).
 */
export function hotAppliedPart(part: RestartConfigPart): boolean {
  if (!isHotAppliedSurface(part.path)) return false
  return part.section === undefined
}

/** The application's vouch for one restamp (谎A 采纳只盖应用回执,
 * config-stamp-truth-1225): the exact `/`-normalized paths the event that
 * triggered the restamp proves the application actually loaded — its own
 * write target, or the patch surface a successful reconcile composed from
 * disk. Only a vouched {@link hotAppliedPart} may adopt its fresh read; an
 * unvouched move is a hand edit the app never loaded and must keep demanding
 * its restart. */
export interface RestampReceipt {
  /** `/`-normalized paths the application vouches as applied. */
  readonly paths: readonly string[]
}

/**
 * Re-photograph R's S_cfg segment after the application vouched a config
 * change (P2 热写后重拍 + 谎A receipt gate): VOUCHED hot-surface parts adopt
 * the fresh read (the app loaded them — 已生效), cold parts keep R's
 * capture-time values (their change still owes a restart), a cold file that
 * appeared after capture stays out of R entirely (fresh has it, R doesn't →
 * the comparison keeps mismatching → restart demanded), and a vouched hot
 * file deleted by the write is applied as deleted. `sCfgAppliedAt` stamps the
 * instant ONLY when a receipt arrived — no receipt means nothing the app
 * vouched, so the call returns the cached stamp untouched (不采纳、不盖章):
 * adopting a hand-edited value without an application receipt is the 谎A
 * false-green this gate exists to close.
 *
 * No-op (returns the cached stamp unchanged) before the first capture, on a
 * pre-P2 capture without parts, or without a receipt — nothing selectively
 * mergeable, so the conservative lamp state stands.
 * @param options - Injection seams forwarded to the fresh parts read, plus
 *   the application's {@link RestampReceipt} (`undefined` = no vouch).
 * @returns The restamped cached R, or `undefined` when no capture exists yet.
 */
export function restampRuntimeConfig(
  options: RestartStampOptions & { readonly receipt?: RestampReceipt } = {},
): RestartStamp | undefined {
  if (cached === undefined) return undefined
  const previous = cached.sCfgParts
  if (previous === undefined) return cached
  const receipt = options.receipt
  if (receipt === undefined) return cached
  const vouched = new Set(receipt.paths.map(path => path.replace(/\\/g, '/')))
  const dshHome = options.dshHome ?? resolveDshHome()
  const query = (options.registryQuery ?? defaultRegistryQuery)()
  const fresh = computeConfigParts(dshHome, query)
  const freshByKey = new Map(fresh.map(part => [configPartKey(part), part]))
  const merged = new Map<string, RestartConfigPart>()
  for (const prior of previous) {
    const key = configPartKey(prior)
    if (hotAppliedPart(prior) && vouched.has(prior.path)) {
      const current = freshByKey.get(key)
      if (current !== undefined) merged.set(key, current)
      // A hot file the write deleted: absent from the merge, applied as deleted.
    } else {
      merged.set(key, prior)
    }
  }
  for (const [key, current] of freshByKey) {
    if (hotAppliedPart(current) && vouched.has(current.path) && !merged.has(key)) merged.set(key, current)
  }
  const sCfgParts = [...merged.values()]
  cached = {
    ...cached,
    sCfg: combineConfigParts(sCfgParts),
    sCfgParts,
    sCfgAppliedAt: new Date().toISOString(),
  }
  return cached
}

/**
 * The parts that moved between two enumerations (P2 刷新粗分 input): a part
 * present on one side only, or present on both with a different hash. The
 * removed side's part is reported (its absence IS the move, and the
 * classifier needs its path/section to classify a deletion).
 * @param previous - R's parts (`undefined` on a pre-P2 capture → no classification).
 * @param current - The fresh enumeration.
 * @returns The moved parts; empty when either side is unavailable.
 */
export function movedConfigParts(
  previous: readonly RestartConfigPart[] | undefined,
  current: readonly RestartConfigPart[] | undefined,
): RestartConfigPart[] {
  if (previous === undefined || current === undefined) return []
  const prevByKey = new Map(previous.map(part => [configPartKey(part), part]))
  const curByKey = new Map(current.map(part => [configPartKey(part), part]))
  const moved: RestartConfigPart[] = []
  for (const [key, prior] of prevByKey) {
    const now = curByKey.get(key)
    if (now === undefined || now.hash !== prior.hash) moved.push(now ?? prior)
  }
  for (const [key, now] of curByKey) {
    if (!prevByKey.has(key)) moved.push(now)
  }
  return moved
}

/**
 * Classify moved config parts into the activation action (P2 刷新粗分):
 * `refresh` only when EVERY moved part is a {@link hotAppliedPart} — the app
 * applied (or watches) those surfaces, so a page refresh finishes the change;
 * anything else (a cold file, a `settings.yaml` move of any section, an
 * unsectioned parse-fallback part, an empty move defensively) wants `restart`.
 * The action word derives from the SAME single predicate the restamp adoption
 * gate uses (谎C 判热单源), so the two legs can never disagree about what a
 * write applied — and because that predicate IS the hmr watch face, the
 * `pending-refresh` word it feeds can only fire for a file hmr actually
 * reconciles (残余① 触发面 = watch 面, config-stamp-residuals-1228).
 * @param moved - The parts {@link movedConfigParts} reported.
 * @returns The activation action for the copy.
 */
export function classifyConfigParts(moved: readonly RestartConfigPart[]): ConfigActivationAction {
  if (moved.length === 0) return 'restart'
  return moved.every(hotAppliedPart) ? 'refresh' : 'restart'
}

/**
 * The fingerprint's profile patch-surface paths (`/`-normalized): every
 * profile's `cordis.patch.yml`. A successful `app-boot/config-reload` vouches
 * this whole surface — `reconcileProfilePatches` composed every patch layer
 * from disk before it emitted — so a restamp on that event may adopt their
 * fresh reads (谎B 手改链重拍, config-stamp-truth-1225). The local slot rides
 * its own document receipt on the settings-write chain; the HOME patch now
 * rides {@link configReloadVouchPaths} (残余2 扩面, config-stamp-residuals-1228).
 * @param dshHome - DSH home holding the profiles; defaults to the resolved home.
 * @returns The `/`-normalized profile patch paths, in enumeration order.
 */
export function profilePatchSurfacePaths(dshHome: string = resolveDshHome()): string[] {
  return profileDirectories(dshHome).map(dir => join(dir, 'cordis.patch.yml').replace(/\\/g, '/'))
}

/**
 * The whole vouch a successful `app-boot/config-reload` earns (谎B 回执源,
 * config-stamp-truth-1225 + 残余2 home patch 扩面, config-stamp-residuals-1228):
 * every patch file `readProfilePatches` composes from disk — each profile's
 * `cordis.patch.yml` AND the HOME `cordis.patch.yml` that hmr watches,
 * reconciles and reports through this event (`hmr/index.ts` `basePatchFiles` →
 * `readProfilePatches` home layer → `app-boot/config-reload`). Adopting their
 * fresh reads after the event states what the application actually loaded;
 * `settings.yaml` stays out (nobody reads it — 残余①) and the local slot keeps
 * its own document receipt (chain A).
 * @param dshHome - DSH home holding the profiles; defaults to the resolved home.
 * @returns The `/`-normalized patch paths the reload vouches, in order.
 */
export function configReloadVouchPaths(dshHome: string = resolveDshHome()): string[] {
  return [...profilePatchSurfacePaths(dshHome), join(dshHome, 'cordis.patch.yml').replace(/\\/g, '/')]
}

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
 * S_cfg enumeration (design §二): the fixed set of setx environment variables
 * under `HKCU\Environment`, each profile's `cordis.yml`,
 * `cordis.patch.yml`, and `settings.yaml` (the profile-home settings file the
 * settings package loads), plus the program-root `data-root.local.json` /
 * `data-root.json` contents (F' 配置插层，dsh-home-configfile-1113 —— 改数据根
 * 配置必须触发重启提示，否则运行中的进程仍读旧根). The key list is explicit:
 * a newly setx'd variable must be added here.
 * @module @deepseek-ai/dsh-client-ui-settings-general/restart-stamp
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readlinkSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDshHome, findProgramRoot, DATA_ROOT_CONFIG_FILES } from '@deepseek-ai/dsh-home-paths'
import { resolveVersion, type RestartVersionLabel } from './restart.ts'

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

/** Per-profile files whose content enters the S_cfg snapshot. */
const PROFILE_CONFIG_FILES: readonly string[] = ['cordis.yml', 'cordis.patch.yml', 'settings.yaml']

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
  /** S_cfg snapshot taken with this read. */
  readonly sCfg: string
  /** Capture time (ISO 8601). */
  readonly capturedAt: string
  /** Raw per-repository manifest reads behind the combined hash. */
  readonly components: readonly RestartManifestComponent[]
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

function defaultRegistryQuery(): string {
  try {
    return execFileSync('reg', ['query', 'HKCU\\Environment'], { encoding: 'utf8', windowsHide: true })
  } catch {
    // No readable HKCU\Environment: the snapshot simply omits the variables.
    return ''
  }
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
 * The S_cfg snapshot: fixed HKCU environment keys, every profile's
 * `cordis.yml`, `cordis.patch.yml`, and `settings.yaml` contents, plus the
 * program-root `data-root*.json` contents (F' 配置插层，dsh-home-configfile-1113
 * —— 只加不减：data-root 配置变更必须移动 S_cfg 才会触发重启提示).
 * @param dshHome - DSH home holding the profiles.
 * @param registryQuery - HKCU\\Environment query result.
 * @param programRoot - Program root holding `data-root*.json`; defaults to the discovered root
 *   (undefined skips the layer, e.g. npm-packaged form).
 * @returns sha256 hex over the sorted enumeration lines.
 */
export function computeConfigStamp(dshHome: string, registryQuery: string, programRoot?: string): string {
  const lines: string[] = []
  const env = registryValues(registryQuery)
  for (const key of CONFIG_ENV_KEYS) {
    const value = env.get(key)
    if (value !== undefined) lines.push(`env:${key}=${value}`)
  }
  const root = programRoot ?? findProgramRoot()
  if (root !== undefined) {
    for (const file of DATA_ROOT_CONFIG_FILES) {
      const path = join(root, file)
      const content = readConfigFile(path)
      if (content !== undefined) {
        lines.push(`file:${path.replace(/\\/g, '/')}=${createHash('sha256').update(content).digest('hex')}`)
      }
    }
  }
  for (const profileDir of profileDirectories(dshHome)) {
    for (const file of PROFILE_CONFIG_FILES) {
      const path = join(profileDir, file)
      const content = readConfigFile(path)
      if (content !== undefined) {
        lines.push(`file:${path.replace(/\\/g, '/')}=${createHash('sha256').update(content).digest('hex')}`)
      }
    }
  }
  lines.sort()
  return sha256(lines.join('\n'))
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
function readConfigFile(path: string): Buffer | undefined {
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

  const sCfg = computeConfigStamp(dshHome, query)
  const capturedAt = new Date().toISOString()
  if (reasons.length > 0) {
    return { state: 'INIT', reasons, notices, hostFaceHash: undefined, sCfg, capturedAt, components }
  }
  const combined = components
    .map(component => `${component.repository.replace(/\\/g, '/')}=${component.hostFaceHash ?? 'ABSENT'}`)
    .join('\n')
  return { state: 'BASELINE', reasons: [], notices, hostFaceHash: sha256(combined), sCfg, capturedAt, components }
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

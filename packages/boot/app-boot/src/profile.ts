/**
 * Profile discovery, initialization, and patch-layer composition for the
 * `dsh --profile` launcher family.
 *
 * A profile is a directory under `$DSH_HOME/profiles/<name>` holding a
 * `package.json` (out-of-tree plugin dependencies plus the profile manifest
 * `dsh.profile` with its ordered `bundles` list) and a `cordis.patch.yml`
 * (the user's own patch layer, applied after every bundle layer). Bundles are
 * npm packages whose manifest declares
 * `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` (one file, or an
 * ordered list of files); the tree is composed by applying each bundle's patch
 * lists in `dsh.profile.bundles` order over an empty entry list, then the
 * profile's own patches, then any launcher layers (`--patch` files and
 * flag-derived patches).
 *
 * Module resolution is two-anchor by construction: a bundle name resolves
 * first from the dsh installation (the launcher's own package), then from the
 * profile directory. Pnpm-managed entries in the profile's `node_modules`
 * resolve first. The runtime resolution supplies packages carried by the
 * installation and selected bundles to Node's ESM and CommonJS resolvers.
 * @module @deepseek-ai/dsh-app-boot/profile
 */

import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { applyEntryPatches, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { resolveLinkedPath } from '@deepseek-ai/dsh-atomic-write'
import type { DshBundleManifest, DshPackageManifest } from '@deepseek-ai/dsh-package-manifest'
import { INSTALLATION_OWNED_PROFILE_TUPLES, PROFILE_TEMPLATES, RETIRED_BUNDLES } from '@deepseek-ai/dsh-official-bundles'
import { assertBundlePlatform } from './bundle-platform.ts'
import { evaluatePluginCompatibility, pluginCompatibilityWarning } from './plugin-compatibility.ts'
import { PROFILE_COMPATIBILITY_FILENAME, readProfileVersionExemptions } from './profile-compatibility.ts'
import { loadOverlayPatches } from './index.ts'
import { realModuleDirectory } from './profile-resolution/legacy-links.ts'

/** Directory under the Harness home holding every profile. */
export const PROFILES_DIR = 'profiles'

/** The user patch layer inside a profile directory (hot-reloaded on long-lived surfaces). */
export const PROFILE_PATCH_FILENAME = 'cordis.patch.yml'

/**
 * The local, volatile patch layer inside a profile directory. It is composed
 * after the home layer and before any `--patch` overlay, so it outranks every
 * on-disk user layer while still losing to a launch overlay. The file is never
 * created ahead of its first write: a missing file is an empty layer, not an
 * error, and an unreadable or malformed one fails loud exactly like the
 * profile and home layers.
 */
export const LOCAL_PATCH_FILENAME = 'cordis.local.patch.yml'

/** Package metadata accepted by the profile reader; local profiles need no published identity. */
export type ProfileManifest = Partial<DshPackageManifest>

/**
 * The patch files a bundle declares, as written: one file for a string
 * `patch`, the listed files in order for an array.
 * @param bundle - the bundle's `dsh.bundle` declaration, as read from package.json.
 * @returns the package-relative patch file paths in application order.
 * @throws {Error} when `patch` is neither a string nor a list of strings.
 */
export function bundlePatchFiles(bundle: DshBundleManifest): string[] {
  const declared = typeof bundle.patch === 'string' ? [bundle.patch] : bundle.patch
  if (!Array.isArray(declared) || !declared.every(file => typeof file === 'string')) {
    throw new Error('dsh.bundle.patch must be a file path or a list of file paths')
  }
  return declared
}

/**
 * Resolve a bundle declaration to its ordered absolute patch files.
 * @param packageDir - absolute directory of the bundle package.
 * @param bundle - the bundle's `dsh.bundle` declaration, as read from package.json.
 * @returns the absolute patch file paths in application order.
 * @throws {Error} when `patch` is neither a string nor a list of strings.
 */
export function bundlePatchPaths(packageDir: string, bundle: DshBundleManifest): string[] {
  return bundlePatchFiles(bundle).map(file => join(packageDir, file))
}

/** One resolved bundle layer of a profile. */
export interface ProfileLayer {
  /** The bundle's package name, as listed in `dsh.profile.bundles`. */
  packageName: string
  /** Absolute directory of the resolved bundle package. */
  packageDir: string
  /** Absolute paths of the bundle's patch files, in application order. */
  patchPaths: readonly string[]
  /** The parsed patch lists of every file, concatenated in application order. */
  patches: PatchOptions[]
}

/** A loaded profile: resolved bundle layers plus the user's own patch layer. */
export interface Profile {
  /** The profile name (its directory basename). */
  name: string
  /** Absolute profile directory. */
  dir: string
  /** Bundle layers in `dsh.profile.bundles` order. */
  layers: ProfileLayer[]
  /** Absolute path of the profile's own patch file. */
  patchPath: string
  /** The profile's own patches; empty when the file is absent. */
  patches: PatchOptions[]
  /** Selected bundles that contributed no layer, in `dsh.profile.bundles` order, with why. */
  skippedBundles: SkippedBundle[]
}

/** A selected bundle the profile could not load, or whose own DSH requirements the profile does not exempt. */
export interface SkippedBundle {
  /** The bundle's package name from `dsh.profile.bundles`. */
  packageName: string
  /** The resolution, manifest, compatibility, or patch-loading failure. */
  reason: string
}

/**
 * Print each skipped bundle once; loading never prints, so launchers call this once per start.
 * @param binName - the diagnostic prefix.
 * @param profile - the loaded profile.
 */
export function reportSkippedBundles(binName: string, profile: Pick<Profile, 'skippedBundles'>): void {
  for (const { packageName, reason } of profile.skippedBundles) {
    process.stderr.write(`${binName}: skipping profile bundle ${JSON.stringify(packageName)}: ${reason}\n`)
  }
}

/** One package the runtime resolution supplies at the interception layer. */
export interface RuntimeResolutionEntry {
  /** Bare package name. */
  readonly name: string
  /** Package directory selected by the existing dependency traversal. */
  readonly packageDir: string
  /** Selected package version when its manifest declares one. */
  readonly version: string | undefined
  /** Manifest whose dependency edge selected this package. */
  readonly declarer: string
  /** Whether every profile or only the active profile receives this entry. */
  readonly scope: 'installation' | 'profile'
}

/**
 * A profile node_modules entry linked to a directory outside the shared profiles tree and the active profile.
 * Importers below `realPath` use Node's real ancestor chain, with peer mappings read at each node_modules position.
 */
export interface LinkedRoot {
  /** Package name of the profile `node_modules` entry, including its scope. */
  readonly name: string
  /** Real directory outside the shared profiles tree and active profile; a package.json is optional. */
  readonly realPath: string
}

/** Complete immutable package table for one profile launch. */
export interface RuntimeResolution {
  /** Directory containing every profile; its node_modules is the interception layer. */
  readonly profilesDir: string
  /** Active profile directory, when profile-scope entries were included. */
  readonly profileDir: string | undefined
  /** Profile-declared packages installed in the profile's own node_modules. */
  readonly localPackageNames: readonly string[]
  /** Installation-scope entries followed by profile-scope entries in precedence order. */
  readonly entries: readonly RuntimeResolutionEntry[]
  /** Active profile links to external directories, sorted by name. */
  readonly linkedRoots: readonly LinkedRoot[]
}

/**
 * Resolve a profile's directory under the Harness home.
 * @param name - the profile name (`dsh --profile <name>`).
 * @param home - the Harness home; defaults to {@link resolveDshHome}.
 * @returns the absolute profile directory (which may not exist yet).
 */
export function resolveProfileDir(name: string, home: string = resolveDshHome()): string {
  if (name === '' || name.includes('/') || name.includes('\\') || name === '.' || name === '..'
    // Node reserves this name for dependency lookup.
    || name === 'node_modules') {
    throw new Error(`dsh: invalid profile name ${JSON.stringify(name)}`)
  }
  return join(home, PROFILES_DIR, name)
}

const PROFILE_PATCH_TEMPLATE = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`

// The hoisted linker gives out-of-tree plugins a flat node_modules whose
// missing peers (cordis and friends) use the runtime resolution, so every plugin shares the
// installation's single cordis instance instead of a duplicate. pnpm ≥10
// reads its settings from pnpm-workspace.yaml, not .npmrc.
const PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`

/**
 * Initialize a profile directory: manifest, empty user patch layer, and the
 * pnpm settings out-of-tree plugins need. Existing files are never touched,
 * so re-running is a no-op on an initialized profile.
 * @param dir - the profile directory from {@link resolveProfileDir}.
 * @param bundles - the initial `dsh.profile.bundles` layer list.
 */
export function initProfile(
  dir: string,
  bundles: readonly string[],
): void {
  mkdirSync(dir, { recursive: true })
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) {
    const manifest: ProfileManifest & { private: boolean } = {
      name: `dsh-profile-${basename(dir)}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [...bundles] } },
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, undefined, 2) + '\n')
  }
  const patchPath = join(dir, PROFILE_PATCH_FILENAME)
  if (!existsSync(patchPath)) writeFileSync(patchPath, PROFILE_PATCH_TEMPLATE)
  const workspacePath = join(dir, 'pnpm-workspace.yaml')
  if (!existsSync(workspacePath)) writeFileSync(workspacePath, PROFILE_PNPM_WORKSPACE)
}

/** Directory where the link backend of the dsh 0.1.5 releases projected bundle-carried packages into a profile. */
const LINK_PROJECTION_DIR = '.dsh-module-fallback'

/**
 * Remove the package projections a link-backend launch left in a profile.
 * Only symlinks under the profile's `node_modules` whose target lies inside
 * `<profile>/.dsh-module-fallback/node_modules` are unlinked, then that directory is removed;
 * pnpm-installed packages and every other symlink stay. A profile without the directory is untouched.
 * @param dir - the profile directory.
 */
export function removeLinkProjections(dir: string): void {
  const owned = join(dir, LINK_PROJECTION_DIR)
  if (!existsSync(owned)) return
  const ownedModules = join(owned, 'node_modules')
  for (const link of symlinksUnder(join(dir, 'node_modules'))) {
    if (pointsInto(link, ownedModules)) unlinkSync(link)
  }
  rmSync(owned, { recursive: true, force: true })
}

/** Top-level and scoped entries under a node_modules directory that are symlinks or junctions. */
function symlinksUnder(modules: string): string[] {
  const links: string[] = []
  if (!existsSync(modules)) return links
  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    const path = join(modules, entry.name)
    if (entry.isSymbolicLink()) {
      links.push(path)
    } else if (entry.name.startsWith('@') && entry.isDirectory()) {
      for (const child of readdirSync(path, { withFileTypes: true })) {
        if (child.isSymbolicLink()) links.push(join(path, child.name))
      }
    }
  }
  return links
}

/**
 * Active profile `node_modules` entries linked outside the shared profiles tree and the active profile.
 * Missing targets and files are not linked roots; invalid link chains retain Node's diagnostic.
 */
function linkedProfileRoots(profile: Profile, profilesDir: string): LinkedRoot[] {
  const modules = join(profile.dir, 'node_modules')
  const links = symlinksUnder(modules)
  if (links.length === 0) return []
  let tree: string
  try {
    tree = realModuleDirectory(profilesDir) + sep
  } catch (error) {
    // A profiles tree that is not materialized yet holds no links.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    tree = resolve(profilesDir) + sep
  }
  const excludedTrees = [tree, realModuleDirectory(profile.dir) + sep]
  const roots: LinkedRoot[] = []
  for (const linkPath of links) {
    let realPath: string
    try {
      realPath = realModuleDirectory(linkPath)
    } catch (error) {
      // A dangling link is not a package Node can load from the profile.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      continue
    }
    if (excludedTrees.some(prefix => realPath + sep === prefix || realPath.startsWith(prefix))
      || !statSync(realPath).isDirectory()) continue
    roots.push({ name: relative(modules, linkPath).split(sep).join('/'), realPath })
  }
  return roots.sort((left, right) => left.name.localeCompare(right.name))
}

/** Whether a symlink's target directory is `root` or lies below it. */
function pointsInto(link: string, root: string): boolean {
  try {
    const target = resolve(dirname(link), readlinkSync(link))
    const parent = realpathSync.native(dirname(target))
    const rootPath = realpathSync.native(root)
    return parent === rootPath || parent.startsWith(rootPath + sep)
  } catch (error) {
    // A target whose parent no longer exists cannot be one of the projections this launch owns.
    /* v8 ignore next 2 -- a non-ENOENT realpath failure requires a host filesystem fault */
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    /* v8 ignore next -- see the host-filesystem exception above */
    throw error
  }
}

/** Read one package manifest while traversing a dependency graph. */
function readPackageManifest(anchor: string): ProfileManifest {
  return JSON.parse(readFileSync(anchor, 'utf8')) as ProfileManifest
}

/** Return dependency names that may be imported by a loader-visible plugin. */
function profileDependencyNames(manifest: ProfileManifest): string[] {
  return [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {})]
}

/** The installation-scope package tables a runtime resolution is composed from. */
interface InstallationScope {
  packageNames: ReadonlySet<string>
  packageDirs: ReadonlyMap<string, string>
  declarers: ReadonlyMap<string, string>
  versions: ReadonlyMap<string, string | undefined>
}

/**
 * BFS over the installation's resolvable dependency graph, yielding once per discovered dependency so a
 * driver can spread the walk across event-loop slices (restart-frame-lag 批4 §11.7). The sync driver
 * below and the sliced boot driver share this one walk: same order, same reads, same result.
 * @param installAnchor - absolute package.json path of the running installation.
 * @param skippedBundles - bundle packages whose manifest a missing bundle selection still reads.
 * @returns the walked tables for {@link composeRuntimeResolution}.
 */
function* installationScopeWalk(
  installAnchor: string, skippedBundles: ReadonlySet<string>,
): Generator<void, InstallationScope, void> {
  // Real declaring paths keep workspace symlinks under node_modules from disabling tsx path mappings.
  const canonicalAnchor = join(realModuleDirectory(dirname(installAnchor)), basename(installAnchor))
  const appManifest = readPackageManifest(canonicalAnchor)
  const links = new Map<string, string>()
  const declarers = new Map<string, string>()
  const versions = new Map<string, string | undefined>()
  /* v8 ignore next -- a real app manifest always declares its name */
  if (appManifest.name !== undefined) {
    // The CLI derives the installation anchor from import.meta.url (already real) and the Desktop Host from its
    // runtime directory (not a symlink); the directory is kept as given rather than canonicalized here.
    links.set(appManifest.name, dirname(installAnchor))
    declarers.set(appManifest.name, canonicalAnchor)
    versions.set(appManifest.name, appManifest.version)
  }
  // BFS over the resolvable dependency graph; the visited set is the link
  // map itself (first resolution wins, matching Node's own nearest-wins).
  const queue: { anchor: string; manifest: ProfileManifest }[] = [{ anchor: canonicalAnchor, manifest: appManifest }]
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    // Peer dependencies participate: Service Definition packages (dsh-subprocess,
    // dsh-compaction, ...) are peers of their implementations, never plain
    // dependencies, yet out-of-tree plugins import them directly.
    /* v8 ignore next -- a real app manifest always declares dependencies */
    for (const dep of profileDependencyNames(next.manifest)) {
      yield
      if (links.has(dep)) continue
      const dir = packageDirFromAnchor(next.anchor, dep)
      // A declared-but-uninstalled dependency cannot be a loader-visible
      // plugin; skip it rather than fail the whole boot.
      if (dir === undefined) continue
      const manifestPath = join(realModuleDirectory(dir), 'package.json')
      let manifest: ProfileManifest
      try {
        manifest = skippedBundles.has(dep) ? readProfileManifest('dsh', dir) : readPackageManifest(manifestPath)
      } catch (error) {
        if (!skippedBundles.has(dep)) throw error
        continue
      }
      links.set(dep, dir)
      declarers.set(dep, next.anchor)
      versions.set(dep, manifest.version)
      queue.push({ anchor: manifestPath, manifest })
    }
  }
  return { packageNames: new Set(links.keys()), packageDirs: links, declarers, versions }
}

/** Resolve the installation packages that the runtime resolver supplies to every profile. */
function collectInstallationScopePackages(
  installAnchor: string, skippedBundles: ReadonlySet<string>,
): InstallationScope {
  const walk = installationScopeWalk(installAnchor, skippedBundles)
  for (;;) {
    const step = walk.next()
    if (step.done) return step.value
  }
}

/**
 * Slice doctrine for the boot-time closure walk: one 10ms work budget before a real 30ms timer gap — the
 * same 10ms/30ms 口径 as session-persistence's `storage-contract.ts:124-168` (`SLICE_WORK_BUDGET_MS` /
 * `sliceGap`), kept local because app-boot must not depend on session-persistence.
 */
const SCOPE_WALK_WORK_BUDGET_MS = 10

const SCOPE_WALK_GAP_MS = 30

/** Inputs for {@link createRuntimeResolution}. */
export interface RuntimeResolutionOptions {
  /** Absolute package.json path of the running dsh installation. */
  installAnchor: string
  /** Loaded profile whose selected bundles may carry profile-local plugins. */
  profile?: Profile
  /** Harness home; defaults to {@link resolveDshHome}. */
  home?: string
}

/**
 * Compose the immutable resolution from a walked installation scope plus the profile-scope reads.
 * @param options - installation anchor, optional loaded profile, and Harness home.
 * @param home - the caller's resolved Harness home.
 * @param manifest - the profile manifest already read by the caller, so read order matches the walk.
 * @param scope - the walked installation-scope tables.
 * @returns the complete immutable runtime resolution.
 */
function composeRuntimeResolution(
  options: RuntimeResolutionOptions,
  home: string,
  manifest: ProfileManifest | undefined,
  scope: InstallationScope,
): ProfileRuntimeResolution {
  const { installAnchor, profile } = options
  const profilesDir = join(home, PROFILES_DIR)
  const { packageNames, packageDirs, declarers, versions } = scope
  const profileDeclarers = new Map<string, string>()
  const profileVersions = new Map<string, string | undefined>()
  const localPackageNames = profile === undefined ? [] : installedProfilePackageNames(profile, manifest)
  const profilePackages: ReadonlyMap<string, string> = profile === undefined
    ? new Map<string, string>()
    : collectProfileScopePackages(profile, packageNames, profileDeclarers, profileVersions)
  const linkedRoots = profile === undefined ? [] : linkedProfileRoots(profile, profilesDir)
  return new ProfileRuntimeResolution({ installAnchor, profileDir: profile?.dir, home }, {
    profilesDir,
    profileDir: profile?.dir,
    localPackageNames: Object.freeze(localPackageNames),
    linkedRoots: Object.freeze(linkedRoots.map(root => Object.freeze(root))),
    entries: Object.freeze([
      ...[...packageDirs].map(([name, packageDir]) => Object.freeze({
        name, packageDir, version: versions.get(name),
        declarer: declarers.get(name) as string, scope: 'installation' as const,
      })),
      ...[...profilePackages].map(([name, packageDir]) => Object.freeze({
        name, packageDir, version: profileVersions.get(name),
        declarer: profileDeclarers.get(name) as string, scope: 'profile' as const,
      })),
    ]),
  })
}

/**
 * Compute the runtime resolution without writing module-resolution files.
 * @param options - installation anchor, optional loaded profile, and Harness home.
 * @returns the complete immutable runtime resolution.
 */
export async function createRuntimeResolution(
  options: RuntimeResolutionOptions,
): Promise<ProfileRuntimeResolution> {
  const { installAnchor, profile, home = resolveDshHome() } = options
  const manifest = readOptionalProfileManifest(profile)
  const scope = collectInstallationScopePackages(
    installAnchor, new Set(profile?.skippedBundles.map(skipped => skipped.packageName)),
  )
  // The Promise return type is the pre-stable API; construction has no asynchronous step.
  return await Promise.resolve(composeRuntimeResolution(options, home, manifest, scope))
}

/**
 * {@link createRuntimeResolution} with the installation-scope closure walk spread across event-loop
 * slices (restart-frame-lag 批4 §11.7): the BFS yields after every 10ms of work behind a real 30ms timer
 * gap, so a cold boot pages every closure manifest in without pinning the loop, and the synchronous
 * table-composition segment that follows consumes the walked tables directly — the boot critical path
 * never repeats the walk. Same inputs, same tables, same result and error vocabulary as the sync path;
 * the router-era query memo (resolver.ts) still empties at router construction, so its refill rides the
 * pages this walk warmed. Boot's composeProfile calls this; successor recomputes keep the sync path.
 * @param options - installation anchor, optional loaded profile, and Harness home.
 * @returns the complete immutable runtime resolution.
 */
export async function createRuntimeResolutionSliced(
  options: RuntimeResolutionOptions,
): Promise<ProfileRuntimeResolution> {
  const { installAnchor, profile, home = resolveDshHome() } = options
  const manifest = readOptionalProfileManifest(profile)
  const walk = installationScopeWalk(
    installAnchor, new Set(profile?.skippedBundles.map(skipped => skipped.packageName)),
  )
  let scope: InstallationScope
  let sliceStart = performance.now()
  for (;;) {
    const step = walk.next()
    if (step.done) {
      scope = step.value
      break
    }
    if (performance.now() - sliceStart >= SCOPE_WALK_WORK_BUDGET_MS) {
      await new Promise<void>((resolve) => { setTimeout(resolve, SCOPE_WALK_GAP_MS) })
      sliceStart = performance.now()
    }
  }
  // The Promise return type is the pre-stable API; construction has no asynchronous step.
  return await Promise.resolve(composeRuntimeResolution(options, home, manifest, scope))
}

/** Inputs a {@link ProfileRuntimeResolution} reuses to compute its successor. */
interface ResolutionSource {
  installAnchor: string
  home: string
  profileDir: string | undefined
}

/**
 * A runtime resolution that remembers the inputs it was computed from. Worker environment data carries only its
 * fields; the inputs stay private to the thread that computed it.
 */
export class ProfileRuntimeResolution implements RuntimeResolution {
  readonly profilesDir: string
  readonly profileDir: string | undefined
  readonly localPackageNames: readonly string[]
  readonly entries: readonly RuntimeResolutionEntry[]
  readonly linkedRoots: readonly LinkedRoot[]
  readonly #source: ResolutionSource

  /**
   * @param source - inputs of {@link createRuntimeResolution}, reused by {@link computeLatestResolution}.
   * @param table - the computed package table.
   */
  constructor(source: ResolutionSource, table: RuntimeResolution) {
    this.#source = source
    this.profilesDir = table.profilesDir
    this.profileDir = table.profileDir
    this.localPackageNames = table.localPackageNames
    this.entries = table.entries
    this.linkedRoots = table.linkedRoots
    Object.freeze(this)
  }

  /**
   * Compute the latest generation from the same installation, profile directory, and Harness home, rereading the
   * profile's manifest, bundle selection, and installed packages from disk, without retaining synthetic layers.
   * With no profile directory, only installation packages are recomputed. This instance is unchanged.
   * @returns a new resolution for the latest generation.
   */
  computeLatestResolution(): Promise<ProfileRuntimeResolution> {
    const { installAnchor, home, profileDir } = this.#source
    return createRuntimeResolution({
      installAnchor, home,
      ...profileDir === undefined ? {} : { profile: loadProfileDirectory('dsh', profileDir, installAnchor) },
    })
  }
}

/** Synthetic profiles used by direct callers may have no on-disk manifest. */
function readOptionalProfileManifest(profile: Profile | undefined): ProfileManifest | undefined {
  if (profile === undefined) return undefined
  try {
    return readPackageManifest(join(profile.dir, 'package.json'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Return installed direct dependencies that Node resolves before profile fallback. */
function installedProfilePackageNames(profile: Profile, manifest: ProfileManifest | undefined): string[] {
  if (manifest === undefined) return []
  return profileDependencyNames(manifest)
    .filter(name => existsSync(join(profile.dir, 'node_modules', name, 'package.json')))
}

/** Collect the first resolvable package directory for each dependency name. */
function dependencyClosure(
  anchors: readonly string[], reserved: ReadonlySet<string>,
  declarers?: Map<string, string>,
  versions?: Map<string, string | undefined>,
): Map<string, string> {
  const links = new Map<string, string>()
  const visited = new Set(reserved)
  for (const anchor of anchors) {
    const canonicalAnchor = join(realModuleDirectory(dirname(anchor)), basename(anchor))
    const manifest = readPackageManifest(canonicalAnchor)
    /* v8 ignore next -- an installable package manifest always declares its name */
    if (manifest.name === undefined) continue
    if (!visited.has(manifest.name)) {
      visited.add(manifest.name)
      links.set(manifest.name, dirname(canonicalAnchor))
      declarers?.set(manifest.name, canonicalAnchor)
      versions?.set(manifest.name, manifest.version)
    }
    const queue: { anchor: string; manifest: ProfileManifest }[] = [{ anchor: canonicalAnchor, manifest }]
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      // Service Provider packages commonly expose Service Definitions as peers.
      /* v8 ignore next -- an installable package manifest always declares dependencies or peers */
      for (const dep of profileDependencyNames(next.manifest)) {
        if (visited.has(dep)) continue
        const dir = packageDirFromAnchor(next.anchor, dep)
        // A declared-but-uninstalled dependency cannot be loader-visible.
        if (dir === undefined) continue
        visited.add(dep)
        links.set(dep, dir)
        declarers?.set(dep, next.anchor)
        const manifestPath = join(realModuleDirectory(dir), 'package.json')
        const dependencyManifest = readPackageManifest(manifestPath)
        versions?.set(dep, dependencyManifest.version)
        queue.push({ anchor: manifestPath, manifest: dependencyManifest })
      }
    }
  }
  return links
}

/** Collect packages carried by the profile's selected bundles that the installation does not supply. */
function collectProfileScopePackages(
  profile: Profile, installationPackageNames: ReadonlySet<string>,
  declarers?: Map<string, string>,
  versions?: Map<string, string | undefined>,
): Map<string, string> {
  const bundleAnchors = profile.layers
    .filter(layer => !installationPackageNames.has(layer.packageName))
    .map(layer => join(layer.packageDir, 'package.json'))
  const bundleLinks = dependencyClosure(bundleAnchors, installationPackageNames, declarers, versions)
  for (const layer of profile.layers) bundleLinks.delete(layer.packageName)
  return bundleLinks
}

/**
 * Read a profile's manifest.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param dir - the profile directory.
 * @returns the parsed manifest.
 */
export function readProfileManifest(binName: string, dir: string): ProfileManifest {
  const path = join(dir, 'package.json')
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`${binName}: failed to read profile manifest ${path}: ${String(error)}`)
  }
  // The field checks below validate the file data before trusting the parse type.
  const parsed = JSON.parse(raw) as ProfileManifest | null
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${binName}: profile manifest ${path} must hold a JSON object`)
  }
  return parsed
}

/**
 * Write a profile's manifest back (2-space JSON, trailing newline).
 * @param dir - the profile directory.
 * @param manifest - the manifest value to persist.
 */
export function writeProfileManifest(dir: string, manifest: ProfileManifest): void {
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\n')
}

/** Return whether two bundle lists have the same values in the same order. */
function sameBundles(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/** Return `manifest` with `dsh.profile.bundles` replaced, preserving all other fields. */
function withBundles(manifest: ProfileManifest, bundles: readonly string[]): ProfileManifest {
  return {
    ...manifest,
    dsh: {
      ...manifest.dsh,
      profile: {
        ...manifest.dsh?.profile,
        bundles: [...bundles],
      },
    },
  }
}

/**
 * Normalize an exact installation-owned bundle tuple to its shipped template,
 * preserving all other manifest fields. Other bundle lists remain untouched.
 */
function normalizeShippedProfile(name: string, dir: string, manifest: ProfileManifest): ProfileManifest {
  const installationOwned = INSTALLATION_OWNED_PROFILE_TUPLES[name]
  const template = PROFILE_TEMPLATES[name]
  const bundles = manifest.dsh?.profile?.bundles
  if (template === undefined || bundles === undefined) return manifest
  const isRetiredTuple = installationOwned !== undefined && sameBundles(bundles, installationOwned)
  if (!isRetiredTuple) return manifest
  const normalized = withBundles(manifest, template.bundles)
  writeProfileManifest(dir, normalized)
  return normalized
}

/**
 * Remove {@link RETIRED_BUNDLES} from a profile's bundle list, writing the
 * manifest back only when it listed one.
 */
function dropRetiredBundles(dir: string, manifest: ProfileManifest): ProfileManifest {
  const bundles = manifest.dsh?.profile?.bundles ?? []
  const kept = bundles.filter(bundle => !RETIRED_BUNDLES.has(bundle))
  if (kept.length === bundles.length) return manifest
  const normalized = withBundles(manifest, kept)
  writeProfileManifest(dir, normalized)
  return normalized
}

/**
 * Resolve a package's root directory from one anchor without depending on the
 * package exporting `./package.json` (`require.resolve` would need that):
 * probe the require resolution paths for a directory holding the named
 * manifest. This is Node's own node_modules lookup order, so the result
 * matches what the Loader would import from the same anchor, and
 * `existsSync` follows the symlinks pnpm's isolated layout uses.
 */
function packageDirFromAnchor(anchor: string, packageName: string): string | undefined {
  // resolve.paths returns null only for builtins, which no bundle name is.
  /* v8 ignore next */
  for (const searchPath of createRequire(anchor).resolve.paths(packageName) ?? []) {
    const candidate = join(searchPath, packageName)
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return undefined
}

/**
 * Resolve one bundle package's directory: installation anchor first, then the
 * profile directory. The installation-first order is the contract that
 * `@deepseek-ai/dsh-base` (and every other in-box bundle) always comes from
 * the same installation as the running dsh, never from a profile-local copy.
 * Resolution does not require the package to export `./package.json`.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param packageName - the bundle's package name from `dsh.profile.bundles`.
 * @param installAnchor - absolute path of a file inside the dsh app package (its package.json).
 * @param profileDir - the profile directory (second anchor).
 * @returns the bundle package's absolute directory.
 */
export function resolveBundleDir(
  binName: string, packageName: string, installAnchor: string, profileDir: string,
): string {
  for (const anchor of [installAnchor, join(profileDir, 'package.json')]) {
    const dir = packageDirFromAnchor(anchor, packageName)
    if (dir !== undefined) return dir
  }
  throw new Error(
    `${binName}: cannot resolve profile bundle ${JSON.stringify(packageName)} from the dsh installation or ${profileDir}; `
    + `run 'dsh plugin --profile ${basename(profileDir)} install' if its dependency is not installed`,
  )
}

/**
 * Counters of the profile read cache and of patch-list parsing. Read-only for consumers: only
 * {@link loadProfileDirectory}'s cache and `parsePatchList` (through {@link noteProfilePatchParse}) increment
 * them, and tests assert deltas rather than resetting, so suites never share a zero point.
 */
export interface ProfileCacheStats {
  /** Lookups that returned the profile the previous call already read. */
  hits: number
  /** Lookups with no usable cache: a cold key, or a recorded input whose stat changed. */
  misses: number
  /** Full reads forced because no fingerprint could be judged (a deleted input, a failed stat, an unresolvable bundle). */
  fallbacks: number
  /** Reads that actually went through the full read-and-parse path. */
  fullLoads: number
  /** Patch lists parsed by `parsePatchList`: bundle, profile, home, local, and overlay layers. */
  patchParses: number
}

/** One input file a profile read consumes: where it is, and whether its absence may be a cached state. */
interface ProfileInput {
  /** Absolute path of the file, through {@link resolveLinkedPath} for a file the read opens through a link. */
  path: string
  /**
   * Whether the read cannot produce a profile without this file (the profile manifest, a bundle manifest). Its
   * `ENOENT` is not a storable state — the package was deleted or renamed — so a fingerprint naming it is
   * uncomputable and the caller must fall back to a full read. Optional files (compatibility, patch layers)
   * record `absent` instead, which still invalidates the entry the moment the file appears.
   */
  required: boolean
}

/**
 * Stat one input for the fingerprint: `mtimeMs:size` while the file is there, `absent` for a missing optional
 * file, and `undefined` when no state can be judged at all.
 * @param input - the file and whether its absence is a storable state.
 * @returns the state token, or `undefined` when this input is unjudgeable.
 */
function profileInputState(input: ProfileInput): string | undefined {
  try {
    const stat = statSync(input.path)
    return `${stat.mtimeMs}:${stat.size}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !input.required) return 'absent'
    return undefined
  }
}

/**
 * Fingerprint a whole input list, stopping at the first input that cannot be judged.
 * @param inputs - the files, in the order the read recorded them.
 * @returns the fingerprint, or `undefined` as soon as one input is unjudgeable.
 */
function profileFingerprint(inputs: readonly ProfileInput[]): string | undefined {
  const states: string[] = []
  for (const input of inputs) {
    const state = profileInputState(input)
    if (state === undefined) return undefined
    states.push(`${input.path}\u0000${state}`)
  }
  return states.join('\u0001')
}

/** What one key's last full read recorded: its inputs, their fingerprint at read time, and the shared result. */
interface ProfileCacheEntry {
  /** Inputs that decide the bundle list, read first: profile manifest, compatibility file, user patch file. */
  level1: readonly ProfileInput[]
  /** Inputs read once the list was known: every resolved bundle manifest and patch file, in load order. */
  level2: readonly ProfileInput[]
  /** Fingerprint of {@link level1} taken immediately before each of those reads; `''` for an unusable entry. */
  level1Fingerprint: string
  /** Fingerprint of {@link level2} taken the same way; `''` for an unusable entry. */
  level2Fingerprint: string
  /** Whether every input could be recorded; a `false` entry always falls back to a full read. */
  cacheable: boolean
  /** The profile that read produced, handed out shared to every later hit. */
  profile: Profile
}

/**
 * The input-fingerprint cache of {@link loadProfileDirectory}, keyed by `binName`, profile directory,
 * installation anchor, and whether the user layer is read. There is no TTL and no time window: an entry is
 * reused only while every input file it recorded still has the `mtimeMs`+`size` it had when the profile was
 * read, so a write invalidates on the next call and an untouched tree never re-reads.
 */
const profileDirectoryCache = new Map<string, ProfileCacheEntry>()

/** Mutable counters behind {@link profileCacheStats}. */
const profileCacheCounters: ProfileCacheStats = { hits: 0, misses: 0, fallbacks: 0, fullLoads: 0, patchParses: 0 }

/** Read-only view of the cache and parse counters; see {@link ProfileCacheStats}. */
export const profileCacheStats: Readonly<ProfileCacheStats> = profileCacheCounters

/**
 * Count one patch-list parse. Package-internal test seam: `parsePatchList` in `./index.ts` reports through
 * this so a test can prove that a cache hit parsed nothing.
 */
export function noteProfilePatchParse(): void {
  profileCacheCounters.patchParses += 1
}

/**
 * Run the full read of a profile directory, recording every input file it consumes.
 *
 * Each input is stat'ed immediately before the read that consumes it, never after, so the stored fingerprint
 * never describes a state newer than the content the returned profile was parsed from: a write that lands
 * between the stat and the read (or any time after it) leaves the recorded state behind the file and the next
 * call misses. Recording a stat never changes the read itself — a failure only marks the entry uncacheable —
 * so every error the read throws is exactly the error it threw before the cache existed.
 *
 * @param key - the cache key of this call (see {@link loadProfileDirectory}).
 * @param binName - the diagnostic prefix on thrown errors.
 * @param dir - absolute profile package directory.
 * @param installAnchor - absolute path of the owning dsh app's package.json.
 * @param userLayer - whether `cordis.patch.yml` is read as part of this result.
 * @returns the loaded profile, stored under `key` when every input could be recorded.
 */
function readProfileDirectory(
  key: string, binName: string, dir: string, installAnchor: string, userLayer: boolean,
): Profile {
  profileCacheCounters.fullLoads += 1
  const level1: ProfileInput[] = []
  const level2: ProfileInput[] = []
  const level1States: string[] = []
  const level2States: string[] = []
  let cacheable = true
  /** Record one input and stat it now, before the read that consumes it. */
  const record = (bucket: ProfileInput[], states: string[], path: string, required: boolean): void => {
    const input: ProfileInput = { path, required }
    bucket.push(input)
    const state = profileInputState(input)
    if (state === undefined) cacheable = false
    else states.push(`${path}\u0000${state}`)
  }
  // Level 1: the profile's own files, which decide the bundle list below. Recording them first is what makes
  // the two levels safe — the bundle manifest and patch paths only become stat-able once the manifest has
  // named them, and a changed manifest may have dropped or replaced them, so level 2 is only ever compared
  // when level 1 says the list is the same one these paths were recorded for.
  record(level1, level1States, join(dir, 'package.json'), true)
  const manifest = dropRetiredBundles(dir, readProfileManifest(binName, dir))
  const bundles = manifest.dsh?.profile?.bundles ?? []
  const layers: ProfileLayer[] = []
  const skippedBundles: SkippedBundle[] = []
  if (bundles.length > 0) record(level1, level1States, join(dir, PROFILE_COMPATIBILITY_FILENAME), false)
  const exemptions = bundles.length === 0 ? {} : readProfileVersionExemptions(dir)
  for (const packageName of bundles) {
    let packageDir: string
    try {
      packageDir = resolveBundleDir(binName, packageName, installAnchor, dir)
    } catch (error) {
      // No path to stat: this bundle resolved to nothing, so no fingerprint of this profile can be judged.
      cacheable = false
      skippedBundles.push({ packageName, reason: String(error) })
      continue
    }
    try {
      record(level2, level2States, join(packageDir, 'package.json'), true)
      const bundleManifest = readProfileManifest(binName, packageDir)
      const bundle = bundleManifest.dsh?.bundle
      if (bundle === undefined) {
        throw new Error(`${binName}: profile bundle ${JSON.stringify(packageName)} declares no dsh.bundle in its package.json`)
      }
      assertBundlePlatform(bundle.platforms, process.platform)
      // A bundle is not a plugin row, so row admission never reads its own dsh requirements.
      const issue = evaluatePluginCompatibility(bundleManifest, exemptions)
      if (issue !== undefined && !issue.exempted) throw new Error(pluginCompatibilityWarning(issue))
      const patchPaths = bundlePatchPaths(packageDir, bundle)
      const patches: PatchOptions[] = []
      for (const patchPath of patchPaths) {
        record(level2, level2States, resolveLinkedPath(patchPath), false)
        patches.push(...loadOverlayPatches(binName, patchPath))
      }
      layers.push({ packageName, packageDir, patchPaths, patches })
    } catch (error) {
      skippedBundles.push({ packageName, reason: String(error) })
    }
  }
  const patchPath = resolveLinkedPath(join(dir, PROFILE_PATCH_FILENAME))
  let patches: PatchOptions[] = []
  if (userLayer) {
    record(level1, level1States, patchPath, false)
    if (existsSync(patchPath)) patches = loadOverlayPatches(binName, patchPath)
  }
  const profile: Profile = { name: basename(dir), dir, layers, patchPath, patches, skippedBundles }
  profileDirectoryCache.set(key, {
    level1,
    level2,
    level1Fingerprint: level1States.join('\u0001'),
    level2Fingerprint: level2States.join('\u0001'),
    cacheable,
    profile,
  })
  return profile
}

/**
 * Load an already initialized profile directory without resolving it through
 * the shared Harness home. This is used by application-owned profiles whose
 * package project and lifecycle belong to that application.
 * Retired bundles are removed from the stored bundle list first, rewriting the
 * manifest when it listed one. Unreadable bundles, unsupported Host platforms, and bundles whose own dsh requirements
 * the profile does not exempt are skipped
 * without changing the manifest and listed in `skippedBundles`; nothing is printed.
 *
 * Reads are memoized on an input fingerprint: while the stat (`mtimeMs`+`size`) of every file the previous
 * read consumed — the profile manifest, the compatibility file, each bundle manifest, each patch file, and
 * `cordis.patch.yml` when the user layer is read — is unchanged, the call returns the profile that read
 * produced. **The returned object is shared cache, not a fresh copy: callers must treat it as read-only and
 * never mutate `layers`, `patches`, or anything they nest** (composing clones first — `composeEntries`,
 * `readProfilePatches`, `structuredClone` — which is what every caller does today). When no fingerprint can be
 * judged (a deleted bundle package, a failed stat, or any input this reader could not record) the call falls
 * back to a full read exactly as it behaved before the cache existed, counted in {@link profileCacheStats}.
 *
 * @param binName - the diagnostic prefix on thrown errors.
 * @param dir - absolute profile package directory.
 * @param installAnchor - absolute path of the owning dsh app's package.json.
 * @param options - `userLayer: false` skips reading `cordis.patch.yml`.
 * @returns the successfully loaded bundle layers and optional user patch layer.
 */
export function loadProfileDirectory(
  binName: string,
  dir: string,
  installAnchor: string,
  options: { userLayer?: boolean } = {},
): Profile {
  const userLayer = options.userLayer !== false
  const key = `${binName}\u0000${dir}\u0000${installAnchor}\u0000${userLayer ? '1' : '0'}`
  const cached = profileDirectoryCache.get(key)
  if (cached === undefined) profileCacheCounters.misses += 1
  else if (!cached.cacheable) profileCacheCounters.fallbacks += 1
  else {
    // Two levels, cheapest and most decisive first: level 1 is the profile's own files, which decide which
    // bundles and patch files are inputs at all. Only when it is unchanged do the paths recorded last time
    // still name this call's inputs, so level 2 is stat'ed afterwards — a manifest change must report a miss,
    // not a fallback caused by a path the new list no longer has.
    const level1 = profileFingerprint(cached.level1)
    if (level1 === undefined) profileCacheCounters.fallbacks += 1
    else if (level1 !== cached.level1Fingerprint) profileCacheCounters.misses += 1
    else {
      const level2 = profileFingerprint(cached.level2)
      if (level2 === undefined) profileCacheCounters.fallbacks += 1
      else if (level2 !== cached.level2Fingerprint) profileCacheCounters.misses += 1
      else {
        profileCacheCounters.hits += 1
        return cached.profile
      }
    }
  }
  return readProfileDirectory(key, binName, dir, installAnchor, userLayer)
}

/**
 * Load a profile: resolve every `dsh.profile.bundles` entry to its patch
 * layer and parse the profile's own patch file. Unreadable bundles, unsupported Host platforms,
 * and incompatible bundles are skipped and listed in `skippedBundles`; profile manifest and user patch errors still throw.
 * @param binName - the diagnostic prefix on thrown errors.
 * @param name - the profile name.
 * @param installAnchor - absolute path of the dsh app's package.json (first resolution anchor).
 * @param home - the Harness home; defaults to {@link resolveDshHome}.
 * @param options - `userLayer: false` skips reading `cordis.patch.yml`, so a
 * bundles-only consumer (`--dump-default-config`, a recovery diagnostic)
 * cannot fail on a broken user layer.
 * @returns the loaded profile (empty `patches` when the user layer is skipped).
 */
export function loadProfile(
  binName: string, name: string, installAnchor: string, home: string = resolveDshHome(),
  options: { userLayer?: boolean } = {},
): Profile {
  const dir = resolveProfileDir(name, home)
  if (!existsSync(join(dir, 'package.json'))) {
    const template = PROFILE_TEMPLATES[name]
    if (template === undefined) {
      throw new Error(
        `${binName}: profile ${JSON.stringify(name)} does not exist; create it with 'dsh plugin --profile ${name} add <package>'`,
      )
    }
    initProfile(dir, template.bundles)
  }
  removeLinkProjections(dir)
  normalizeShippedProfile(name, dir, readProfileManifest(binName, dir))
  return loadProfileDirectory(binName, dir, installAnchor, options)
}

/**
 * Compose patch layers into the effective entry list over an empty root —
 * the same single `applyEntryPatches` call the boot include makes, so flag
 * derivation and config dumps see exactly what mounts.
 * @param layers - patch lists in application order.
 * @param warn - sink for skipped-patch diagnostics; defaults to silent (boot repeats them).
 * @returns the composed entry list.
 */
export function composeEntries(
  layers: readonly PatchOptions[][], warn: (message: string) => void = () => {},
): EntryOptions[] {
  return applyEntryPatches([], structuredClone(layers.flat()), (message: string, ...args: unknown[]) => {
    let index = 0
    warn(message.replace(/%C/g, () => JSON.stringify(args[index++])))
  }).data
}

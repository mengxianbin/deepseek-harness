/**
 * Restart-signal build stamp: the opening/closing step every production build
 * entry runs through.
 *
 * `run --faces <faces> -- <command>` captures S_start, executes the command,
 * and on success writes `.dsh-build/restart-stamp.json` (S_start per design;
 * `midBuildDirty` when a built face moved before the end). A failed command
 * leaves the previous manifest untouched — the baseline only advances for a
 * build that finished. When `DSH_BUILD_STAMP_ACTIVE` is already present the
 * invocation is nested inside an outer stamped chain and becomes a pure
 * passthrough, so exactly one opening/closing pair owns each build.
 *
 * Production build entry inventory (grep of root + workspace package.json
 * `scripts` and build scripts, 2026-10-24; new production entries must mount
 * here too):
 *
 * | entry | mount |
 * |---|---|
 * | `build:lib` (chains the two below) | inherited via `build:lib:host` / `build:lib:client` |
 * | `build:lib:host` / `build:lib:client` | this runner (`--faces host` / `--faces client`) |
 * | `heavy:build:lib*` | wrap the mounted scripts above |
 * | `build` / `build:artifacts` / `build:official` (`scripts/build.ts`) | in-process `beginBuild`/`endBuild` + gate env marker |
 * | `build:web` → `apps/web` `build` (vite) | `apps/web/package.json` runner (`--faces client`) |
 * | `apps/web` `build:preview` (also writes the served dist) | same package runner (`--faces client`) |
 * | single-package tsdown direct (`<pkg>` `bundle`, incl. `apps/desktop`) | each `package.json` runner (`--faces auto`) |
 * | `build:native-system` (host-loaded native addon) | root runner (`--faces host`) |
 * | dsh-web repo `pnpm -r build` | dsh-web `package.json` runner (`node scripts/build-stamp.mjs`) |
 * | `test:web` (runs `build`) | inherited via `build` |
 * | `build:check` / `typecheck` / `gen-*` / `verify-*` / `docs:*` / `website:build` | excluded: no production artifact build |
 * | `build:bench` / `benchmark:*` / `package:desktop*` / `upload:*` | excluded: not a production artifact build |
 * | `watch` / `dev:*` | excluded: HMR/dev never writes the manifest (design §二) |
 *
 * `build:native-system` and `apps/web` `build:preview` extend the design's
 * four-entry list: both produce artifacts the running system loads, which the
 * inventory rule ("all production build entries") requires.
 * @module scripts/restart-signal/build-stamp
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, parse, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  type BuildFace,
  currentToolchain,
  readHarnessManifest,
  readStartStamp,
  writeFailedStamp,
  writeHarnessManifest,
  writeStartStamp,
} from './manifest.ts'
import { detectPackageFaces, resolveFacePathSets } from './face-paths.ts'
import { faceContentStamp, repoStateStamp } from './repo-stamp.ts'
import { repositoryCommitHash, repositoryGitDirty } from '../client-build-environment.ts'
import { versionSeats } from './signal-cli.ts'
import { combineVersionHash } from './version-label.ts'
import { pinnedDataHome } from './signal-collect.ts'
import { linkedStampRepositories, readManifest as readManifestComponent } from '../../packages/client/ui-settings-general/src/restart-stamp.ts'
import { formatVersionLabel, type RestartVersionLabel } from '../../packages/client/ui-settings-general/src/restart.ts'

/** Environment marker every child of an owning stamped chain inherits. */
export const STAMP_ACTIVE_ENV = 'DSH_BUILD_STAMP_ACTIVE'

function stampActive(): boolean {
  const value = process.env[STAMP_ACTIVE_ENV]
  return value !== undefined && value !== '' && value !== '0'
}

/** Walk up from `startDir` to the directory holding `pnpm-workspace.yaml`. */
function repositoryRoot(startDir: string): string {
  let current = resolve(startDir)
  for (;;) {
    if (existsSync(resolve(current, 'pnpm-workspace.yaml'))) return current
    const parent = parse(current).root
    if (parent === current) throw new Error(`restart-signal: no repository root above ${startDir}`)
    current = dirname(current)
  }
}

function parseFaces(value: string): BuildFace[] | 'auto' {
  if (value === 'auto') return 'auto'
  const faces = value.split(',').map(part => part.trim())
  for (const face of faces) {
    if (face !== 'host' && face !== 'client') {
      throw new Error(`restart-signal: --faces must be host, client, host,client, or auto, got ${JSON.stringify(value)}`)
    }
  }
  return [...new Set(faces)] as BuildFace[]
}

/** Live source stamps of a tree — the same capture a build's opening/closing
 * step takes; the failed-branch version anchor (build-fail-version-anchor-1209)
 * compares its output against a failure record's `sStart`, so the comparison
 * can never drift from what a build actually records. */
export function captureFaceHashes(root: string): { repo: string; host: string; client: string } {
  const sets = resolveFacePathSets(root)
  return {
    repo: repoStateStamp(root),
    host: faceContentStamp(root, sets.host),
    client: faceContentStamp(root, sets.client),
  }
}

/**
 * The data root the label capture's linked scan reads. Production pins the
 * shared `~/.dsh` (the DSH_HOME setx carries the install root — the same
 * hazard `signal-collect` documents, so the build never scans the wrong
 * profile set); `DSH_BUILD_STAMP_DSH_HOME` is the test-only isolation seam
 * (precedent: `DSH_RESTART_SIGNAL_STATE`), so a spec never scans the real
 * home's linked repos. Production never sets it.
 * @returns The DSH home whose `profiles/*` the linked scan walks.
 */
function labelDataHome(): string {
  return process.env.DSH_BUILD_STAMP_DSH_HOME ?? pinnedDataHome()
}

/**
 * The build-frozen version label (E案生效版本, prod-version-mgmt-1211 分期3):
 * `{branch, time, hash, dirty}` captured at the OPENING step, before any
 * artifact exists — the one block the page bake reads (mid-build, when the
 * new manifest does not exist yet) and the host-effective seat reads back
 * through R, so `page 号 == host 号 ⟺ 同一构建` holds by construction.
 *
 * Component set and selection mirror `readRestartStamp` / `collectVersion`
 * exactly: own component first (this build is about to write its manifest),
 * then linked manifests through the SAME reader R uses, exact-compare
 * self-exclusion, missing linked manifest skipped; every component owes a
 * readable branch and committer time or the label hides (不撒谎 — the same
 * fail-soft the source label has). `hash` folds the component FACES: own
 * composed the way the closing step will write them (built faces from
 * `sStart`, others carried forward), linked verbatim from their manifests.
 * Any unreadable leg returns `undefined` — a display seat never fails a build.
 * @param root - Repository tree being built.
 * @param faces - Faces this invocation rebuilds.
 * @param sStart - Source stamps this opening step just captured.
 * @returns The frozen label parts, or `undefined` when any leg is unreadable.
 */
function captureVersionLabel(
  root: string,
  faces: readonly BuildFace[],
  sStart: { readonly repo: string; readonly host: string; readonly client: string },
): RestartVersionLabel | undefined {
  try {
    const previous = readHarnessManifest(root)
    const components: readonly {
      readonly repository: string
      readonly hostFaceHash: string | null
      readonly clientFaceHash: string | null
    }[] = [
      {
        repository: root,
        hostFaceHash: faces.includes('host') ? sStart.host : previous?.hostFaceHash ?? null,
        clientFaceHash: faces.includes('client') ? sStart.client : previous?.clientFaceHash ?? null,
      },
      ...linkedStampRepositories(labelDataHome())
        .filter(repository => repository !== root)
        .map(repository => readManifestComponent(repository))
        .filter((component): component is NonNullable<typeof component> => component !== undefined)
        .map(component => ({
          repository: component.repository,
          hostFaceHash: component.hostFaceHash,
          clientFaceHash: component.clientFaceHash,
        })),
    ]
    const rows: { readonly repository: string; readonly branch: string; readonly commitTime: number; readonly dirty: boolean }[] = []
    for (const component of components) {
      const seats = versionSeats(component.repository)
      if (seats.branch === null || seats.branch === '') return undefined
      if (seats.commitTime === null || !Number.isFinite(seats.commitTime) || seats.commitTime <= 0) return undefined
      rows.push({
        repository: component.repository.replace(/\\/g, '/'),
        branch: seats.branch,
        commitTime: seats.commitTime,
        dirty: seats.dirty,
      })
    }
    if (rows.length === 0) return undefined
    // Representative = newest committer time, first-max-wins — byte-identical
    // to collectVersion's rule, so effective == source whenever the source
    // has not moved since this build (the conditional `Code` row).
    const representative = rows.reduce((newest, row) => (row.commitTime > newest.commitTime ? row : newest))
    const hash = combineVersionHash(components)
    if (hash === undefined) return undefined
    return {
      branch: representative.branch,
      time: new Date(representative.commitTime * 1000).toISOString(),
      hash,
      dirty: rows.some(row => row.dirty),
    }
  } catch {
    return undefined
  }
}

/**
 * Opening build step: capture S_start for the faces this invocation rebuilds
 * and persist it as the build-start temporary record, tagged with this
 * process's pid so readers can probe the build's liveness (O-1103 orphan
 * start-marker recovery). Also captures the build-frozen version label (E案
 * 生效版本) and RETURNS it, so the runner can inject it into the build's own
 * child environment (`DSH_CLIENT_VERSION_LABEL` — the exact key the
 * bundlers inline) from the same process that froze it: no disk re-read, no
 * stale-marker path, and an unlabeled build simply bakes nothing (fail-soft).
 * @param root - Repository tree being built.
 * @param faces - Faces this build invocation will rebuild.
 * @returns The frozen label parts, or `undefined` when a leg was unreadable.
 */
export function beginBuild(root: string, faces: readonly BuildFace[]): RestartVersionLabel | undefined {
  const sStart = captureFaceHashes(root)
  const versionLabel = captureVersionLabel(root, faces, sStart)
  writeStartStamp(root, {
    version: 1,
    kind: 'harness-start',
    time: new Date().toISOString(),
    pid: process.pid,
    faces: [...faces],
    sStart,
    ...(versionLabel === undefined ? {} : { versionLabel }),
  })
  return versionLabel
}

/**
 * Public identity the client build baked into the artifacts this closing step
 * rebuilt: the same commit/dirty resolution the build environment used
 * (an inherited `DSH_CLIENT_COMMIT_HASH` override is honored), best-effort so
 * an unreachable Git reads as "no identity" instead of failing the manifest.
 * @param root - Repository tree whose client face was rebuilt.
 * @returns The commit prefix and dirty marker, or `null`/`false` when unreadable.
 */
function clientReleaseIdentity(root: string): { commit: string | null; dirty: boolean } {
  try {
    return { commit: repositoryCommitHash(root), dirty: repositoryGitDirty(root) === true }
  } catch {
    return { commit: null, dirty: false }
  }
}

/**
 * Closing build step: capture S_end, advance only the faces this invocation
 * rebuilt (others carry the previous baseline), and replace the manifest.
 * @param root - Repository tree whose build finished.
 * @throws If no build-start capture exists — the mount did not run its opening step.
 */
export function endBuild(root: string): void {
  const start = readStartStamp(root)
  if (start === undefined) {
    throw new Error(`restart-signal: closing step found no build-start record at ${resolve(root, '.dsh-build', 'restart-stamp.start.json')}; the opening mount did not run`)
  }
  const sEnd = captureFaceHashes(root)
  const previous = readHarnessManifest(root)
  const builtFaces = start.faces
  const midBuildDirty = builtFaces.some(face => sEnd[face] !== start.sStart[face])
  const hostFaceHash = builtFaces.includes('host') ? start.sStart.host : previous?.hostFaceHash ?? null
  const clientFaceHash = builtFaces.includes('client') ? start.sStart.client : previous?.clientFaceHash ?? null
  // Release identity of the client artifacts: only a client-inclusive build
  // advances it (the served artifacts and their baked DSH_CLIENT_* values are
  // untouched otherwise), so a host-only build carries the previous identity
  // forward instead of relabeling old artifacts with this build's tree.
  const clientBuilt = builtFaces.includes('client')
  const release = clientBuilt ? clientReleaseIdentity(root) : {
    commit: previous?.commit ?? null,
    dirty: previous?.dirty ?? false,
  }
  const now = new Date().toISOString()
  writeHarnessManifest(root, {
    version: 1,
    kind: 'harness',
    time: now,
    sStartTime: start.time,
    builtFaces,
    midBuildDirty,
    hostFaceHash,
    clientFaceHash,
    commit: release.commit,
    dirty: release.dirty,
    // E案生效版本: carry the opening step's frozen label verbatim — the same
    // block the page baked mid-build, so both seats read one frozen value.
    ...(start.versionLabel === undefined ? {} : { versionLabel: start.versionLabel }),
    sStart: start.sStart,
    sEnd,
  })
  process.stderr.write(
    `restart-signal: manifest written (${builtFaces.join('+')} face${builtFaces.length === 1 ? '' : 's'}, midBuildDirty=${String(midBuildDirty)}) .dsh-build/restart-stamp.json\n`,
  )
}

interface RunArguments {
  readonly faces: BuildFace[] | 'auto'
  readonly root: string | undefined
  readonly command: string
}

function parseRunArguments(args: readonly string[]): RunArguments {
  const positional = args[0] === 'run' ? args.slice(1) : args
  const separator = positional.indexOf('--')
  if (separator < 0) throw new Error('restart-signal: run requires `-- <command>`')
  const { values } = parseArgs({
    args: positional.slice(0, separator),
    options: { faces: { type: 'string' }, root: { type: 'string' } },
    allowPositionals: false,
  })
  if (values.faces === undefined) throw new Error('restart-signal: run requires --faces')
  const command = positional.slice(separator + 1).join(' ')
  if (command === '') throw new Error('restart-signal: run requires a command after `--`')
  return { faces: parseFaces(values.faces), root: values.root, command: command }
}

function runChild(command: string, environment: NodeJS.ProcessEnv): number {
  const result = spawnSync(command, { shell: true, stdio: 'inherit', env: environment })
  if (result.error !== undefined) throw result.error
  return result.status ?? 1
}

function main(args: readonly string[]): number {
  const parsed = parseRunArguments(args)
  if (stampActive()) return runChild(parsed.command, process.env)
  const root = parsed.root ?? repositoryRoot(process.cwd())
  const faces = parsed.faces === 'auto'
    ? detectPackageFaces(root, process.cwd(), resolveFacePathSets(root))
    : parsed.faces
  if (faces.length === 0) {
    throw new Error(`restart-signal: --faces auto found no owning face for ${process.cwd()}; the package is not in either face set`)
  }
  const versionLabel = beginBuild(root, faces)
  const code = runChild(parsed.command, {
    ...process.env,
    [STAMP_ACTIVE_ENV]: '1',
    // E案生效版本: hand this build's frozen label to its own children — the
    // bundlers inline `process.env.DSH_CLIENT_VERSION_LABEL` as the page's
    // `page …` seat. Absent label (a git leg was unreadable) → key unset →
    // the define falls to the empty-object fallback → the client hides the
    // seat (fail-soft, 不撒谎).
    ...(versionLabel === undefined ? {} : { DSH_CLIENT_VERSION_LABEL: formatVersionLabel(versionLabel) }),
  })
  if (code === 0) {
    endBuild(root)
    return 0
  }
  // A failed command leaves the baseline untouched and records the failure
  // instead of the build-start capture, so the state machine reports
  // BUILD_FAILED rather than an eternally running build.
  const start = readStartStamp(root)
  if (start !== undefined) {
    writeFailedStamp(root, {
      version: 1,
      kind: 'harness-failed',
      time: new Date().toISOString(),
      faces: start.faces,
      sStart: start.sStart,
      exitCode: code,
      toolchain: currentToolchain(),
    })
  }
  return code
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`restart-signal: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}

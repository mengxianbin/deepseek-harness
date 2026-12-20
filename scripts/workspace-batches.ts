/** Shared workspace-batch plan so gate expansion and bundler slicing cannot drift. */
import { globSync } from 'node:fs'
import { workspacePackageGlobs } from './workspace-package-globs.ts'

/** The two artifacts bundle faces, mirroring `--env.DSH_BUILD_FACE`. */
export type BuildFace = 'host' | 'client'

/** The config halves a split heavy member's package-local config emits (`--env.DSH_TSDOWN_UNIT`). */
export type ConfigUnit = 'lib' | 'client'

/**
 * One planned serial batch: the workspace members it bundles and, for a
 * heavy member split across config units, which unit of its package-local
 * config this batch builds (artifacts-treepeak-1219).
 */
export interface WorkspaceBatch {
  members: string[]
  unit?: ConfigUnit
}

/**
 * Members whose standalone build dominates one face's memory and therefore
 * get a dedicated batch (artifacts-tsdown-split-1202 measured): the host face
 * carries the inspector's in-process DevTools frontend build (1176 MB), the
 * client face carries the document-preview package's nested excel/pdf
 * bundling (938 MB). Face-aware because the inspector's client pass is light
 * (320 MB) while the preview package emits no host configuration at all.
 */
const FACE_HEAVY_MEMBERS: Readonly<Record<BuildFace, readonly string[]>> = {
  host: ['packages/experimental/inspector'],
  client: ['packages/client/ui-sidebar-documentpreview'],
}

/**
 * Config units a split heavy member's package-local config emits separately
 * (artifacts-treepeak-1219): the client face's document-preview package
 * returns a lib half plus a browser client half that carries the nested
 * excel/pdf bundling, so each half becomes its own batch and neither
 * inherits the other's peak. A heavy member absent here stays whole in one
 * batch (the host face's inspector measured 366.8 MB warm, under the 900 MB
 * per-batch ceiling).
 */
const FACE_HEAVY_UNITS: Readonly<Record<BuildFace, Readonly<Partial<Record<string, readonly ConfigUnit[]>>>>> = {
  host: {},
  client: { 'packages/client/ui-sidebar-documentpreview': ['lib', 'client'] },
}

/**
 * Strided batch count for the remaining members. Eight slices keep roughly
 * 51 members per batch: the four-slice plan (103 members each) measured
 * 931.7–1003.4 MB peaks per batch in the 2026-12-20 probes
 * (artifacts-treepeak-1219), over the 900 MB per-batch ceiling the split
 * exists to hold.
 */
const STRIDED_BATCHES = 8

/**
 * Discover the workspace members of one bundle face.
 * @param face - Bundle face selecting the extra desktop host member.
 * @param root - Repository root containing the package manifests.
 * @returns Member directory patterns in discovery order.
 */
export function workspaceMembers(face: BuildFace, root: string): string[] {
  const packages = workspacePackageGlobs(globSync(['vendor/*/package.json', 'packages/*/*/package.json'], { cwd: root }))
  return [...packages, 'apps/cli', ...face === 'host' ? ['apps/desktop-host'] : []]
}

/**
 * Plan the serial batch list of one bundle face: every heavy member alone
 * first (once per config unit when the member is split), then the remaining
 * members sorted and strided across eight slices. Both `tsdown.config.ts`
 * (which selects one batch) and `scripts/build.ts` (which expands one gate
 * per batch) call this, so the gate count and the bundler's workspace always
 * agree.
 * @param face - Bundle face to plan.
 * @param root - Repository root containing the package manifests.
 * @returns Non-empty batches; its length is the batch total.
 * @throws If a declared heavy member disappeared from the workspace.
 */
export function planWorkspaceBatches(face: BuildFace, root: string): WorkspaceBatch[] {
  const members = workspaceMembers(face, root)
  const heavy = FACE_HEAVY_MEMBERS[face]
  for (const member of heavy) {
    if (!members.includes(member)) throw new Error(`tsdown: heavy member ${member} is not a workspace member of the ${face} face`)
  }
  const rest = members.filter(member => !heavy.includes(member)).sort()
  const batches: WorkspaceBatch[] = []
  for (const member of heavy) {
    const units = FACE_HEAVY_UNITS[face][member]
    if (units === undefined) batches.push({ members: [member] })
    else for (const unit of units) batches.push({ members: [member], unit })
  }
  for (let slice = 0; slice < STRIDED_BATCHES; slice++) {
    const membersOfSlice = rest.filter((_, position) => position % STRIDED_BATCHES === slice)
    if (membersOfSlice.length > 0) batches.push({ members: membersOfSlice })
  }
  return batches
}

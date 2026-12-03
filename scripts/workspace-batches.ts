/** Shared workspace-batch plan so gate expansion and bundler slicing cannot drift. */
import { globSync } from 'node:fs'
import { workspacePackageGlobs } from './workspace-package-globs.ts'

/** The two artifacts bundle faces, mirroring `--env.DSH_BUILD_FACE`. */
export type BuildFace = 'host' | 'client'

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
 * Strided batch count for the remaining members. Four slices keep roughly
 * 25 members per batch, the measured band where every plain batch stays
 * well under the 1 GB-class ceiling.
 */
const STRIDED_BATCHES = 4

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
 * first, then the remaining members sorted and strided across four slices.
 * Both `tsdown.config.ts` (which selects one slice) and `scripts/build.ts`
 * (which expands one gate per slice) call this, so the gate count and the
 * bundler's workspace always agree.
 * @param face - Bundle face to plan.
 * @param root - Repository root containing the package manifests.
 * @returns Non-empty member slices; its length is the batch total.
 * @throws If a declared heavy member disappeared from the workspace.
 */
export function planWorkspaceBatches(face: BuildFace, root: string): string[][] {
  const members = workspaceMembers(face, root)
  const heavy = FACE_HEAVY_MEMBERS[face]
  for (const member of heavy) {
    if (!members.includes(member)) throw new Error(`tsdown: heavy member ${member} is not a workspace member of the ${face} face`)
  }
  const rest = members.filter(member => !heavy.includes(member)).sort()
  const batches: string[][] = heavy.map(member => [member])
  for (let slice = 0; slice < STRIDED_BATCHES; slice++) {
    const membersOfSlice = rest.filter((_, position) => position % STRIDED_BATCHES === slice)
    if (membersOfSlice.length > 0) batches.push(membersOfSlice)
  }
  return batches
}

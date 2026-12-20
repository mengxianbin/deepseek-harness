import { defineConfig } from 'tsdown'
import { decoratorPlugin } from './packages/typert/generator/lib/types/tsdown-plugin.js'
import { planWorkspaceBatches, workspaceMembers, type BuildFace } from './scripts/workspace-batches.ts'

function isBuildFaceClient(value: unknown): boolean {
  if (value === undefined || value === 'host') return false
  if (value === 'client') return true
  throw new Error(`tsdown: --env.DSH_BUILD_FACE must be host or client, received ${String(value)}`)
}

/**
 * Parse the opt-in workspace batch selector (`--env.DSH_TSDOWN_BATCH <index>/<total>`).
 * Absent = one batch = the original single-process behavior for every caller;
 * `scripts/build.ts` passes it to split each bundle face across serial gates so
 * no tsdown process bundles the whole workspace at once (artifacts-tsdown-split-1202).
 * @param value Raw `--env.DSH_TSDOWN_BATCH` value from the CLI flags.
 * @returns The 1-based batch index and the total batch count.
 * @throws If the value is not `<index>/<total>` with `1 <= index <= total`.
 */
function parseWorkspaceBatch(value: unknown): { index: number; total: number } {
  if (value === undefined) return { index: 1, total: 1 }
  const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(String(value))
  if (match === null) {
    throw new Error(`tsdown: --env.DSH_TSDOWN_BATCH must be <index>/<total> with 1 <= index <= total, received ${String(value)}`)
  }
  const index = Number(match[1])
  const total = Number(match[2])
  if (index > total) throw new Error(`tsdown: --env.DSH_TSDOWN_BATCH index ${index} exceeds total ${total}`)
  return { index, total }
}

/**
 * The ordinary workspace build consumes JavaScript emitted by the Host
 * TypeScript project after source-only Typert generation. The Client pass selects packages that
 * declare a browser bundle and lets their package-local configs emit both
 * their Node loader entry and browser artifact. `apps/desktop` bundles after
 * this pass (root package.json `build:lib:host`): its main bundle inlines
 * workspace devDependencies from their lib/ output, and tsdown builds
 * workspace members concurrently without ordering them.
 */
export default defineConfig(({ env }) => {
  const client = isBuildFaceClient(env?.DSH_BUILD_FACE)
  const face: BuildFace = client ? 'client' : 'host'
  const batch = parseWorkspaceBatch(env?.DSH_TSDOWN_BATCH)
  const rawUnit = env?.DSH_TSDOWN_UNIT
  const unit = rawUnit === undefined ? undefined : String(rawUnit)
  if (unit !== undefined && batch.total === 1) {
    throw new Error(`tsdown: --env.DSH_TSDOWN_UNIT ${unit} requires --env.DSH_TSDOWN_BATCH <index>/<total>, received no batch selector`)
  }
  // Batch mode asks the shared plan for its slice; both callers derive the
  // same plan (scripts/workspace-batches.ts), so batch.total === 1
  // keeps the original order for every caller that does not opt in.
  let workspace: string[] | undefined
  if (batch.total === 1) {
    workspace = workspaceMembers(face, import.meta.dirname)
  } else {
    const plan = planWorkspaceBatches(face, import.meta.dirname)
    if (batch.total !== plan.length) {
      throw new Error(`tsdown: --env.DSH_TSDOWN_BATCH total ${batch.total} does not match the ${plan.length} planned batches of the ${face} face`)
    }
    const planned = plan[batch.index - 1]
    if ((planned.unit ?? undefined) !== unit) {
      throw new Error(`tsdown: --env.DSH_TSDOWN_UNIT ${unit ?? 'absent'} does not match batch ${String(batch.index)}/${String(batch.total)} planned unit ${planned.unit ?? 'none'}`)
    }
    workspace = planned.members
  }
  if (workspace === undefined || workspace.length === 0) {
    throw new Error(`tsdown: --env.DSH_TSDOWN_BATCH ${String(env?.DSH_TSDOWN_BATCH)} selected no workspace members`)
  }
  return {
    workspace,
    entry: client ? '' : ['lib/types/{index,startup}.js'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    plugins: client ? [] : [decoratorPlugin()],
  }
})

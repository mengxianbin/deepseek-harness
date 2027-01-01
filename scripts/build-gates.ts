/**
 * Gate graph construction for one build scope (`buildGates` + its step helpers).
 *
 * Extracted from `scripts/build.ts` by buildband-0101 处置① (2027-01-01): the
 * `--scope check-split` leg returns before any gate graph exists, yet a
 * module-level import chain pulled `compile-referenced-projects.ts` (whose top-level
 * `import ts` keeps the TypeScript compiler resident, 40-70 MB) plus the gate-runner
 * and workspace-batch modules into the check-split parent process — the parent half
 * of the tree-peak sum the daily-band probe records. `build.ts` now loads this
 * module through a dynamic `import()` on the non-check-split paths only, so the
 * check-split parent never evaluates any of it. Function bodies are byte-identical
 * to their pre-extraction form (graph semantics, gate faces, and the build.spec
 * assertions over them are unchanged); only the file home moved.
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { aggregateBuildArgs, aggregateCheckArgs, contractSteps, libraryBuildSteps } from './compile-referenced-projects.ts'
import type { LibraryStep } from './compile-referenced-projects.ts'
import { pnpmCommand } from './release/process.ts'
import type { Gate } from './run-gates.ts'
import { planWorkspaceBatches } from './workspace-batches.ts'
import type { BuildScope } from './build.ts'

/**
 * Construct the build steps of one scope as a gate dependency graph.
 * Artifact steps generate Typert from source before Host compilation, then bundle Host,
 * Desktop, and Client artifacts before Web. Native output also precedes Host compilation.
 * The typecheck scope generates Typert before compiling Host and Client packages; it writes no
 * bundle. In complete scope each aggregate check waits only for its own face's package
 * compilation; alone, the checks have no predecessors and read whatever declarations already
 * exist. Every scope serializes its two aggregate checks (`client-check` waits for `host-check`):
 * both run `tsc` with a heap cap, and overlapping them inside one machine-gate hold broke a
 * 16 GB machine — twice (2026-11-13 typecheck scope with 8 GiB heaps; 2026-11-16 complete scope
 * with the same overlap, user-directed fix extending the serial edge to all scopes — source
 * compiles stay chained as before). The typecheck scope checks aggregates in build mode, which
 * skips a program whose tsbuildinfo is current; the other scopes use project mode, which compiles
 * no reference.
 * @param root - Repository root containing the compiler and bundle configurations.
 * @param scope - Steps to include.
 * @param environment - Environment overlay applied to every step; the parent value of a key mapped to `undefined` is removed.
 * @param serial - Whether each step must wait for the preceding step in report order.
 * @param batchFilter - `--batch <i/n>`: keep only the workspace-batch gate with that
 *   `--env.DSH_TSDOWN_BATCH` label and drop its `needs` (外批入口, artifacts-shard-run-1222 —
 *   single-batch invocation for readings/复测; prerequisite outputs are expected on disk).
 * @returns The gate graph in report order.
 * @throws If an aggregate configuration is invalid, or `--batch` matches no planned batch.
 */
export function buildGates(
  root: string,
  scope: BuildScope,
  environment: Readonly<Record<string, string | undefined>> = {},
  serial = false,
  batchFilter?: string,
): Gate[] {
  const env = { ...environment }
  const gates: Gate[] = []
  if (scope === 'complete' || scope === 'artifacts' || scope === 'shard') {
    // Serialise the native addon behind Typert (treepeak-web-tsc-1222 ①,
    // ask q-batch3-lever 按推荐 2026-12-24): the two were chain heads that
    // overlapped, and their transition ticks were the measured full-run peak
    // floor (195↔363 MB tree RSS). Typert-first keeps the frame tick at the
    // chain-only floor; host-src already needs both.
    gates.push(pnpmGate('native', 'native addon', ['run', 'build:native-system'], ['host-typert'], env))
    let hostBundleLast = 'host-src'
    let clientBundleLast = 'client-src'
    for (const step of libraryBuildSteps(root, 'all')) {
      if (step.id === 'host-bundle' || step.id === 'client-bundle') {
        // One gate per planned workspace batch, chained serially: the batches
        // of one face never overlap, so the leg's tree never stacks two
        // tsdown processes, and the next step waits for the last batch. The
        // shared plan puts each heavy member alone in its own batch, so no
        // single gate inherits that member's full in-process cost
        // (artifacts-tsdown-split-1202).
        const plan = planWorkspaceBatches(step.id === 'host-bundle' ? 'host' : 'client', root)
        let previous = step.id === 'host-bundle' ? 'host-src' : 'client-src'
        for (let index = 1; index <= plan.length; index++) {
          const batch = plan[index - 1]
          if (batch === undefined) throw new Error(`tsdown: batch ${String(index)} missing from ${step.id} plan`)
          const batchId = `${step.id}-${String(index)}`
          const batchLabel = `${String(index)}/${String(plan.length)}`
          const unit = batch?.unit
          const unitFlag = unit === undefined ? '' : ` --env.DSH_TSDOWN_UNIT ${unit}`
          gates.push({
            id: batchId,
            label: `${step.label} ${batchLabel}`,
            displayCommand: `${step.displayCommand} --env.DSH_TSDOWN_BATCH ${batchLabel}${unitFlag}`,
            command: step.command,
            args: [...step.args, '--env.DSH_TSDOWN_BATCH', batchLabel, ...(unit === undefined ? [] : ['--env.DSH_TSDOWN_UNIT', unit])],
            needs: [previous],
            env,
          })
          previous = batchId
        }
        if (step.id === 'host-bundle') hostBundleLast = previous
        else clientBundleLast = previous
      } else if (step.id === 'desktop-bundle') {
        gates.push(libraryGate(step, step.needs.map(id => (id === 'host-bundle' ? hostBundleLast : id)), env))
      } else {
        gates.push(libraryGate(step, step.id === 'host-src' ? ['native', ...step.needs] : step.needs, env))
      }
    }
    gates.push(viteWebGate(root, [clientBundleLast], env))
  }
  if (scope === 'typecheck') {
    for (const step of contractSteps(root, 'all')) gates.push(libraryGate(step, step.needs, env))
  }
  // shard mirrors the artifacts leg exactly: no aggregate checks (they belong
  // to the check / check-split legs). Only check-family scopes carry them.
  if (scope !== 'artifacts' && scope !== 'shard') {
    for (const face of ['host', 'client'] as const) {
      gates.push({
        id: `${face}-check`,
        label: `${face} aggregate check`,
        displayCommand: `tsc ${scope === 'typecheck' ? '-b' : '-p'} tsconfig.${face}.json`,
        command: process.execPath,
        args: scope === 'typecheck' ? aggregateBuildArgs(face) : aggregateCheckArgs(face),
        needs: scope === 'check'
          ? (face === 'client' ? ['host-check'] : [])
          : face === 'client' ? [`${face}-src`, 'host-check'] : [`${face}-src`],
        env,
      })
    }
  }
  if (batchFilter !== undefined) {
    const selected = gates.filter((gate) => {
      const at = gate.args.indexOf('--env.DSH_TSDOWN_BATCH')
      return at !== -1 && gate.args[at + 1] === batchFilter
    })
    if (selected.length === 0) {
      throw new Error(`build: --batch ${batchFilter} matched no workspace batch (expected a label like 3/10)`)
    }
    return selected.map(gate => ({ ...gate, needs: [] }))
  }
  if (serial) {
    return gates.map((gate, index) => {
      const previous = gates[index - 1]
      return previous === undefined ? gate : { ...gate, needs: [...new Set([...(gate.needs ?? []), previous.id])] }
    })
  }
  return gates
}

function libraryGate(step: LibraryStep, needs: readonly string[], env: Record<string, string | undefined>): Gate {
  return {
    id: step.id,
    label: step.label,
    displayCommand: step.displayCommand,
    command: step.command,
    args: [...step.args],
    needs: [...needs],
    env,
  }
}

function pnpmGate(
  id: string,
  label: string,
  args: readonly string[],
  needs: readonly string[],
  env: Record<string, string | undefined>,
): Gate {
  const [command, ...prefix] = pnpmCommand()
  return { id, label, displayCommand: `pnpm ${args.join(' ')}`, command, args: [...prefix, ...args], needs: [...needs], env }
}

/**
 * Web build gate (treepeak-web-tsc-1222): spawn vite itself instead of the
 * legacy `pnpm run build:web` → inner gate → `pnpm --filter` → build-stamp
 * chain. Under the artifacts scope build-stamp is a pure passthrough
 * (`STAMP_ACTIVE=1`; its begin/end bookkeeping belongs to this process), so
 * that chain only stacked pnpm / tsx loader memory on the miss path — the four
 * wrappers measured 494.8 MB of the 1836.1 MB web peak in the 2026-12-20
 * profile. vite resolves its config from the positional root, and nothing it
 * reads is pnpm-injected (`npm_*` entries or the `.bin` PATH): the DSH_CLIENT_*
 * defines ride this gate's environment exactly as they rode the pnpm chain.
 * @param root - Repository root containing `apps/web`.
 * @param needs - Gate ids that must settle before the web build starts.
 * @param env - Environment overlay applied to this step; a parent value mapped to `undefined` is removed.
 * @returns The web gate running vite under this process's Node.
 * @throws If no installed vite bin exists in the workspace.
 */
function viteWebGate(
  root: string,
  needs: readonly string[],
  env: Record<string, string | undefined>,
): Gate {
  const bin = [
    resolve(root, 'apps/web/node_modules/vite/bin/vite.js'),
    resolve(root, 'node_modules/vite/bin/vite.js'),
  ].find(candidate => existsSync(candidate))
  if (bin === undefined) throw new Error('web gate: vite bin missing (apps/web/node_modules/vite or node_modules/vite); run pnpm install')
  return {
    id: 'web',
    label: 'Web build',
    displayCommand: 'vite build apps/web',
    command: process.execPath,
    args: [bin, 'build', resolve(root, 'apps/web')],
    needs: [...needs],
    env,
  }
}

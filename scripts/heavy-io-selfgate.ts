/**
 * Self-gating command recognition (heavy-bareface-gate-1202).
 *
 * Six scripts call `enterHeavyIoGate` themselves — as a whole-run lease
 * (build.ts, run-oxlint.ts, absorb.ts, nightly-queue-consume.ts) or per
 * quantum with release→acquire handoffs between quanta (typecheck-split.ts,
 * compile-referenced-projects.ts; lib-shard-1209 插队窗口). Wrapping such a
 * command in an OUTER gate hold would inherit `DSH_HEAVY_IO_HELD=1` down into
 * its own gate calls: they become passthroughs, the handoff windows disappear,
 * and one long hold freezes the machine for the whole run — exactly the
 * 整跑不可接受 shape ruled in ask q-heavy-bareface (2026-12-30, 「不分片，
 * 时间持闸…不可控；统一是统一分片」).
 *
 * Callers that route commands through the gate at a choke point (the
 * build-stamp runner's segment executor, run-gates' raw-leaf spawn) consult
 * `isSelfGatingCommand` and leave matching commands unwrapped: the command's
 * own gate calls journal it (机检① still sees acquire/release for the face),
 * and its internal scheduling keeps full control of hold durations.
 *
 * Matching is boundary-aware: `scripts/build.ts` must not swallow
 * `native/system/scripts/build.ts` (a different, non-self-gating entry).
 */

/**
 * Repo-root-relative script paths whose modules call `enterHeavyIoGate`.
 * Keep in sync with `git grep -n "enterHeavyIoGate(" -- 'scripts/*.ts'`
 * (excluding this module, the impl, and specs).
 */
export const SELF_GATING_SCRIPT_PATHS: readonly string[] = [
  'scripts/absorb.ts',
  'scripts/build.ts',
  'scripts/compile-referenced-projects.ts',
  'scripts/nightly-queue-consume.ts',
  'scripts/run-oxlint.ts',
  'scripts/typecheck-split.ts',
]

const SELF_GATING_MATCHERS: readonly RegExp[] = SELF_GATING_SCRIPT_PATHS.map(
  path => new RegExp(`(?:^|[\\s"'(\`])${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$|["'\`])`, 'u'),
)

/**
 * True when the command line invokes one of the self-gating scripts.
 * @param command - Shell command line about to be wrapped in an outer hold.
 * @returns Whether the command owns its own gate lease and must stay unwrapped.
 */
export function isSelfGatingCommand(command: string): boolean {
  return SELF_GATING_MATCHERS.some(pattern => pattern.test(command))
}

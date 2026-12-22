/**
 * Version-label combining (E案生效版, prod-version-mgmt-1211 分期3): the ONE
 * implementation that folds in-scope component face stamps into the 8-hex
 * version hash — the source seat (signal-collect), the host-effective seat
 * (the runtime capture R) and the build-time bake all fold through it, so a
 * lexicographic equality between any two seats means "same code" by
 * construction, not by convention.
 *
 * Fail-soft by design (不撒谎): an empty component set or a label time that
 * will not parse yields `undefined`, and the callers hide the seat rather
 * than print a half-truth. A null face folds as the literal `ABSENT`, the
 * same combine the judgment uses (`combineHostFace`/`combineClientFace`).
 *
 * The format itself lives beside its parts type — `formatVersionLabel` in
 * `packages/client/ui-settings-general/src/restart.ts` — never re-implemented
 * here (single formatter, no drift).
 * @module scripts/restart-signal/version-label
 */
import { createHash } from 'node:crypto'

/** One in-scope component's face identity (manifest / runtime-capture shape). */
export interface VersionFaceComponent {
  readonly repository: string
  readonly hostFaceHash: string | null
  readonly clientFaceHash: string | null
}

/** Separator-insensitive repository comparison (the combine's own normalization). */
export function normalizeRepositoryPath(repository: string): string {
  return repository.replace(/\\/g, '/')
}

/**
 * Fold the in-scope component faces into the version hash (first 8 hex of
 * sha256 over sorted `repo=host/client` lines).
 * @param components - every in-scope component; a missing face folds as `ABSENT`.
 * @returns the hash, or `undefined` when there is nothing to fold.
 */
export function combineVersionHash(
  components: readonly VersionFaceComponent[],
): string | undefined {
  if (components.length === 0) return undefined
  const lines = components.map(component =>
    `${normalizeRepositoryPath(component.repository)}=${component.hostFaceHash ?? 'ABSENT'}/${component.clientFaceHash ?? 'ABSENT'}`)
  return createHash('sha256')
    .update(lines.sort().join('\n'))
    .digest('hex')
    .slice(0, 8)
}

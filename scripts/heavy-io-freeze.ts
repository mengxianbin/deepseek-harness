/**
 * Freeze state and build whitelist for the machine-wide heavy-io gate
 * (heavy-freeze-1130).
 *
 * The freeze layer answers one question before any other admission rule:
 * **is the machine in hard-freeze, and is this command exempt?** While a
 * freeze state file exists, every non-exempt command is held by the gate
 * (honest waiting — never a green skip: a `return 0` bypass would poison
 * every exit-code-based acceptance probe, push hooks and CI greps alike).
 *
 * State file (default `~/.dsh/heavy-io-hibernate`, `DSH_HEAVY_IO_FREEZE_STATE`
 * overrides — spec isolation, same convention as `DSH_FULLCHECK_TICKET`):
 *
 * - **absent** → thawed (normal gate behavior).
 * - **present** → frozen. The current schema stores only a **salted hash** of
 *   the thaw password —
 *   `{"frozenAt":…,"reason":…,"thawPasswordSalt":…,"thawPasswordHash":…}`.
 *   The plaintext exists only with the human who rotated it: reading the state
 *   file grants nothing, because `DSH_HEAVY_IO_THAW=<password>` is hashed with
 *   the file's own salt and compared to `thawPasswordHash` (constant time).
 *   Deleting the file is the global manual thaw; the password authorizes one
 *   invocation (both are the 人工解冻档位 — a human decision, never an
 *   automatic one).
 * - **legacy plaintext refused** (thaw-password-hash-1130): the previous
 *   schema — a `thawPassword` field, or a plain-text password body — is
 *   **rejected loudly and fail-closed**. The legacy value is never read, never
 *   compared, never migrated in place; the state reads back with
 *   `legacyPlaintextRefused` so the gate can raise a `freeze-legacy-plaintext`
 *   alarm line. A legacy file therefore **holds** every non-exempt command
 *   until a human rotates it to hash+salt (or deletes it). 反例判据: 读旧字段
 *   fail-open / 静默迁移 / 明文恒等比对 → 打回.
 * - **unreadable** (permission / IO error, not ENOENT) → **frozen, fail-safe**:
 *   a broken state file must hold the machine, not open it. The gate logs a
 *   loud `freeze-state-error` history line; there is no password on this path
 *   (delete/repair the file to thaw).
 *
 * Exemptions (checked in this order, all while frozen):
 *
 * 1. **build family** — every `&&`/`||`/`;`/`|` segment of the command must
 *    match a build allow shape (the `scripts/heavy-io-stages.json` patterns +
 *    their stage commands + the generic `pnpm|npm|yarn … build[:key]` and
 *    `tsx …build.ts` forms) **and** no segment may match a deny shape
 *    (`typecheck` / `vitest` / `lint` / `oxlint` / `check:all` / `test:all`).
 *    Segment-wise judging is deliberate: `npm run build && npm run
 *    test:web:built` must be held as a whole, and the stages table's
 *    `build-scope-typecheck-single-quantum` entry carries a
 *    `pnpm run typecheck` alternative that the deny list strips back out
 *    (反例判据: 白名单不得含 typecheck·vitest·lint).
 * 2. **allow token** — `DSH_HEAVY_IO_ALLOW=<token>` with an existing file
 *    `~/.dsh/heavy-io-allow/<token>` (`DSH_HEAVY_IO_ALLOW_DIR` overrides the
 *    directory). The token shape is validated (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`)
 *    so a path traversal cannot be smuggled in; a missing/unreadable token
 *    file fails closed (no exemption).
 * 3. **thaw password** — `DSH_HEAVY_IO_THAW` hashed with the state file's
 *    `thawPasswordSalt`, compared to `thawPasswordHash`: one-invocation pass,
 *    recorded as `freeze-pass reason=thaw-password` (audit line and grantedBy
 *    semantics unchanged — 观测不中断).
 *
 * Every judgment is a cheap in-process file read — ⛔ never a spawned
 * subprocess (availability-gate anti-pattern), zero timers (the hold loop
 * lives inside the gated CLI process, which is already waiting).
 */
import { scryptSync, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defaultStageTablePath } from './heavy-io-stage-plan.ts'

/** Resolved freeze state of one gate invocation. */
export interface FreezeState {
  /** True while the machine must hold non-exempt commands (fail-safe on read errors). */
  readonly frozen: boolean
  /** Human-readable provenance: `absent` / `present (reason=…)` / `read-failed (EACCES)`. */
  readonly detail: string
  /** True when the state file exists but could not be read (fail-safe frozen). */
  readonly stateError: boolean
  /** Salted hash of the thaw password — only ever a hash, only in the current schema. */
  readonly thawPasswordHash?: string
  /** Salt `thawPasswordHash` was derived with; a plaintext candidate is hashed with it. */
  readonly thawPasswordSalt?: string
  /**
   * True when the state file still carries a legacy plaintext password (a
   * `thawPassword` field or a plain-text body): refused fail-closed, the value
   * is not read, and the gate raises a loud alarm line.
   */
  readonly legacyPlaintextRefused?: boolean
}

/** Why one command passes the freeze layer while the machine is frozen. */
export type FreezeExemptReason = 'build' | 'allow-token' | 'thaw-password'

/** Freeze verdict for one command: the state plus the exemption, if any. */
export interface FreezeExemption {
  readonly state: FreezeState
  /** null = not exempt → the gate must HOLD (wait / timeout non-zero). */
  readonly exempt: FreezeExemptReason | null
  readonly detail: string
}

/**
 * Resolve the freeze state file path.
 * @param env - Environment of this process.
 * @returns the global hibernate file (default `~/.dsh/heavy-io-hibernate`).
 */
export function freezeStatePath(env: NodeJS.ProcessEnv): string {
  return env.DSH_HEAVY_IO_FREEZE_STATE ?? join(homedir(), '.dsh', 'heavy-io-hibernate')
}

/**
 * Resolve the allow-token directory.
 * @param env - Environment of this process.
 * @returns the directory holding one file per granted token.
 */
export function allowTokenDir(env: NodeJS.ProcessEnv): string {
  return env.DSH_HEAVY_IO_ALLOW_DIR ?? join(homedir(), '.dsh', 'heavy-io-allow')
}

/** Derived hash length in bytes (scrypt defaults: N=16384, r=8, p=1). */
const THAW_HASH_BYTES = 32

/**
 * Derive a thaw-password hash: `scrypt(password, salt)` as lowercase hex —
 * synchronous and in-process (zero timers, zero spawned subprocesses: the
 * availability-gate anti-pattern ban), so the password judgment stays one
 * file read plus one derivation on the thaw path only.
 * @param password - Candidate plaintext supplied via `DSH_HEAVY_IO_THAW`.
 * @param salt - Salt read from the state file (never a secret by itself).
 * @returns the hex hash compared against the state file's `thawPasswordHash`.
 */
export function hashThawPassword(password: string, salt: string): string {
  return scryptSync(password, salt, THAW_HASH_BYTES).toString('hex')
}

/**
 * Bounded memo of derivations (process scope): the hold loop re-judges on
 * every poll, and a wrong candidate must not cost a scrypt per poll.
 */
const thawHashMemo = new Map<string, string>()

/**
 * Memoized derivation for one candidate.
 * @param password - Candidate plaintext supplied via `DSH_HEAVY_IO_THAW`.
 * @param salt - Salt read from the state file.
 * @returns the derived hex hash.
 */
function derivedThawHash(password: string, salt: string): string {
  const key = `${salt}::${password}`
  const hit = thawHashMemo.get(key)
  if (hit !== undefined) return hit
  const value = hashThawPassword(password, salt)
  if (thawHashMemo.size >= 8) thawHashMemo.clear()
  thawHashMemo.set(key, value)
  return value
}

/**
 * Constant-time string comparison (length is fixed by the hash encoding, so
 * only equality is observable — the plaintext candidate never reaches a
 * plain `===`).
 * @param a - First hex string.
 * @param b - Second hex string.
 * @returns true only when both are byte-identical.
 */
function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * Read the freeze state — fail-safe: anything but a clean ENOENT reads as
 * frozen, because a broken state file must hold the machine, never open it.
 *
 * Credential handling is fail-closed (thaw-password-hash-1130):
 * - current schema (`thawPasswordHash` + `thawPasswordSalt`) → hash + salt
 *   are surfaced for a salted comparison;
 * - legacy plaintext (a `thawPassword` field or a plain-text body) → the file
 *   reads back with `legacyPlaintextRefused`, **without reading the value**,
 *   so the gate alarms and every non-exempt command keeps holding (no silent
 *   migration, no fail-open).
 * @param env - Environment supplying the state file override.
 * @returns the state; `{frozen:false, detail:'absent'}` only for ENOENT.
 */
export async function readFreezeState(env: NodeJS.ProcessEnv): Promise<FreezeState> {
  const path = freezeStatePath(env)
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { frozen: false, detail: 'absent', stateError: false }
    return { frozen: true, detail: `read-failed (${code ?? 'error'})`, stateError: true }
  }
  const trimmed = raw.trim()
  if (trimmed === '') return { frozen: true, detail: 'present (empty)', stateError: false }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      const reason = typeof record.reason === 'string' && record.reason !== '' ? record.reason : undefined
      const provenance = reason === undefined ? 'present' : `present (reason=${reason})`
      // Legacy plaintext field: presence only — the value is never read, so no
      // plaintext credential exists anywhere in this module.
      if (Object.hasOwn(record, 'thawPassword')) {
        return {
          frozen: true,
          detail: `${provenance}; legacy plaintext field REFUSED (fail-closed — rotate to thawPasswordHash+thawPasswordSalt)`,
          stateError: false,
          legacyPlaintextRefused: true,
        }
      }
      const hash = typeof record.thawPasswordHash === 'string' && record.thawPasswordHash !== ''
        ? record.thawPasswordHash
        : undefined
      const salt = typeof record.thawPasswordSalt === 'string' && record.thawPasswordSalt !== ''
        ? record.thawPasswordSalt
        : undefined
      if (hash !== undefined && salt !== undefined) {
        return { frozen: true, detail: provenance, stateError: false, thawPasswordHash: hash, thawPasswordSalt: salt }
      }
      return {
        frozen: true,
        detail: `${provenance}; no thaw credential (password path disabled — freeze holds)`,
        stateError: false,
      }
    }
    return { frozen: true, detail: 'present (malformed content, fail-safe)', stateError: false }
  } catch {
    // Non-JSON body = legacy plain-text password: refused fail-closed, the
    // body is not adopted as a credential (rotate to hash+salt or delete).
    return {
      frozen: true,
      detail: 'present (plain-text body REFUSED — fail-closed; rotate to thawPasswordHash+thawPasswordSalt)',
      stateError: false,
      legacyPlaintextRefused: true,
    }
  }
}

/** Token shape: one path segment, no traversal, bounded length. */
const ALLOW_TOKEN_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/**
 * Judge the `DSH_HEAVY_IO_ALLOW` exemption token — fail-closed: a missing or
 * unreadable token file is "no exemption" (toward hold, never toward pass).
 * @param env - Environment supplying the token and directory overrides.
 * @returns whether the token authorizes passage, plus the human detail.
 */
export async function allowTokenStatus(
  env: NodeJS.ProcessEnv,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  const token = (env.DSH_HEAVY_IO_ALLOW ?? '').trim()
  if (token === '') return { ok: false, detail: 'no-token' }
  if (!ALLOW_TOKEN_SHAPE.test(token)) return { ok: false, detail: 'invalid-token-shape' }
  try {
    const content = await readFile(join(allowTokenDir(env), token), 'utf8')
    const grantedBy = content.split(/\r?\n/)[0]?.trim() ?? ''
    return { ok: true, detail: grantedBy === '' ? 'present' : grantedBy }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { ok: false, detail: code === 'ENOENT' ? 'missing' : `unreadable (${code ?? 'error'})` }
  }
}

/**
 * Split a command into shell segments (`&&`, `||`, `;`, `|`).
 * Whitelist judging is segment-wise so a build prefix can never carry a
 * non-build tail through the freeze (`npm run build && npm run test:web:built`
 * holds as a whole).
 * @param command - The gated command string.
 * @returns trimmed non-empty segments.
 */
export function splitCommandSegments(command: string): string[] {
  return command
    .split(/\s*(?:&&|\|\||[;|])\s*/)
    .map(segment => segment.trim())
    .filter(segment => segment !== '')
}

/**
 * Deny shapes — a segment matching any of these is never build-exempt, no
 * matter which allow pattern it also matches (反例判据: 白名单过宽含
 * typecheck·vitest·lint → 打回). Applied before the allow check so the
 * stages table's `pnpm run typecheck` alternative stays stripped out.
 */
export const FREEZE_DENY_PATTERNS: readonly RegExp[] = [
  /typecheck/i,
  /vitest/i,
  /lint/i,
  /oxlint/i,
  /check:all/i,
  /test:all/i,
]

/**
 * Generic build allow shapes (whole segment), covering package.json forms the
 * stages table does not enumerate (`pnpm --filter <pkg> run build`, bare
 * `scripts/build.ts …` sink invocations).
 */
const BUILD_ALLOW_PATTERNS: readonly RegExp[] = [
  // build.ts sink form without a tsx prefix (scripts/build.ts enters the gate
  // in-process with `scripts/build.ts --scope …`).
  /^(?:\S+\/)?scripts\/build\.ts(?:\s|$)/,
  // tsx …/build.ts with any args (scripts/ and website/ both).
  /^(?:pnpm exec )?tsx \S*build\.ts(?:\s|$)/,
  // node --experimental-transform-types …/build.ts with any args —
  // treepeak-web-tsc-1222 b) 链入口去 tsx 化（ask q-round4-lever 按推荐
  // 2026-12-24）：同一 build 面换 loader，freeze 豁免语义不变。
  /^node --experimental-transform-types \S*build\.ts(?:\s|$)/,
  // pnpm|npm|yarn [flags] [run] build[:key…] — the whole segment must be the
  // build invocation (no `&&` tail: segments are already split).
  /^(?:pnpm|npm|yarn)\s+(?:--\S+\s+)*(?:run\s+)?build(?:[:\w.-]+)?(?:\s.*)?$/,
  // same with an explicit --filter value (`pnpm --filter <pkg> run build`,
  // package.json build:web / build:desktop): the value is a non-flag token the
  // generic flag loop above cannot consume.
  /^(?:pnpm|npm|yarn)\s+--filter\s+\S+\s+(?:--\S+\s+)*(?:run\s+)?build(?:[:\w.-]+)?(?:\s.*)?$/,
]

/** Minimal row of `scripts/heavy-io-stages.json` the whitelist consumes. */
interface BuildTable {
  readonly patterns: readonly RegExp[]
  readonly stageCmds: readonly string[]
}

/**
 * Load the build-facing rows of the stage table (fail-soft, fail-narrow):
 * a missing or malformed table narrows the whitelist to the generic shapes —
 * it can never widen it.
 * @param env - Environment supplying the table override.
 * @returns the table patterns and stage commands.
 */
async function loadBuildTable(env: NodeJS.ProcessEnv): Promise<BuildTable> {
  const path = env.DSH_HEAVY_IO_STAGES_FILE ?? defaultStageTablePath()
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as Record<string, unknown>).entries)) {
      return { patterns: [], stageCmds: [] }
    }
    const patterns: RegExp[] = []
    const stageCmds: string[] = []
    for (const candidate of (parsed as Record<string, unknown>).entries as unknown[]) {
      if (typeof candidate !== 'object' || candidate === null) continue
      const record = candidate as Record<string, unknown>
      if (typeof record.pattern === 'string') {
        try {
          patterns.push(new RegExp(record.pattern))
        } catch {
          // A bad row narrows the whitelist (skipped), never widens it.
        }
      }
      if (Array.isArray(record.stages)) {
        for (const stage of record.stages as unknown[]) {
          if (typeof stage !== 'object' || stage === null) continue
          const cmd = (stage as Record<string, unknown>).cmd
          if (typeof cmd === 'string') stageCmds.push(cmd.trim())
        }
      }
    }
    return { patterns, stageCmds }
  } catch {
    return { patterns: [], stageCmds: [] }
  }
}

/**
 * Whether one segment is a build-family shape (generic allow ∪ table).
 * @param segment - One shell segment (already deny-checked by the caller).
 * @param table - Loaded stage-table rows.
 * @returns true when the segment itself is build-shaped.
 */
function segmentIsBuild(segment: string, table: BuildTable): boolean {
  if (BUILD_ALLOW_PATTERNS.some(pattern => pattern.test(segment))) return true
  if (table.patterns.some(pattern => pattern.test(segment))) return true
  return table.stageCmds.includes(segment)
}

/**
 * Whether a whole command is build-exempt under the freeze.
 * @param command - The gated command string.
 * @param env - Environment supplying table / path overrides.
 * @returns true only when every segment is build-shaped and none is denied.
 */
export async function isBuildWhitelisted(command: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const segments = splitCommandSegments(command)
  if (segments.length === 0) return false
  if (segments.some(segment => FREEZE_DENY_PATTERNS.some(pattern => pattern.test(segment)))) return false
  const table = await loadBuildTable(env)
  return segments.every(segment => segmentIsBuild(segment, table))
}

/**
 * The single freeze judgment for one command: state + exemption, in order
 * (build → allow token → thaw password). Pure observation of files — no
 * history writes, no throws; the gate renders the verdict.
 * @param command - The gated command string.
 * @param env - Environment supplying state / token / password settings.
 * @returns the freeze state and the exemption when one applies.
 */
export async function freezeExemption(command: string, env: NodeJS.ProcessEnv): Promise<FreezeExemption> {
  const state = await readFreezeState(env)
  if (!state.frozen) return { state, exempt: null, detail: state.detail }
  if (await isBuildWhitelisted(command, env)) return { state, exempt: 'build', detail: state.detail }
  const token = await allowTokenStatus(env)
  if (token.ok) {
    return { state, exempt: 'allow-token', detail: `${state.detail}; token grantedBy=${token.detail}` }
  }
  // Salted-hash equality only: the candidate plaintext is derived with the
  // file's own salt and compared constant-time. There is no plaintext field to
  // compare against — a legacy file never reaches this branch (it carries no
  // hash+salt pair, so it holds: fail-closed).
  const supplied = env.DSH_HEAVY_IO_THAW ?? ''
  if (
    supplied !== ''
    && state.thawPasswordHash !== undefined
    && state.thawPasswordSalt !== undefined
    && constantTimeEquals(derivedThawHash(supplied, state.thawPasswordSalt), state.thawPasswordHash)
  ) {
    return { state, exempt: 'thaw-password', detail: state.detail }
  }
  return { state, exempt: null, detail: state.detail }
}

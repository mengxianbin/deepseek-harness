/**
 * Stage declaration for the machine-wide heavy-io gate (heavy-io-stage-split-1129).
 *
 * A gated job may declare an ordered stage list; the gate then runs one stage
 * per lock hold and re-queues between stages (design: m-note
 * content/tech/ai/dsh/heavy-io-stage-split-1129.md §二). Two channels, one schema:
 *
 * - **sidecar table** (primary, "命令族声明"): `scripts/heavy-io-stages.json`
 *   maps a command-family pattern to its stages, checked into git so the split
 *   travels with the family instead of relying on the invoking session's good
 *   faith. `DSH_HEAVY_IO_STAGES_FILE` overrides the path (spec isolation).
 *   Which table speaks is a cwd-scope question (stage-table-scope-1201 +
 *   dshweb-stage-split-1202): the default table beside this module declares
 *   only inside its own tree; any other cwd discovers **its own tree's**
 *   nearest `scripts/heavy-io-stages.json` by walking up from cwd (本树表本树带
 *   — a linked repo's split travels with that repo, never a harness path); no
 *   table anywhere = undeclared fail-open, unchanged.
 * - **`--stage-plan <file>`** (explicit override): the argv flag wins over the
 *   table; the file holds `{ "stages": [...] }`.
 *
 * Declaration has three states: a matched plan with ≥1 stage runs staged; a
 * matched plan with an empty stages list declares a single-quantum
 * (unbreakable) job and silences the nudge; no match = undeclared (a broad
 * command then gets a one-shot nudge — advice only, never a refusal).
 *
 * Table parsing is fail-soft and loud: a missing file means "no declarations";
 * a malformed file or entry is reported on stderr and skipped — never silent,
 * never fatal (the gate must keep queueing).
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** One stage of a declared chain. */
export interface StageSpec {
  /** Short stage name recorded on the `stage` history line. */
  readonly name: string
  /** Shell command executed while holding the lock for this stage. */
  readonly cmd: string
  /** Optional atomic-group id: consecutive stages sharing it run under one hold. */
  readonly group?: string
}

/** Resolved declaration for one gated command. */
export interface StagePlan {
  readonly stages: readonly StageSpec[]
  /** Whether any channel declared this command (true silences the nudge). */
  readonly declared: boolean
  readonly source: 'flag' | 'table' | 'none'
  readonly entryId?: string
}

/** Parsed gate argv: flags first, then the command (joined as before). */
export interface GateArgv {
  readonly command: string
  readonly stagePlanFile?: string
}

/**
 * Parse the gate command line: leading `--stage-plan <file>` pairs, then the
 * remaining arguments joined into the command (the historical
 * `argv.slice(2).join(' ')` semantics, unchanged for every existing caller).
 * @param argv - Arguments after the script path.
 * @returns the command and the optional explicit plan file.
 * @throws If `--stage-plan` is present without a file path.
 */
export function parseGateArgv(argv: readonly string[]): GateArgv {
  let stagePlanFile: string | undefined
  let index = 0
  while (index < argv.length && argv[index] === '--stage-plan') {
    const file = argv[index + 1]
    if (file === undefined || file === '') {
      throw new Error('heavy-io-gate: --stage-plan requires a file path')
    }
    stagePlanFile = file
    index += 2
  }
  const command = argv.slice(index).join(' ')
  return stagePlanFile === undefined ? { command } : { command, stagePlanFile }
}

function parseStages(raw: unknown, label: string): StageSpec[] {
  if (!Array.isArray(raw)) throw new Error(`${label}: "stages" must be an array`)
  return raw.map((item, position) => {
    if (typeof item !== 'object' || item === null) {
      throw new Error(`${label}: stage #${String(position + 1)} must be an object`)
    }
    const record = item as Record<string, unknown>
    if (typeof record.name !== 'string' || record.name === '') {
      throw new Error(`${label}: stage #${String(position + 1)} needs a non-empty "name"`)
    }
    if (typeof record.cmd !== 'string' || record.cmd.trim() === '') {
      throw new Error(`${label}: stage #${String(position + 1)} needs a non-empty "cmd"`)
    }
    if (record.group !== undefined && typeof record.group !== 'string') {
      throw new Error(`${label}: stage #${String(position + 1)} "group" must be a string`)
    }
    return record.group === undefined
      ? { name: record.name, cmd: record.cmd }
      : { name: record.name, cmd: record.cmd, group: record.group }
  })
}

/** One row of the sidecar table. */
interface StageTableEntry {
  readonly id?: string
  readonly pattern: RegExp
  readonly exclude?: RegExp
  readonly stages: readonly StageSpec[]
}

function warn(detail: string): void {
  try {
    process.stderr.write(`heavy-io-gate: stage table: ${detail}\n`)
  } catch {
    // stderr unavailable: still never take the gate down.
  }
}

/**
 * Load and validate the sidecar stage table.
 * @param path - Table file path.
 * @returns usable entries; [] for a missing or malformed file (fail-soft).
 */
async function loadStageTable(path: string): Promise<StageTableEntry[]> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') warn(`cannot read ${path} (${code ?? 'error'}) — treating as no declarations`)
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    warn(`${path} is not JSON (${(error as Error).message}) — treating as no declarations`)
    return []
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as Record<string, unknown>).entries)) {
    warn(`${path} must be an object with an "entries" array — treating as no declarations`)
    return []
  }
  const entries: StageTableEntry[] = []
  for (const [position, candidate] of ((parsed as Record<string, unknown>).entries as unknown[]).entries()) {
    if (typeof candidate !== 'object' || candidate === null) {
      warn(`entry #${String(position + 1)} is not an object — skipped`)
      continue
    }
    const record = candidate as Record<string, unknown>
    const label = `${path} entry #${String(position + 1)}${typeof record.id === 'string' ? ` (${record.id})` : ''}`
    if (typeof record.pattern !== 'string') {
      warn(`${label}: missing string "pattern" — skipped`)
      continue
    }
    let pattern: RegExp
    let exclude: RegExp | undefined
    try {
      pattern = new RegExp(record.pattern)
      if (record.exclude !== undefined) {
        if (typeof record.exclude !== 'string') throw new Error('"exclude" must be a string')
        exclude = new RegExp(record.exclude)
      }
    } catch (error) {
      warn(`${label}: bad pattern (${(error as Error).message}) — skipped`)
      continue
    }
    let stages: StageSpec[]
    try {
      stages = parseStages(record.stages, label)
    } catch (error) {
      warn(`${(error as Error).message} — skipped`)
      continue
    }
    entries.push({
      ...(typeof record.id === 'string' ? { id: record.id } : {}),
      pattern,
      ...(exclude !== undefined ? { exclude } : {}),
      stages,
    })
  }
  return entries
}

/**
 * Default sidecar table path: `scripts/heavy-io-stages.json` beside this module.
 * @returns the in-repo table location.
 */
export function defaultStageTablePath(): string {
  return fileURLToPath(new URL('./heavy-io-stages.json', import.meta.url))
}

/**
 * Whether the default sidecar table may speak for the current working
 * directory (stage-table-scope-1201).
 *
 * The table is knowledge of the tree that owns it: every stage `cmd` is a
 * repo-relative harness command (`tsx scripts/build.ts …`) that only exists —
 * and only resolves — inside that tree. The gate itself, however, is invoked
 * cross-repo: the linked leg dispatches `pnpm build` **inside the linked
 * tree** (dsh-web), where `tsx` is not on PATH and `scripts/build.ts` does not
 * exist, so applying the harness table there replaced a runnable build with
 * `'tsx' is not recognized` (34 consecutive linked-build failures,
 * 2026-11-30 → 2026-12-01). Scope rule: the default table applies only when
 * `cwd` is the owning root or below it; any other cwd runs the original
 * command undeclared (fail-open — never a refusal, never a stage expansion).
 * An explicit `DSH_HEAVY_IO_STAGES_FILE` override is operator intent and
 * bypasses this scope check entirely.
 * @param tablePath - Resolved table path (default location checked here).
 * @param cwd - Directory the gated command will run in.
 * @returns true when the table may declare stages for this cwd.
 */
function defaultTableOwnsCwd(tablePath: string, cwd: string): boolean {
  const root = resolve(dirname(dirname(tablePath)))
  const here = resolve(cwd)
  if (here === root) return true
  const rel = relative(root, here)
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)
}

/**
 * Nearest sidecar table at or above `cwd` (dshweb-stage-split-1202, 本树表本树带).
 *
 * The default table speaks only for its own tree (`defaultTableOwnsCwd`); a
 * foreign tree — the linked leg's dsh-web cwd, a harness worktree checked out
 * anywhere else — may carry its own `scripts/heavy-io-stages.json`, and that
 * table is the tree's own knowledge of its command families. Walking up from
 * cwd keeps discovery generic (no repository path is registered anywhere) and
 * lets the nearest declaring tree win; a tree whose whole ancestor chain has
 * no table keeps the stage-table-scope-1201 fail-open undeclared behavior.
 * @param cwd - Directory the gated command will run in.
 * @returns the nearest table path, or undefined when no ancestor carries one.
 */
function findCwdStageTable(cwd: string): string | undefined {
  let dir = resolve(cwd)
  for (;;) {
    const candidate = join(dir, 'scripts', 'heavy-io-stages.json')
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/**
 * Resolve the stage declaration for one gated command (flag first, then table).
 * @param command - The command string the gate is about to queue.
 * @param env - Environment supplying the table override.
 * @param stagePlanFile - Explicit `--stage-plan` file, when given.
 * @param cwd - Directory the gated command runs in; defaults to the gate's
 *   own cwd (the linked leg passes the patient tree's cwd explicitly).
 * @returns the plan; `{stages: [], declared: false}` when nothing matches.
 * @throws If the explicit flag plan is malformed (loud: an explicit
 *   declaration that cannot be read must not silently run unstaged).
 */
export async function resolveStagePlan(
  command: string,
  env: NodeJS.ProcessEnv,
  stagePlanFile?: string,
  cwd: string = process.cwd(),
): Promise<StagePlan> {
  if (stagePlanFile !== undefined) {
    const raw: unknown = JSON.parse(await readFile(stagePlanFile, 'utf8'))
    if (typeof raw !== 'object' || raw === null) {
      throw new Error(`heavy-io-gate: --stage-plan ${stagePlanFile} must be an object with "stages"`)
    }
    const stages = parseStages((raw as Record<string, unknown>).stages, `--stage-plan ${stagePlanFile}`)
    return { stages, declared: true, source: 'flag' }
  }
  const override = env.DSH_HEAVY_IO_STAGES_FILE
  if (override === undefined) {
    const tablePath = defaultStageTablePath()
    if (!defaultTableOwnsCwd(tablePath, cwd)) {
      // Foreign tree (linked build, dsh-web heavy:build): the harness stage
      // table is not this tree's knowledge — but the tree may carry its OWN
      // sidecar table (本树表本树带, dshweb-stage-split-1202): the nearest
      // scripts/heavy-io-stages.json at or above cwd declares here, so a
      // linked repo's split travels with that repo (never a harness path).
      const local = findCwdStageTable(cwd)
      if (local !== undefined) return matchTableEntries(command, await loadStageTable(local))
      // No table on the whole ancestor chain: run the command as given
      // (stage-table-scope-1201 fail-open — undeclared, unchanged).
      return { stages: [], declared: false, source: 'none' }
    }
    return matchTableEntries(command, await loadStageTable(tablePath))
  }
  return matchTableEntries(command, await loadStageTable(override))
}

/**
 * First matching entry of an already-loaded table, or the undeclared plan.
 * @param command - The gated command string.
 * @param entries - Parsed (or fail-soft empty) table entries.
 * @returns the matched declaration, or `{stages: [], declared: false, source: 'none'}`.
 */
function matchTableEntries(command: string, entries: readonly StageTableEntry[]): StagePlan {
  for (const entry of entries) {
    if (!entry.pattern.test(command)) continue
    if (entry.exclude !== undefined && entry.exclude.test(command)) continue
    return {
      stages: entry.stages,
      declared: true,
      source: 'table',
      ...(entry.id !== undefined ? { entryId: entry.id } : {}),
    }
  }
  return { stages: [], declared: false, source: 'none' }
}

/**
 * Whether a command is "broad" — a bare whole-repository job that should have
 * been split into stage quanta (heavy-io-stage-split-1129 nudge input; same
 * string-matching style as FULL_COLD_PATTERNS, but advisory only).
 * Scoped/profiled forms are already family quanta and never match.
 * @param command - The gated command string.
 * @returns true for bare full build / typecheck / lint / matrix / suite shapes.
 */
export function isBroadCommand(command: string): boolean {
  if (/(?:--scope|--profile)\b/.test(command)) return false
  return /tsx scripts\/build\.ts/.test(command)
    || /\b(?:pnpm|npm|yarn) (?:run )?build(?![\w:-])/.test(command)
    || /\b(?:pnpm|npm|yarn) (?:run )?typecheck(?![\w:-])/.test(command)
    || /\b(?:pnpm|npm|yarn) (?:run )?lint\b/.test(command)
    || /\b(?:pnpm|npm|yarn) (?:run )?check:all\b/.test(command)
    || /run-oxlint\.ts \./.test(command)
    || /vitest\s+run(?:\s+--coverage)?(?=\s*(?:&&|$))/.test(command)
}

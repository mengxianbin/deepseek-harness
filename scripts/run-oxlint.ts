import { spawn } from 'node:child_process'
import { appendFile, readFile } from 'node:fs/promises'
import { availableParallelism, homedir } from 'node:os'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { memorySnapshot, recordDie } from './die-log.ts'
import { defaultParallelism } from './parallelism.ts'
import { enterHeavyIoGate, isFullColdCommand } from './heavy-io-gate.ts'
import { readFreezeState } from './heavy-io-freeze.ts'

const oxlintCli = fileURLToPath(new URL('../node_modules/oxlint/bin/oxlint', import.meta.url))
const MAX_CAPTURED_OUTPUT_BYTES = 64 * 1024 * 1024
const FIX_FLAGS = new Set(['--fix', '--fix-dangerously', '--fix-suggestions'])

/** Audit context for death lines (heavyio-silentdeath-1128); set by main() before any child runs. */
let auditCommand = ''
/** True once a death line is on disk, so the finally block never double-reports. */
let auditLineWritten = false
/** True when the child died by signal: the lock release must answer 被杀, not 正常收口. */
let auditKilled = false

function isFixInvocation(args: readonly string[]): boolean {
  return args.some(arg => FIX_FLAGS.has(arg))
}

function hasOutputFormat(args: readonly string[]): boolean {
  return args.some(arg =>
    arg === '-f'
    || arg.startsWith('-f=')
    || arg === '--format'
    || arg.startsWith('--format='))
}

/** Complete Oxlint child-process arguments and environment. */
export interface OxlintInvocation {
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
}

/**
 * Apply the repository worker bound to both Oxlint backends.
 * `DSH_OXLINT_THREADS` selects the bound; without it, CI keeps Oxlint's own default and other runs use the
 * [local worker budget](./parallelism.ts). A caller's own `--threads` without `DSH_OXLINT_THREADS` passes through.
 * @param args - Oxlint CLI arguments requested by the caller.
 * @param env - Environment inherited by the Oxlint process.
 * @param cpus - CPU count Node reports for this process.
 * @returns the complete CLI arguments and child environment.
 */
export function resolveOxlintInvocation(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cpus: number = availableParallelism(),
): OxlintInvocation {
  const resolvedArgs = [...args]
  if (env.CI === 'true' && !hasOutputFormat(args)) resolvedArgs.push('--format=default')
  const raw = env.DSH_OXLINT_THREADS
  const explicit = raw !== undefined && raw !== ''
  if (explicit) {
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isSafeInteger(parsed) || parsed < 1 || String(parsed) !== raw) {
      throw new Error(`run-oxlint: DSH_OXLINT_THREADS must be a positive integer, got ${JSON.stringify(raw)}.`)
    }
  }
  if (args.some(arg => arg === '--threads' || arg.startsWith('--threads='))) {
    if (explicit) throw new Error('run-oxlint: use DSH_OXLINT_THREADS instead of passing --threads directly.')
    return { args: resolvedArgs, env: { ...env } }
  }
  if (!explicit && env.CI === 'true') return { args: resolvedArgs, env: { ...env } }
  const threads = explicit ? raw : String(defaultParallelism(env, cpus))
  return {
    args: [...resolvedArgs, `--threads=${threads}`],
    env: { ...env, GOMAXPROCS: threads },
  }
}

/** One completed Oxlint child run: exit coordinates plus captured channels when requested. */
export interface OxlintRunResult {
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout?: string
  readonly stderr?: string
}

/**
 * Decide whether the Oxlint child may run below normal priority on Windows.
 * Workstation runs share one disk and one memory pool with interactive sessions, so a
 * full-repository scan yields CPU and I/O instead of starving them. CI keeps normal
 * priority, and `DSH_OXLINT_PRIORITY=0` opts a machine out.
 * @param env - Environment inherited by this process.
 * @returns true when the child may be lowered after spawn.
 */
export function shouldLowerOxlintPriority(env: NodeJS.ProcessEnv): boolean {
  return process.platform === 'win32' && env.CI !== 'true' && env.DSH_OXLINT_PRIORITY !== '0'
}

/**
 * Ask Windows to run a just-spawned Oxlint child at BelowNormal priority, which also
 * lowers its I/O priority hint. Best-effort by design: any failure leaves the child at
 * normal priority and never fails the lint run.
 * @param pid - Process id of the spawned child.
 */
function lowerChildPriority(pid: number): void {
  const setter = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).PriorityClass = 'BelowNormal'`],
    { stdio: 'ignore', windowsHide: true },
  )
  setter.on('error', () => undefined)
}

/**
 * Run one Oxlint child process.
 * @param args - Completed Oxlint CLI arguments.
 * @param env - Environment for the child.
 * @param maxBuffer - When set, capture stdout/stderr and reject past this many bytes.
 * @returns exit status and signal, with captured channels when a bound was requested.
 */
function runOxlint(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  maxBuffer?: number,
): Promise<OxlintRunResult> {
  const captureOutput = maxBuffer !== undefined
  const bound = maxBuffer ?? 0
  const child = spawn(process.execPath, [oxlintCli, ...args], {
    env,
    stdio: captureOutput ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    windowsHide: true,
  })
  if (child.pid !== undefined && shouldLowerOxlintPriority(env)) lowerChildPriority(child.pid)
  return new Promise((finish, fail) => {
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let capturedBytes = 0
    if (captureOutput) {
      const collect = (chunks: Buffer[]) => (chunk: Buffer): void => {
        capturedBytes += chunk.length
        if (capturedBytes > bound) {
          child.kill()
          fail(new Error('run-oxlint: captured output exceeded maxBuffer.'))
          return
        }
        chunks.push(chunk)
      }
      child.stdout?.on('data', collect(stdoutChunks))
      child.stderr?.on('data', collect(stderrChunks))
    }
    child.on('error', fail)
    child.on('close', (code, signal) => {
      finish({
        status: code,
        signal,
        ...(captureOutput
          ? { stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: Buffer.concat(stderrChunks).toString('utf8') }
          : {}),
      })
    })
  })
}

function completeFrom(result: { readonly signal: NodeJS.Signals | null; readonly status: number | null }): void {
  if (result.signal !== null) {
    // Death line before the self-re-kill (heavyio-silentdeath-1128): once
    // process.kill re-raises the child's signal no hook runs again, so the
    // killed path + memory snapshot must be on disk first.
    auditKilled = true
    auditLineWritten = true
    const { freeMb, floorMb } = memorySnapshot(process.env)
    recordDie(process.env, 'exit', auditCommand, { path: 'killed', signal: result.signal, freeMb, floorMb })
    process.kill(process.pid, result.signal)
    return
  }
  process.exitCode = result.status ?? 1
}

/**
 * The five required bypass-ticket fields — the same shape as the fullcheck
 * ticket (fullcheck-token-short-1127 §7.1), a different artifact.
 */
const BYPASS_TICKET_FIELDS = ['issuedAt', 'ttlSec', 'reason', 'actor', 'scope'] as const

/**
 * Resolve the staged-lint bypass ticket file path.
 * `DSH_LINT_BYPASS_TICKET` overrides the location (fixture/isolation seam,
 * the same convention as `DSH_FULLCHECK_TICKET`).
 * @param env - Environment of this process.
 * @returns the ticket file path to read.
 */
function lintBypassTicketPath(env: NodeJS.ProcessEnv): string {
  return env.DSH_LINT_BYPASS_TICKET ?? join(homedir(), '.dsh', 'lint-bypass-ticket.json')
}

/**
 * Resolve the bypass ledger path — beside the ticket, one append-only line per
 * issue/consume (the same convention as `fullcheck-issuance.jsonl`).
 * @param env - Environment of this process.
 * @returns the jsonl ledger path.
 */
function lintBypassLedgerPath(env: NodeJS.ProcessEnv): string {
  return join(dirname(lintBypassTicketPath(env)), 'lint-bypass-issuance.jsonl')
}

/** Verdict of the bypass-ticket check; every failure degrades to `ok: false`. */
interface LintBypassVerdict {
  readonly ok: boolean
  readonly detail: string
  readonly reason?: string
  readonly untilSec?: number
}

/**
 * Judge the staged-lint 抢修 bypass ticket (heavy-lint-split-1202 分期②).
 *
 * The lefthook `env: DSH_HEAVY_IO: "0"` half-account is retracted (2026-12-10),
 * so a pre-commit staged run queues like any other command; the emergency lane
 * is this explicit short-lived ticket instead of an always-on escape hatch.
 * Fail-closed, mirroring `fullcheckTicketStatus`: any read/parse/window error
 * reads as "no ticket" and the run falls back to the queue. Interlocks kept:
 * a nested hold still records as the `held` passthrough, a full-cold command
 * keeps its own tier (fullcheck ticket + queue), and a frozen machine keeps
 * holding — this ticket skips the queue, never the freeze layer.
 * @param command - The gated command string about to be judged.
 * @param env - Environment supplying the ticket/freeze path overrides.
 * @param nowSec - Epoch seconds to judge the window against (fixture seam).
 * @returns whether the ticket authorizes the bypass, plus the human detail.
 */
async function lintBypassStatus(
  command: string,
  env: NodeJS.ProcessEnv,
  nowSec: number = Date.now() / 1000,
): Promise<LintBypassVerdict> {
  if (env.DSH_HEAVY_IO_HELD === '1') {
    return { ok: false, detail: 'nested hold (held passthrough, no queue anyway)' }
  }
  if (isFullColdCommand(command)) {
    return { ok: false, detail: 'full-cold command (keeps its own tier)' }
  }
  let raw: string
  try {
    raw = await readFile(lintBypassTicketPath(env), 'utf8')
  } catch {
    return { ok: false, detail: 'missing (never issued)' }
  }
  let ticket: unknown
  try {
    ticket = JSON.parse(raw)
  } catch {
    return { ok: false, detail: 'unreadable or not JSON' }
  }
  if (typeof ticket !== 'object' || ticket === null || Array.isArray(ticket)) {
    return { ok: false, detail: 'malformed (not an object)' }
  }
  const record = ticket as Record<string, unknown>
  for (const field of BYPASS_TICKET_FIELDS) {
    if (!(field in record)) return { ok: false, detail: `incomplete (missing ${field})` }
  }
  const issuedAt = Number(record.issuedAt)
  const ttlSec = Number(record.ttlSec)
  if (!Number.isFinite(issuedAt) || !Number.isFinite(ttlSec)) {
    return { ok: false, detail: 'invalid field type' }
  }
  if (ttlSec <= 0) return { ok: false, detail: 'invalid (ttlSec <= 0)' }
  const age = nowSec - issuedAt
  if (age < 0) return { ok: false, detail: `not yet valid (issuedAt ${Math.round(-age)}s in future)` }
  if (age > ttlSec) return { ok: false, detail: `expired ${Math.round(age - ttlSec)}s ago` }
  // Freeze interlock last: a valid ticket still never opens a frozen machine —
  // the freeze layer has its own thaw/allow channel (heavy-io-freeze).
  const freeze = await readFreezeState(env)
  if (freeze.frozen) return { ok: false, detail: `machine frozen (${freeze.detail})` }
  const reason = typeof record.reason === 'string' ? record.reason : ''
  return {
    ok: true,
    detail: `valid (${Math.round(ttlSec - age)}s left)`,
    reason,
    untilSec: issuedAt + ttlSec,
  }
}

/**
 * Validate the bypass ticket and record its consumption before releasing the
 * run — the ledger line is the price of the bypass: if it cannot be written,
 * the run falls back to the queue (fail-closed, never a silent bypass).
 * @param command - The gated command string about to be judged.
 * @param env - Environment supplying the ticket/freeze path overrides.
 * @returns the verdict; `ok: false` means "enter the gate as usual".
 */
async function openLintBypass(command: string, env: NodeJS.ProcessEnv): Promise<LintBypassVerdict> {
  const status = await lintBypassStatus(command, env)
  if (!status.ok) return status
  const nowSec = Date.now() / 1000
  const line = `${JSON.stringify({
    type: 'consume',
    at: nowSec,
    atIso: new Date(nowSec * 1000).toISOString(),
    pid: process.pid,
    reason: status.reason,
    until: status.untilSec,
    cmd: command,
  })}\n`
  try {
    await appendFile(lintBypassLedgerPath(env), line, 'utf8')
  } catch (error) {
    return { ok: false, detail: `ledger write failed (${(error as Error).message})` }
  }
  return status
}

/**
 * Expand `--files-from <path>` into the file arguments it lists (one per line,
 * `#` comments and blank lines ignored). The lint chunk tables
 * (lint-premise-drift C+B, test-lint-granularity-1214) stay data files instead
 * of multi-kilobyte argv walls, and spawn's argument array carries paths with
 * spaces without any shell quoting.
 * @param argv - Arguments as passed on the command line.
 * @returns the arguments with every `--files-from <path>` pair replaced by the listed targets.
 */
async function expandFilesFrom(argv: readonly string[]): Promise<string[]> {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg !== '--files-from') {
      out.push(arg)
      continue
    }
    const path = argv[++i]
    if (path === undefined) throw new Error('run-oxlint: --files-from needs a path argument.')
    const text = await readFile(path, 'utf8')
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed !== '' && !trimmed.startsWith('#')) out.push(trimmed)
    }
  }
  return out
}

async function main(): Promise<void> {
  const invocation = resolveOxlintInvocation(await expandFilesFrom(process.argv.slice(2)), process.env)
  // 纯排队 sink（2026-11-12 定稿）：oxlint+tsgolint 在最内层入口进机器级锁——
  // `lint:contracts-ready` 直调、裸 `run-oxlint.ts .`、外层包装三种形态一并
  // 拦截（会话裸调是 2026-11-12 五代 respawn 的根因）。pre-commit staged 检查
  // 一律进闸排队（2026-12-10 lefthook 的 `env: DSH_HEAVY_IO: "0"` 收回，
  // heavy-lint-split-1202 分期②）；抢修放行走 lint-bypass 短效票（m-note
  // `scripts/dsh/lint-bypass-issue.py` 签发，无票/过期/冻结/full-cold 一律
  // 回落进闸，账行先落、落不进不放行）。
  const command = `run-oxlint.ts${process.argv.slice(2).map(arg => ` ${arg}`).join('')}`
  auditCommand = command
  const bypass = await openLintBypass(command, process.env)
  const lease = bypass.ok ? undefined : await enterHeavyIoGate(command, process.env)
  if (bypass.ok) {
    process.stderr.write(
      `[lint-bypass] 放行（不排队）${bypass.detail} reason=${bypass.reason ?? ''} `
      + `until=${bypass.untilSec === undefined ? '' : new Date(bypass.untilSec * 1000).toISOString()} cmd=${command}\n`,
    )
  }
  try {
    if (!isFixInvocation(invocation.args)) {
      const result = await runOxlint(invocation.args, invocation.env)
      completeFrom(result)
      return
    }

    const first = await runOxlint(invocation.args, invocation.env, MAX_CAPTURED_OUTPUT_BYTES)
    if (first.signal !== null) {
      completeFrom(first)
      return
    }
    if (first.status === 0) {
      process.stdout.write(first.stdout ?? '')
      process.stderr.write(first.stderr ?? '')
      process.exitCode = 0
      return
    }

    // Overlapping JS-plugin fixes can expose one more fixable diagnostic after the first pass.
    const second = await runOxlint(invocation.args, invocation.env)
    completeFrom(second)
  } catch (error) {
    // Spawn/pickup failure (heavyio-silentdeath-1128): name it before the
    // stack leaves, so the die-log answers for a lint run that never started.
    if (!auditLineWritten) {
      auditLineWritten = true
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', command, { path: 'spawn-error', error: (error as Error).message, freeMb, floorMb })
    }
    throw error
  } finally {
    await lease?.release(auditKilled ? '被杀' : '正常收口')
    // Normal-completion line (heavyio-silentdeath-1128 · 一切活儿): the lint
    // run finished of its own accord — record the exit path and the memory
    // reading once, skipping when a death line already covers this run.
    if (!auditLineWritten) {
      auditLineWritten = true
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', command, { path: 'normal', exitCode: process.exitCode ?? 0, freeMb, floorMb })
    }
  }
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) await main()

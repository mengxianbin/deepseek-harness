/**
 * heavy-io-timeslice — P1 计量可见（heavy-io-timeslice-1220）。
 *
 * 四个计数器，**零行为**（2026-12-20 裁定「先可见，后行为」）：
 *
 * | 量 | 记账函数 | 本期动作 |
 * |---|---|---|
 * | ① 单片时长 S（正常跑完 / 超时强杀两种结局都记） | `recordShard` | 无（记账） |
 * | ② 单片排队时长 W（单轮 + 任务累计） | `recordWait` | 无（记账；裁定 = 只留审计日志） |
 * | ③ 执行期/租约持有 P | `recordLease` | 无（记账；同上） |
 * | ④ 分片数量与任务总耗时 | `recordShard` 内累计到任务账 | 无（喂入档审核） |
 *
 * 外加 alert-inbox **骨架**：`pushAlertInbox` 只写待办文件，**没有任何消费方、
 * 不触发告警/kill/拒入**（骨架写入 = 判据② 明示的唯一例外）。P3（§3.6）在同一
 * 骨架上多写一个 `family-surfaced` kind（同族窗口被杀 N 次浮出），仍是纯写入。
 *
 * 三条纪律（与 `recordHistory` 同源）：
 * - **纯观察**：任何写失败只 stderr 响亮、绝不抛——计量绝不能把闸带崩；
 * - **不碰 history.log**：冻结字段序零改动，本模块只写自己的三个新文件；
 * - **env 可覆盖**：三个路径都可被 fixture 指到临时目录（spec 隔离）。
 *
 * 设计单源 = m-note `content/tech/ai/dsh/heavy-io-timeslice-1220.md` §3.4/§3.5/§八。
 * @module @linxin666/deepseek-harness/scripts/heavy-io-timeslice
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

/** 单片的两种结局（用户 2026-12-20 术语裁定：两种都得到该片运行时长）。 */
export type ShardEnding = 'done' | 'killed'

/** 任务账（④ 分片数量与任务总耗时）——按 streamId 累计，喂入档审核。 */
export interface TimesliceTaskTotals {
  readonly streamId: string
  /** 已完成分片数。 */
  readonly shards: number
  /** 分片执行时长累计（ms）。 */
  readonly totalShardMs: number
  /** 排队轮数（一次登记→拿锁 = 一轮）。 */
  readonly waits: number
  /** 排队时长累计（ms）。 */
  readonly totalWaitMs: number
  /** 最近一次分片结局。 */
  readonly lastEnding?: ShardEnding
  /** 最近一次记账时间（ISO）。 */
  readonly lastAt?: string
}

/** alert-inbox 条目（骨架写入；P3 起多一个浮出 kind，仍无消费方）。 */
export interface AlertInboxEntry {
  /** `shard-killed` = 单片被杀；`family-surfaced` = 同族窗口内被杀 N 次浮出（§3.6）。 */
  readonly kind: 'shard-killed' | 'family-surfaced'
  /** 任务票（shard-killed 必带）。 */
  readonly streamId?: string
  readonly command: string
  /** 被杀片时长（shard-killed）。 */
  readonly durMs?: number
  /** 命令族（family-surfaced）。 */
  readonly family?: string
  /** 窗口内被杀次数（family-surfaced）。 */
  readonly count?: number
  /** 统计窗口长度 ms（family-surfaced）。 */
  readonly windowMs?: number
  readonly at: string
}

/**
 * Resolve the metrics JSONL path.
 * Default sits beside `history.log` (the lock directory is removed on every
 * release, so a log inside it would evaporate — same reasoning as
 * `defaultHistoryFile`).
 * @param env - Environment of this process.
 * @returns the append-only metrics path (`DSH_TIMESLICE_METRICS` overrides).
 */
export function timesliceMetricsFile(env: NodeJS.ProcessEnv): string {
  const override = env.DSH_TIMESLICE_METRICS
  if (override !== undefined && override !== '') return override
  return join(timesliceDirectory(env), 'timeslice.jsonl')
}

/**
 * Resolve the per-task totals state file (④).
 * @param env - Environment of this process.
 * @returns the JSON state path (`DSH_TIMESLICE_TASKS` overrides).
 */
export function timesliceTaskStateFile(env: NodeJS.ProcessEnv): string {
  const override = env.DSH_TIMESLICE_TASKS
  if (override !== undefined && override !== '') return override
  return join(timesliceDirectory(env), 'timeslice-tasks.json')
}

/**
 * Resolve the alert-inbox skeleton path.
 * @param env - Environment of this process.
 * @returns the append-only inbox path (`DSH_ALERT_INBOX` overrides).
 */
export function alertInboxFile(env: NodeJS.ProcessEnv): string {
  const override = env.DSH_ALERT_INBOX
  if (override !== undefined && override !== '') return override
  return join(timesliceDirectory(env), 'alert-inbox.jsonl')
}

/**
 * Resolve the family-kill window ledger path (P3 §3.6 浮出账).
 * Sits beside the other P1/P3 files (same isolation rules).
 * @param env - Environment of this process.
 * @returns the JSON state path (`DSH_ALERT_FAMILY_WINDOW` overrides).
 */
export function alertFamilyWindowFile(env: NodeJS.ProcessEnv): string {
  const override = env.DSH_ALERT_FAMILY_WINDOW
  if (override !== undefined && override !== '') return override
  return join(timesliceDirectory(env), 'alert-family-window.json')
}

/** Shared directory for the three P1 files (beside `history.log`). */
function timesliceDirectory(env: NodeJS.ProcessEnv): string {
  // Spec isolation: when `history.log` is redirected (DSH_HEAVY_IO_HISTORY,
  // 26 sites in heavy-io-gate.spec.ts), the P1 files follow it — a test run
  // must never feed synthetic durations into the real ≥7-day distribution
  // (机检③ 数据回填的原料)。
  const history = env.DSH_HEAVY_IO_HISTORY
  if (history !== undefined && history !== '') return dirname(history)
  if (process.platform === 'win32') return join(env.LOCALAPPDATA ?? tmpdir(), 'dsh-heavy-io-gate')
  return join(env.XDG_CACHE_HOME ?? join(process.env.HOME ?? tmpdir(), '.cache'), 'dsh-heavy-io-gate')
}

/**
 * Map a release reason to the two-valued shard ending.
 * `正常收口` = 正常跑完; `被杀` / `超时` / `stale-break` = 超时强杀类结局
 * (P1 has no kill path of its own — those endings arrive from external kills
 * and the existing stale-break, and are still counted, per 「两种结局都记」).
 * @param reason - The lease release reason (`die-log.ts` union).
 * @returns `done` or `killed`.
 */
export function shardEndingOf(reason: string): ShardEnding {
  return reason === '正常收口' ? 'done' : 'killed'
}

/**
 * Fail-soft append: never throws, shouts on stderr when the write is lost
 * (a lost audit line must be visible — passthrough-audit-1124 口径).
 * @param file - Target file path.
 * @param line - One line without trailing newline.
 * @param label - What was being written, for the stderr shout.
 */
function appendLine(file: string, line: string, label: string): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${line}\n`, 'utf8')
  } catch (error) {
    try {
      process.stderr.write(`heavy-io-timeslice: ${label} write failed: ${(error as Error).message}\n`)
    } catch {
      // stderr itself unavailable: observation must never take the caller down.
    }
  }
}

/** Serialize one record as a single JSONL line (newlines inside values folded). */
function jsonLine(record: Record<string, unknown>): string {
  return JSON.stringify(record).replace(/[\r\n]+/g, ' ')
}

/**
 * ① 记一个分片：时长 + 结局，并累计到 ④ 任务账。
 * Pure observation — this never decides anything.
 * @param env - Environment of this process (path overrides).
 * @param input - streamId / command / durMs / ending.
 */
export function recordShard(
  env: NodeJS.ProcessEnv,
  input: { streamId: string; command: string; durMs: number; ending: ShardEnding },
): void {
  const at = new Date().toISOString()
  appendLine(
    timesliceMetricsFile(env),
    jsonLine({
      kind: 'shard',
      at,
      streamId: input.streamId,
      durMs: Math.max(0, Math.round(input.durMs)),
      ending: input.ending,
      cmd: input.command,
    }),
    'metrics',
  )
  updateTaskTotals(env, input.streamId, totals => ({
    ...totals,
    shards: totals.shards + 1,
    totalShardMs: totals.totalShardMs + Math.max(0, Math.round(input.durMs)),
    lastEnding: input.ending,
    lastAt: at,
  }))
  if (input.ending === 'killed') {
    pushAlertInbox(env, {
      kind: 'shard-killed',
      streamId: input.streamId,
      command: input.command,
      durMs: Math.max(0, Math.round(input.durMs)),
      at,
    })
    // P3 §3.6：同族窗口内被杀 N 次 → 另浮出一条 family-surfaced 待办。
    noteFamilyKill(env, { command: input.command, atMs: Date.parse(at) })
  }
}

/**
 * ② 记一轮排队：单轮时长（一次登记→拿锁）+ 任务累计等待。
 * 本期零动作（裁定 = 只留审计日志，处理方式未想好）。
 * @param env - Environment of this process (path overrides).
 * @param input - streamId / command / waitMs（本轮）。
 */
export function recordWait(
  env: NodeJS.ProcessEnv,
  input: { streamId: string; command: string; waitMs: number },
): void {
  const at = new Date().toISOString()
  const waitMs = Math.max(0, Math.round(input.waitMs))
  appendLine(
    timesliceMetricsFile(env),
    jsonLine({ kind: 'wait', at, streamId: input.streamId, waitMs, cmd: input.command }),
    'metrics',
  )
  updateTaskTotals(env, input.streamId, totals => ({
    ...totals,
    waits: totals.waits + 1,
    totalWaitMs: totals.totalWaitMs + waitMs,
    lastAt: at,
  }))
}

/**
 * ③ 记执行期（租约整段持有）。
 * 本期零动作（裁定 = 先审计不携带行为）。
 * @param env - Environment of this process (path overrides).
 * @param input - name（租约名）/ durMs（整段时长）。
 */
export function recordLease(
  env: NodeJS.ProcessEnv,
  input: { name: string; durMs: number },
): void {
  appendLine(
    timesliceMetricsFile(env),
    jsonLine({
      kind: 'lease',
      at: new Date().toISOString(),
      name: input.name,
      durMs: Math.max(0, Math.round(input.durMs)),
    }),
    'metrics',
  )
}

/**
 * alert-inbox **骨架**：只追加待办条目，P1 无消费方（不弹窗、不派单、不杀）。
 * @param env - Environment of this process (path overrides).
 * @param entry - The skeleton entry.
 */
export function pushAlertInbox(env: NodeJS.ProcessEnv, entry: AlertInboxEntry): void {
  appendLine(alertInboxFile(env), jsonLine({ ...entry }), 'alert-inbox')
}

/** One family's kill-window state (P3 §3.6 浮出账). */
export interface FamilyWindowEntry {
  /** Epoch-ms timestamps of killed shards inside the window (pruned on write). */
  readonly kills: number[]
  /** True once the N-th kill has surfaced an inbox entry (one entry per crossing). */
  readonly surfaced: boolean
}

/**
 * 启发式命令族分类（P3 §3.6「同一命令族在窗口内被杀 N 次 → 浮出」的分组键）。
 * ⚠️ 与 m-note `build-watchdog.py` 的 `_tier_family` **不同源**（跨仓不引），只作
 * 分组键不作判据；匹配不上一律 `other`（宁粗勿错，浮出仍可见）。
 * @param command - The gated command.
 * @returns family name (`install|typecheck|lint|test|build|other`).
 */
export function familyOfCommand(command: string): string {
  const patterns: readonly { readonly family: string; readonly pattern: RegExp }[] = [
    { family: 'install', pattern: /\b(?:pnpm|npm|yarn)\s+(?:install|add|ci|update)\b/i },
    { family: 'typecheck', pattern: /\btsc\s+-[bp]\b|(?:pnpm|npm|yarn)\s+(?:run\s+)?typecheck\b/i },
    { family: 'lint', pattern: /run-oxlint\.ts\b|(?:pnpm|npm|yarn)\s+(?:run\s+)?lint(?::|[\s]|$)/i },
    { family: 'test', pattern: /\bvitest\s+run\b|(?:pnpm|npm|yarn)\s+(?:run\s+)?test(?::|[\s]|$)/i },
    { family: 'build', pattern: /scripts\/build\.ts\b|(?:pnpm|npm|yarn)\s+(?:run\s+)?build(?::|[\s]|$)/i },
  ]
  return patterns.find(entry => entry.pattern.test(command))?.family ?? 'other'
}

/**
 * Read the family kill-window ledger (fixture / audit face).
 * @param env - Environment of this process (path overrides).
 * @returns ledger keyed by family; corrupt or absent file = empty ledger.
 */
export function readFamilyWindow(env: NodeJS.ProcessEnv): Record<string, FamilyWindowEntry> {
  try {
    const raw = readFileSync(alertFamilyWindowFile(env), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, FamilyWindowEntry>
  } catch {
    return {}
  }
}

/**
 * P3 §3.6 浮出：同一命令族在窗口内被杀 ≥ N 次 → inbox 记一条
 * `family-surfaced` 待办（「优化它 / 逐出日常档」的入口），消灭静默合法 G4。
 * 只写待办文件，不弹窗、不派单、不杀——与 inbox 骨架同一条「无消费方」纪律。
 * 读改写与任务账同款 fail-soft（并发写可能丢一次计数 = 观察面可容忍）。
 * @param env - Environment of this process (path overrides).
 * @param input - command（取族）/ atMs（本次被杀时刻）。
 */
export function noteFamilyKill(env: NodeJS.ProcessEnv, input: { command: string; atMs: number }): void {
  try {
    const family = familyOfCommand(input.command)
    const windowMs = readCount(env.DSH_ALERT_FAMILY_WINDOW_MS, 86_400_000)
    const threshold = Math.max(1, readCount(env.DSH_ALERT_FAMILY_KILL_N, 3))
    const ledger = readFamilyWindow(env)
    const current = ledger[family] ?? { kills: [], surfaced: false }
    const kills = (Array.isArray(current.kills) ? current.kills : [])
      .filter(ts => typeof ts === 'number' && Number.isFinite(ts) && input.atMs - ts < windowMs)
      .concat(input.atMs)
    let surfaced = current.surfaced === true
    if (kills.length >= threshold && !surfaced) {
      surfaced = true
      pushAlertInbox(env, {
        kind: 'family-surfaced',
        family,
        command: input.command,
        count: kills.length,
        windowMs,
        at: new Date(input.atMs).toISOString(),
      })
    } else if (kills.length < threshold) {
      surfaced = false
    }
    ledger[family] = { kills, surfaced }
    const file = alertFamilyWindowFile(env)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(ledger)}\n`, 'utf8')
  } catch (error) {
    try {
      process.stderr.write(`heavy-io-timeslice: family window write failed: ${(error as Error).message}\n`)
    } catch {
      // stderr itself unavailable: observation only.
    }
  }
}

/**
 * Read one non-negative numeric env knob (empty/invalid → default, fail-open).
 * @param raw - Raw env value (may be undefined).
 * @param fallback - Default when unset or unusable.
 * @returns a non-negative finite number.
 */
function readCount(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * Read the per-task totals ledger (fixture / audit face).
 * @param env - Environment of this process (path overrides).
 * @returns totals keyed by streamId; corrupt or absent file = empty ledger.
 */
export function readTaskTotals(env: NodeJS.ProcessEnv): Record<string, TimesliceTaskTotals> {
  try {
    const raw = readFileSync(timesliceTaskStateFile(env), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, TimesliceTaskTotals>
  } catch {
    return {}
  }
}

/**
 * Read-modify-write the task ledger (fail-soft: a lost update is an
 * accounting gap, never a gate failure; concurrent writers may drop one
 * increment — acceptable for observation-only P1).
 * @param env - Environment of this process.
 * @param streamId - Task/stream key.
 * @param mutate - Pure updater applied to the current totals.
 */
function updateTaskTotals(
  env: NodeJS.ProcessEnv,
  streamId: string,
  mutate: (totals: TimesliceTaskTotals) => TimesliceTaskTotals,
): void {
  try {
    const file = timesliceTaskStateFile(env)
    const ledger = readTaskTotals(env)
    const current: TimesliceTaskTotals = ledger[streamId] ?? {
      streamId,
      shards: 0,
      totalShardMs: 0,
      waits: 0,
      totalWaitMs: 0,
    }
    ledger[streamId] = mutate(current)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  } catch (error) {
    try {
      process.stderr.write(`heavy-io-timeslice: task totals write failed: ${(error as Error).message}\n`)
    } catch {
      // stderr unavailable: observation only.
    }
  }
}

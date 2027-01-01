/**
 * nightly-queue-consume — 夜间队列消费方（nightly-defer-expand-1215 · 乙′ 单入口一条龙 leg2）。
 *
 * 契约（单源 = m-note content/tech/ai/dsh/nightly-defer-expand-1215.md §消费方形态 +
 * 裁② R1 = nightly-queue-wire-1219「按行所属仓的 main 检出执行」，ask 回执「都按推荐」）：
 *   1. `planNightlyConsumption`（判据③夹具面；IO 面 = 派生目标 existsSync 一查，其余零 IO）
 *      = 合并（规范化命令形 `mergeKey`，同型一夜至多一次 + **同执行位才同组**）+ 执行位
 *      解析 `resolveExecCwd`（a 空 → mainCwd / b 非 worktree 行 → 用其 row.cwd = dsh-web
 *      main 行修正好仓 / c worktree 行 → 所属仓 main 检出 + 相对子路径 / d 派生目标不存在
 *      → dropped 留痕，⛔ 绝不静默回退 mainCwd）+ worktree 级 2（命令体硬编码 `.wt/`
 *      路径 → 丢弃留痕）+ 流水线顺序（build →
 *      typecheck → lint → test → 其他，组内 FIFO —— 构建中间产物暖后续）。
 *   2. 仅本地 [05:00, 07:00) 起跑新条目（`nightlyStartDeadlineOk`，单源复用
 *      `inNightlyWindow`）——「白日不执行夜间队列条目」的机检化；窗外起手 = 响亮拒跑
 *      （exit 2 + log，队列零改动）；07:00 后未起跑的行原样留队（不取消不重排，次夜续）。
 *   3. 逐条 `enterHeavyIoGate('nightly-queue-consume', …, { streamId })` 拿锁（合成串不撞
 *      全冷形 / S1 族 / 黑名单；**首条临时带票 = 件2**，见下）→ spawn 代表命令（cwd = R1
 *      解析后执行位，**直跑不复过闸**——队列行本就是闸内
 *      inner 形，复过闸会在 06:00 后被 S3 重排队成循环；env 透传 `splitEnvAssignments`
 *      结果 + `DSH_HEAVY_IO_HELD=1` = 父持锁防子闸自锁）→ 逐条归档
 *      `heavyio-nightly-queue.consumed.jsonl` 后才销队列行（崩中断只丢在跑行，次夜续）
 *      → 释放锁。逐条销行走「读最新队列 − 已归档行」重写，并发 append 不丢。
 *   4. 日志 = `<cwd>/.dsh-build/nightly-queue-consume.log`（单代轮转，同 nightly-build
 *      口径）；⛔ 不碰 history.log 冻结语法（不新增行型）。队列 > 500 行 = log 响亮告警
 *      （只报不处置；扩窗/改频 = 判据变更归人）。
 *   5. **件2 · 夜窗首条一次性优先（nightqueue-lockchain-0101）**：首条 entry 登记前注入
 *      身份票 `DSH_HEAVY_IO_STREAM`，取锁即摘（finally 落在 spawn 前）——判据①「start →
 *      首条 exec ≤30min」的确定性来源；其后回归普通排队，夜建 leg1 不被饿死。
 *      配套件1 = auto-build 夜窗空票让位（`auto-build-exec.ts`），两件合起来才是「夜窗
 *      公平轮转 + 消费方首条必得」。
 *
 * 用法（由 nightly-build.py leg2 在 05:00 夜槽拉起；手动核验须在夜窗内）：
 *   pnpm exec tsx scripts/nightly-queue-consume.ts
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { enterHeavyIoGate, inNightlyWindow, mergeKey, nightlyQueuePath, stripLeadingCd, splitEnvAssignments } from './heavy-io-gate.ts'
import type { HeavyIoLease } from './heavy-io-gate.ts'

// 单源再导出（nightqueue-lockchain-0101 件3）：mergeKey/stripLeadingCd 已随 append 查重
// 迁入闸实现（`heavy-io-gate.impl.ts`），此处再导出 = specs/调用方面不变、键只有一份。
export { mergeKey, stripLeadingCd }

/** 件2（nightqueue-lockchain-0101）：夜窗首条 entry 的一次性身份票值 = 稳定流身份。
 * 票只在首条登记时在场（取锁即摘），流身份则每条都显式传 → P1 计量/轮转不随票漂移。 */
const FIRST_ENTRY_TICKET = 'nightly-queue-consume'
const GATE_STREAM_ID = 'nightly-queue-consume'

/**
 * 件2 · 夜窗首条一次性优先的票据生命周期（nightqueue-lockchain-0101，可测面）：
 * `run` 执行期间闸环境带身份票（`DSH_HEAVY_IO_STREAM` = 首条票值），**无论成败**都在返回前
 * 还原 ambient（原本没设 = 删键、原本有值 = 还原原值）。只包**一次** `enterHeavyIoGate`
 * 调用、不覆盖 spawn —— 子进程因此永不带票。
 * 效果 = 夜窗内唯一持票者 = 消费方首条 → 首个 release 即得锁（判据①「start → 首条 exec
 * ≤30min」的确定性来源；2027-01-01 夜窗该 release = start 后 44 s），其后 entry 回归普通
 * 排队 = 先登记的夜建 leg1 不被饿死。
 * @param run - 通常 = 一次 `enterHeavyIoGate(...)` 调用。
 * @returns `run` 的原样返回值。
 */
export async function withFirstEntryTicket<T>(run: () => Promise<T>): Promise<T> {
  const ambient = process.env.DSH_HEAVY_IO_STREAM
  process.env.DSH_HEAVY_IO_STREAM = FIRST_ENTRY_TICKET
  try {
    return await run()
  } finally {
    if (ambient === undefined) delete process.env.DSH_HEAVY_IO_STREAM
    else process.env.DSH_HEAVY_IO_STREAM = ambient
  }
}

/** 队列账行（q5 转 nightly 队列的 append-only JSONL；字段同写方落账形）。 */
export interface NightlyQueueRow {
  readonly ts: string
  readonly signal: string
  readonly detail: string
  readonly command: string
  readonly cwd: string
}

/** 计划执行的一条：组代表 = 组内首见行（ts FIFO）剥前缀后的原命令；cwd = R1 解析后执行位。 */
export interface PlannedEntry {
  readonly command: string
  readonly cwd: string
  readonly mergeKey: string
  readonly members: readonly NightlyQueueRow[]
}

/** 丢弃的行（级 2 硬 pin worktree 路径 / R1 派生目标不存在）——留档可审计，不进执行列表。 */
export interface DroppedRow {
  readonly row: NightlyQueueRow
  readonly reason: 'worktree-pinned' | 'cwd-unresolvable'
}

/** 消费计划（纯函数产物）：execute = 当晚执行分组，dropped = 级 2 丢弃。 */
export interface NightlyPlan {
  readonly execute: readonly PlannedEntry[]
  readonly dropped: readonly DroppedRow[]
}

/** 硬 pin 检测：命令体内残存 worktree 绝对路径（前导 cd 已先剥除，剥后仍在 = 不可改判）。 */
const WORKTREE_PINNED = /\.wt[\\/]|[\\/]worktrees[\\/]/

/** worktree 形 cwd 检测（与 WORKTREE_PINNED 同族词面）：`.wt/` / `.claude/worktrees/` / `worktrees/`。 */
const WORKTREE_CWD = /\.wt[\\/]|[\\/]worktrees[\\/]/

/** worktree 段定位（长词面优先序无关，取最靠前命中）：`.claude\worktrees\` 先于裸 `\worktrees\` 于匹配阶段区分。 */
const WT_MARKER_CLAUDE = /\\\.claude\\worktrees\\/i
const WT_MARKER_FLAT = /\\\.wt\\/i
const WT_MARKER_PLAIN = /\\worktrees\\/i

/**
 * 执行位解析（裁② R1 · nightly-queue-wire-1219「按行所属仓的 main 检出执行」）：
 *   a) 空 → `mainCwd`（现状兜底）；
 *   b) 非 worktree → **用其 `row.cwd`**（`D:\tech\dsh-web` main 行照其 cwd 跑 =
 *      修掉「在 harness main 跑 dsh-web 命令」漏洞）；
 *   c) worktree 形 → 所属仓 main 检出 + 相对子路径（剥 `.wt/<slug>` /
 *      `.claude/worktrees/<slug>` / `worktrees/<slug>` 段，其后子路径保留）；
 *   d) 派生目标不存在 → `null` = 调用方 dropped 留痕（响亮，⛔ 绝不静默回退 mainCwd
 *      ——回退 = 复现错仓跑）。非 worktree 行不做存在性查（缺目录由 spawn 报错
 *      → failures 响亮，不吞）。
 * ⛔ 零动面 = mergeKey 归一、流水线序、deadline、级 2 命令体 pin 判定、闸本体。
 * @param rowCwd - 队列行 cwd（可空串）。
 * @param mainCwd - harness main 检出（空 cwd 兜底值）。
 * @returns 可执行目录；worktree 派生目标不存在 = null（丢行留痕）。
 */
export function resolveExecCwd(rowCwd: string, mainCwd: string): string | null {
  const trimmed = (rowCwd ?? '').trim()
  if (trimmed === '') return mainCwd
  if (!WORKTREE_CWD.test(trimmed)) return trimmed
  const normalized = trimmed.replace(/[\\/]+$/, '').replace(/\//g, '\\')
  // 最靠前的 worktree marker（`.claude\worktrees` 的裸 `\worktrees` 命中更靠后 → 天然让位）。
  const candidates = [WT_MARKER_CLAUDE, WT_MARKER_FLAT, WT_MARKER_PLAIN]
    .map(re => re.exec(normalized))
    .filter((m): m is RegExpExecArray => m !== null)
    .sort((left, right) => left.index - right.index)
  const marker = candidates[0]
  if (marker === undefined) return null // 词面判 worktree 却定位不到 = 判不出 → 丢行（fail-loud）
  const rest = normalized.slice(marker.index + marker[0].length)
  const slash = rest.indexOf('\\')
  const subPath = slash >= 0 ? rest.slice(slash) : '' // slug 之后的相对子路径（无则空）
  const derived = normalized.slice(0, marker.index) + subPath
  return existsSync(derived) ? derived : null
}
/**
 * 流水线序位（乙′「前后衔接、js 中间产物复用最大化」）：build → typecheck → lint →
 * test → 其他。typecheck 先于 build 判（`build.ts --scope typecheck` = typecheck 腿）。
 * @param command - The representative command to classify.
 * @returns stage index 0 (build) … 4 (other).
 */
function pipelineStageIndex(command: string): number {
  if (/\btypecheck\b|\btsc\s+(?:-b|-p)\b/.test(command)) return 1
  if (/(?:^|[\s/])lint(?:[:\s]|$)|oxlint/i.test(command)) return 2
  if (/\bvitest\b|\btest(?::|\s|$)|node\s+--test\b/.test(command)) return 3
  if (/\bbuild\b|scripts\/build\.ts|tsdown/i.test(command)) return 0
  return 4
}

/**
 * 夜间消费计划（判据③夹具面；IO 面 = 派生目标 existsSync 一查）：合并 + 执行位解析
 * （裁② R1）+ main-only 级 2 丢弃 + 流水线排序。**同命令异执行位 = 异组**（分组键 =
 * mergeKey × 解析后 cwd——否则跨仓同命令被并成一组 = R1 每行执行位落空；mergeKey 归一
 * 规则本体零改）。输入行不改写、不销毁——合并只影响当晚执行分组，原始行全量进 consumed
 * 归档账可回溯。
 * @param rows - Parsed queue rows (any order; sorted by ts FIFO internally).
 * @param options - `mainCwd` = harness main 检出（空 cwd 兜底；worktree 行按 R1 派生）。
 * @returns the execution plan plus drops（级 2 pin / 派生目标不存在）。
 */
export function planNightlyConsumption(
  rows: readonly NightlyQueueRow[],
  options: { readonly mainCwd: string },
): NightlyPlan {
  const sorted = [...rows].sort((left, right) => left.ts.localeCompare(right.ts))
  const dropped: DroppedRow[] = []
  const groups = new Map<string, { command: string; mergeKey: string; cwd: string; members: NightlyQueueRow[] }>()
  for (const row of sorted) {
    const body = stripLeadingCd(row.command)
    // 级 2：命令体硬编码 worktree 路径（改写 = 语义不可证，跑 = 写他树 ⛔ 零接触）→ 丢弃。
    if (WORKTREE_PINNED.test(body)) {
      dropped.push({ row, reason: 'worktree-pinned' })
      continue
    }
    // 执行位（裁② R1）：解析失败（派生目标不存在）→ 丢行留痕，⛔ 绝不回退 mainCwd。
    const execCwd = resolveExecCwd(row.cwd, options.mainCwd)
    if (execCwd === null) {
      dropped.push({ row, reason: 'cwd-unresolvable' })
      continue
    }
    const key = mergeKey(body)
    const groupKey = `${key} ${execCwd.toLowerCase()}`
    const group = groups.get(groupKey)
    if (group === undefined) groups.set(groupKey, { command: body, mergeKey: key, cwd: execCwd, members: [row] })
    else group.members.push(row)
  }
  const execute: PlannedEntry[] = [...groups.values()].map(group => ({
    command: group.command,
    cwd: group.cwd,
    mergeKey: group.mergeKey,
    members: group.members,
  }))
  // 组内 FIFO：groups 按首见 ts 建序 + Array.sort 稳定 → 同 stage 保持 ts 序。
  execute.sort((left, right) => pipelineStageIndex(left.command) - pipelineStageIndex(right.command))
  return { execute, dropped }
}

/**
 * 新条目起跑窗 = 本地 [05:00, 07:00)（起跑截止 = 夜窗终点，单源 inNightlyWindow；q-nightly-window 乙放宽）。「白日不执行夜间队列
 * 条目」的机检化；`inNightlyWindow` 单源复用（与闸 S3 判定同一体）。
 * @param nowMs - Epoch ms to judge (fixture seam for specs; production passes Date.now()).
 * @returns whether a new entry may start now.
 */
export function nightlyStartDeadlineOk(nowMs: number): boolean {
  // q-nightly-window 乙（2026-12-31）：夜窗放宽至 [05:00,07:00) —— 占闸 92min 挤出旧 6 点窗致夜建连败（S3 拒跑）
  return inNightlyWindow(nowMs)
}

/** 单代日志轮转（同 nightly-build.log/.old 口径）；轮转失败不阻断当夜消费。 */
function rotateLog(path: string): void {
  if (!existsSync(path)) return
  try {
    renameSync(path, `${path}.old`)
  } catch {
    // 留在原文件继续追加即可，账不断就是赢。
  }
}

/** consumed 归档账落点：队列同目录同名 `.consumed.jsonl`（审计账，非第二队列）。 */
function archivePathFor(queuePath: string): string {
  return queuePath.replace(/\.jsonl$/i, '.consumed.jsonl')
}

/**
 * 销已归档的队列行：每次读**最新**文件再减（并发 append 不丢），写回剩余行。
 * append-only 语义对写方不变；消费方的「销行」= 该行已进 consumed 归档账之后。
 */
function rewriteQueue(queuePath: string, processed: ReadonlySet<string>): void {
  let content = ''
  try {
    content = readFileSync(queuePath, 'utf8')
  } catch {
    return // 队列已被并发清空 = 目标达成
  }
  const remaining = content.split('\n').filter(line => line !== '' && !processed.has(line))
  try {
    writeFileSync(queuePath, remaining.length > 0 ? `${remaining.join('\n')}\n` : '')
  } catch {
    // 写回失败 = 下夜重跑本组（归档账已有 = 审计可查），不静默崩。
  }
}

/** 解析一行队列账：非法 JSON / 无 command → unparseable（响亮丢弃，防永久毒行）。 */
function parseQueueLine(raw: string): { row: NightlyQueueRow } | { row: null } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { row: null }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { row: null }
  const candidate = parsed as { command?: unknown; ts?: unknown; signal?: unknown; detail?: unknown; cwd?: unknown }
  if (typeof candidate.command !== 'string' || candidate.command === '') return { row: null }
  return {
    row: {
      ts: typeof candidate.ts === 'string' ? candidate.ts : '',
      signal: typeof candidate.signal === 'string' ? candidate.signal : '',
      detail: typeof candidate.detail === 'string' ? candidate.detail : '',
      command: candidate.command,
      cwd: typeof candidate.cwd === 'string' ? candidate.cwd : '',
    },
  }
}

/** 当夜消费主流程（见文件头契约 1–4）。 */
async function consume(): Promise<number> {
  const mainCwd = process.cwd()
  const logPath = join(mainCwd, '.dsh-build', 'nightly-queue-consume.log')
  mkdirSync(dirname(logPath), { recursive: true })
  rotateLog(logPath)
  const log = (line: string): void => {
    try {
      appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`)
    } catch {
      // 日志不可写不阻断消费；下面的 stderr 行兜底响亮。
    }
  }

  const nowMs = Date.now()
  if (!nightlyStartDeadlineOk(nowMs)) {
    const message = `REFUSED outside the nightly start window (now=${new Date(nowMs).toISOString()}, need local [05:00,07:00)) — queue untouched (白日不执行夜间队列条目)`
    log(message)
    try {
      process.stderr.write(`heavy-io-gate: nightly-queue-consume ${message}\n`)
    } catch {
      // stderr 不可用 = log 已落。
    }
    return 2
  }

  const queuePath = nightlyQueuePath(process.env)
  let content = ''
  try {
    content = readFileSync(queuePath, 'utf8')
  } catch {
    log(`queue absent (${queuePath}) — nothing to consume`)
    return 0
  }
  const lines = content.split('\n').filter(line => line !== '')
  if (lines.length > 500) {
    log(`ALERT queue depth ${lines.length} > 500 (只报不处置；扩窗/改频 = 判据变更归人)`)
  }
  log(`start queue=${queuePath} rows=${lines.length} mainCwd=${mainCwd}`)

  const rawByRow = new Map<NightlyQueueRow, string>()
  const rows: NightlyQueueRow[] = []
  const unparseable: string[] = []
  for (const raw of lines) {
    const parsed = parseQueueLine(raw)
    if (parsed.row === null) {
      unparseable.push(raw)
      continue
    }
    rawByRow.set(parsed.row, raw)
    rows.push(parsed.row)
  }

  const plan = planNightlyConsumption(rows, { mainCwd })
  const processed = new Set<string>()
  const archivePath = archivePathFor(queuePath)
  let failures = 0

  // 级 2 丢弃 + 毒行先处置（零执行，只归档 + 销行，响亮留痕）。
  const dropRecords: { raw: string; record: Record<string, unknown> }[] = [
    ...unparseable.map(raw => ({
      raw,
      record: { rawLine: raw, consumedAt: new Date().toISOString(), plan: 'drop', reason: 'unparseable' },
    })),
    ...plan.dropped.map(dropped => ({
      raw: rawByRow.get(dropped.row) ?? '',
      record: { ...dropped.row, consumedAt: new Date().toISOString(), plan: 'drop', reason: dropped.reason },
    })),
  ]
  if (dropRecords.length > 0) {
    for (const entry of dropRecords) {
      try {
        appendFileSync(archivePath, `${JSON.stringify(entry.record)}\n`)
      } catch {
        // 归档失败 = 留队次夜重判，不销行（宁重跑不丢账）。
        continue
      }
      if (entry.raw !== '') processed.add(entry.raw)
      log(`dropped reason=${String(entry.record.reason)} cmd=${String(entry.record.command ?? entry.raw)}`)
    }
    rewriteQueue(queuePath, processed)
  }

  let executed = 0
  // 件2 · 夜窗首条一次性优先（nightqueue-lockchain-0101）：见 `withFirstEntryTicket`。
  // 流身份每条都显式传 `streamId`：票只在首条在场，P1 计量/轮转的流归属不随票漂移。
  for (const [index, entry] of plan.execute.entries()) {
    if (!nightlyStartDeadlineOk(Date.now())) {
      log(`deadline reached (local >= 07:00) — ${plan.execute.length - index} entries stay queued for the next night (不取消不重排)`)
      break
    }
    const enter = (): Promise<HeavyIoLease | undefined> =>
      enterHeavyIoGate('nightly-queue-consume', process.env, { streamId: GATE_STREAM_ID })
    const lease = index === 0 ? await withFirstEntryTicket(enter) : await enter()
    try {
      const lifted = splitEnvAssignments(entry.command)
      log(`exec key=${entry.mergeKey} members=${entry.members.length} cmd=${entry.command}`)
      const result = spawnSync(lifted.command, {
        cwd: entry.cwd,
        shell: true,
        stdio: 'inherit',
        env: { ...process.env, ...lifted.env, DSH_HEAVY_IO_HELD: '1' },
      })
      const exitCode = result.error !== undefined ? 127 : (result.status ?? 1)
      if (result.error !== undefined) log(`exec spawn-error ${result.error.message}`)
      if (exitCode !== 0) failures++
      executed++
      log(`done exit=${exitCode} cmd=${entry.command}`)
      // 归档本组全部原始行 → 才销队列行（崩中断 = 组在跑行留队，次夜续）。
      const consumedAt = new Date().toISOString()
      for (const [memberIndex, member] of entry.members.entries()) {
        try {
          appendFileSync(archivePath, `${JSON.stringify({
            ...member,
            consumedAt,
            plan: 'execute',
            representative: memberIndex === 0,
            groupSize: entry.members.length,
            exitCode,
          })}\n`)
        } catch {
          continue // 归档失败不销行（宁重跑不丢账）
        }
        const raw = rawByRow.get(member)
        if (raw !== undefined) processed.add(raw)
      }
      rewriteQueue(queuePath, processed)
    } finally {
      await lease?.release('正常收口')
    }
  }

  log(`summary exec=${executed} mergedAway=${rows.length - executed - plan.dropped.length - unparseable.length} dropped=${plan.dropped.length + unparseable.length} failures=${failures} queue=${queuePath}`)
  return failures > 0 ? 1 : 0
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  consume()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      try {
        process.stderr.write(`heavy-io-gate: nightly-queue-consume crashed: ${String(error)}\n`)
      } catch {
        // stderr 不可用也要非零退出（响亮不静默）。
      }
      process.exitCode = 1
    })
}

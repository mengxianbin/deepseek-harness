/**
 * pre-push 分流（mainline-split-1130 · 件① + 件③新鲜度戳分档）。
 *
 * 大颗粒任务只在主线统一跑：worktree 推送**不跑**重 typecheck，主线（主检出）
 * 推送才跑校验。判定用 git 而非硬编码路径——linked worktree 的
 * `--git-dir`（`.git/worktrees/<name>`）与 `--git-common-dir`（主 `.git`）不同，
 * 主检出两者相等，所以换机器/换路径都不漂。
 *
 * 主线侧按新鲜度戳分档（权威文档 = m-note `content/tech/ai/dsh/typecheck-tier-switch-1130.md`）：
 * 戳（上次【不拆】全量绿日期）新鲜（≤7 天）→ 跑 `typecheck:split`【拆】；
 * 戳缺失 / 超期 >7 天 / 非绿 → 该次改跑全量 `pnpm run typecheck`【不拆】——**不套
 * 外层闸**：`typecheck` key = `tsx scripts/build.ts --scope typecheck` 自带进闸 +
 * 阶段链 yield（门间释放→回队列→再取；每次 re-acquire 重写 owner.json → watchdog
 * floor-tier 计时复位，单门 < ~10 分钟即可存活）。套外层 `heavy-io-gate` 则
 * DSH_HEAVY_IO_HELD 嵌套直通让 yield 失效 → 单段持续持闸 → 本机地板红下
 * ~10 分钟必被 floor-tier 杀（2026-12-01 journal 实证 `tier-kill … why=floor-tier`），
 * 全量永远跑不完。冻结层照过：token 随推送环境继承。
 * 全量绿才盖新戳。方向只多不少：盖章失败只会导致下次再多跑一次全量，绝不欠账。
 *
 * 分流必须**响亮**：跳过时打一行可见的 skip（验收①要贴"无 typecheck 执行痕迹"
 * 的钩子面读数），失败时非零退出（绝不静默绿）。
 *
 * 用法：`pnpm exec tsx scripts/prepush-typecheck.ts`（lefthook pre-push job 调它）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { pnpmCommand } from './release/process.ts'

/** git 判定结果。 */
interface CheckoutKind {
  /** `mainline` = 主检出（跑 typecheck:split）；`worktree` = linked worktree（跳过）。 */
  readonly kind: 'mainline' | 'worktree'
  readonly gitDir: string
  readonly commonDir: string
}

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`prepush-typecheck: git ${args.join(' ')} exited ${String(result.status)}: ${(result.stderr ?? '').trim()}`)
  }
  return (result.stdout ?? '').trim()
}

/**
 * 判定当前检出是主检出还是 linked worktree。
 * @param cwd - 推送发生的仓库根。
 * @returns 判定结果与原始 git 路径（留作回显证据）。
 * @throws If git 无法回答（宁可响亮失败，也不静默放行重检查或静默跳过）。
 */
export function detectCheckout(cwd: string): CheckoutKind {
  const gitDir = resolve(cwd, git(['rev-parse', '--path-format=absolute', '--git-dir'], cwd))
  const commonDir = resolve(cwd, git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd))
  return {
    kind: gitDir === commonDir ? 'mainline' : 'worktree',
    gitDir,
    commonDir,
  }
}

/** 新鲜度戳：上次【不拆】全量绿日期（机器态，跨 worktree 共享，不入仓）。 */
export interface FreshnessStamp {
  /** `YYYY-MM-DD`（本地日）。 */
  readonly date: string
  /** 盖章时的全量退出码（只在绿时写入 0）。 */
  readonly exit: number
  /** ISO 时间戳。 */
  readonly at: string
}

/** 戳文件路径 = `~/.dsh/typecheck-full-stamp.json`。 */
export const STAMP_PATH = resolve(homedir(), '.dsh', 'typecheck-full-stamp.json')

/** 超期阈值：>7 天强制全量（分档文档 §三）。 */
export const STAMP_MAX_AGE_DAYS = 7

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 今天（本地时区）的 `YYYY-MM-DD`。 */
export function todayLocalDate(now: Date = new Date()): string {
  return `${String(now.getFullYear())}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
}

/** 读戳；缺失 / 损坏 / 非绿 → null（都按"须全量"处理，安全方向）。 */
export function readStamp(path: string = STAMP_PATH): FreshnessStamp | null {
  if (!existsSync(path)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return null
    const candidate = parsed as Partial<FreshnessStamp>
    if (typeof candidate.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(candidate.date)) return null
    if (candidate.exit !== 0) return null
    return { date: candidate.date, exit: candidate.exit, at: typeof candidate.at === 'string' ? candidate.at : '' }
  } catch {
    return null
  }
}

/** 戳龄（整天，本地日粒度）；日期不可解析 → Infinity（强制全量）。 */
export function stampAgeDays(stamp: FreshnessStamp, now: Date = new Date()): number {
  const parsed = Date.parse(`${stamp.date}T00:00:00`)
  if (!Number.isFinite(parsed)) return Number.POSITIVE_INFINITY
  return Math.floor((now.getTime() - parsed) / 86_400_000)
}

/** 全量绿后盖戳；写失败只响亮警告不炸推送（下次仍会强制全量 = 安全方向）。 */
export function writeStamp(date: string = todayLocalDate(), path: string = STAMP_PATH): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const payload: FreshnessStamp = { date, exit: 0, at: new Date().toISOString() }
    writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    return true
  } catch (error) {
    console.warn(`[prepush] WARN freshness stamp write FAILED (${path}): ${error instanceof Error ? error.message : String(error)} — 下次主线推送仍会强制全量`)
    return false
  }
}

function main(): number {
  const cwd = process.cwd()
  const detected = detectCheckout(cwd)

  if (detected.kind === 'worktree') {
    // 响亮跳过：验收①贴的就是这行 —— 钩子面无 typecheck 执行痕迹。
    console.log(`[prepush] SKIP heavy typecheck — linked worktree (gitDir=${detected.gitDir})`)
    console.log('[prepush] 大颗粒任务只在主线统一跑（mainline-split-1130）；主线检出推送才跑 typecheck:split')
    return 0
  }

  // Shell-free pnpm (release/process.ts): a bare `pnpm` resolves to a .cmd shim
  // that spawnSync cannot exec without a shell on Windows.
  const [pnpm, ...prefix] = pnpmCommand()

  // 分档判定：戳新鲜 →【拆】；缺失/超期/非绿 →【不拆】全量自举（绿后盖戳）。
  const stamp = readStamp()
  const age = stamp === null ? Number.POSITIVE_INFINITY : stampAgeDays(stamp)
  if (!(age <= STAMP_MAX_AGE_DAYS)) {
    const why = stamp === null ? 'freshness stamp MISSING' : `freshness stamp STALE ${String(age)}d > ${String(STAMP_MAX_AGE_DAYS)}d (last full-green ${stamp.date})`
    console.log(`[prepush] RUN FULL typecheck — ${why} — 强制全量【不拆】（mainline-split-1130 分档）`)
    // 直跑不套外层闸：build.ts 自己进闸（ownerCommand 钉聚合命令 = full-typecheck 档
    // tHard=12952s，不受 258s 热档杀），且 typecheck 声明为阶段链（门间 yieldStage =
    // 释放→回队列→再取，re-acquire 重写 owner.json → floor-tier 计时复位）。
    // 套外层闸 = 嵌套直通 → yield 失效 → 单段持续持闸 → 地板红 ~10 分钟必被杀。
    const result = spawnSync(pnpm, [...prefix, 'run', 'typecheck'], { cwd, stdio: 'inherit' })
    if (result.error !== undefined) throw result.error
    const status = result.status ?? 1
    if (status === 0) {
      const date = todayLocalDate()
      if (writeStamp(date)) console.log(`[prepush] freshness stamp written: ${STAMP_PATH} (date=${date})`)
    } else {
      console.log(`[prepush] FULL typecheck exit ${String(status)} — 不盖戳，下次主线推送仍强制全量`)
    }
    return status
  }

  console.log(`[prepush] RUN typecheck:split — mainline checkout (gitDir=${detected.gitDir}; stamp=${stamp?.date} age=${String(age)}d ≤ ${String(STAMP_MAX_AGE_DAYS)}d)`)
  const result = spawnSync(pnpm, [...prefix, 'run', 'typecheck:split'], { cwd, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  return result.status ?? 1
}

if (import.meta.main) {
  process.exitCode = main()
}

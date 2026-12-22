/**
 * heavy-io-tiers — 分档有界阈值（heavy-io-timeslice-1220 P3，设计 §3.3）。
 *
 * 三档 × 四量的阈值表（**每一档都不能无上限**，用户 2026-12-20 原话）：
 *
 * | 档 | 单片上限 S | 时间片预算 N | 等锁 W | 执行期 P |
 * |---|---|---|---|---|
 * | daily（日常） | 0（未设） | 30s | 0（未设） | 0（未设） |
 * | transition（过渡） | 0（未设） | 120s | 0（未设） | 0（未设） |
 * | nightly（夜跑） | 0（未设） | 24h（≈不限） | 0（未设） | 0（未设） |
 *
 * 三条纪律（判据源见各字段注释）：
 * - **S 默认 0 = 不杀**：D2 已裁 B′「按族定限 + 先记账再定杀线」（回执
 *   `d2-shard-cap` note「Q15 按推荐」）——机制落码、起标线待分期 4 回填后另裁，
 *   `DSH_HEAVY_IO_SHARD_CAP_MS` 配了才生效；⛔ 不拿 nudge 258s 建议线当杀线
 *   （从「提示」变「杀」性质变了，§四 明写升级须另裁）。
 * - **W/P 默认 0 = 本期不读**：D3 已裁「先记账、零行为」（回执 `d3-bounds`
 *   Q14a/Q14b）——审计腿已在 P1 `recordWait`/`recordLease`，阈值字段只占位待标定。
 * - **内存准入不在本表**：地板 = `heavy-admit-floor-1124` 既有准入，⛔ 零改
 *   （本档边界明写不动地板任一判定与顺序）。
 *
 * 失败形态 = fail-open：档名读不到 / 未登记 → `daily`，阈值读不到 → 该档默认，
 * 不劣化也不越权（可用性评估 §七.4）。watchdog 族 tOp/tHard（`_TIER_*`）是另一
 * 套「赖锁兜底」账户，本模块不读不改。
 * @module @linxin666/deepseek-harness/scripts/heavy-io-tiers
 */

/** 运行档（设计 §3.3）。env 值同名；未登记值一律回落 daily。 */
export type HeavyIoRegime = 'daily' | 'transition' | 'nightly'

/** 一档的四个量（0 = 未设，语义见 `heavy-io-tiers.ts` 头注）。 */
export interface RegimeThresholds {
  /** 实际生效的档（未登记 env 值 = daily）。 */
  readonly regime: HeavyIoRegime
  /** 单片上限 S（ms）：>0 才强杀该片；0 = 未设 = 不杀（D2 先记账再定杀线）。 */
  readonly shardCapMs: number
  /** 流转分片窗口 N（ms）：连续持闸累计到此才让位；0 = 按片轮转（P2 回退语义）。 */
  readonly budgetMs: number
  /** 等锁上限 W（ms）：本期恒 0 = 不读（D3 零行为，审计在 P1 recordWait）。 */
  readonly waitCapMs: number
  /** 执行期上限 P（ms）：本期恒 0 = 不读（D3 零行为，审计在 P1 recordLease）。 */
  readonly leaseCapMs: number
}

/**
 * 三档默认阈值。数值口径 = 设计 §3.3 表 + §3.3「日常档 N 如 20–30s」；
 * nightly 的 24h 表示「不限/很大」（一轮夜跑的自然上限），不是完结死线。
 */
export const DEFAULT_REGIMES: Readonly<Record<HeavyIoRegime, Readonly<Omit<RegimeThresholds, 'regime'>>>> = {
  daily: { shardCapMs: 0, budgetMs: 30_000, waitCapMs: 0, leaseCapMs: 0 },
  transition: { shardCapMs: 0, budgetMs: 120_000, waitCapMs: 0, leaseCapMs: 0 },
  nightly: { shardCapMs: 0, budgetMs: 86_400_000, waitCapMs: 0, leaseCapMs: 0 },
}

/**
 * 读一个非负数值 env 覆盖（空串 / 非数 / 负值 → 档默认，fail-open）。
 * `0` 合法且有意义（S=0 不杀、N=0 按片轮转）。
 * @param raw - Raw env value (may be undefined).
 * @param fallback - Regime default.
 * @returns a non-negative finite number.
 */
function readNonNegative(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * 解析运行档：`DSH_HEAVY_IO_REGIME` ∈ daily|transition|nightly，其余一律 daily。
 * 刻意不用「未登记 → 报错」：fail-open 是本仓阈值读取的统一失败形态（§七.4）。
 * @param env - Environment of this process.
 * @returns the effective regime.
 */
export function resolveRegime(env: NodeJS.ProcessEnv): HeavyIoRegime {
  const raw = (env.DSH_HEAVY_IO_REGIME ?? '').trim().toLowerCase()
  return raw === 'transition' || raw === 'nightly' ? raw : 'daily'
}

/**
 * 解析当前档的四量阈值（env 覆盖 > 档默认）。
 * 覆盖面 = `DSH_HEAVY_IO_SHARD_CAP_MS`（S）与既有 `DSH_HEAVY_IO_TIMESLICE_BUDGET_MS`
 * （N，P2 已在用、语义不变）；W/P 本期不读（D3），无覆盖面。
 * @param env - Environment of this process.
 * @returns the effective thresholds for the resolved regime.
 */
export function resolveRegimeThresholds(env: NodeJS.ProcessEnv): RegimeThresholds {
  const regime = resolveRegime(env)
  const base = DEFAULT_REGIMES[regime]
  return {
    regime,
    shardCapMs: readNonNegative(env.DSH_HEAVY_IO_SHARD_CAP_MS, base.shardCapMs),
    budgetMs: readNonNegative(env.DSH_HEAVY_IO_TIMESLICE_BUDGET_MS, base.budgetMs),
    waitCapMs: base.waitCapMs,
    leaseCapMs: base.leaseCapMs,
  }
}

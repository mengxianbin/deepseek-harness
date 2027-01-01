/**
 * 主线分片 typecheck 驱动（mainline-split-1130 · 再拆版）。
 *
 * 大颗粒 typecheck 只在主线统一跑：worktree 推送跳过（见 `prepush-typecheck.ts`
 * 的 cwd 分流），主线推送跑本驱动。本驱动把 `pnpm run typecheck` 的门图拆成
 * **60 个串行量子**：
 *   1. contract 展开 13 步（失败即停）——Host Typert 单量子（原子，1102.9MB = 天花板）
 *      → Host 引用编译 6 组 → Client 引用编译 6 组（`tsc -b <组内 refs>`，
 *      builder 自动先建依赖闭包；组间共享依赖第二组起走 buildinfo 暖）；
 *   2. Host 根程序 33 分片（web-e2e×3 / pkg-tests×25 / scripts-misc×5，各自独立
 *      `tsc -b tsconfig.split.<family>.<n>.json`；2026-12-03 B 案二轮 BUDGET 100
 *      重装箱，判据源 = 用户 Q1 选 B「继续缩片」）；
 *   3. Client 根程序 14 分片（`tsconfig.split.client.<n>.json`；Client 聚合是
 *      include 型配置可切，原单片 1201 文件冷峰模型 2.35GB 是隐藏大头）。
 *
 * 冷峰模型（include 驱动形态，tsc -p 口径）：**peak ≈ 623MB + 1.44MB × 解析文件数**，
 * 故每片目标 ≤100 解析文件（tsc -p ≈ 0.77GB）；**有机 `tsc -b` 形态另高一档**
 * （2026-12-02 首跑 1.23–1.77GB @ ≤305 文件；2026-12-03 一轮 BUDGET 145 冷跑
 * 1.23–1.52GB @ ≤223 → 二轮 BUDGET 100 再压，对齐 1228.8MB over-budget 红线）；
 * references 组形态另算（暖峰实测很小）。
 *
 * 杀窗依据（floor-tier 实证）：地板红下单量子持续持闸 ~540–630s 必被杀
 * （+129s degrade → +300s 杀），量子间 `yieldStage` 重置计时——故**单量子估冷
 * 必须 < ~500s（25% 裕量）**。引用分组的估冷用两点拟合
 * `冷时长 ≈ 2.50s × 新增项目 + 0.444s × 新增文件`（host-src 1963s/377 项目/2294
 * 文件、client-src 1783s/254 项目/2582 文件 联立），分组 = 增量均衡贪心
 * （单 ref 闭包升序装箱 + 新增文件/项目双封顶 500/90、500/60）→ host 最大
 * ≈405s、client ≈363s；纯文件模型 428/344s、纯项目模型上界 469/421s，三模型
 * 均 <500s。
 *
 * 每片独立进程、堆帽对齐生产 6144、闸内串行；每片记录峰值内存实测（PowerShell
 * 事中轮询 `Get-Process … PeakWorkingSet64`，方法漂移见下方 PEAK_RUNNER 注释）。
 *
 * 闸语义与 `build.ts --scope typecheck` 同源：进闸一次、片间 `yieldStage`
 * （释放 → 公平回队 → 再取），owner.json 的 command 固定为 `pnpm run typecheck`
 * ——看门狗 `_tier_family` 据此判 `full-typecheck` 档（T_op 6476s）。若把
 * `typecheck:split` 本身写进 owner.json，带冒号形会落热档 T_hard=258s 被误杀
 * （build-watchdog.py `_tier_family` 注记的 2026-11-29 kill-audit 实证）。
 *
 * 消费侧（auto-build-check-split-1201，2026-12-02）：`runSplitQuanta(lease)` 导出
 * ——`scripts/build.ts --scope check-split`（auto-build check 面）持自己的闸租约复用
 * 同一套量子执行语义；本文件 main() 的直跑形态与 gate 命令串零改。
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { memorySnapshot, recordDie } from './die-log.ts'
import { enterHeavyIoGate } from './heavy-io-gate.ts'
import type { HeavyIoLease } from './heavy-io-gate.ts'

const require = createRequire(import.meta.url)
let typescriptModule: typeof import('typescript') | undefined

/**
 * typescript 编译器模块的惰性句柄（buildband-0101 处置①）。
 *
 * 本文件顶层不再 `import ts from 'typescript'`：`scripts/build.ts --scope check-split`
 * 的父进程 import 本文件的 `runSplitQuanta`，而编译器模块 40-70MB 常驻正是树峰
 * 求和的父进程半边大头。规划（buildQuanta 的 tsconfig 解析）整体挪进一次性
 * `--emit-quanta` 子进程，父进程全程不触达本句柄；`build:lib` 路径
 * （compile-referenced-projects 顶层已静态 import ts）经 ESM→CJS 互操作与 require
 * 同一模块实例，首触即命中其缓存、零额外加载。
 * @returns typescript 模块命名空间（进程内单例）。
 */
function compilerApi(): typeof import('typescript') {
  if (typescriptModule === undefined) {
    typescriptModule = require('typescript') as typeof import('typescript')
  }
  return typescriptModule
}

/**
 * Host 分片配置全集（仓根）；**数组顺序 = 串行执行顺序**，是分片量子的单一事实源。
 *
 * 命名 scheme：`tsconfig.split.<family>.<n>.json`，family ∈ web-e2e|pkg-tests|
 * scripts-misc，n = 族内执行序（1-based）——文件名即可还原族与序号（spec 按族
 * 分组）。片数由 `scripts/gen-slices.ts` 按「include 条目装箱、BUDGET 100 / HARD_BUDGET
 * 155 解析文件、装不下开新片（片数自动）」产出：web-e2e×3 / pkg-tests×35 /
 * scripts-misc×8 = 46（+ CLIENT_SLICE_CONFIGS 15 = 61 片；2026-12-03 B 案二轮 47 片
 * → 同日三轮局部细化：用户裁「局部细化超线14片」——冷峰超 1228.8MB 的 14 片按
 * 文件粒度对半拆出 pkg.26-35 / misc.6-8 / client.15，33 绿片零接触
 * （拆法 = scripts/split-over.ts：gen 表种子+非 tests 字面共用，glob 展开逐文件装箱）；
 * 语义残余靠 AUGMENTATION_SEEDS 补种 + absorb 连跑收敛（见 spec 文件级断言）。
 * → 同日四轮：用户裁「按1150全压」——r3 冷峰 ≥1150 的 35 片再对半 →
 * 96 片（web-e2e×5 / pkg-tests×59 / scripts-misc×15 + client×17；工作线 1150 =
 * 1200 目标 − ±10 实测波动 − ~50 升级增长余量；方差实测 9/9 片内极差 max 19.1MB）。
 * → 同日五轮：r4 冷峰 ≥1150 残余 19 片再对半 → 115 片（pkg-tests×70 /
 * scripts-misc×22 + client×18；读数 = .tmp/peak-r4.log，裁定「先 save merge，
 * 再继续 r5」2026-12-05）。
 */
export const HOST_SLICE_CONFIGS = [
  'tsconfig.split.web-e2e.1.json',
  'tsconfig.split.web-e2e.2.json',
  'tsconfig.split.web-e2e.3.json',
  'tsconfig.split.web-e2e.4.json',
  'tsconfig.split.web-e2e.5.json',
  'tsconfig.split.pkg-tests.1.json',
  'tsconfig.split.pkg-tests.2.json',
  'tsconfig.split.pkg-tests.3.json',
  'tsconfig.split.pkg-tests.4.json',
  'tsconfig.split.pkg-tests.5.json',
  'tsconfig.split.pkg-tests.6.json',
  'tsconfig.split.pkg-tests.7.json',
  'tsconfig.split.pkg-tests.8.json',
  'tsconfig.split.pkg-tests.9.json',
  'tsconfig.split.pkg-tests.10.json',
  'tsconfig.split.pkg-tests.11.json',
  'tsconfig.split.pkg-tests.12.json',
  'tsconfig.split.pkg-tests.13.json',
  'tsconfig.split.pkg-tests.14.json',
  'tsconfig.split.pkg-tests.15.json',
  'tsconfig.split.pkg-tests.16.json',
  'tsconfig.split.pkg-tests.17.json',
  'tsconfig.split.pkg-tests.18.json',
  'tsconfig.split.pkg-tests.19.json',
  'tsconfig.split.pkg-tests.20.json',
  'tsconfig.split.pkg-tests.21.json',
  'tsconfig.split.pkg-tests.22.json',
  'tsconfig.split.pkg-tests.23.json',
  'tsconfig.split.pkg-tests.24.json',
  'tsconfig.split.pkg-tests.25.json',
  'tsconfig.split.pkg-tests.26.json',
  'tsconfig.split.pkg-tests.27.json',
  'tsconfig.split.pkg-tests.28.json',
  'tsconfig.split.pkg-tests.29.json',
  'tsconfig.split.pkg-tests.30.json',
  'tsconfig.split.pkg-tests.31.json',
  'tsconfig.split.pkg-tests.32.json',
  'tsconfig.split.pkg-tests.33.json',
  'tsconfig.split.pkg-tests.34.json',
  'tsconfig.split.pkg-tests.35.json',
  'tsconfig.split.pkg-tests.36.json',
  'tsconfig.split.pkg-tests.37.json',
  'tsconfig.split.pkg-tests.38.json',
  'tsconfig.split.pkg-tests.39.json',
  'tsconfig.split.pkg-tests.40.json',
  'tsconfig.split.pkg-tests.41.json',
  'tsconfig.split.pkg-tests.42.json',
  'tsconfig.split.pkg-tests.43.json',
  'tsconfig.split.pkg-tests.44.json',
  'tsconfig.split.pkg-tests.45.json',
  'tsconfig.split.pkg-tests.46.json',
  'tsconfig.split.pkg-tests.47.json',
  'tsconfig.split.pkg-tests.48.json',
  'tsconfig.split.pkg-tests.49.json',
  'tsconfig.split.pkg-tests.50.json',
  'tsconfig.split.pkg-tests.51.json',
  'tsconfig.split.pkg-tests.52.json',
  'tsconfig.split.pkg-tests.53.json',
  'tsconfig.split.pkg-tests.54.json',
  'tsconfig.split.pkg-tests.55.json',
  'tsconfig.split.pkg-tests.56.json',
  'tsconfig.split.pkg-tests.57.json',
  'tsconfig.split.pkg-tests.58.json',
  'tsconfig.split.pkg-tests.59.json',
  'tsconfig.split.pkg-tests.60.json',
  'tsconfig.split.pkg-tests.61.json',
  'tsconfig.split.pkg-tests.62.json',
  'tsconfig.split.pkg-tests.63.json',
  'tsconfig.split.pkg-tests.64.json',
  'tsconfig.split.pkg-tests.65.json',
  'tsconfig.split.pkg-tests.66.json',
  'tsconfig.split.pkg-tests.67.json',
  'tsconfig.split.pkg-tests.68.json',
  'tsconfig.split.pkg-tests.69.json',
  'tsconfig.split.pkg-tests.70.json',
  'tsconfig.split.scripts-misc.1.json',
  'tsconfig.split.scripts-misc.2.json',
  'tsconfig.split.scripts-misc.3.json',
  'tsconfig.split.scripts-misc.4.json',
  'tsconfig.split.scripts-misc.5.json',
  'tsconfig.split.scripts-misc.6.json',
  'tsconfig.split.scripts-misc.7.json',
  'tsconfig.split.scripts-misc.8.json',
  'tsconfig.split.scripts-misc.9.json',
  'tsconfig.split.scripts-misc.10.json',
  'tsconfig.split.scripts-misc.11.json',
  'tsconfig.split.scripts-misc.12.json',
  'tsconfig.split.scripts-misc.13.json',
  'tsconfig.split.scripts-misc.14.json',
  'tsconfig.split.scripts-misc.15.json',
  'tsconfig.split.scripts-misc.16.json',
  'tsconfig.split.scripts-misc.17.json',
  'tsconfig.split.scripts-misc.18.json',
  'tsconfig.split.scripts-misc.19.json',
  'tsconfig.split.scripts-misc.20.json',
  'tsconfig.split.scripts-misc.21.json',
  'tsconfig.split.scripts-misc.22.json',
  'tsconfig.split.web-e2e.6.json',
  'tsconfig.split.web-e2e.7.json',
  'tsconfig.split.web-e2e.8.json',
  'tsconfig.split.web-e2e.9.json',
  'tsconfig.split.web-e2e.10.json',
  'tsconfig.split.pkg-tests.71.json',
  'tsconfig.split.pkg-tests.72.json',
  'tsconfig.split.pkg-tests.73.json',
  'tsconfig.split.pkg-tests.74.json',
  'tsconfig.split.pkg-tests.75.json',
  'tsconfig.split.pkg-tests.76.json',
  'tsconfig.split.pkg-tests.77.json',
  'tsconfig.split.pkg-tests.78.json',
  'tsconfig.split.pkg-tests.79.json',
  'tsconfig.split.pkg-tests.80.json',
  'tsconfig.split.pkg-tests.81.json',
  'tsconfig.split.pkg-tests.82.json',
  'tsconfig.split.pkg-tests.83.json',
  'tsconfig.split.pkg-tests.84.json',
  'tsconfig.split.pkg-tests.85.json',
  'tsconfig.split.pkg-tests.86.json',
  'tsconfig.split.pkg-tests.87.json',
  'tsconfig.split.pkg-tests.88.json',
  'tsconfig.split.pkg-tests.89.json',
  'tsconfig.split.pkg-tests.90.json',
  'tsconfig.split.pkg-tests.91.json',
  'tsconfig.split.pkg-tests.92.json',
  'tsconfig.split.pkg-tests.93.json',
  'tsconfig.split.pkg-tests.94.json',
  'tsconfig.split.pkg-tests.95.json',
  'tsconfig.split.pkg-tests.96.json',
  'tsconfig.split.pkg-tests.97.json',
  'tsconfig.split.pkg-tests.98.json',
  'tsconfig.split.pkg-tests.99.json',
  'tsconfig.split.pkg-tests.100.json',
  'tsconfig.split.pkg-tests.101.json',
  'tsconfig.split.pkg-tests.102.json',
  'tsconfig.split.pkg-tests.103.json',
  'tsconfig.split.pkg-tests.104.json',
  'tsconfig.split.pkg-tests.105.json',
  'tsconfig.split.pkg-tests.106.json',
  'tsconfig.split.pkg-tests.107.json',
  'tsconfig.split.pkg-tests.108.json',
  'tsconfig.split.pkg-tests.109.json',
  'tsconfig.split.pkg-tests.110.json',
  'tsconfig.split.pkg-tests.111.json',
  'tsconfig.split.pkg-tests.112.json',
  'tsconfig.split.pkg-tests.113.json',
  'tsconfig.split.pkg-tests.114.json',
  'tsconfig.split.pkg-tests.115.json',
  'tsconfig.split.pkg-tests.116.json',
  'tsconfig.split.pkg-tests.117.json',
  'tsconfig.split.pkg-tests.118.json',
  'tsconfig.split.pkg-tests.119.json',
  'tsconfig.split.pkg-tests.120.json',
  'tsconfig.split.pkg-tests.121.json',
  'tsconfig.split.pkg-tests.122.json',
  'tsconfig.split.pkg-tests.123.json',
  'tsconfig.split.pkg-tests.124.json',
  'tsconfig.split.pkg-tests.125.json',
  'tsconfig.split.pkg-tests.126.json',
  'tsconfig.split.pkg-tests.127.json',
  'tsconfig.split.pkg-tests.128.json',
  'tsconfig.split.pkg-tests.129.json',
  'tsconfig.split.pkg-tests.130.json',
  'tsconfig.split.pkg-tests.131.json',
  'tsconfig.split.pkg-tests.132.json',
  'tsconfig.split.pkg-tests.133.json',
  'tsconfig.split.pkg-tests.134.json',
  'tsconfig.split.pkg-tests.135.json',
  'tsconfig.split.pkg-tests.136.json',
  'tsconfig.split.pkg-tests.137.json',
  'tsconfig.split.pkg-tests.138.json',
  'tsconfig.split.pkg-tests.139.json',
  'tsconfig.split.pkg-tests.140.json',
  'tsconfig.split.scripts-misc.23.json',
  'tsconfig.split.scripts-misc.24.json',
  'tsconfig.split.scripts-misc.25.json',
  'tsconfig.split.scripts-misc.26.json',
  'tsconfig.split.scripts-misc.27.json',
  'tsconfig.split.scripts-misc.28.json',
  'tsconfig.split.scripts-misc.29.json',
  'tsconfig.split.scripts-misc.30.json',
  'tsconfig.split.scripts-misc.31.json',
  'tsconfig.split.scripts-misc.32.json',
  'tsconfig.split.scripts-misc.33.json',
  'tsconfig.split.scripts-misc.34.json',
  'tsconfig.split.scripts-misc.35.json',
  'tsconfig.split.scripts-misc.36.json',
  'tsconfig.split.scripts-misc.37.json',
  'tsconfig.split.scripts-misc.38.json',
  'tsconfig.split.scripts-misc.39.json',
  'tsconfig.split.scripts-misc.40.json',
  'tsconfig.split.scripts-misc.41.json',
  'tsconfig.split.scripts-misc.42.json',
  'tsconfig.split.scripts-misc.43.json',
  'tsconfig.split.scripts-misc.44.json',
] as const

/** Client 根程序分片（`tsconfig.client.json` 为 include 型，可切）；×18（二轮 14 → 三轮 +client.15 → 四轮 +client.16-17 → 五轮 +client.18）。 */
export const CLIENT_SLICE_CONFIGS = [
  'tsconfig.split.client.1.json',
  'tsconfig.split.client.2.json',
  'tsconfig.split.client.3.json',
  'tsconfig.split.client.4.json',
  'tsconfig.split.client.5.json',
  'tsconfig.split.client.6.json',
  'tsconfig.split.client.7.json',
  'tsconfig.split.client.8.json',
  'tsconfig.split.client.9.json',
  'tsconfig.split.client.10.json',
  'tsconfig.split.client.11.json',
  'tsconfig.split.client.12.json',
  'tsconfig.split.client.13.json',
  'tsconfig.split.client.14.json',
  'tsconfig.split.client.15.json',
  'tsconfig.split.client.16.json',
  'tsconfig.split.client.17.json',
  'tsconfig.split.client.18.json',
  'tsconfig.split.client.19.json',
  'tsconfig.split.client.20.json',
  'tsconfig.split.client.21.json',
  'tsconfig.split.client.22.json',
  'tsconfig.split.client.23.json',
  'tsconfig.split.client.24.json',
  'tsconfig.split.client.25.json',
  'tsconfig.split.client.26.json',
  'tsconfig.split.client.27.json',
] as const

/** 盘面 `tsconfig.split.*.json` 应有的全集（spec 孤儿断言 = 盘面 == 本列表）。 */
export const SLICE_CONFIGS: readonly string[] = [...HOST_SLICE_CONFIGS, ...CLIENT_SLICE_CONFIGS]

/** Host 分片族标识。 */
export type HostSliceFamily = 'web-e2e' | 'pkg-tests' | 'scripts-misc'

/** 分片族标识（含 client 分片族）。 */
export type SliceFamily = HostSliceFamily | 'client'

/**
 * 从分片配置文件名还原族（文件名即分区声明）。
 * @param config - `tsconfig.split.<family>.<n>.json` 形的配置名。
 * @returns 族标识。
 * @throws If 配置名不符合命名 scheme。
 */
export function sliceFamily(config: string): SliceFamily {
  const matched = /^tsconfig\.split\.(.+)\.\d+\.json$/.exec(config)
  const family = matched?.[1]
  if (family === 'web-e2e' || family === 'pkg-tests' || family === 'scripts-misc' || family === 'client') return family
  throw new Error(`typecheck-split: 分片配置名不符合 scheme（tsconfig.split.<family>.<n>.json）: ${config}`)
}

/**
 * `tsconfig.host.json` 的一条 include 归入哪一族。
 *
 * 分区必须与三份分片配置的 `include` 一一对应（漂移由 `typecheck-split.spec.ts`
 * 断言，机检挂载）：`apps/web/` 与 `snapshots/` 是 web e2e 族；`scripts/` 与
 * `website/` 是 scripts+杂族；其余（`packages/**` 的包测试、`apps/**` 非 web 的
 * 应用测试、`benchmarks/**`）归包测试族。
 * @param entry - `tsconfig.host.json` 中的一条 include 条目（仓库根相对）。
 * @returns 该条目所属分片族。
 */
export function hostSliceFamily(entry: string): HostSliceFamily {
  if (entry.startsWith('apps/web/') || entry.startsWith('snapshots/')) return 'web-e2e'
  if (entry.startsWith('scripts/') || entry.startsWith('website/')) return 'scripts-misc'
  return 'pkg-tests'
}

/** 一个串行量子：一片独立 tsc 进程（或一步 contract 编译）。 */
interface SplitQuantum {
  readonly id: string
  readonly label: string
  readonly display: string
  readonly command: string
  readonly args: readonly string[]
  /** 该量子失败后是否仍继续（分片彼此独立，可全部跑完再汇总）。 */
  readonly independent: boolean
}

/** 一片的实测结果。 */
interface PeakReading {
  readonly exitCode: number
  /** 事中轮询 `Get-Process … PeakWorkingSet64` 的高水位（字节）。 */
  readonly peakPoll: number
  /** 事后直读 `Start-Process -PassThru | Wait-Process → $p.PeakWorkingSet64`（字节；0 = 本机读空）。 */
  readonly peakPost: number
}

/**
 * 峰值量子执行器（PowerShell）。
 *
 * 方法漂移留证：任务书原话形态 `Start-Process -PassThru | Wait-Process →
 * $p.PeakWorkingSet64` 在本机 pwsh 7.7.0 **事后读空**（属性存在 `long
 * PeakWorkingSet64 {get;}`，但进程退出后句柄查询权限不足 → 返回空/抛错），
 * 而 `ExitCode` 正常可读。故改为**事中轮询**同一指标 `PeakWorkingSet64`
 * （单调高水位，10ms 采样），并已用独立的 `--require` 预载
 * `process.resourceUsage().maxRSS` 交叉验证：两法同值 455.8 MB（400MB 持有负载
 * 实测，`.tmp/peak-verify.ps1`）。事后直读值一并记录（0 记为 `-`），作为方法
 * 漂移的原始留证。
 *
 * 用 `ProcessStartInfo.ArgumentList`（.NET 自动逐参数转义）而非
 * `Start-Process -ArgumentList`（数组 join 不加引号，含空格路径会断）。
 */
const PEAK_RUNNER_PS = [
  "$ErrorActionPreference = 'Continue'",
  '$spec = Get-Content -Raw -LiteralPath $env:DSH_SPLIT_SPEC | ConvertFrom-Json',
  '$psi = [System.Diagnostics.ProcessStartInfo]::new()',
  '$psi.FileName = $spec.command',
  'foreach ($a in $spec.args) { [void]$psi.ArgumentList.Add([string]$a) }',
  '$psi.UseShellExecute = $false',
  '$psi.CreateNoWindow = $true',
  '$psi.WorkingDirectory = $spec.cwd',
  '$p = [System.Diagnostics.Process]::Start($psi)',
  '$max = [long]0',
  'while (-not $p.HasExited) {',
  '  try { $g = Get-Process -Id $p.Id -ErrorAction Stop; $v = [long]$g.PeakWorkingSet64; if ($v -gt $max) { $max = $v } } catch {}',
  '  Start-Sleep -Milliseconds 10',
  '}',
  '$p.WaitForExit()',
  '$post = [long]0',
  'try { $post = [long]$p.PeakWorkingSet64 } catch { $post = 0 }',
  '$result = [ordered]@{ exitCode = [int]$p.ExitCode; peakPoll = $max; peakPost = $post }',
  'ConvertTo-Json -InputObject $result | Set-Content -LiteralPath $env:DSH_SPLIT_RESULT -Encoding utf8',
  'exit [int]$p.ExitCode',
].join('\n')

/** 仓库根（本脚本的 `scripts/` 上一级）。 */
const root = resolve(import.meta.dirname, '..')

/** `.tmp/typecheck-split/` 下的 spec/result 落点（`.tmp/` 已 gitignore）。 */
const scratchDir = resolve(root, '.tmp', 'typecheck-split')

/**
 * 串行跑一个量子并读峰值。
 * @param quantum - 要执行的量子。
 * @returns 退出码与两法峰值读数。
 * @throws If PowerShell 无法启动或 result 文件不可读（响亮失败，不静默降级）。
 */
async function runPeakQuantum(quantum: SplitQuantum): Promise<PeakReading> {
  mkdirSync(scratchDir, { recursive: true })
  const slug = quantum.id.replace(/[^a-zA-Z0-9._-]/g, '-')
  const specFile = resolve(scratchDir, `${slug}.spec.json`)
  const resultFile = resolve(scratchDir, `${slug}.result.json`)
  writeFileSync(specFile, JSON.stringify({
    command: quantum.command,
    args: [...quantum.args],
    cwd: root,
  }), 'utf8')
  const encoded = Buffer.from(PEAK_RUNNER_PS, 'utf16le').toString('base64')
  const exit = await new Promise<number>((finish, fail) => {
    const child: ChildProcess = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, DSH_SPLIT_SPEC: specFile, DSH_SPLIT_RESULT: resultFile },
    })
    child.once('error', fail)
    child.once('close', (code) => {
      finish(code ?? 1)
    })
  })
  if (!existsSync(resultFile)) {
    throw new Error(`typecheck-split: ${quantum.id} left no peak result (pwsh exit ${String(exit)}); the runner must write ${resultFile}`)
  }
  const reading = JSON.parse(readFileSync(resultFile, 'utf8')) as Partial<PeakReading>
  return {
    exitCode: typeof reading.exitCode === 'number' ? reading.exitCode : exit,
    peakPoll: typeof reading.peakPoll === 'number' ? reading.peakPoll : 0,
    peakPost: typeof reading.peakPost === 'number' ? reading.peakPost : 0,
  }
}

/** contract 引用分组的双封顶（增量均衡贪心；实算依据见文件头注释）。 */
const REF_GROUP_TARGETS: Record<'host' | 'client', { readonly files: number; readonly projects: number }> = {
  host: { files: 500, projects: 90 },
  client: { files: 500, projects: 60 },
}

/** 项目引用图的一个节点。 */
interface RefProject {
  readonly config: string
  readonly deps: Set<string>
  /** 该配置自身程序的根文件数（惰性解析，进程内缓存）。 */
  files: number
}

/** 引用图缓存（一次 typecheck:split 运行内共享）。 */
const refProjects = new Map<string, RefProject>()

/** 引用字符串（聚合配置里 `path`，相对仓根）→ 配置绝对路径。 */
function refConfigPath(repositoryRoot: string, ref: string): string {
  return ref.endsWith('.json') ? resolve(repositoryRoot, ref) : resolve(repositoryRoot, ref, 'tsconfig.json')
}

/**
 * 加载一个项目引用节点（递归展开其 references）。
 * 引用路径恒相对**所在配置文件**的目录（相对仓根解析会串到别的检出，2026-12-01
 * 实测多算 46 个幻影项目）；先入缓存再递归，环引用不无限递归。
 * @param configPath - 配置绝对路径。
 * @returns 节点；配置读不出（不存在/非法）时为 null。
 */
function loadRefProject(configPath: string): RefProject | null {
  const cached = refProjects.get(configPath)
  if (cached !== undefined) return cached
  const ts = compilerApi()
  const loaded = ts.readConfigFile(configPath, file => ts.sys.readFile(file))
  if (loaded.error !== undefined) return null
  const references = (loaded.config as { references?: ReadonlyArray<{ path: string }> }).references
  const project: RefProject = { config: configPath, deps: new Set(), files: 0 }
  refProjects.set(configPath, project)
  const base = dirname(configPath)
  for (const reference of references ?? []) {
    const childPath = reference.path.endsWith('.json')
      ? resolve(base, reference.path)
      : resolve(base, reference.path, 'tsconfig.json')
    const child = loadRefProject(childPath)
    if (child !== null) project.deps.add(child.config)
  }
  return project
}

/** 一个配置的自身根文件数（惰性解析一次）。 */
function projectFiles(configPath: string): number {
  const project = refProjects.get(configPath)
  if (project === undefined) return 0
  if (project.files <= 0) {
    const ts = compilerApi()
    const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => {},
    })
    project.files = Math.max(parsed?.fileNames.length ?? 0, 0)
  }
  return project.files
}

/** 从若干配置出发的依赖闭包（含自身）。 */
function refClosure(start: Iterable<string>): Set<string> {
  const closure = new Set<string>()
  const stack = [...start]
  while (stack.length > 0) {
    const config = stack.pop() as string
    if (closure.has(config)) continue
    closure.add(config)
    const project = refProjects.get(config)
    if (project !== undefined) for (const dep of project.deps) stack.push(dep)
  }
  return closure
}

/**
 * 把一个聚合的项目引用列表分成若干组（**增量均衡贪心**）。
 *
 * 口径（与 `.tmp/probe-refgroup2.ts` 实算同源）：冷态下第 k 组的增量 = 该组闭包
 * − 前面各组闭包并集；首组承担全额冷闭包，所以按「单 ref 闭包**升序**装箱」让小
 * 闭包先冷跑，并对**新增文件数**与**新增项目数**双封顶（纯文件模型与纯项目模型
 * 的上界都得压进 500s 杀窗）。返回组序 = 执行序。
 * @param repositoryRoot - 仓库根。
 * @param face - `host` 或 `client`，决定双封顶取值。
 * @param refs - 聚合配置 step args 里 `-b` 之后的引用路径列表（原样回填）。
 * @returns 分组后的引用路径列表（保持输入字符串原样，可直接拼回 tsc args）。
 */
export function groupReferences(repositoryRoot: string, face: 'host' | 'client', refs: readonly string[]): string[][] {
  const target = REF_GROUP_TARGETS[face]
  const entries = refs.map((ref, index) => {
    const config = refConfigPath(repositoryRoot, ref)
    return { ref, index, config: loadRefProject(config) === null ? null : config }
  })
  const order = entries.map(entry => ({ entry, single: entry.config === null ? 0 : projectFilesOfClosure(entry.config) }))
  // 升序：小闭包先冷跑；平手按输入原序（稳定排序 → 分组可复现）
  order.sort((a, b) => a.single - b.single || a.entry.index - b.entry.index)

  const groups: string[][] = []
  const built = new Set<string>()
  let remaining = order
  while (remaining.length > 0) {
    const group: string[] = []
    const groupClosure = new Set<string>()
    let incFiles = 0
    let incProjects = 0
    const kept: typeof remaining = []
    for (const { entry } of remaining) {
      const closure = entry.config === null ? new Set<string>() : refClosure([entry.config])
      let addFiles = 0
      let addProjects = 0
      for (const config of closure) {
        if (built.has(config) || groupClosure.has(config)) continue
        addFiles += projectFiles(config)
        addProjects += 1
      }
      if (group.length > 0 && (incFiles + addFiles > target.files || incProjects + addProjects > target.projects)) {
        kept.push({ entry, single: 0 })
        continue
      }
      group.push(entry.ref)
      incFiles += addFiles
      incProjects += addProjects
      for (const config of closure) groupClosure.add(config)
    }
    groups.push(group)
    for (const config of groupClosure) built.add(config)
    remaining = kept
  }
  return groups
}

/** 单 ref 的闭包文件数（贪心排序键）。 */
function projectFilesOfClosure(config: string): number {
  let files = 0
  for (const configPath of refClosure([config])) files += projectFiles(configPath)
  return files
}

/**
 * 组装串行量子序列：contract 展开（Typert → Host 引用 N 组 → Client 引用 N 组，
 * 失败即停）→ Host 14 分片 + Client 5 分片（彼此独立，跑完汇总）。
 * @param repositoryRoot - 仓库根。
 * @returns 按执行顺序排列的量子。
 */
async function buildQuanta(repositoryRoot: string): Promise<SplitQuantum[]> {
  // buildband-0101 处置①：contractSteps 的顶层 import 曾与本文件 `import ts` 一起把
  // compile-referenced-projects 全图（含编译器常驻）拉进一切 import 本文件的进程；
  // 规划只发生在 `--emit-quanta` 子进程与 `--list-quanta` 诊断口，改惰性装载。
  const { contractSteps } = await import('./compile-referenced-projects.ts')
  const tscPath = fileURLToPath(import.meta.resolve('typescript/bin/tsc'))
  const contract: SplitQuantum[] = []
  for (const step of contractSteps(repositoryRoot, 'all')) {
    if (step.id !== 'host-src' && step.id !== 'client-src') {
      contract.push({
        id: step.id,
        label: step.label,
        display: step.displayCommand,
        command: step.command,
        args: step.args,
        independent: false,
      })
      continue
    }
    // 引用编译分组量子：step args 形如 [...heap, tsc, '-b', ...refs]，按 '-b' 拆出
    // 参考路径列表再分组（每组仍是 `tsc -b <组内 refs>`，builder 自建依赖闭包）。
    const bIndex = step.args.indexOf('-b')
    if (bIndex < 0) throw new Error(`typecheck-split: ${step.id} 的 args 缺 -b 段，无法拆引用列表`)
    const prefix = step.args.slice(0, bIndex + 1)
    const refs = step.args.slice(bIndex + 1)
    const face = step.id === 'host-src' ? 'host' : 'client'
    const groups = groupReferences(repositoryRoot, face, refs)
    groups.forEach((group, index) => {
      contract.push({
        id: `${step.id}-g${String(index + 1)}`,
        label: `${step.label} refs group ${String(index + 1)}/${String(groups.length)}`,
        display: `tsc -b <${face} refs group ${String(index + 1)}/${String(groups.length)}>`,
        command: step.command,
        args: [...prefix, ...group],
        independent: false,
      })
    })
  }
  const hostSlices: SplitQuantum[] = HOST_SLICE_CONFIGS.map(config => ({
    id: `host-${config.replace(/^tsconfig\.split\./, '').replace(/\.json$/, '').replace(/\./g, '-')}`,
    label: `host slice ${config}`,
    display: `tsc -b ${config}`,
    command: process.execPath,
    args: ['--max-old-space-size=3072', tscPath, '-b', config],
    independent: true,
  }))
  const clientSlices: SplitQuantum[] = CLIENT_SLICE_CONFIGS.map(config => ({
    id: `client-${config.replace(/^tsconfig\.split\.client\./, '').replace(/\.json$/, '')}`,
    label: `client slice ${config}`,
    display: `tsc -b ${config}`,
    command: process.execPath,
    args: ['--max-old-space-size=3072', tscPath, '-b', config],
    independent: true,
  }))
  return [...contract, ...hostSlices, ...clientSlices]
}

/** 一片的表行。 */
interface PeakRow {
  readonly id: string
  readonly display: string
  readonly exitCode: number
  readonly peakPoll: number
  readonly peakPost: number
}

/**
 * 一次性规划子进程（buildband-0101 处置① · 甲案）：`buildQuanta` 的 tsconfig 解析
 * （typescript 模块常驻 40-70MB + 聚合/引用全量 include 展开的瞬时堆）整体挪进本
 * 文件的 `--emit-quanta` 子进程——子进程算完 quanta JSON 即退出，不进量子峰值窗
 * （探针树峰求和 = 父 + pwsh 采样器 + 在跑 tsc 片，规划子进程在首片前消亡）；
 * 父进程（`build.ts --scope check-split`）全程不加载 typescript 与
 * compile-referenced-projects。子进程同步等待（非 detached、不逃记账），stderr
 * 直通可见、非零退出与坏 JSON 皆响亮抛错。
 * @returns 按执行顺序排列的量子（与旧 in-process buildQuanta 同一产出）。
 * @throws If the planner process fails to start, exits non-zero, or emits unparsable JSON.
 */
export async function planQuanta(): Promise<SplitQuantum[]> {
  const child = spawn(
    process.execPath,
    [...process.execArgv, fileURLToPath(import.meta.url), '--emit-quanta'],
    { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
  )
  let stdout = ''
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => { stdout += chunk })
  const exit = await new Promise<number>((finish, fail) => {
    child.once('error', fail)
    child.once('close', code => finish(code ?? 1))
  })
  if (exit !== 0) {
    throw new Error(`typecheck-split: quanta planner exited with ${String(exit)} (--emit-quanta)`)
  }
  try {
    return JSON.parse(stdout) as SplitQuantum[]
  } catch (error) {
    throw new Error(`typecheck-split: quanta planner emitted unparsable JSON: ${(error as Error).message}`)
  }
}

/**
 * 跑完整的串行量子序列（**闸租约由调用方持有**——消费侧接线，auto-build-check-split-1201）：
 * 逐量子 START/END 行 + 片间 `yieldStage`（释放 → 公平回队 → 再取）+ 收尾峰值表。
 *
 * `scripts/build.ts --scope check-split` 复用本跑器：build.ts 自己进闸拿 lease（sink
 * 自持路径），量子间 yield 在该 lease 上做——与本文件 main() 的直跑形态同一套执行语义，
 * 只是 owner/家族由调用方的入口命令决定。lease 为 undefined（透传/CI/`DSH_HEAVY_IO=0`）
 * 时量子照跑但不回队，与既有直跑透传行为一致。
 * @param lease - 调用方已持有的闸租约；undefined = 透传态（量子间不回队）。
 * @returns 首个非零量子退出码；全部绿 = 0。
 */
export async function runSplitQuanta(lease: HeavyIoLease | undefined): Promise<number> {
  const quanta = await planQuanta()
  const rows: PeakRow[] = []
  let firstFailed = 0
  const startedAt = Date.now()
  let stop = false
  let index = 0
  for (const quantum of quanta) {
    if (stop) break
    index += 1
    if (index > 1 && lease !== undefined) await lease.yieldStage(quantum.display)
    const tag = `[typecheck:split] ${String(index)}/${String(quanta.length)} ${quantum.id}`
    const stamp = (): string => new Date().toISOString()
    console.log(`${tag} START ${stamp()} :: ${quantum.display}`)
    let reading: PeakReading
    try {
      reading = await runPeakQuantum(quantum)
    } catch (error) {
      console.log(`${tag} END ${stamp()} :: runner-error ${(error as Error).message}`)
      rows.push({ id: quantum.id, display: quantum.display, exitCode: 127, peakPoll: 0, peakPost: 0 })
      if (!quantum.independent) stop = true
      else if (firstFailed === 0) firstFailed = 127
      continue
    }
    rows.push({
      id: quantum.id,
      display: quantum.display,
      exitCode: reading.exitCode,
      peakPoll: reading.peakPoll,
      peakPost: reading.peakPost,
    })
    console.log(
      `${tag} END ${stamp()} :: exit=${String(reading.exitCode)}`
      + ` peakPoll=${formatMb(reading.peakPoll)} peakPost=${reading.peakPost === 0 ? '-' : formatMb(reading.peakPost)}`,
    )
    if (reading.exitCode !== 0) {
      if (!quantum.independent) stop = true
      else if (firstFailed === 0) firstFailed = reading.exitCode
    }
  }
  printPeakTable(rows, startedAt)
  return firstFailed
}

async function main(): Promise<number> {
  const lease: HeavyIoLease | undefined = await enterHeavyIoGate('pnpm run typecheck:split', process.env, {
    declared: true,
    staged: true,
    // 家族钉死（design §六）：owner.json 写 `pnpm run typecheck`（无冒号形），
    // 看门狗判 full-typecheck 档；写 `typecheck:split` 会落热档 T_hard=258s 被杀。
    ownerCommand: 'pnpm run typecheck',
  })
  const onSignal = (signal: NodeJS.Signals): void => {
    const { freeMb, floorMb } = memorySnapshot(process.env)
    recordDie(process.env, 'exit', 'pnpm run typecheck:split', { path: 'killed', signal, freeMb, floorMb })
    void (lease?.release('被杀') ?? Promise.resolve()).finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : 143)
    })
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    return await runSplitQuanta(lease)
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await lease?.release()
  }
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

/** 预算红灯线：任一量子 peakPoll 超 1.2GiB（=1228.8MiB，同值两单位；裁定红线口径以 1228.8MB 为准）即告警（2026-12-02 用户裁定「靠红灯抓超预期、告警更具体」）。 */
const OVER_BUDGET_BYTES = 1288490188

/**
 * 打印峰值表（验收 ③：每片峰值内存实测入仓的原始读数来源）。
 *
 * 预算红灯（2026-12-02）：peakPoll > 1.2GiB（1228.8MiB）的行末尾追加 ` ⚠ over-budget`，
 * 表尾多打一行 `[typecheck:split] over-budget: <id>=<peak> …`，并同步
 * `recordDie` 落一条可 grep 告警行（复用 die-log 既有落点，不新造文件）。
 * 纯打印/记账层，不动执行语义。
 * @param rows - 各片读数。
 * @param startedAt - 起始 epoch ms（算总时长）。
 */
function printPeakTable(rows: readonly PeakRow[], startedAt: number): void {
  const seconds = Math.round((Date.now() - startedAt) / 1000)
  console.log(`[typecheck:split] peak table (measured ${new Date().toISOString()}, wall ${String(seconds)}s)`)
  console.log('[typecheck:split] | slice | display | exit | peakPoll | peakPost |')
  for (const row of rows) {
    const overBudget = row.peakPoll > OVER_BUDGET_BYTES ? ' ⚠ over-budget' : ''
    console.log(
      `[typecheck:split] | ${row.id} | ${row.display} | ${String(row.exitCode)}`
      + ` | ${formatMb(row.peakPoll)} | ${row.peakPost === 0 ? '-' : formatMb(row.peakPost)} |${overBudget}`,
    )
  }
  const over = rows.filter(row => row.peakPoll > OVER_BUDGET_BYTES)
  if (over.length > 0) {
    console.log(
      `[typecheck:split] over-budget: ${over.map(row => `${row.id}=${formatMb(row.peakPoll)}`).join(' ')}`
      + ` (limit ${formatMb(OVER_BUDGET_BYTES)})`,
    )
    const { freeMb, floorMb } = memorySnapshot(process.env)
    recordDie(process.env, 'exit', 'pnpm run typecheck:split', {
      path: 'over-budget',
      limitBytes: String(OVER_BUDGET_BYTES),
      over: over.map(row => `${row.id}=${String(row.peakPoll)}`).join(';'),
      freeMb,
      floorMb,
    })
  }
  const worst = rows.reduce((peak, row) => Math.max(peak, row.peakPoll), 0)
  console.log(`[typecheck:split] peakPoll max = ${formatMb(worst)}; peakPost '-' = 事后读空（方法漂移，见 scripts/typecheck-split.ts PEAK_RUNNER）`)
}

if (import.meta.main) {
  // ⚠️ 规划两口不得在顶层 await 里直接等 buildQuanta（buildband-0101 实测红）：
  // 本文件作入口时，顶层 await 会把本文件的模块求值挂起；buildQuanta 动态 import 的
  // compile-referenced-projects 又静态 import 本文件（groupReferences 环边）——动态
  // import 等本文件求值完成、本文件求值等动态 import，互等且无 I/O → 事件排空，以
  // "unsettled top-level await" 早退（0 输出）。故先让模块求值完成、再发射规划续体：
  // 彼时本文件已 evaluated，环边直接命中缓存（quantaForMode 环边在 build:lib 同步面，
  // 不改他方）。
  if (process.argv.includes('--emit-quanta')) {
    buildQuanta(root).then(
      (quanta) => { process.stdout.write(JSON.stringify(quanta)) },
      (error) => { console.error(error); process.exitCode = 1 },
    )
  // 只读自检口：列出量子序列（id | display | args 数 | independent），不进闸不执行。
  } else if (process.argv.includes('--list-quanta')) {
    buildQuanta(root).then(
      (quanta) => {
        for (const quantum of quanta) {
          console.log(
            `${quantum.id} | ${quantum.display} | args=${String(quantum.args.length)}`
            + ` | independent=${String(quantum.independent)}`,
          )
        }
      },
      (error) => { console.error(error); process.exitCode = 1 },
    )
  } else {
    try {
      process.exitCode = await main()
    } catch (error) {
      const { freeMb, floorMb } = memorySnapshot(process.env)
      recordDie(process.env, 'exit', 'pnpm run typecheck:split', {
        path: 'normal',
        exitCode: 1,
        error: (error as Error).message,
        freeMb,
        floorMb,
      })
      throw error
    }
  }
}

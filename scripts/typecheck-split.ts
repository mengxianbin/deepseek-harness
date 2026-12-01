/**
 * 主线分片 typecheck 驱动（mainline-split-1130）。
 *
 * 大颗粒 typecheck 只在主线统一跑：worktree 推送跳过（见 `prepush-typecheck.ts`
 * 的 cwd 分流），主线推送跑本驱动。本驱动把 `pnpm run typecheck` 的门图拆成
 * 串行量子——contract 三步（Typert → Host 包编译 → Client 包编译）之后，把 Host
 * 根程序（3134 文件，4GB 堆 OOM 实证）按 include 切成三族各自独立 `tsc -b` 进程，
 * Client 根程序单列一片不切（1201 文件，非 OOM 主因；三族名 apps/web e2e·包测试·
 * scripts+杂 对应的是 Host 根程序的 include 分区）。
 *
 * 每片独立进程、堆帽对齐生产 6144、闸内串行；每片记录峰值内存实测（PowerShell
 * 事中轮询 `Get-Process … PeakWorkingSet64`，方法漂移见下方 PEAK_RUNNER 注释）。
 *
 * 闸语义与 `build.ts --scope typecheck` 同源：进闸一次、片间 `yieldStage`
 * （释放 → 公平回队 → 再取），owner.json 的 command 固定为 `pnpm run typecheck`
 * ——看门狗 `_tier_family` 据此判 `full-typecheck` 档（T_op 6476s）。若把
 * `typecheck:split` 本身写进 owner.json，带冒号形会落热档 T_hard=258s 被误杀
 * （build-watchdog.py `_tier_family` 注记的 2026-11-29 kill-audit 实证）。
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { aggregateBuildArgs, contractSteps } from './compile-referenced-projects.ts'
import type { LibraryStep } from './compile-referenced-projects.ts'
import { memorySnapshot, recordDie } from './die-log.ts'
import { enterHeavyIoGate } from './heavy-io-gate.ts'
import type { HeavyIoLease } from './heavy-io-gate.ts'

/** 三族分片配置（仓根）；顺序即串行执行顺序。 */
export const HOST_SLICE_CONFIGS = [
  'tsconfig.split.web-e2e.json',
  'tsconfig.split.pkg-tests.json',
  'tsconfig.split.scripts-misc.json',
] as const

/** 分片族标识。 */
export type HostSliceFamily = 'web-e2e' | 'pkg-tests' | 'scripts-misc'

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
    child.once('close', code => finish(code ?? 1))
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

/**
 * 组装串行量子序列：contract 三步（失败即停）→ Host 三族分片 + Client 根程序（彼此独立，跑完汇总）。
 * @param repositoryRoot - 仓库根。
 * @returns 按执行顺序排列的量子。
 */
function buildQuanta(repositoryRoot: string): SplitQuantum[] {
  const tscPath = fileURLToPath(import.meta.resolve('typescript/bin/tsc'))
  const contract: SplitQuantum[] = contractSteps(repositoryRoot, 'all').map((step: LibraryStep) => ({
    id: step.id,
    label: step.label,
    display: step.displayCommand,
    command: step.command,
    args: step.args,
    independent: false,
  }))
  const hostSlices: SplitQuantum[] = HOST_SLICE_CONFIGS.map(config => ({
    id: `host-${config.replace(/^tsconfig\.split\./, '').replace(/\.json$/, '')}`,
    label: `host slice ${config}`,
    display: `tsc -b ${config}`,
    command: process.execPath,
    args: ['--max-old-space-size=6144', tscPath, '-b', config],
    independent: true,
  }))
  const client: SplitQuantum = {
    id: 'client-check',
    label: 'client aggregate check',
    display: 'tsc -b tsconfig.client.json',
    command: process.execPath,
    args: aggregateBuildArgs('client'),
    independent: true,
  }
  return [...contract, ...hostSlices, client]
}

/** 一片的表行。 */
interface PeakRow {
  readonly id: string
  readonly display: string
  readonly exitCode: number
  readonly peakPoll: number
  readonly peakPost: number
}

async function main(): Promise<number> {
  const quanta = buildQuanta(root)
  const rows: PeakRow[] = []
  let firstFailed = 0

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

  const startedAt = Date.now()
  let stop = false
  try {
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
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await lease?.release()
  }

  printPeakTable(rows, startedAt)
  return firstFailed
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

/**
 * 打印峰值表（验收 ③：每片峰值内存实测入仓的原始读数来源）。
 * @param rows - 各片读数。
 * @param startedAt - 起始 epoch ms（算总时长）。
 */
function printPeakTable(rows: readonly PeakRow[], startedAt: number): void {
  const seconds = Math.round((Date.now() - startedAt) / 1000)
  console.log(`[typecheck:split] peak table (measured ${new Date().toISOString()}, wall ${String(seconds)}s)`)
  console.log('[typecheck:split] | slice | display | exit | peakPoll | peakPost |')
  for (const row of rows) {
    console.log(
      `[typecheck:split] | ${row.id} | ${row.display} | ${String(row.exitCode)}`
      + ` | ${formatMb(row.peakPoll)} | ${row.peakPost === 0 ? '-' : formatMb(row.peakPost)} |`,
    )
  }
  const worst = rows.reduce((peak, row) => Math.max(peak, row.peakPoll), 0)
  console.log(`[typecheck:split] peakPoll max = ${formatMb(worst)}; peakPost '-' = 事后读空（方法漂移，见 scripts/typecheck-split.ts PEAK_RUNNER）`)
}

if (import.meta.main) {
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

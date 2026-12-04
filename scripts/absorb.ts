/**
 * TS6307 吸收循环（mainline-split-1130 腿2）。
 *
 * 用法：`pnpm exec tsx scripts/absorb.ts`
 *
 * 对每份 `tsconfig.split.<f>.json`：循环（≤5 轮）spawn 子 tsc（`node
 * --max-old-space-size=6144 <repo>/node_modules/typescript/bin/tsc -b <cfg>`），
 * 解析 `error TS6307: File '<path>' is not listed` → 绝对路径转仓相对 → 并入该片
 * `include`（去重，重写 JSON 配置：配置无注释，直接 `JSON.stringify(cfg, null, 2)`）
 * → 下一轮；无新 6307 即收敛，最后一轮输出 = 残余错误记录。车引文件
 * `scripts/typecheck-split-vehicle.ts` 也由本脚本加入每片 include。
 *
 * **exclude 面守卫（2026-12-01 实证补丁）**：`tsconfig.host.json` 的 exclude
 * （尤其 `packages/client/<pkg>/src/**`）优先于 include——把这类文件加进 include 永不
 * 生效（下一轮照样 6307 = 死循环），且客户端面源码会拖进 jsx/css/隐式 any 错误。
 * 故：① 6307 文件命中 host exclude → 跳过不吸收（记 `excludedSkipped`）；
 * ② 已在 include 里却仍 6307 的文件 = exclude 挡住 → 从 include 移除（自愈，
 * 记 `exblocked`）。
 *
 * 闸礼仪（照抄 scripts/typecheck-split.ts main()）：整个循环进一次重 IO 闸
 * （declared+staged，ownerCommand 固定 `pnpm run typecheck` 无冒号形——带冒号会落
 * 看门狗热档被杀），子 tsc 直跑不各自进闸，结束 release()。**每次子 tsc 之前
 * （首跑除外）`lease.yieldStage(...)`**——照官方驱动的量子间语义：释放 → 公平回队
 * → 地板绿再取。实证动机（2026-12-01）：build-watchdog floor-tier 会在持闸期地板
 * 持续红 ~7-10 分钟时杀整棵持有者树（kill-audit 两次实证），长持 = 必死；yieldStage
 * 把每次持闸压缩到「单轮 tsc」，等地板时进程只是排队者（看门狗只杀持有者）。
 *
 * 输出：每片轮次/吸收清单/残余错误码统计 → stdout；完整轮次输出落
 * `.tmp/absorb-<family>-round<N>.log`；机读汇总 `.tmp/absorb-report.json`。
 * 退出码：全部收敛且最后一轮 exit=0 → 0，否则 1（残余需人工分析）。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { CLIENT_SLICE_CONFIGS, HOST_SLICE_CONFIGS } from './typecheck-split.ts'
import { enterHeavyIoGate } from './heavy-io-gate.ts'
import type { HeavyIoLease } from './heavy-io-gate.ts'

const root = resolve(import.meta.dirname, '..')
const scratchDir = resolve(root, '.tmp')
/** 19 片（mainline-split-1130 再拆版）：host 14 片带车引、client 5 片不带。 */
const SLICES: ReadonlyArray<readonly [config: string, withVehicle: boolean]> = [
  ...HOST_SLICE_CONFIGS.map(config => [config, true] as const),
  ...CLIENT_SLICE_CONFIGS.map(config => [config, false] as const),
]
const VEHICLE = 'scripts/typecheck-split-vehicle.ts'
const MAX_ROUNDS = 5

/** 一份分片配置的吸收结果。 */
interface SliceResult {
  readonly family: string
  readonly config: string
  readonly rounds: number
  readonly includeEntries: number
  /** 展开后的根文件数（ts.getParsedCommandLineOfConfigFile）。 */
  readonly rootFiles: number
  readonly added: string[]
  /** 命中 host exclude、按设计跳过（include 它永不生效）的 6307 文件。 */
  readonly excludedSkipped: string[]
  /** 已在 include 却被 exclude 挡住 → 本脚本移除（自愈）的文件。 */
  readonly exblocked: string[]
  readonly converged: boolean
  readonly finalExit: number
  /** 最后一轮的错误码统计（TS6307 已收敛则不含 6307）。 */
  readonly residualCodes: Record<string, number>
}

function readSliceConfig(configName: string): Record<string, unknown> {
  const loaded = ts.readConfigFile(resolve(root, configName), ts.sys.readFile)
  if (loaded.error) {
    throw new Error(`${configName}: ${ts.flattenDiagnosticMessageText(loaded.error.messageText, '\n')}`)
  }
  return loaded.config as Record<string, unknown>
}

function writeSliceConfig(configName: string, cfg: Record<string, unknown>): void {
  // 分片配置无注释（生成产物），可直接整体重写。
  writeFileSync(resolve(root, configName), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8')
}

/** 跑一片的子 tsc（直跑，不各自进闸），收集 stdout+stderr。 */
async function runTsc(configName: string): Promise<{ code: number; out: string }> {
  const tscPath = fileURLToPath(import.meta.resolve('typescript/bin/tsc'))
  return new Promise((finish, fail) => {
    const child = spawn(
      process.execPath,
      ['--max-old-space-size=6144', tscPath, '-b', configName],
      { cwd: root, env: process.env },
    )
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { out += chunk })
    child.stderr.on('data', (chunk: string) => { out += chunk })
    child.once('error', fail)
    child.once('close', code => finish({ code: code ?? 1, out }))
  })
}

/** 从 tsc 输出提取 TS6307 文件（绝对路径转仓相对 posix 形）。 */
function parseTs6307(out: string): string[] {
  const files = new Set<string>()
  for (const match of out.matchAll(/error TS6307: File '([^']+)' is not listed/g)) {
    const matched = match[1]
    if (matched === undefined) continue
    let file = matched
    if (isAbsolute(file)) file = relative(root, file)
    files.add(file.split('\\').join('/'))
  }
  return [...files]
}

/** tsc 输出按错误码统计。 */
function countErrorCodes(out: string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const match of out.matchAll(/error (TS\d+):/g)) {
    const code = match[1]
    if (code === undefined) continue
    counts[code] = (counts[code] ?? 0) + 1
  }
  return counts
}

/** host exclude 的 glob → 正则（`**` / `*` / `?`，按 posix 路径段匹配）。 */
function globToRegExp(glob: string): RegExp {
  let source = ''
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i]
    if (char === undefined) continue
    if (char === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          source += '(?:.*/)?'
          i += 2
        } else {
          source += '.*'
          i += 1
        }
      } else {
        source += '[^/]*'
      }
    } else if (char === '?') {
      source += '[^/]'
    } else if ('.+^${}()|[]\\'.includes(char)) {
      source += `\\${char}`
    } else {
      source += char
    }
  }
  return new RegExp(`^${source}$`)
}

/** 一份分片配置自己的 exclude 匹配器（吸收禁入面：include 它永不生效）。 */
function excludeMatchersOf(exclude: unknown): RegExp[] {
  if (!Array.isArray(exclude)) return []
  return (exclude as string[]).map(globToRegExp)
}

/** 一份配置展开后的根文件数（含 extends 解析）。 */
function countRootFiles(configName: string): number {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    resolve(root, configName),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  )
  return parsed?.fileNames.length ?? -1
}

async function absorbSlice(
  configName: string,
  withVehicle: boolean,
  lease: HeavyIoLease | undefined,
  runIndex: { value: number },
): Promise<SliceResult> {
  const slug = configName.replace(/^tsconfig\.split\./, '').replace(/\.json$/, '')
  const cfg = readSliceConfig(configName)
  const matchers = excludeMatchersOf(cfg.exclude)
  const isExcluded = (file: string): boolean => matchers.some(pattern => pattern.test(file))
  let include = Array.isArray(cfg.include) ? [...(cfg.include as string[])] : []
  if (withVehicle && !include.includes(VEHICLE)) {
    include.push(VEHICLE)
    cfg.include = include
    writeSliceConfig(configName, cfg)
  }

  const added: string[] = []
  const excludedSkipped = new Set<string>()
  const exblocked = new Set<string>()
  let rounds = 0
  let converged = false
  let finalExit = 1
  let finalOut = ''
  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    rounds = round
    // 量子间闸语义（首跑除外）：释放 → 公平回队 → 地板绿再取，压缩单次持闸时长。
    if (runIndex.value > 0 && lease !== undefined) {
      await lease.yieldStage(`tsc -b ${configName} round ${String(round)}`)
    }
    runIndex.value += 1
    const { code, out } = await runTsc(configName)
    writeFileSync(resolve(scratchDir, `absorb-${slug}-round${String(round)}.log`), out, 'utf8')
    finalExit = code
    finalOut = out
    const files = parseTs6307(out)
    const fresh = files.filter(file => !include.includes(file))
    const skipped = fresh.filter(isExcluded)
    const toAdd = fresh.filter(file => !isExcluded(file))
    // 在 include 里却仍 6307 = exclude 挡住（include 不生效）→ 移除自愈。
    const blocked = files.filter(file => include.includes(file))
    if (toAdd.length === 0 && blocked.length === 0) {
      converged = true
      console.log(
        `[absorb] ${slug} round ${String(round)}: 吸收收敛（exit=${String(code)}）`
        + ` exclude 跳过 ${String(skipped.length)} 条；残余错误码 ${JSON.stringify(countErrorCodes(out))}`,
      )
      break
    }
    for (const file of skipped) excludedSkipped.add(file)
    for (const file of blocked) exblocked.add(file)
    include = include.filter(file => !blocked.includes(file))
    include.push(...toAdd)
    added.push(...toAdd)
    cfg.include = include
    writeSliceConfig(configName, cfg)
    console.log(
      `[absorb] ${slug} round ${String(round)}: exit=${String(code)} 新增 ${String(toAdd.length)} 条`
      + ` 移除 exclude 挡住 ${String(blocked.length)} 条 → include=${String(include.length)}`
      + (toAdd.length > 0 ? `：${toAdd.join(', ')}` : ''),
    )
  }
  if (!converged) {
    console.log(`[absorb] ${slug}: 达到 ${String(MAX_ROUNDS)} 轮上限未收敛，需人工处理`)
  }
  return {
    family: slug,
    config: configName,
    rounds,
    includeEntries: include.length,
    rootFiles: countRootFiles(configName),
    added,
    excludedSkipped: [...excludedSkipped],
    exblocked: [...exblocked],
    converged,
    finalExit,
    residualCodes: countErrorCodes(finalOut),
  }
}

async function main(): Promise<number> {
  mkdirSync(scratchDir, { recursive: true })

  // 闸礼仪：整个吸收循环进一次闸（ownerCommand 无冒号形），子 tsc 直跑不各自进闸。
  const lease: HeavyIoLease | undefined = await enterHeavyIoGate('pnpm run typecheck:split', process.env, {
    declared: true,
    staged: true,
    ownerCommand: 'pnpm run typecheck',
  })
  const onSignal = (signal: NodeJS.Signals): void => {
    void (lease?.release('被杀') ?? Promise.resolve()).finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : 143)
    })
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  const results: SliceResult[] = []
  const runIndex = { value: 0 }
  try {
    for (const [configName, withVehicle] of SLICES) {
      results.push(await absorbSlice(configName, withVehicle, lease, runIndex))
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await lease?.release()
  }

  writeFileSync(resolve(scratchDir, 'absorb-report.json'), `${JSON.stringify(results, null, 2)}\n`, 'utf8')
  console.log('[absorb] ===== 汇总 =====')
  let failed = false
  for (const result of results) {
    const status = result.converged && result.finalExit === 0 ? 'GREEN' : 'RED'
    if (status === 'RED') failed = true
    console.log(
      `[absorb] ${result.family}: ${status} rounds=${String(result.rounds)}`
      + ` include=${String(result.includeEntries)} 条 rootFiles=${String(result.rootFiles)}`
      + ` 吸收=${String(result.added.length)} 条 exclude跳过=${String(result.excludedSkipped.length)}`
      + ` 自愈移除=${String(result.exblocked.length)} finalExit=${String(result.finalExit)}`
      + ` 残余=${JSON.stringify(result.residualCodes)}`,
    )
  }
  console.log('[absorb] 报告 → .tmp/absorb-report.json；各轮输出 → .tmp/absorb-<family>-round<N>.log')
  return failed ? 1 : 0
}

if (import.meta.main) {
  process.exitCode = await main()
}

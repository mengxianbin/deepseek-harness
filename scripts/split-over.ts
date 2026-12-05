/**
 * 四轮按 1150 工作线全压（2026-12-03 用户裁「按1150全压」）· v2。
 *
 * 背景：方差实测（9/9 冷跑，`.tmp/variance-report.json`）片内极差 max 19.1MB =
 * 波动带 ≈ ±10MB；工作线 1150 = 1200 目标 − ±10 波动 − ~50 升级增长余量。
 * 四轮范围 = r3 冷峰全表 ≥1150 的 35 片（`.tmp/peak-r3.log`）；<1150 的 26 片零接触。
 *
 * v1 教训：① 细化过的单文件测试被当「字面=共用」→ 拆不薄；② 单 glob 占池 >50%
 * 时贪心对半必然失衡。v2 口径：
 *   - **共用（两半都留）** = gen 表该片种子（AUGMENTATION_SEEDS 抽取）∪
 *     非 /tests/ 字面条目（车引、scripts 单文件、absorb 补种路径字面等，体积极小）；
 *   - **池** = 其余一切，**glob 全展开成仓相对文件**（单文件粒度 = 最大均衡）；
 *   - 池按文件粒度贪心对半（largest-first 装轻箱，原序恢复）；
 *   - 输出保持原 include 顺序（种子仍在首位 = 胜者定律程序序）。
 *
 * spec 安全：条目字面消失走 ② 的文件级回退（union ⊇ filesOfEntry 照过）；
 * 车引字面在两半（④）；盘面 == 导出列表由 driver 补条目保证（⑥）。
 *
 * 用法：`pnpm exec tsx scripts/split-over.ts`（幂等保护：新片存在即抛）；
 * `splitSlice(config)` 导出供 `gen-slices.ts --incremental` 超硬停线局部再拆复用
 * （gen-slices-incremental-1204；单片语义与 CLI 全量路径同一函数）。
 */
import { existsSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import ts from 'typescript'

const root = resolve(import.meta.dirname, '..')

/** 四轮 ≥1150 工作线 35 片（读数 = .tmp/peak-r3.log；裁定「按1150全压」2026-12-03）。
 * 历史：首跑撞 misc.2 pool 0（旧共用规则对再拆失效）→ 修规则；二跑发现 include 重复
 * 条目在输出按出现次数相乘（client.14: 109→47+122）→ 修三处（include 去重 / 按文件
 * 装箱 / 输出 seen 去重）后回滚全量重跑本表。 */
const TARGETS = [
  // web-e2e（≥1150：1=1196.4 / 2=1191.1）→ 新 .4/.5
  'tsconfig.split.web-e2e.1.json',
  'tsconfig.split.web-e2e.2.json',
  // pkg-tests（≥1150 共 24 片）→ 新 .36-.59
  'tsconfig.split.pkg-tests.1.json',
  'tsconfig.split.pkg-tests.2.json',
  'tsconfig.split.pkg-tests.4.json',
  'tsconfig.split.pkg-tests.5.json',
  'tsconfig.split.pkg-tests.7.json',
  'tsconfig.split.pkg-tests.10.json',
  'tsconfig.split.pkg-tests.12.json',
  'tsconfig.split.pkg-tests.13.json',
  'tsconfig.split.pkg-tests.14.json',
  'tsconfig.split.pkg-tests.16.json',
  'tsconfig.split.pkg-tests.17.json',
  'tsconfig.split.pkg-tests.19.json',
  'tsconfig.split.pkg-tests.20.json',
  'tsconfig.split.pkg-tests.21.json',
  'tsconfig.split.pkg-tests.22.json',
  'tsconfig.split.pkg-tests.23.json',
  'tsconfig.split.pkg-tests.24.json',
  'tsconfig.split.pkg-tests.26.json',
  'tsconfig.split.pkg-tests.29.json',
  'tsconfig.split.pkg-tests.30.json',
  'tsconfig.split.pkg-tests.31.json',
  'tsconfig.split.pkg-tests.32.json',
  'tsconfig.split.pkg-tests.34.json',
  'tsconfig.split.pkg-tests.35.json',
  // scripts-misc（≥1150 共 7 片）→ 新 .9-.15
  'tsconfig.split.scripts-misc.2.json',
  'tsconfig.split.scripts-misc.3.json',
  'tsconfig.split.scripts-misc.4.json',
  'tsconfig.split.scripts-misc.5.json',
  'tsconfig.split.scripts-misc.6.json',
  'tsconfig.split.scripts-misc.7.json',
  'tsconfig.split.scripts-misc.8.json',
  // client（≥1150：9=1152.8 / 14=1179.6）→ 新 .16/.17
  'tsconfig.split.client.9.json',
  'tsconfig.split.client.14.json',
]

const isGlob = (entry: string) => /[*?[\]]/.test(entry)
const isTestsPath = (entry: string) => entry.includes('/tests/')

/** 从 gen-slices.ts 抽该片种子集（行扫，只认路径前缀的引号串，注释里的引号不误收）。 */
function genSeeds(configName: string): Set<string> {
  const src = readFileSync(resolve(root, 'scripts/gen-slices.ts'), 'utf8')
  const key = `'${configName}':`
  const at = src.indexOf(key)
  if (at < 0) return new Set()
  // 从键行本身起扫（单行数组的种子在键行上）；含 '],' 即止（单行键行自身即止，
  // 多行键在收口行止）——v1 的 slice(1) 会跳过单行键 = loop.spec 漏判。
  const lines = src.slice(at).split('\n')
  const seeds = new Set<string>()
  for (const line of lines) {
    for (const m of line.matchAll(/'((?:packages|scripts|apps|website|benchmarks|snapshots)\/[^']*)'/g)) {
      const seed = m[1]
      if (seed !== undefined) seeds.add(seed)
    }
    if (line.includes('],')) break
  }
  return seeds
}

/** 一条 include 在该片配置语义下解析出的仓相对文件（/ 分隔）。 */
function resolvedFiles(configName: string, entry: string): string[] {
  const loaded = ts.readConfigFile(resolve(root, configName), f => ts.sys.readFile(f))
  if (loaded.error) throw new Error(`${configName}: ${String(loaded.error.messageText)}`)
  const parsed = ts.parseJsonConfigFileContent(
    { ...(loaded.config as object), include: [entry] },
    ts.sys,
    root,
    undefined,
    resolve(root, configName),
  )
  return [...new Set(parsed.fileNames.map(f => relative(root, f).replace(/\\/g, '/')))]
}

function nextNumber(family: string): number {
  const esc = family.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')
  const re = new RegExp(`^tsconfig\\.split\\.${esc}\\.(\\d+)\\.json$`)
  let max = 0
  for (const name of readdirSync(root)) {
    const m = name.match(re)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return max + 1
}

export interface SplitResult {
  /** 新拆出的片配置名。 */
  readonly newName: string
  /** 与 CLI 同款的报告行。 */
  readonly line: string
}

/**
 * 就地拆半一片分片配置（单片函数；CLI 全量路径 = 逐 TARGETS 调用本函数，
 * `gen-slices.ts --incremental` 超硬停线时复用同一函数）。拆法与四轮版逐字一致，
 * 另补两半 buildinfo 删除（对齐 gen-slices writeSlice 失效硬化：改配置即删根
 * buildinfo，杜绝陈旧 up-to-date 假绿）。
 * @param configName - 被拆的分片配置名（仓根相对）。
 * @returns 新片名 + CLI 同款报告行。
 * @throws 目标不存在 / pool < 2 / 新片已存在（幂等保护）。
 */
export function splitSlice(configName: string): SplitResult {
  if (!existsSync(resolve(root, configName))) throw new Error(`missing ${configName}`)
  const family = configName.replace(/^tsconfig\.split\./, '').replace(/\.\d+\.json$/, '')
  const cfg = JSON.parse(readFileSync(resolve(root, configName), 'utf8')) as { include: string[]; [k: string]: unknown }
  // include 可能含重复条目（absorb 补种撞已有路径）——不去重会在输出按出现次数相乘
  // （实测 client.14 109 条 → 47+122 条）。
  const include = [...new Set(cfg.include)]
  const seeds = genSeeds(configName)

  // 四轮规则修正：三轮「非 /tests/ 字面=共用」在**再拆**时失效——三轮已把 glob 展开成
  // 字面量，misc 族内容文件（scripts/website，无 /tests/ 段）全被误护 → pool=0 崩。
  // 共用 = gen 表种子 ∪ 车引 ∪ 非 glob 的 .d.ts 增广根（css.d.ts 等 side-effect 根
  // 必须两半都在）；其余字面量（含展开的内容 .ts）进池——include 根切开不丢覆盖
  // （被 import 的文件自动拉入程序），红了由 absorb 按需回补（种子已镜像进 gen 表）。
  const isShared = (e: string) =>
    seeds.has(e)
    || e === 'scripts/typecheck-split-vehicle.ts'
    || (e.endsWith('.d.ts') && !isGlob(e) && !isTestsPath(e))

  // 池项（带来源条目，供输出时按原位展开）
  type Item = { origin: string; file: string }
  const pool: Item[] = []
  for (const e of include) {
    if (isShared(e)) continue
    if (isGlob(e)) {
      for (const f of resolvedFiles(configName, e)) pool.push({ origin: e, file: f })
    } else {
      pool.push({ origin: e, file: e })
    }
  }
  if (pool.length < 2) throw new Error(`${configName}: pool ${pool.length} < 2`)

  // 逐文件装轻箱（权重全 1 → 两半 ±1 完美均衡；大 glob 自动对半，不再原子化）
  const binOf = new Map<string, 'A' | 'B'>()
  let sizeA = 0
  let sizeB = 0
  const byOrigin = new Map<string, string[]>()
  for (const it of pool) {
    const arr = byOrigin.get(it.origin) ?? []
    arr.push(it.file)
    byOrigin.set(it.origin, arr)
  }
  const origins = [...byOrigin.keys()]
  const originWeight = new Map(origins.map(o => [o, (byOrigin.get(o) as string[]).length] as const))
  const sortedOrigins = [...origins].sort((a, b) => (originWeight.get(b) as number) - (originWeight.get(a) as number))
  for (const o of sortedOrigins) {
    for (const f of byOrigin.get(o) as string[]) {
      if (binOf.has(f)) continue // 同文件跨 glob 来源只装一次（键 = 文件，不带来源）
      if (sizeA <= sizeB) {
        binOf.set(f, 'A')
        sizeA += 1
      } else {
        binOf.set(f, 'B')
        sizeB += 1
      }
    }
  }

  // 按原 include 顺序输出（种子/共用在前，来源聚组保持）；seen 去重 = 同文件被多个
  // 来源条目覆盖时只落一条（防输出内部重复）。
  const groupA: string[] = []
  const groupB: string[] = []
  const seenA = new Set<string>()
  const seenB = new Set<string>()
  const pushA = (x: string): void => { if (!seenA.has(x)) { seenA.add(x); groupA.push(x) } }
  const pushB = (x: string): void => { if (!seenB.has(x)) { seenB.add(x); groupB.push(x) } }
  for (const e of include) {
    if (isShared(e)) {
      pushA(e)
      pushB(e)
      continue
    }
    const files = byOrigin.get(e) ?? [e]
    const aFiles = files.filter(f => binOf.get(f) === 'A')
    const bFiles = files.filter(f => binOf.get(f) === 'B')
    // 展开文件按字典序（稳定），来源在原位
    for (const f of [...aFiles].sort()) pushA(f)
    for (const f of [...bFiles].sort()) pushB(f)
  }

  const newNumber = nextNumber(family)
  const newName = `tsconfig.split.${family}.${newNumber}.json`
  if (existsSync(resolve(root, newName))) throw new Error(`${newName} 已存在（幂等保护）`)

  writeFileSync(resolve(root, configName), `${JSON.stringify({ ...cfg, include: groupA }, null, 2)}\n`, 'utf8')
  writeFileSync(resolve(root, newName), `${JSON.stringify({ ...cfg, include: groupB }, null, 2)}\n`, 'utf8')
  // 失效硬化（对齐 gen-slices writeSlice：改配置即删根 buildinfo，杜绝陈旧 up-to-date 假绿）
  for (const written of [configName, newName]) {
    try { unlinkSync(resolve(root, written.replace(/\.json$/, '.tsbuildinfo'))) } catch { /* 不存在即无需清 */ }
  }

  const sharedCount = include.filter(isShared).length
  const line = `${configName} -> ${newName} | shared=${sharedCount} pool=${pool.length} | half ${groupA.length}/${groupB.length} entries (incl shared)`
  return { newName, line }
}

if (import.meta.main) {
  const report: string[] = []
  for (const configName of TARGETS) report.push(splitSlice(configName).line)
  console.log(report.join('\n'))
  console.log(`SPLIT_DONE ${TARGETS.length} targets`)
}

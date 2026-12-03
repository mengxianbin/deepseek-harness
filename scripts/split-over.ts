/**
 * 三轮局部细化（2026-12-03 用户裁「局部细化超线14片」）· v2。
 *
 * v1 教训：① 细化过的单文件测试被当「字面=共用」→ 拆不薄；② 单 glob 占池 >50%
 * 时贪心对半必然失衡。v2 口径：
 *   - **共用（两半都留）** = gen 表该片种子（AUGMENTATION_SEEDS 抽取）∪
 *     非 /tests/ 字面条目（车引、scripts 单文件等，体积极小）；
 *   - **池** = 其余一切，**glob 全展开成仓相对文件**（单文件粒度 = 最大均衡）；
 *   - 池按文件粒度贪心对半（largest-first 装轻箱，原序恢复）；
 *   - 输出保持原 include 顺序（种子仍在首位 = 胜者定律程序序）。
 *
 * spec 安全：条目字面消失走 ② 的文件级回退（union ⊇ filesOfEntry 照过）；
 * 车引字面在两半（④）；盘面 == 导出列表由 driver 补条目保证（⑥）。
 *
 * 用法：`pnpm exec tsx scripts/split-over.ts`（幂等保护：新片存在即抛）。
 */
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import ts from 'typescript'

const root = process.cwd()

/** 冷峰超线 14 片（limit 1228.8MB；读数 = .tmp/peak-r2.log）。 */
const TARGETS = [
  'tsconfig.split.pkg-tests.2.json',
  'tsconfig.split.pkg-tests.3.json',
  'tsconfig.split.pkg-tests.4.json',
  'tsconfig.split.pkg-tests.6.json',
  'tsconfig.split.pkg-tests.14.json',
  'tsconfig.split.pkg-tests.15.json',
  'tsconfig.split.pkg-tests.18.json',
  'tsconfig.split.pkg-tests.21.json',
  'tsconfig.split.pkg-tests.22.json',
  'tsconfig.split.pkg-tests.23.json',
  'tsconfig.split.scripts-misc.2.json',
  'tsconfig.split.scripts-misc.4.json',
  'tsconfig.split.scripts-misc.5.json',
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
      seeds.add(m[1])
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

const report: string[] = []
for (const configName of TARGETS) {
  if (!existsSync(configName)) throw new Error(`missing ${configName}`)
  const family = configName.replace(/^tsconfig\.split\./, '').replace(/\.\d+\.json$/, '')
  const cfg = JSON.parse(readFileSync(configName, 'utf8')) as { include: string[]; [k: string]: unknown }
  const include = cfg.include
  const seeds = genSeeds(configName)

  const isShared = (e: string) => seeds.has(e) || (!isGlob(e) && !isTestsPath(e))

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
      if (sizeA <= sizeB) {
        binOf.set(`${o}\u0000${f}`, 'A')
        sizeA += 1
      } else {
        binOf.set(`${o}\u0000${f}`, 'B')
        sizeB += 1
      }
    }
  }

  // 按原 include 顺序输出（种子/共用在前，来源聚组保持）
  const groupA: string[] = []
  const groupB: string[] = []
  for (const e of include) {
    if (isShared(e)) {
      groupA.push(e)
      groupB.push(e)
      continue
    }
    const files = byOrigin.get(e) ?? [e]
    const aFiles = files.filter(f => binOf.get(`${e}\u0000${f}`) === 'A')
    const bFiles = files.filter(f => binOf.get(`${e}\u0000${f}`) === 'B')
    // 展开文件按字典序（稳定），来源在原位
    if (aFiles.length > 0) groupA.push(...[...aFiles].sort())
    if (bFiles.length > 0) groupB.push(...[...bFiles].sort())
  }

  const newNumber = nextNumber(family)
  const newName = `tsconfig.split.${family}.${newNumber}.json`
  if (existsSync(newName)) throw new Error(`${newName} 已存在（幂等保护）`)

  writeFileSync(configName, `${JSON.stringify({ ...cfg, include: groupA }, null, 2)}\n`, 'utf8')
  writeFileSync(newName, `${JSON.stringify({ ...cfg, include: groupB }, null, 2)}\n`, 'utf8')

  const sharedCount = include.filter(isShared).length
  report.push(
    `${configName} -> ${newName} | shared=${sharedCount} pool=${pool.length} | half ${groupA.length}/${groupB.length} entries (incl shared)`,
  )
}
console.log(report.join('\n'))
console.log(`SPLIT_DONE ${TARGETS.length} targets`)

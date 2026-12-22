/**
 * 分区漂移守卫（mainline-split-1130 · 再拆版 · 文件级断言）：`hostSliceFamily()` 的
 * 族归属、分片配置与盘面全集不漂移。
 *
 * 断言语义（2026-12-01 lead 批准的两处降级，源 = 单条目 >280 必须细化 glob）：
 *   ① `hostSliceFamily()` 三族 spot check（不变）；
 *   ② **文件级**：同族各片解析文件并集 ⊇ 该族 host include 条目的解析文件
 *      （吸收只增、细化只切，任何一条漏了本族就红）；**未被细化的条目仍保留
 *      entry 级断言**——原条目字符串至少字面出现在本族一片里（无洞即可；
 *      **2026-12-02 lead 裁定改判**：原「只出现在一片」让渡——吸收结构性
 *      重复不可避免（apps/web 共享 fixture 与 cli profile 互 import，装箱
 *      正确、吸收必拉 → ≥2 结构性），重复 = 合法吸收产物，双装只损效率不损
 *      正确性，无洞仍由 ②+③ 双层机检兜底，生成器丢条目照红）；
 *      细化过的条目不再字面出现，走文件级覆盖；
 *   ③ **文件级**：全部片解析文件并集 ⊇ host include 全集（无洞）。
 *      ⚠️ 本条红的处置：`scripts/<首字符>*.ts` 分桶与「按目录字面化」的细化只覆盖
 *      既有首字符/既有目录——**该红 = 仓内出现未分桶首字符的新文件、或细化后新增
 *      的目录/包，处置 = 重跑 `scripts/gen-slices.ts` 重新生成分片配置**（不是改断言）；
 *   ④ 车引文件在每片 host include 中；
 *   ⑤ 解析态：车引在每片 host 解析面、host 解析面不含（exclude 不得泄进片）；
 *   ⑥ **盘面 `tsconfig.split.*.json` 全集 == 导出列表**（无孤儿、无遗漏）；
 *   ⑦ client 5 片并集 ⊇ `tsconfig.client.json` include 解析全集（文件级）。
 * 跨片重叠不断言（吸收语义下合法：跨族吸收、车引进每片）。
 * 机检挂载指针 = `scripts/typecheck-split.ts` hostSliceFamily doc 注释。
 */
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import {
  CLIENT_SLICE_CONFIGS,
  HOST_SLICE_CONFIGS,
  SLICE_CONFIGS,
  hostSliceFamily,
  sliceFamily,
  type HostSliceFamily,
} from './typecheck-split.ts'

const root = resolve(import.meta.dirname, '..')

/** 车引文件（生成器写进每片 host include；吸收语义下必须显式在片里）。 */
const VEHICLE = 'scripts/typecheck-split-vehicle.ts'

const includeCache = new Map<string, string[]>()
const resolvedCache = new Map<string, string[]>()

/** 读一份 tsconfig 的 include（去重；JSONC 容错 = ts.readConfigFile）。 */
function readInclude(configName: string): string[] {
  const cached = includeCache.get(configName)
  if (cached !== undefined) return cached
  const loaded = ts.readConfigFile(resolve(root, configName), file => ts.sys.readFile(file))
  expect(loaded.error, `${configName} parse error`).toBeUndefined()
  const include = (loaded.config as { include?: unknown }).include
  expect(Array.isArray(include), `${configName} must carry include`).toBe(true)
  const files = [...new Set(include as string[])]
  includeCache.set(configName, files)
  return files
}

/** 解析态文件清单：extends / exclude 全部生效后的真实 program 面（Windows 反斜杠归一）。 */
function readResolvedFiles(configName: string): string[] {
  const cached = resolvedCache.get(configName)
  if (cached !== undefined) return cached
  const loaded = ts.readConfigFile(resolve(root, configName), file => ts.sys.readFile(file))
  expect(loaded.error, `${configName} parse error`).toBeUndefined()
  const parsed = ts.parseJsonConfigFileContent(loaded.config as object, ts.sys, root, undefined, resolve(root, configName))
  const files = parsed.fileNames.map(file => file.replace(/\\/g, '/'))
  resolvedCache.set(configName, files)
  return files
}

/** 一条 include 条目在聚合配置语义下的解析文件（含 exclude 过滤）。 */
function filesOfEntry(aggregate: 'tsconfig.host.json' | 'tsconfig.client.json', entry: string): string[] {
  const loaded = ts.readConfigFile(resolve(root, aggregate), file => ts.sys.readFile(file))
  expect(loaded.error, `${aggregate} parse error`).toBeUndefined()
  const parsed = ts.parseJsonConfigFileContent(
    { ...(loaded.config as object), include: [entry] },
    ts.sys,
    root,
    undefined,
    resolve(root, aggregate),
  )
  return [...new Set(parsed.fileNames.map(file => file.replace(/\\/g, '/')))]
}

/** 族 → 该族的分片配置列表。 */
function hostConfigsOf(family: HostSliceFamily): string[] {
  return HOST_SLICE_CONFIGS.filter(config => sliceFamily(config) === family)
}

describe('typecheck split partition (drift guard, 再拆版)', () => {
  it('hostSliceFamily spot checks pin the three families', () => {
    expect(hostSliceFamily('apps/web/tests/chat-scroll-fixture.ts')).toBe('web-e2e')
    expect(hostSliceFamily('snapshots/golden.ts')).toBe('web-e2e')
    expect(hostSliceFamily('scripts/build.ts')).toBe('scripts-misc')
    expect(hostSliceFamily('website/index.ts')).toBe('scripts-misc')
    expect(hostSliceFamily('packages/client/tests/x.ts')).toBe('pkg-tests')
    expect(hostSliceFamily('benchmarks/y.ts')).toBe('pkg-tests')
    expect(hostSliceFamily('apps/native/z.ts')).toBe('pkg-tests')
  })

  it('every family entry is covered by its family slices; literal entries appear in at least one slice', () => {
    // 文件级（②）+ entry 级保底：细化过的原条目不再字面出现 → 走文件级覆盖；
    // 未细化的原条目必须字面出现在本族至少一片（细化只发生在 >280 的条目上）。
    // 2026-12-02 lead 裁定改判：「只在一片」→「无洞 ≥1」——吸收结构性重复
    // 不可避免（装箱正确、吸收必拉 → ≥2，run9 日志实证），重复 = 合法吸收产物；
    // 生成器丢条目仍由 else 分支的文件级覆盖照红。
    const host = readInclude('tsconfig.host.json')
    const familyUnion = new Map<HostSliceFamily, Set<string>>()
    for (const family of ['web-e2e', 'pkg-tests', 'scripts-misc'] as const) {
      familyUnion.set(family, new Set(hostConfigsOf(family).flatMap(readResolvedFiles)))
    }
    for (const entry of host) {
      const family = hostSliceFamily(entry)
      const configs = hostConfigsOf(family)
      const literal = configs.filter(config => readInclude(config).includes(entry))
      if (literal.length > 0) {
        // 2026-12-02 lead 裁定：无洞即可（≥1），重复 = 合法吸收产物，不再要求恰好一片。
        expect(literal.length, `${entry} 应字面出现在本族至少一片（无洞；重复 = 合法吸收产物）`).toBeGreaterThanOrEqual(1)
        continue
      }
      const union = familyUnion.get(family) as Set<string>
      for (const file of filesOfEntry('tsconfig.host.json', entry)) {
        expect(union.has(file), `${family} 族分片漏掉细化前条目 ${entry} 的文件: ${file}`).toBe(true)
      }
    }
  })

  it('slice union covers host include — no hole (file-level; 吸收只增)', () => {
    // ⚠️ 该红的处置见文件头 ③：新文件落在未分桶首字符 / 细化后新增目录上 →
    // 重跑 scripts/gen-slices.ts，不要改断言。
    const host = readInclude('tsconfig.host.json')
    const union = new Set(HOST_SLICE_CONFIGS.flatMap(readResolvedFiles))
    for (const entry of host) {
      for (const file of filesOfEntry('tsconfig.host.json', entry)) {
        expect(union.has(file), `host 分片并集漏掉 host 条目 ${entry} 的文件: ${file}`).toBe(true)
      }
    }
  })

  it('vehicle file is in every host slice include', () => {
    for (const config of HOST_SLICE_CONFIGS) {
      expect(readInclude(config), config).toContain(VEHICLE)
    }
    for (const config of CLIENT_SLICE_CONFIGS) {
      expect(readInclude(config), config).not.toContain(VEHICLE)
    }
  })

  it('extends-resolved program keeps vehicle in every host slice and out of host (exclude 不得泄进片)', () => {
    // 解析态断言（2026-12-01 红回归补洞）：只查原始 include 看不见 extends 继承的
    // exclude——host 侧为解全量 TS6307 排除车引后，若片不显式重声明 exclude，车引会
    // 被继承排除泄出片清单、增强面全丢（push#2 4/7 红实证）。本断言钉住两侧：
    // 片解析面必须含车引、host 解析面必须不含。
    const vehicle = resolve(root, VEHICLE).replace(/\\/g, '/')
    for (const config of HOST_SLICE_CONFIGS) {
      expect(readResolvedFiles(config), `${config} 解析态缺车引（extends 泄漏 host exclude？)`).toContain(vehicle)
    }
    expect(readResolvedFiles('tsconfig.host.json'), 'host 解析面应排除车引').not.toContain(vehicle)
  })

  it('on-disk tsconfig.split.*.json set equals the exported lists (no orphan, no missing)', () => {
    // 盘面全集 == HOST_SLICE_CONFIGS ∪ CLIENT_SLICE_CONFIGS：生成器删旧片、
    // 手改新增片都会在这里红。
    const onDisk = readdirSync(root).filter(name => /^tsconfig\.split\..+\.json$/.test(name)).sort()
    const exported = [...SLICE_CONFIGS].sort()
    expect(onDisk, '盘面分片配置与导出列表不一致（孤儿/遗漏）').toEqual(exported)
    expect(new Set(exported).size, '导出列表有重复').toBe(exported.length)
  })

  it('client slice union covers tsconfig.client.json include — no hole (file-level)', () => {
    const client = readInclude('tsconfig.client.json')
    const union = new Set(CLIENT_SLICE_CONFIGS.flatMap(readResolvedFiles))
    for (const entry of client) {
      for (const file of filesOfEntry('tsconfig.client.json', entry)) {
        expect(union.has(file), `5 片并集漏掉 client 条目 ${entry} 的文件: ${file}`).toBe(true)
      }
    }
  })
})

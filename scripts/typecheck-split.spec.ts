/**
 * 分区漂移守卫（mainline-split-1130 · 吸收语义版）：`hostSliceFamily()` 的族归属
 * 与三份分片配置的 `include` 不漂移。
 *
 * 吸收语义（腿2 `.tmp/absorb.ts` 之后）：分片配置的 include 不再等于 host 分区的
 * 静态拷贝——TS6307 吸收循环会往片里**追加**跨族被 import 的文件（合法例外），
 * 车引文件 `scripts/typecheck-split-vehicle.ts` 也显式进每片。因此断言从
 * 「三片并集 = host 全集、每条都属本族、跨片零重叠」降级为：
 *   ① 各族**自己的原始 entry** 齐全（吸收只增不减——族归属的原始 entry 子集验证，
 *      被吸收进来的跨族文件是文档化的合法例外，不再断言其族归属）；
 *   ② 三片并集 **⊇** host include 全集（不能有漏；吸收后允许严格更大）；
 *   ③ 车引文件在每片 include 中；
 *   ④ 跨片重叠不再断言（吸收语义下重叠是合法结果：跨族吸收、车引进每片）。
 * 分区与配置一旦漂移（某族原始 entry 丢失、车引掉出某片），本 spec 响亮红。
 * 机检挂载指针 = `scripts/typecheck-split.ts` hostSliceFamily doc 注释。
 */
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import { HOST_SLICE_CONFIGS, hostSliceFamily, type HostSliceFamily } from './typecheck-split.ts'

const root = resolve(import.meta.dirname, '..')

/** 车引文件（腿1 生成；吸收语义下必须显式在每片 include 里）。 */
const VEHICLE = 'scripts/typecheck-split-vehicle.ts'

/** 读一份 tsconfig 的 include（去重；JSONC 容错 = ts.readConfigFile）。 */
function readInclude(configName: string): string[] {
  const loaded = ts.readConfigFile(resolve(root, configName), ts.sys.readFile)
  expect(loaded.error, `${configName} parse error`).toBeUndefined()
  const include = (loaded.config as { include?: unknown }).include
  expect(Array.isArray(include), `${configName} must carry include`).toBe(true)
  return [...new Set(include as string[])]
}

/** 解析态文件清单：extends / exclude 全部生效后的真实 program 面（Windows 反斜杠归一）。 */
function readResolvedFiles(configName: string): string[] {
  const loaded = ts.readConfigFile(resolve(root, configName), ts.sys.readFile)
  expect(loaded.error, `${configName} parse error`).toBeUndefined()
  const parsed = ts.parseJsonConfigFileContent(loaded.config as object, ts.sys, root, undefined, resolve(root, configName))
  return parsed.fileNames.map(file => file.replace(/\\/g, '/'))
}

/** 配置文件 → 族标识（文件名即分区声明）。 */
const FAMILY_BY_CONFIG: Record<string, HostSliceFamily> = {
  'tsconfig.split.web-e2e.json': 'web-e2e',
  'tsconfig.split.pkg-tests.json': 'pkg-tests',
  'tsconfig.split.scripts-misc.json': 'scripts-misc',
}

describe('typecheck split partition (drift guard, 吸收语义)', () => {
  it('hostSliceFamily spot checks pin the three families', () => {
    expect(hostSliceFamily('apps/web/tests/chat-scroll-fixture.ts')).toBe('web-e2e')
    expect(hostSliceFamily('snapshots/golden.ts')).toBe('web-e2e')
    expect(hostSliceFamily('scripts/build.ts')).toBe('scripts-misc')
    expect(hostSliceFamily('website/index.ts')).toBe('scripts-misc')
    expect(hostSliceFamily('packages/client/tests/x.ts')).toBe('pkg-tests')
    expect(hostSliceFamily('benchmarks/y.ts')).toBe('pkg-tests')
    expect(hostSliceFamily('apps/native/z.ts')).toBe('pkg-tests')
  })

  it('every slice keeps all original entries of its own family (absorption only adds)', () => {
    // 原始 entry 子集验证（族归属断言的降级版）：host include 里归入本族的每一条
    // 都必须还在本片——吸收循环只许追加，不许把本族原始 entry 弄丢。被吸收进本片的
    // 跨族文件是合法例外，不断言其族归属（吸收语义见文件头注释）。
    const host = readInclude('tsconfig.host.json')
    for (const config of HOST_SLICE_CONFIGS) {
      const family = FAMILY_BY_CONFIG[config]
      expect(family, config).toBeDefined()
      const entries = new Set(readInclude(config))
      for (const entry of host) {
        if (hostSliceFamily(entry) !== family) continue
        expect(entries.has(entry), `${config} 丢失本族原始 entry: ${entry}`).toBe(true)
      }
    }
  })

  it('slice union covers host include — no hole (absorption may only add)', () => {
    const host = readInclude('tsconfig.host.json')
    const union = new Set(HOST_SLICE_CONFIGS.flatMap(config => readInclude(config)))
    for (const entry of host) {
      expect(union.has(entry), `三片并集漏掉 host entry: ${entry}`).toBe(true)
    }
    // 吸收语义：union 允许严格大于 host（跨族吸收文件 + 车引文件），不再断言相等。
  })

  it('vehicle file is in every slice include', () => {
    for (const config of HOST_SLICE_CONFIGS) {
      expect(readInclude(config), config).toContain(VEHICLE)
    }
  })

  it('extends-resolved program keeps vehicle in every slice and out of host (exclude 不得泄进片)', () => {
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

  // 跨片零重叠断言已按吸收语义移除：吸收循环会把跨族被 import 的文件并进多片、
  // 车引文件显式进每片，重叠是合法结果而非漂移信号。分区完整性由上面「本族原始
  // entry 齐全」承载。
})

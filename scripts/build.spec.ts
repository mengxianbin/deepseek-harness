import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { buildGates } from './build-gates.ts'
import { parseBuildArguments } from './build.ts'
import { planWorkspaceBatches } from './workspace-batches.ts'

const root = resolve(import.meta.dirname, '..')

// 结构断言不依赖时间阈值（用户 2026-12-03 原则：测试用例尽可能不依赖具体时间
// 阈值，性能类测试另立途径）：buildGates 的 complete/artifacts/typecheck 走
// compilerStep 解析 host+client 聚合 tsconfig（3151+1246 文件 include 展开，
// 冷盘/高负载秒级），把建图塞进测试体 = 纯结构断言被 5000ms 默认超时误伤
// （2026-12-03 串行链 complete/artifacts/typecheck 三测实录，断言从未失败）。
// 建图统一在 beforeAll 预建缓存，测试体只做微秒级纯断言；测「建图有多快」
// = 性能类，另立途径不混入本套件。
type BuildScope = Parameters<typeof buildGates>[1]
const ALL_SCOPES: readonly BuildScope[] = ['complete', 'artifacts', 'check', 'typecheck']
const gatesCache = new Map<string, ReturnType<typeof buildGates>>()
function cachedGates(
  scope: BuildScope,
  serial = false,
  environment?: Readonly<Record<string, string | undefined>>,
): ReturnType<typeof buildGates> {
  const key = JSON.stringify([scope, serial, environment ?? null])
  const hit = gatesCache.get(key)
  if (hit !== undefined) return hit
  const built = buildGates(root, scope, environment ?? {}, serial)
  gatesCache.set(key, built)
  return built
}
const overlayEnvironment = { DSH_CLIENT_TITLE: 'Title', DSH_BUILD_CLIENT_PROFILE: undefined }
// 外批入口（artifacts-shard-run-1222）：--batch 过滤建图同样放 beforeAll（同款耗时口径）。
let batchGates: ReturnType<typeof buildGates> | undefined
let batchLabel = ''
let unknownBatchError: unknown
beforeAll(() => {
  for (const scope of ALL_SCOPES) {
    cachedGates(scope)
    cachedGates(scope, true)
  }
  cachedGates('complete', false, overlayEnvironment)
  cachedGates('shard')
  const clientPlan = planWorkspaceBatches('client', root)
  batchLabel = `3/${String(clientPlan.length)}`
  batchGates = buildGates(root, 'shard', {}, false, batchLabel)
  try {
    buildGates(root, 'shard', {}, false, `99/${String(clientPlan.length)}`)
  } catch (error) {
    unknownBatchError = error
  }
}, 120_000)

// Death-audit isolation (heavyio-silentdeath-1128): these failure cases reach
// build.ts's crash-path death line, and the kill-audit cross-reference must
// never inherit a real reaper row from this machine.
const auditEnv = {
  ...process.env,
  DSH_HEAVY_IO_DIELOG: join(tmpdir(), 'build-spec-die.log'),
  DSH_KILL_AUDIT_LOG: join(tmpdir(), 'build-spec-kill-audit.log'),
}

const artifactGraph = {
  // treepeak-web-tsc-1222 ① / ask q-batch3-lever 按推荐 2026-12-24：native addon 串行到
  // Typert 之后（两链头曾重叠 = 全跑树峰地板）。本字面量在 71d39091cb 落码后仍留 `[]`，
  // HEAD 上即红（与 buildlib-band-1229 无关，2026-12-29 施工时对齐）。
  'native': ['host-typert'],
  'host-typert': [],
  'host-src': ['native', 'host-typert'],
  'host-bundle-1': ['host-src'],
  'host-bundle-2': ['host-bundle-1'],
  'host-bundle-3': ['host-bundle-2'],
  'host-bundle-4': ['host-bundle-3'],
  'host-bundle-5': ['host-bundle-4'],
  'host-bundle-6': ['host-bundle-5'],
  'host-bundle-7': ['host-bundle-6'],
  'host-bundle-8': ['host-bundle-7'],
  'host-bundle-9': ['host-bundle-8'],
  'desktop-bundle': ['host-bundle-9'],
  'client-src': ['desktop-bundle'],
  'client-bundle-1': ['client-src'],
  'client-bundle-2': ['client-bundle-1'],
  'client-bundle-3': ['client-bundle-2'],
  'client-bundle-4': ['client-bundle-3'],
  'client-bundle-5': ['client-bundle-4'],
  'client-bundle-6': ['client-bundle-5'],
  'client-bundle-7': ['client-bundle-6'],
  'client-bundle-8': ['client-bundle-7'],
  'client-bundle-9': ['client-bundle-8'],
  'client-bundle-10': ['client-bundle-9'],
  'web': ['client-bundle-10'],
}

function graph(gates: ReturnType<typeof buildGates>): Record<string, string[] | undefined> {
  return Object.fromEntries(gates.map(gate => [gate.id, gate.needs]))
}

describe('repository build CLI', () => {
  // The sentinel makes parseArgs fail fast if the check ever stops running first.
  it('rejects a Node process without TypeScript type stripping before any build step', () => {
    const result = spawnSync(
      process.execPath,
      ['--no-experimental-strip-types', '--import', 'tsx/esm', resolve(root, 'scripts/build.ts'), '--spec-sentinel'],
      { cwd: root, encoding: 'utf8', env: auditEnv },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('build: Node.js TypeScript type stripping is unavailable')
  })

  it('rejects the removed artifacts-only flag before any build step', () => {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx/esm', resolve(root, 'scripts/build.ts'), '--artifacts-only'],
      { cwd: root, encoding: 'utf8', env: auditEnv },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("Unknown option '--artifacts-only'")
  })

  it('selects the complete build by default and one step set by scope', () => {
    expect(parseBuildArguments([])).toEqual({ scope: 'complete', profile: undefined, serial: false })
    expect(parseBuildArguments(['--scope', 'artifacts', '--profile', 'official'])).toEqual({ scope: 'artifacts', profile: 'official', serial: false })
    expect(parseBuildArguments(['--scope', 'shard'])).toEqual({ scope: 'shard', profile: undefined, serial: false })
    expect(parseBuildArguments(['--scope', 'check'])).toEqual({ scope: 'check', profile: undefined, serial: false })
    expect(parseBuildArguments(['--scope', 'typecheck'])).toEqual({ scope: 'typecheck', profile: undefined, serial: false })
    expect(parseBuildArguments(['--scope', 'check-split'])).toEqual({ scope: 'check-split', profile: undefined, serial: false })
  })

  // 外批入口（artifacts-shard-run-1222）：--batch 选批 = artifacts 族专属。
  it('parses the batch selection for the artifacts-family scopes only', () => {
    expect(parseBuildArguments(['--scope', 'shard', '--batch', '3/10'])).toEqual({ scope: 'shard', profile: undefined, serial: false, batch: '3/10' })
    expect(parseBuildArguments(['--scope', 'artifacts', '--batch', '1/9'])).toEqual({ scope: 'artifacts', profile: undefined, serial: false, batch: '1/9' })
    expect(() => parseBuildArguments(['--scope', 'check', '--batch', '1/2'])).toThrow('--batch selects a workspace batch and only applies to the artifacts-family scopes')
    expect(() => parseBuildArguments(['--scope', 'check-split', '--batch', '1/2'])).toThrow('--batch selects a workspace batch and only applies to the artifacts-family scopes')
  })

  it('narrows the shard scope to one workspace batch and rejects an unknown label', () => {
    expect(batchGates).toBeDefined()
    expect(batchGates).toHaveLength(1)
    expect(batchGates?.[0]?.id).toBe('client-bundle-3')
    expect(batchGates?.[0]?.needs).toEqual([])
    expect(batchGates?.[0]?.args).toContain(batchLabel)
    expect(unknownBatchError).toBeInstanceOf(Error)
    expect(String(unknownBatchError)).toContain('matched no workspace batch')
  })

  // 防回归（artifacts-shard-run-1222 施工实录 12-22）：shard 首版漏改 check 面
  // 守卫（`scope !== 'artifacts'`），图里多带 host/client 聚合 check 门，白日全量
  // 跑因此红在 tsc -p tsconfig.host.json（聚合 check 属 check / check-split 腿，
  // build:artifacts 旧腿从不带）。shard 图必须与 artifacts 图逐门同构。
  it('mirrors the artifacts graph and carries no aggregate check gates', () => {
    const shard = cachedGates('shard')
    const artifacts = cachedGates('artifacts')
    expect(shard.map(gate => gate.id)).toEqual(artifacts.map(gate => gate.id))
    expect(shard.filter(gate => gate.id === 'host-check' || gate.id === 'client-check')).toHaveLength(0)
  })

  it.each([
    [['--scope', 'complete'], '--scope must be artifacts, shard, check, check-split, or typecheck'],
    [['--scope', 'lib'], '--scope must be artifacts, shard, check, check-split, or typecheck'],
    [['--scope', 'check', '--profile', 'official'], '--profile selects artifact values and does not apply to --scope check'],
    [['--scope', 'typecheck', '--profile', 'official'], '--profile selects artifact values and does not apply to --scope typecheck'],
    [['--scope', 'check-split', '--profile', 'official'], '--profile selects artifact values and does not apply to --scope check-split'],
  ])('rejects %j', (args, message) => {
    expect(() => parseBuildArguments(args)).toThrow(message)
  })
})

describe('repository build steps', () => {
  it('parses the explicit serial build option', () => {
    expect(parseBuildArguments(['--profile', 'official', '--serial'])).toEqual({ scope: 'complete', profile: 'official', serial: true })
  })

  it.each(['complete', 'artifacts', 'check', 'typecheck'] as const)('chains every %s step when serial execution is selected', (scope) => {
    const original = cachedGates(scope)
    const serial = cachedGates(scope, true)
    expect(serial.map(gate => gate.id)).toEqual(original.map(gate => gate.id))
    for (const [index, gate] of serial.entries()) {
      const previous = serial[index - 1]
      if (previous !== undefined) expect(gate.needs).toContain(previous.id)
      for (const dependency of original[index]!.needs ?? []) expect(gate.needs).toContain(dependency)
    }
  })

  it.each(['complete', 'check', 'typecheck'] as const)('gives Host compilers a 4 GiB heap and both aggregate checks a 6 GiB heap in %s scope', (scope) => {
    const gates = cachedGates(scope)
    for (const gate of gates.filter(gate => gate.id === 'host-src')) {
      expect(gate.args[0]).toBe('--max-old-space-size=4096')
    }
    for (const gate of gates.filter(gate => gate.id === 'host-check' || gate.id === 'client-check')) {
      expect(gate.args[0]).toBe('--max-old-space-size=6144')
    }
    for (const gate of gates.filter(gate => gate.id === 'client-src')) {
      expect(gate.args.some(arg => arg.startsWith('--max-old-space-size'))).toBe(false)
    }
  })

  it('finishes Host and Desktop readers before Client compilation rewrites shared outputs', () => {
    expect(graph(cachedGates('artifacts'))).toEqual(artifactGraph)
  })

  it('splits each tsdown bundle face into serial workspace batches', () => {
    const gates = cachedGates('artifacts')
    const batches = gates.filter(gate => /^host-bundle-|^client-bundle-/.test(gate.id))
    expect(batches.map(gate => gate.id)).toEqual([
      ...Array.from({ length: 9 }, (_, index) => `host-bundle-${String(index + 1)}`),
      ...Array.from({ length: 10 }, (_, index) => `client-bundle-${String(index + 1)}`),
    ])
    for (const gate of batches) {
      const total = gate.id.startsWith('host-bundle') ? 9 : 10
      const label = `${gate.id.slice(gate.id.lastIndexOf('-') + 1)}/${String(total)}`
      const batchAt = gate.args.indexOf('--env.DSH_TSDOWN_BATCH')
      expect(gate.args.slice(batchAt, batchAt + 2)).toEqual(['--env.DSH_TSDOWN_BATCH', label])
      expect(gate.displayCommand).toContain(`--env.DSH_TSDOWN_BATCH ${label}`)
      // The document-preview heavy member splits into one batch per config unit.
      const unitAt = gate.args.indexOf('--env.DSH_TSDOWN_UNIT')
      if (gate.id === 'client-bundle-1') expect(gate.args.slice(unitAt, unitAt + 2)).toEqual(['--env.DSH_TSDOWN_UNIT', 'lib'])
      else if (gate.id === 'client-bundle-2') expect(gate.args.slice(unitAt, unitAt + 2)).toEqual(['--env.DSH_TSDOWN_UNIT', 'client'])
      else expect(unitAt).toBe(-1)
    }
  })

  it('gives each face heavy member a dedicated batch ahead of the strided slices', () => {
    // Measured hogs (artifacts-tsdown-split-1202): inspector carries the
    // in-process DevTools build on the host face, document-preview the nested
    // excel/pdf bundling on the client face — both exceed the 1 GB-class
    // ceiling with any stride mates, so the plan isolates them; the preview
    // package further splits per config unit (artifacts-treepeak-1219).
    expect(planWorkspaceBatches('host', root)[0]?.members).toEqual(['packages/experimental/inspector'])
    expect(planWorkspaceBatches('client', root)[0]).toEqual({ members: ['packages/client/ui-sidebar-documentpreview'], unit: 'lib' })
    expect(planWorkspaceBatches('client', root)[1]).toEqual({ members: ['packages/client/ui-sidebar-documentpreview'], unit: 'client' })
    for (const [face, total] of [['host', 9], ['client', 10]] as const) {
      const plan = planWorkspaceBatches(face, root)
      expect(plan).toHaveLength(total)
      // Every member appears once, except a split heavy member — once per unit batch.
      const copies = new Map<string, number>()
      for (const member of plan.flatMap(batch => batch.members)) copies.set(member, (copies.get(member) ?? 0) + 1)
      for (const [member, count] of copies) {
        const units = plan.filter(batch => batch.unit !== undefined && batch.members.includes(member)).length
        expect(count).toBe(Math.max(1, units))
      }
    }
  })

  it('checks both aggregate programs without artifact predecessors, serialized', () => {
    const gates = cachedGates('check')
    // 双 -p tsc 同闸并发曾打穿 16GB 机器（2026-11-16 complete scope 复发）→ 两聚合串行。
    expect(graph(gates)).toEqual({ 'host-check': [], 'client-check': ['host-check'] })
    expect(gates.map(gate => gate.args.slice(-2))).toEqual([
      ['-p', 'tsconfig.host.json'],
      ['-p', 'tsconfig.client.json'],
    ])
  })

  it('starts each aggregate check after its own package compilation, and Client after Host, in the complete build', () => {
    expect(graph(cachedGates('complete'))).toEqual({
      ...artifactGraph,
      'host-check': ['host-src'],
      // 同 2026-11-16：complete scope 的双 -p tsc 也须串行。
      'client-check': ['client-src', 'host-check'],
    })
  })

  it('type-checks every program after source-only Typert generation', () => {
    const gates = cachedGates('typecheck')
    expect(graph(gates)).toEqual({
      'host-typert': [],
      'host-src': ['host-typert'],
      'client-src': ['host-src'],
      'host-check': ['host-src'],
      // 双 -b tsc 同闸并发曾打穿 16GB 机器（2026-11-13 typecheck scope）→ 两聚合串行；2026-11-16 扩至全 scope。
      'client-check': ['client-src', 'host-check'],
    })
    expect(gates.find(gate => gate.id === 'host-typert')?.args.at(-1)).toBe(resolve(root, 'scripts/generate-typert.ts'))
    expect(gates.filter(gate => gate.id.endsWith('-check')).map(gate => gate.args.slice(-2))).toEqual([
      ['-b', 'tsconfig.host.json'],
      ['-b', 'tsconfig.client.json'],
    ])
  })

  it('applies the environment overlay to every step', () => {
    for (const gate of cachedGates('complete', false, overlayEnvironment)) expect(gate.env).toEqual(overlayEnvironment)
  })
})

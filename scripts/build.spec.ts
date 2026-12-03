import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { buildGates, parseBuildArguments } from './build.ts'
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
beforeAll(() => {
  for (const scope of ALL_SCOPES) {
    cachedGates(scope)
    cachedGates(scope, true)
  }
  cachedGates('complete', false, overlayEnvironment)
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
  'native': [],
  'host-typert': [],
  'host-src': ['native', 'host-typert'],
  'host-bundle-1': ['host-src'],
  'host-bundle-2': ['host-bundle-1'],
  'host-bundle-3': ['host-bundle-2'],
  'host-bundle-4': ['host-bundle-3'],
  'host-bundle-5': ['host-bundle-4'],
  'desktop-bundle': ['host-bundle-5'],
  'client-src': ['desktop-bundle'],
  'client-bundle-1': ['client-src'],
  'client-bundle-2': ['client-bundle-1'],
  'client-bundle-3': ['client-bundle-2'],
  'client-bundle-4': ['client-bundle-3'],
  'client-bundle-5': ['client-bundle-4'],
  'web': ['client-bundle-5'],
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
    expect(parseBuildArguments(['--scope', 'check'])).toEqual({ scope: 'check', profile: undefined, serial: false })
    expect(parseBuildArguments(['--scope', 'typecheck'])).toEqual({ scope: 'typecheck', profile: undefined, serial: false })
    expect(parseBuildArguments(['--scope', 'check-split'])).toEqual({ scope: 'check-split', profile: undefined, serial: false })
  })

  it.each([
    [['--scope', 'complete'], '--scope must be artifacts, check, check-split, or typecheck'],
    [['--scope', 'lib'], '--scope must be artifacts, check, check-split, or typecheck'],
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
    const gates = buildGates(root, 'artifacts')
    const batches = gates.filter(gate => /^host-bundle-|^client-bundle-/.test(gate.id))
    expect(batches.map(gate => gate.id)).toEqual([
      'host-bundle-1', 'host-bundle-2', 'host-bundle-3', 'host-bundle-4', 'host-bundle-5',
      'client-bundle-1', 'client-bundle-2', 'client-bundle-3', 'client-bundle-4', 'client-bundle-5',
    ])
    for (const gate of batches) {
      const label = `${gate.id.slice(gate.id.lastIndexOf('-') + 1)}/5`
      expect(gate.args.slice(-2)).toEqual(['--env.DSH_TSDOWN_BATCH', label])
      expect(gate.displayCommand.endsWith(`--env.DSH_TSDOWN_BATCH ${label}`)).toBe(true)
    }
  })

  it('gives each face heavy member a dedicated batch ahead of the strided slices', () => {
    // Measured hogs (artifacts-tsdown-split-1202): inspector carries the
    // in-process DevTools build on the host face, document-preview the nested
    // excel/pdf bundling on the client face — both exceed the 1 GB-class
    // ceiling with any stride mates, so the plan isolates them.
    expect(planWorkspaceBatches('host', root)[0]).toEqual(['packages/experimental/inspector'])
    expect(planWorkspaceBatches('client', root)[0]).toEqual(['packages/client/ui-sidebar-documentpreview'])
    for (const face of ['host', 'client'] as const) {
      const plan = planWorkspaceBatches(face, root)
      expect(plan).toHaveLength(5)
      expect(plan.flat()).toHaveLength(new Set(plan.flat()).size)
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

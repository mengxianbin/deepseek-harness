/**
 * Input-fingerprint cache of `loadProfileDirectory`: unchanged inputs hand back the profile the previous
 * call already read (same object, no re-read, no re-parse), any recorded input that changes invalidates on
 * the next call, and an input no fingerprint can describe falls back to the full read of old behaviour.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import {
  composeEntries,
  loadProfileDirectory,
  LOCAL_PATCH_FILENAME,
  PROFILE_PATCH_FILENAME,
  profileCacheStats,
  readProfilePatches,
  type ProfileCacheStats,
  type ProfileContext,
} from '../src/index.ts'

const tempRoots: string[] = []
afterAll(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const tmp = (): string => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-profile-cache-')))
  tempRoots.push(dir)
  return dir
}

/** A counter snapshot, so every assertion is a delta this test caused. */
const counters = (): ProfileCacheStats => ({ ...profileCacheStats })

/** Stage a fake installed app: one bundle package per entry, each carrying the given patch file. */
function stageInstallation(bundles: Record<string, string>): { anchor: string; dirs: Record<string, string> } {
  const appDir = join(tmp(), 'app')
  mkdirSync(join(appDir, 'node_modules'), { recursive: true })
  const dependencies: Record<string, string> = {}
  const dirs: Record<string, string> = {}
  for (const [name, patch] of Object.entries(bundles)) {
    dependencies[name] = '0.0.0'
    const dir = join(appDir, 'node_modules', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name, version: '0.0.0', type: 'module', main: './index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    writeFileSync(join(dir, 'index.js'), `export const name = ${JSON.stringify(name)}\n`)
    writeFileSync(join(dir, 'cordis.patch.yml'), patch)
    dirs[name] = dir
  }
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({
    name: 'dsh-app', version: '0.0.0', type: 'module', main: './index.js', dependencies,
  }))
  return { anchor: join(appDir, 'package.json'), dirs }
}

/** The staged package directory of one bundle; the fixture's keys are known but not narrow enough for indexed access. */
function bundleDir(dirs: Record<string, string>, name: string): string {
  const dir = dirs[name]
  if (dir === undefined) throw new Error(`fixture has no bundle ${JSON.stringify(name)}`)
  return dir
}

/** Stage a profile directory selecting `bundles`, with an empty user patch layer. */
function stageProfile(bundles: readonly string[]): { root: string; dir: string } {
  const root = tmp()
  const dir = join(root, 'profile')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-cache', private: true, dependencies: {},
    dsh: { profile: { bundles: [...bundles] } },
  }))
  writeFileSync(join(dir, PROFILE_PATCH_FILENAME), '[]\n')
  return { root, dir }
}

/** The `ProfileContext` `readProfilePatches` reads the local layer through. */
function contextFor(root: string, dir: string, anchor: string): ProfileContext {
  return {
    name: 'cache',
    dir,
    patchPath: join(dir, PROFILE_PATCH_FILENAME),
    installAnchor: anchor,
    cwd: root,
    home: root,
    startedBundles: [],
    overlayPaths: [],
    telemetryDisabledEnv: undefined,
  }
}

it('unchanged inputs return the same profile object without re-reading or re-parsing', () => {
  const { anchor } = stageInstallation({ base: '- id: base-row\n  config: { mode: a }\n' })
  const { dir } = stageProfile(['base'])

  const before = counters()
  const first = loadProfileDirectory('test', dir, anchor)
  const afterFirst = counters()
  // One full read of two patch files: the bundle's and the profile's own layer.
  expect(afterFirst.fullLoads - before.fullLoads).toBe(1)
  expect(afterFirst.patchParses - before.patchParses).toBe(2)
  expect(afterFirst.hits - before.hits).toBe(0)

  const second = loadProfileDirectory('test', dir, anchor)
  const afterSecond = counters()
  expect(second).toBe(first)                     // 复用证明：同一个对象，不是克隆
  expect(afterSecond.fullLoads).toBe(afterFirst.fullLoads)     // 不重读
  expect(afterSecond.patchParses).toBe(afterFirst.patchParses) // 不重 parse
  expect(afterSecond.hits - afterFirst.hits).toBe(1)
  expect(afterSecond.misses).toBe(afterFirst.misses)
  expect(afterSecond.fallbacks).toBe(afterFirst.fallbacks)
  // The reused object still carries the loaded content.
  expect(second.layers[0]?.patches).toMatchObject([{ id: 'base-row', config: { mode: 'a' } }])
})

it('invalidates when a bundle patch file changes byte-for-byte, and again when it is restored', () => {
  const { anchor, dirs } = stageInstallation({ base: '- id: base-row\n  config: { mode: a }\n' })
  const { dir } = stageProfile(['base'])
  const patchFile = join(bundleDir(dirs, 'base'), 'cordis.patch.yml')
  const original = readFileSync(patchFile, 'utf8')

  const first = loadProfileDirectory('test', dir, anchor)
  expect(first.layers[0]?.patches).toMatchObject([{ id: 'base-row', config: { mode: 'a' } }])

  // 改一个字节以上：size 变了，mtime 也变了，两级判据都必须命中失效。
  const changed = original.replace('mode: a', 'mode: bbbbbbbb')
  expect(changed).not.toBe(original)
  writeFileSync(patchFile, changed)
  const beforeChanged = counters()
  const second = loadProfileDirectory('test', dir, anchor)
  const afterChanged = counters()
  expect(afterChanged.fullLoads - beforeChanged.fullLoads).toBe(1)
  expect(afterChanged.hits - beforeChanged.hits).toBe(0)
  expect(second).not.toBe(first)
  expect(second.layers[0]?.patches).toMatchObject([{ id: 'base-row', config: { mode: 'bbbbbbbb' } }])

  writeFileSync(patchFile, original)
  const third = loadProfileDirectory('test', dir, anchor)
  expect(third.layers[0]?.patches).toMatchObject([{ id: 'base-row', config: { mode: 'a' } }])
  expect(third).not.toBe(second)
})

it('invalidates when the profile patch layer changes', () => {
  const { anchor } = stageInstallation({ base: '- id: base-row\n  config: { mode: a }\n' })
  const { dir } = stageProfile(['base'])

  const first = loadProfileDirectory('test', dir, anchor)
  expect(first.patches).toEqual([])

  writeFileSync(join(dir, PROFILE_PATCH_FILENAME), '- id: user-row\n  config: { mode: local }\n')
  const before = counters()
  const second = loadProfileDirectory('test', dir, anchor)
  const after = counters()
  expect(after.fullLoads - before.fullLoads).toBe(1)
  expect(second.patches).toMatchObject([{ id: 'user-row', config: { mode: 'local' } }])
  expect(second.layers[0]?.patches).toMatchObject([{ id: 'base-row', config: { mode: 'a' } }])
})

it('keeps reading the volatile local layer fresh while the profile stays cached', () => {
  const { anchor } = stageInstallation({ base: '- id: base-row\n  config: { mode: a }\n' })
  const { root, dir } = stageProfile(['base'])
  const context = contextFor(root, dir, anchor)

  const loaded = loadProfileDirectory('test', dir, anchor)
  const before = counters()
  const withoutLocal = composeEntries([readProfilePatches('test', context, loaded)])
  expect(withoutLocal).toEqual([])

  // config-editor 的 edit() 写的就是这一层：它必须立刻可见，且不惊动 profile 缓存。
  writeFileSync(join(dir, LOCAL_PATCH_FILENAME),
    '- insert:\n  - id: local-row\n    name: local-plugin\n    config: { mode: edited }\n')
  const withLocal = composeEntries([readProfilePatches('test', context, loadProfileDirectory('test', dir, anchor))])
  const after = counters()
  expect(withLocal).toMatchObject([{ id: 'local-row', config: { mode: 'edited' } }])
  expect(after.fullLoads).toBe(before.fullLoads)
  expect(after.fallbacks).toBe(before.fallbacks)
})

it('falls back to a full read when a recorded bundle package is gone, exactly as today', () => {
  const { anchor, dirs } = stageInstallation({
    base: '- id: base-row\n  config: { mode: a }\n',
    other: '- id: other-row\n  config: { mode: b }\n',
  })
  const { dir } = stageProfile(['base', 'other'])

  const first = loadProfileDirectory('test', dir, anchor)
  expect(first.layers.map(layer => layer.packageName)).toEqual(['base', 'other'])
  expect(first.skippedBundles).toEqual([])

  rmSync(bundleDir(dirs, 'base'), { recursive: true, force: true })
  const before = counters()
  const second = loadProfileDirectory('test', dir, anchor)
  const after = counters()
  expect(after.fallbacks - before.fallbacks).toBe(1)
  expect(after.fullLoads - before.fullLoads).toBe(1)
  expect(after.hits - before.hits).toBe(0)
  // 行为等同今天：包解析不出来 → 该 bundle 进 skippedBundles，其余层照常。
  expect(second.layers.map(layer => layer.packageName)).toEqual(['other'])
  expect(second.skippedBundles).toHaveLength(1)
  expect(second.skippedBundles[0]?.packageName).toBe('base')
  expect(second.skippedBundles[0]?.reason).toContain('cannot resolve profile bundle')
  expect(second.skippedBundles[0]?.reason).toContain("run 'dsh plugin --profile profile install'")

  // 没有可 stat 的路径 ⇒ 指纹永远算不出，之后每次调用都走全量重读（等同没有缓存）。
  const beforeThird = counters()
  loadProfileDirectory('test', dir, anchor)
  const afterThird = counters()
  expect(afterThird.fallbacks - beforeThird.fallbacks).toBe(1)
  expect(afterThird.fullLoads - beforeThird.fullLoads).toBe(1)
})

it('falls back and reports the manifest error unchanged when the profile manifest disappears', () => {
  const { anchor } = stageInstallation({ base: '- id: base-row\n  config: { mode: a }\n' })
  const { dir } = stageProfile(['base'])
  loadProfileDirectory('test', dir, anchor)

  rmSync(join(dir, 'package.json'))
  const before = counters()
  expect(() => loadProfileDirectory('test', dir, anchor))
    .toThrow(`test: failed to read profile manifest ${join(dir, 'package.json')}`)
  const after = counters()
  expect(after.fallbacks - before.fallbacks).toBe(1)
  expect(after.fullLoads - before.fullLoads).toBe(1)
})

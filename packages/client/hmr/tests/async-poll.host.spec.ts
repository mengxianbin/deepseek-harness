/**
 * Async-poll contract of the HMR node half: bundle stats travel the
 * fs.promises.stat path only (statSync stays out of the poll), the default
 * 500ms cadence keeps firing, unchanged stats publish nothing, changes publish,
 * and a missing bundle marks dirty without an ENOENT warning.
 *
 * Red-green intent (hmr-stat-async-1209): before the async conversion the
 * counters prove the poll still goes through statSync (this file fails), after
 * it they prove the async path carries every poll tick.
 */
import { mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClientArtifactBaseline, ClientModuleRegistry, WebBootGraph } from '@deepseek-ai/dsh-client-modules'
import { apply, Config, inject } from '../src/index.ts'

/** Count fs traffic at the module boundary; the plugin must never reach statSync. */
const fsCalls = vi.hoisted(() => ({ statSync: 0, asyncStat: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const statSync = ((...args: Parameters<typeof actual.statSync>) => {
    fsCalls.statSync += 1
    return actual.statSync(...args)
  }) as typeof actual.statSync
  const promises = {
    ...actual.promises,
    stat: (...args: Parameters<typeof actual.promises.stat>) => {
      fsCalls.asyncStat += 1
      return actual.promises.stat(...args)
    },
  }
  const mod = { ...actual, statSync, promises }
  return { ...mod, default: mod }
})

const POLL_MS = 20
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-hmr-async-'))
  fsCalls.statSync = 0
  fsCalls.asyncStat = 0
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** Controllable clientModuleHost fake over a mutable id → bundle-path table. */
type FakeHost = ClientModuleRegistry & { rebuiltCalls: string[] }

function artifactBaseline(path: string): ClientArtifactBaseline {
  const bundle = statSync(path)
  return { path, mtimeMs: bundle.mtimeMs, ctimeMs: bundle.ctimeMs, size: bundle.size }
}

function fakeClientModuleHost(rows: Map<string, string>): FakeHost {
  const graphListeners = new Set<() => void>()
  const rebuiltCalls: string[] = []
  const baselines = new Map([...rows].map(([id, path]) => [id, artifactBaseline(path)]))
  const fake: Pick<FakeHost, 'graph' | 'artifactBaseline' | 'rebuilt' | 'onRebuilt' | 'onGraphChanged' | 'rebuiltCalls'> = {
    rebuiltCalls,
    graph: (): WebBootGraph => ({
      rev: 'r',
      entries: [...rows.keys()].map(id => ({ id, url: `plugins/??${id}/client.js&rev=r`, rev: 'r' })),
      batches: [],
    }),
    artifactBaseline: (id) => {
      const path = rows.get(id)
      if (path === undefined) return undefined
      let baseline = baselines.get(id)
      if (baseline?.path !== path) {
        baseline = artifactBaseline(path)
        baselines.set(id, baseline)
      }
      return { ...baseline }
    },
    rebuilt: (id) => {
      rebuiltCalls.push(id)
      return 'r2'
    },
    onRebuilt: () => () => {},
    onGraphChanged: (listener) => {
      graphListeners.add(listener)
      return () => { graphListeners.delete(listener) }
    },
  }
  return fake as FakeHost
}

async function mount(clientModuleHost: FakeHost, config: Record<string, unknown> = { pollIntervalMs: POLL_MS }) {
  const ctx = new Context()
  ctx.provide('clientModules', clientModuleHost)
  const fiber = ctx.plugin({ inject: [...inject], Config, apply }, config)
  await fiber.await()
  return fiber
}

describe('hmr async poll contract', () => {
  it('① keeps the 500ms default cadence and stats only through the async path', async () => {
    const bundle = join(dir, 'cadence.js')
    writeFileSync(bundle, 'v1')
    const clientModuleHost = fakeClientModuleHost(new Map([['pkg-a', bundle]]))
    // Default config: the schema fills pollIntervalMs with 500 — the cadence
    // bounds below are the observable proof (a 100ms default would overshoot).
    const fiber = await mount(clientModuleHost, {})
    try {
      fsCalls.statSync = 0
      fsCalls.asyncStat = 0
      // Two ticks land at ~500ms and ~1000ms; a faster cadence would overshoot.
      await sleep(1_400)
      expect(fsCalls.statSync).toBe(0)
      expect(fsCalls.asyncStat).toBeGreaterThanOrEqual(2)
      expect(fsCalls.asyncStat).toBeLessThanOrEqual(5)
    } finally {
      await fiber.dispose()
    }
  })

  it('②③ polls through fs.promises.stat: unchanged publishes nothing, a change publishes', async () => {
    const bundle = join(dir, 'poll.js')
    writeFileSync(bundle, 'v1')
    const clientModuleHost = fakeClientModuleHost(new Map([['pkg-a', bundle]]))
    const fiber = await mount(clientModuleHost)
    try {
      expect(clientModuleHost.rebuiltCalls).toEqual([])
      fsCalls.statSync = 0
      fsCalls.asyncStat = 0

      // ② Unchanged: the poll ticks, nothing publishes.
      await sleep(POLL_MS * 3)
      expect(fsCalls.asyncStat).toBeGreaterThan(0)
      expect(fsCalls.statSync).toBe(0)
      expect(clientModuleHost.rebuiltCalls).toEqual([])

      // ③ Changed: the same poll publishes.
      writeFileSync(bundle, 'v2-longer-content')
      await vi.waitFor(() => { expect(clientModuleHost.rebuiltCalls).toContain('pkg-a') }, { timeout: 3_000 })
    } finally {
      await fiber.dispose()
    }
  })

  it('④ marks a missing bundle dirty without publishing and stays silent on ENOENT', async () => {
    const bundle = join(dir, 'missing.js')
    writeFileSync(bundle, 'v1')
    const clientModuleHost = fakeClientModuleHost(new Map([['pkg-a', bundle]]))
    const fiber = await mount(clientModuleHost)
    const warn = vi.spyOn(fiber.ctx.logger, 'warn')
    try {
      clientModuleHost.rebuiltCalls.length = 0
      unlinkSync(bundle)
      await sleep(POLL_MS * 3)
      expect(clientModuleHost.rebuiltCalls).toEqual([])
      expect(warn).not.toHaveBeenCalled()

      // The loop survives: a reappearing bundle with a new stat publishes.
      writeFileSync(bundle, 'v2-back-with-more-bytes')
      await vi.waitFor(() => { expect(clientModuleHost.rebuiltCalls).toContain('pkg-a') }, { timeout: 3_000 })
    } finally {
      warn.mockRestore()
      await fiber.dispose()
    }
  })
})

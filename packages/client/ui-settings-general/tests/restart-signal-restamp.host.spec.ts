/**
 * Config restamp wiring (config-stamp-truth-1225): BOTH event chains reach
 * the restamp seam — the settings-write chain (`settings/document-updated`,
 * 链A) and the direct hand-edit chain (`app-boot/config-reload`, 谎B 直连) —
 * and through the production default a real capture stamps `sCfgAppliedAt`
 * when the reload chain fires (the spec leg: 触发后 restampRuntimeConfig
 * 被调用且 sCfgAppliedAt 更新).
 */
import { Context } from '@deepseek-ai/cordis'
// Type-only: the `app-boot/config-reload` emit the direct listener wires.
import type {} from '@deepseek-ai/dsh-app-boot'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerRestartSignal } from '../src/restart-signal-host.ts'
import { resetRestartSignalForTest } from '../src/restart-signal.ts'
import { restartStamp, resetRestartStampForTest } from '../src/restart-stamp.ts'

const temporary: string[] = []

/** Throwaway DSH home for one restamp-wiring test. */
function fixtureHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'restart-restamp-home-'))
  temporary.push(home)
  return home
}

/** One manifest-capable repository so the capture lands on BASELINE. */
function writeManifest(repository: string): void {
  mkdirSync(join(repository, '.dsh-build'), { recursive: true })
  writeFileSync(join(repository, '.dsh-build', 'restart-stamp.json'), JSON.stringify({
    version: 1,
    kind: 'harness',
    time: '2026-10-24T00:00:00.000Z',
    sStartTime: '2026-10-24T00:00:00.000Z',
    builtFaces: ['host'],
    midBuildDirty: false,
    hostFaceHash: 'a'.repeat(64),
    clientFaceHash: null,
    sStart: { repo: 'r', host: 'a'.repeat(64), client: 'c' },
    sEnd: { repo: 'r', host: 'a'.repeat(64), client: 'c' },
  }))
}

/** A bare host context with the real Connection fence the route registers on. */
function hostFixture(internals: Parameters<typeof registerRestartSignal>[1] = {}): Context {
  const ctx = new Context()
  new HostConnectionService(ctx, [])
  registerRestartSignal(ctx, internals)
  return ctx
}

afterEach(() => {
  vi.restoreAllMocks()
  resetRestartSignalForTest()
  resetRestartStampForTest()
  delete process.env.DSH_HOME
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('config restamp wiring (config-stamp-truth-1225)', () => {
  it('the hand-edit chain reaches the restamp seam: app-boot/config-reload (谎B 直连)', () => {
    const restampRuntime = vi.fn()
    const ctx = hostFixture({ restampRuntime, persistRuntime: () => {} })
    ctx.emit('app-boot/config-reload')
    expect(restampRuntime).toHaveBeenCalledTimes(1)
    // The vouch rides the seam as a path list (profile patch surface + document).
    expect(Array.isArray(restampRuntime.mock.calls[0]?.[0])).toBe(true)
  })

  it('the settings-write chain reaches the restamp seam with its document vouch (链A)', () => {
    const restampRuntime = vi.fn()
    const ctx = hostFixture({ restampRuntime, persistRuntime: () => {} })
    ctx.emit('settings/document-updated', 'ui' as never, 1)
    expect(restampRuntime).toHaveBeenCalledTimes(1)
    // No settings service in this bare ctx → nothing fingerprint-vouched yet.
    expect(restampRuntime.mock.calls[0]?.[0]).toEqual([])
  })

  it('a real capture stamps sCfgAppliedAt when config-reload fires through the production default (谎B 重拍)', () => {
    const dshHome = fixtureHome()
    const repositoryRoot = fixtureHome()
    mkdirSync(join(dshHome, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), '[]\n')
    writeFileSync(join(dshHome, 'cordis.yml'), '[]\n')
    writeManifest(repositoryRoot)
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = dshHome
    resetRestartStampForTest()
    try {
      // Default restamp (the real restampRuntimeConfig) + observation-only seams.
      const ctx = hostFixture({ persistRuntime: () => {} })
      const captured = restartStamp({ repositoryRoot, dshHome, registryQuery: () => '' })
      expect(captured.sCfgAppliedAt).toBeUndefined()
      ctx.emit('app-boot/config-reload')
      // A receipt-less read returns the cache exactly as the default restamp
      // left it — so this observes the applied stamp without re-adopting.
      const after = restartStamp({ repositoryRoot, dshHome, registryQuery: () => '' })
      expect(after.sCfgAppliedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      resetRestartStampForTest()
    }
  })
})

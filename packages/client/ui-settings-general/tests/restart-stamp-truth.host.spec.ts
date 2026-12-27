/**
 * 判热单源 + 链B 回执源 (config-stamp-truth-1225 谎C/谎B): the ONE hot
 * predicate both the restamp adoption gate and config③ classification route
 * through (判热定义点恰 1), and the profile patch-surface vouch the direct
 * `app-boot/config-reload` restamp rides. Lives apart from the stamp spec so
 * the 谎A gate assertions there stay runnable against pre-fix source.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { classifyConfigParts, hotAppliedPart, profilePatchSurfacePaths } from '../src/restart-stamp.ts'

const temporary: string[] = []

function fixtureRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  temporary.push(root)
  return root
}

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('config truth predicates (config-stamp-truth-1225)', () => {
  it('classifies through the SAME single hot predicate the restamp gate uses (谎C 判热单源)', () => {
    const fixtures = [
      { path: 'C:/home/profiles/web/settings.yaml', section: 'ui-theme', hash: 'a'.repeat(64) },
      { path: 'C:/home/profiles/web/settings.yaml', section: 'ui', hash: 'b'.repeat(64) },
      { path: 'C:/home/profiles/web/settings.yaml', section: 'server', hash: 'c'.repeat(64) },
      { path: 'C:/home/profiles/web/settings.yaml', hash: 'd'.repeat(64) },
      { path: 'C:/home/profiles/web/cordis.patch.yml', hash: 'e'.repeat(64) },
      { path: 'C:/home/profiles/web/cordis.yml', hash: 'f'.repeat(64) },
      { path: 'C:/home/settings.yaml', section: 'ui', hash: '1'.repeat(64) },
      { path: 'C:/home/cordis.patch.yml', hash: '2'.repeat(64) },
      { path: 'env:DSH_STAMP', hash: '3'.repeat(64) },
    ]
    for (const part of fixtures) {
      expect(classifyConfigParts([part])).toBe(hotAppliedPart(part) ? 'refresh' : 'restart')
    }
    // A mixed move follows the same predicate's every-leg rule.
    expect(classifyConfigParts(fixtures.filter(hotAppliedPart))).toBe('refresh')
    expect(classifyConfigParts(fixtures)).toBe('restart')
  })

  it('enumerates the profile patch surface the config-reload vouch rides (谎B 回执源)', () => {
    const dshHome = fixtureRoot('dsh-restart-stamp-patchsurface-')
    mkdirSync(join(dshHome, 'profiles', 'web'), { recursive: true })
    mkdirSync(join(dshHome, 'profiles', 'api'), { recursive: true })
    writeFileSync(join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), '[]\n')
    writeFileSync(join(dshHome, 'profiles', 'api', 'cordis.patch.yml'), '[]\n')
    // The home patch stays OUTSIDE the vouch (not on the profile hot surface).
    writeFileSync(join(dshHome, 'cordis.patch.yml'), '[]\n')
    expect(profilePatchSurfacePaths(dshHome).sort()).toEqual([
      join(dshHome, 'profiles', 'api', 'cordis.patch.yml').replace(/\\/g, '/'),
      join(dshHome, 'profiles', 'web', 'cordis.patch.yml').replace(/\\/g, '/'),
    ])
  })
})

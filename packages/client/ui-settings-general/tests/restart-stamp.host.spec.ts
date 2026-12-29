/**
 * Restart-signal runtime stamp (R): the process-start read over per-tree build
 * manifests — `INIT` while this tree's own manifest is missing, a linked
 * repository's absence downgraded to a `notices` entry that never locks the
 * lamp (linked-split 2026-11-01), one combined host face hash plus an S_cfg
 * snapshot once every in-scope manifest exists, and the capability gate that
 * keeps stamp-less linked repositories out of scope.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  classifyConfigParts,
  computeConfigParts,
  computeConfigStamp,
  linkedStampRepositories,
  movedConfigParts,
  readRestartStamp,
  restampRuntimeConfig,
  restartStamp,
  resetRestartStampForTest,
} from '../src/restart-stamp.ts'

const temporary: string[] = []

function fixtureRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  temporary.push(root)
  return root
}

function makeStampCapableRepository(prefix: string): string {
  const repository = fixtureRoot(prefix)
  mkdirSync(join(repository, '.git'))
  mkdirSync(join(repository, 'scripts', 'restart-signal'), { recursive: true })
  writeFileSync(join(repository, 'scripts', 'restart-signal', 'build-stamp.ts'), '')
  return repository
}

function writeManifest(repository: string, hostFaceHash: string): void {
  mkdirSync(join(repository, '.dsh-build'), { recursive: true })
  const manifest = {
    version: 1,
    kind: 'harness',
    time: '2026-10-24T00:00:00.000Z',
    sStartTime: '2026-10-24T00:00:00.000Z',
    builtFaces: ['host'],
    midBuildDirty: false,
    hostFaceHash,
    clientFaceHash: null,
    sStart: { repo: 'r', host: hostFaceHash, client: 'c' },
    sEnd: { repo: 'r', host: hostFaceHash, client: 'c' },
  }
  writeFileSync(join(repository, '.dsh-build', 'restart-stamp.json'), JSON.stringify(manifest))
}

function writeProfileLink(dshHome: string, profile: string, linkTarget: string): void {
  mkdirSync(join(dshHome, 'profiles', profile), { recursive: true })
  writeFileSync(
    join(dshHome, 'profiles', profile, 'package.json'),
    JSON.stringify({ name: 'fixture-profile', dependencies: { 'fixture-plugin': `link:${linkTarget}` } }),
  )
}

afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('restart stamp read', () => {
  it('reads INIT when the harness manifest is missing', () => {
    const repositoryRoot = fixtureRoot('dsh-restart-stamp-')
    const dshHome = fixtureRoot('dsh-restart-stamp-home-')
    const stamp = readRestartStamp({ repositoryRoot, dshHome, registryQuery: () => '' })
    expect(stamp.state).toBe('INIT')
    expect(stamp.hostFaceHash).toBeUndefined()
    expect(stamp.reasons).toHaveLength(1)
    expect(stamp.reasons[0]).toContain('harness manifest missing')
    expect(stamp.sCfg).toMatch(/^[0-9a-f]{64}$/)
  })

  it('combines every in-scope manifest into one host face hash at BASELINE', () => {
    const repositoryRoot = fixtureRoot('dsh-restart-stamp-')
    const dshHome = fixtureRoot('dsh-restart-stamp-home-')
    const linked = makeStampCapableRepository('dsh-restart-stamp-linked-')
    writeManifest(repositoryRoot, 'a'.repeat(64))
    writeManifest(linked, 'b'.repeat(64))
    writeProfileLink(dshHome, 'web', linked)
    // A linked repository without the stamp machinery stays out of scope.
    const foreign = fixtureRoot('dsh-restart-stamp-foreign-')
    mkdirSync(join(foreign, '.git'))
    writeProfileLink(dshHome, 'headless', foreign)

    const first = readRestartStamp({ repositoryRoot, dshHome, registryQuery: () => '' })
    const second = readRestartStamp({ repositoryRoot, dshHome, registryQuery: () => '' })
    expect(first.state).toBe('BASELINE')
    expect(first.reasons).toEqual([])
    expect(first.components).toHaveLength(2)
    expect(first.hostFaceHash).toMatch(/^[0-9a-f]{64}$/)
    expect(second.hostFaceHash).toBe(first.hostFaceHash)
  })

  it('keeps BASELINE when a stamp-capable linked repository has no manifest yet, recording a notice instead', () => {
    // linked-split 2026-11-01: only this tree's own missing manifest may INIT
    // (the bootstrap build writes only this tree's manifest); a linked absence
    // drops its component from the combination, rides `notices`, and once that
    // tree is stamped moves the combined hash — the R/B restart trigger.
    const repositoryRoot = fixtureRoot('dsh-restart-stamp-')
    const dshHome = fixtureRoot('dsh-restart-stamp-home-')
    const linked = makeStampCapableRepository('dsh-restart-stamp-linked-')
    writeManifest(repositoryRoot, 'a'.repeat(64))
    writeProfileLink(dshHome, 'web', linked)

    expect(linkedStampRepositories(dshHome)).toEqual([linked])
    const stamp = readRestartStamp({ repositoryRoot, dshHome, registryQuery: () => '' })
    expect(stamp.state).toBe('BASELINE')
    expect(stamp.reasons).toEqual([])
    expect(stamp.notices.some(notice => notice.startsWith('linked manifest missing'))).toBe(true)
    expect(stamp.components).toHaveLength(1)

    writeManifest(linked, 'b'.repeat(64))
    const built = readRestartStamp({ repositoryRoot, dshHome, registryQuery: () => '' })
    expect(built.state).toBe('BASELINE')
    expect(built.notices).toEqual([])
    expect(built.components).toHaveLength(2)
    // The linked补账 moves the combined hash: against an own-present BASELINE
    // capture the R/B comparison raises NEED_ACTIVATE `built` (acceptance ③).
    expect(built.hostFaceHash).not.toBe(stamp.hostFaceHash)
  })

  it('recognizes a linked repository as stamp-capable through scripts/build-stamp.mjs alone', () => {
    // The dsh-web P0 shape ships scripts/build-stamp.mjs at the repository
    // root; without it in the marker list the repository never enters scope.
    const repositoryRoot = fixtureRoot('dsh-restart-stamp-')
    const dshHome = fixtureRoot('dsh-restart-stamp-home-')
    const linked = fixtureRoot('dsh-restart-stamp-dshweb-')
    mkdirSync(join(linked, '.git'))
    mkdirSync(join(linked, 'scripts'), { recursive: true })
    writeFileSync(join(linked, 'scripts', 'build-stamp.mjs'), '')
    writeManifest(repositoryRoot, 'a'.repeat(64))
    writeProfileLink(dshHome, 'web', linked)

    expect(linkedStampRepositories(dshHome)).toEqual([linked])
    const unbuilt = readRestartStamp({ repositoryRoot, dshHome, registryQuery: () => '' })
    expect(unbuilt.state).toBe('BASELINE')
    expect(unbuilt.notices.some(notice => notice.startsWith('linked manifest missing'))).toBe(true)

    writeManifest(linked, 'b'.repeat(64))
    const built = readRestartStamp({ repositoryRoot, dshHome, registryQuery: () => '' })
    expect(built.state).toBe('BASELINE')
    expect(built.components).toHaveLength(2)
  })
})

describe('config stamp', () => {
  it('changes with profile configuration content and with a fixed environment key', () => {
    const dshHome = fixtureRoot('dsh-restart-stamp-cfg-')
    mkdirSync(join(dshHome, 'profiles', 'web'), { recursive: true })
    const profileFile = join(dshHome, 'profiles', 'web', 'cordis.yml')
    writeFileSync(profileFile, '[]\n')
    const base = computeConfigStamp(dshHome, '')
    expect(base).toMatch(/^[0-9a-f]{64}$/)

    writeFileSync(profileFile, '[plugin]\n')
    expect(computeConfigStamp(dshHome, '')).not.toBe(base)
    expect(computeConfigStamp(dshHome, '    DSH_HOME    REG_SZ    D:\\somewhere')).not.toBe(base)
  })

  it('sees an edit behind a linked profile file (the runtime junction form)', () => {
    // The repo-managed profile patches sit at runtime positions that are
    // junctions pointing at a FILE; plain reads reject that shape while the
    // loader follows the link. The fingerprint must follow it too, or an
    // edit to the primary profile patch never moves S_cfg.
    const dshHome = fixtureRoot('dsh-restart-stamp-cfglink-')
    const targetDir = fixtureRoot('dsh-restart-stamp-target-')
    const target = join(targetDir, 'patch.yml')
    writeFileSync(target, '[]\n')
    mkdirSync(join(dshHome, 'profiles', 'web'), { recursive: true })
    symlinkSync(target, join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), 'file')
    const base = computeConfigStamp(dshHome, '')

    writeFileSync(target, '- id: moved\n')
    expect(computeConfigStamp(dshHome, '')).not.toBe(base)
  })

  it('moves with data-root config content (F\' 配置插层)', () => {
    // dsh-home-configfile-1113 C3: 改数据根配置必须移动 S_cfg，否则运行中的
    // 进程改了 data-root*.json 也收不到重启提示。programRoot 第三参是注入缝。
    const dshHome = fixtureRoot('dsh-restart-stamp-dataroot-')
    const programRoot = fixtureRoot('dsh-restart-stamp-programroot-')
    writeFileSync(join(programRoot, 'data-root.json'), JSON.stringify({ dataRoot: '~/.dsh' }))
    const base = computeConfigStamp(dshHome, '', programRoot)
    expect(base).toMatch(/^[0-9a-f]{64}$/)

    writeFileSync(join(programRoot, 'data-root.json'), JSON.stringify({ dataRoot: 'D:/other-home' }))
    const withoutLocal = computeConfigStamp(dshHome, '', programRoot)
    expect(withoutLocal).not.toBe(base)

    // local 覆盖层同样入账
    writeFileSync(join(programRoot, 'data-root.local.json'), JSON.stringify({ dataRoot: 'D:/local-home' }))
    expect(computeConfigStamp(dshHome, '', programRoot)).not.toBe(withoutLocal)

    // 无 data-root 文件的 programRoot 仍出 64hex（缺文件跳层，不炸）
    const bare = fixtureRoot('dsh-restart-stamp-bareprogramroot-')
    expect(computeConfigStamp(dshHome, '', bare)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('component parsing', () => {
  it('ignores unreadable manifests instead of throwing', () => {
    const repositoryRoot = fixtureRoot('dsh-restart-stamp-broken-')
    mkdirSync(join(repositoryRoot, '.dsh-build'), { recursive: true })
    writeFileSync(join(repositoryRoot, '.dsh-build', 'restart-stamp.json'), '{not json')
    const stamp = readRestartStamp({ repositoryRoot, dshHome: fixtureRoot('dsh-restart-stamp-none-'), registryQuery: () => '' })
    expect(stamp.state).toBe('INIT')
    expect(stamp.components).toHaveLength(0)
  })
})

describe('config parts (P2 枚举扩充 + 刷新粗分)', () => {
  it('enumerates the home three-piece, profile pnpm-lock, and splits settings.yaml per top-level section', () => {
    const dshHome = fixtureRoot('dsh-restart-stamp-parts-')
    mkdirSync(join(dshHome, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(dshHome, 'cordis.yml'), '[]\n')
    writeFileSync(join(dshHome, 'settings.yaml'), 'ui:\n  theme: dark\nserver:\n  port: 1\n')
    writeFileSync(join(dshHome, 'profiles', 'web', 'cordis.yml'), '[]\n')
    writeFileSync(join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), '[]\n')
    writeFileSync(join(dshHome, 'profiles', 'web', 'settings.yaml'), 'ui:\n  locale: zh\n')
    writeFileSync(join(dshHome, 'profiles', 'web', 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')

    const parts = computeConfigParts(dshHome, '')
    const normalized = parts.map(part => part.path.replace(/\\/g, '/'))
    // home three-piece (P2 扩充): a NON-profile cordis.yml and settings.yaml
    expect(normalized.some(path => path.endsWith('/cordis.yml') && !path.includes('/profiles/'))).toBe(true)
    expect(normalized.some(path => path.endsWith('/settings.yaml') && !path.includes('/profiles/'))).toBe(true)
    // profile lockfile joins (package.json stays out by the row's spec)
    expect(normalized.some(path => path.endsWith('/profiles/web/pnpm-lock.yaml'))).toBe(true)
    expect(normalized.some(path => path.endsWith('/package.json'))).toBe(false)
    // settings.yaml splits per section; other files stay whole-file
    const profileSettings = parts.filter(part => part.path.replace(/\\/g, '/').endsWith('/profiles/web/settings.yaml'))
    expect(profileSettings.map(part => part.section)).toEqual(['ui'])
    const homeSettings = parts.filter(part => part.path.replace(/\\/g, '/').endsWith('/settings.yaml')
      && !part.path.replace(/\\/g, '/').includes('/profiles/'))
    expect(homeSettings.map(part => part.section).sort()).toEqual(['server', 'ui'])
    expect(parts.every(part => /^[0-9a-f]{64}$/u.test(part.hash))).toBe(true)
  })

  it('falls back to one whole-file part when settings.yaml does not parse (the stamp never throws)', () => {
    const dshHome = fixtureRoot('dsh-restart-stamp-brokenyaml-')
    writeFileSync(join(dshHome, 'settings.yaml'), 'ui: [unclosed\n')
    const parts = computeConfigParts(dshHome, '')
    const own = parts.filter(part => !part.path.replace(/\\/g, '/').includes('/profiles/'))
    expect(own.some(part => part.section === undefined)).toBe(true)
    expect(computeConfigStamp(dshHome, '')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('classifies moved parts: hmr-watched patch files refresh; settings.yaml and cold files restart (残余①②)', () => {
    // The hot face IS the hmr watch face: each profile's and the HOME cordis.patch.yml.
    const profilePatch = { path: 'C:/home/profiles/web/cordis.patch.yml', hash: 'a'.repeat(64) }
    const homePatch = { path: 'C:/home/cordis.patch.yml', hash: 'b'.repeat(64) }
    expect(classifyConfigParts([profilePatch])).toBe('refresh')
    expect(classifyConfigParts([homePatch])).toBe('refresh')
    expect(classifyConfigParts([profilePatch, homePatch])).toBe('refresh')
    expect(classifyConfigParts([profilePatch, { path: 'C:/home/profiles/web/cordis.yml', hash: 'c'.repeat(64) }])).toBe('restart')
    // settings.yaml (残余① 词面空转): nothing re-reads it, so NO section of it
    // may ever feed the `pending-refresh` word — home or profile, ui-* or cold.
    expect(classifyConfigParts([{ path: 'C:/home/profiles/web/settings.yaml', section: 'ui-theme', hash: 'd'.repeat(64) }])).toBe('restart')
    expect(classifyConfigParts([{ path: 'C:/home/profiles/web/settings.yaml', section: 'server', hash: 'e'.repeat(64) }])).toBe('restart')
    expect(classifyConfigParts([{ path: 'C:/home/settings.yaml', section: 'ui-x', hash: 'f'.repeat(64) }])).toBe('restart')
    expect(classifyConfigParts([{ path: 'C:/home/profiles/web/settings.yaml', hash: '1'.repeat(64) }])).toBe('restart')
    expect(classifyConfigParts([])).toBe('restart')
  })

  it('diffs parts across enumerations (changed, added, removed; an unavailable side yields none)', () => {
    const before = [{ path: 'x', hash: '1' }, { path: 'y', hash: '2' }]
    const after = [{ path: 'x', hash: '1' }, { path: 'z', hash: '3' }]
    const moved = movedConfigParts(before, after)
    expect(moved.map(part => part.path).sort()).toEqual(['y', 'z'])
    expect(movedConfigParts(undefined, after)).toEqual([])
    expect(movedConfigParts(before, undefined)).toEqual([])
  })

  it('restamps hot patch-surface parts after an applied write and keeps cold parts at capture values', () => {
    const dshHome = fixtureRoot('dsh-restart-stamp-restamp-')
    const repositoryRoot = fixtureRoot('dsh-restart-stamp-restampr-')
    writeManifest(repositoryRoot, 'a'.repeat(64))
    mkdirSync(join(dshHome, 'profiles', 'web'), { recursive: true })
    // The hot fixture is a patch file on the hmr watch face (残余①: settings.yaml
    // is off that face and can no longer be the hot half of this assertion).
    writeFileSync(join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), '[]\n')
    writeFileSync(join(dshHome, 'profiles', 'web', 'cordis.yml'), '[]\n')
    writeFileSync(join(dshHome, 'cordis.yml'), '[]\n')
    resetRestartStampForTest()
    try {
      const captured = restartStamp({ repositoryRoot, dshHome, registryQuery: () => '' })
      expect(captured.sCfgParts?.length).toBeGreaterThan(0)
      expect(captured.sCfgAppliedAt).toBeUndefined()

      // One applied patch write (profile cordis.patch.yml — hmr reconciles it)
      // plus one HAND edit of a cold file (home cordis.yml — no event fires).
      writeFileSync(join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), '- id: web\n')
      writeFileSync(join(dshHome, 'cordis.yml'), '[hand]\n')
      const freshParts = computeConfigParts(dshHome, '')

      // 谎A receipt (config-stamp-truth-1225): the reload vouches its own
      // patch surface — only a vouched path may adopt its fresh read.
      const restamped = restampRuntimeConfig({
        dshHome,
        registryQuery: () => '',
        receipt: { paths: [join(dshHome, 'profiles', 'web', 'cordis.patch.yml').replace(/\\/g, '/')] },
      })
      expect(restamped).toBeDefined()
      expect(restamped?.sCfgAppliedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
      // The cold hand edit keeps the comparison mismatching: the restamped
      // combined stamp must NOT equal the fresh one (a restart is still owed).
      expect(restamped?.sCfg).not.toBe(computeConfigStamp(dshHome, ''))
      // The hot patch adopted the fresh hash (已生效)…
      const patchKey = (path: string): boolean => path.replace(/\\/g, '/').endsWith('/profiles/web/cordis.patch.yml')
      const freshHot = freshParts.find(part => patchKey(part.path))
      const restampedHot = restamped?.sCfgParts?.find(part => patchKey(part.path))
      expect(restampedHot?.hash).toBe(freshHot?.hash)
      // …while the cold home file keeps the capture-time hash (still owed a restart).
      const coldKey = (path: string): boolean => path.replace(/\\/g, '/').endsWith('/cordis.yml')
        && !path.replace(/\\/g, '/').includes('/profiles/')
      const priorCold = captured.sCfgParts?.find(part => coldKey(part.path))
      const restampedCold = restamped?.sCfgParts?.find(part => coldKey(part.path))
      expect(priorCold).toBeDefined()
      expect(restampedCold?.hash).toBe(priorCold?.hash)
    } finally {
      resetRestartStampForTest()
    }
  })

  it('restamps nothing before a capture exists', () => {
    resetRestartStampForTest()
    expect(restampRuntimeConfig({ dshHome: fixtureRoot('dsh-restart-stamp-nocache-'), registryQuery: () => '' })).toBeUndefined()
  })

  it('never adopts a hand edit and never stamps sCfgAppliedAt without an application receipt (谎A gate)', () => {
    const dshHome = fixtureRoot('dsh-restart-stamp-receipt-')
    const repositoryRoot = fixtureRoot('dsh-restart-stamp-receiptr-')
    writeManifest(repositoryRoot, 'a'.repeat(64))
    mkdirSync(join(dshHome, 'profiles', 'web'), { recursive: true })
    // Hot fixture = a patch file on the hmr watch face (残余①: settings.yaml is
    // off that face, so a hand edit of it no longer exercises the hot leg).
    writeFileSync(join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), '[]\n')
    writeFileSync(join(dshHome, 'profiles', 'web', 'cordis.yml'), '[]\n')
    writeFileSync(join(dshHome, 'cordis.yml'), '[]\n')
    resetRestartStampForTest()
    try {
      const captured = restartStamp({ repositoryRoot, dshHome, registryQuery: () => '' })
      expect(captured.sCfgAppliedAt).toBeUndefined()

      // A HAND edit of the hot surface: no event carries a receipt for it, so
      // the restamp must keep the capture values exactly (the old unconditional
      // restamp adopted it and stamped — the 谎A false-green this gate closes).
      writeFileSync(join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), '- id: web\n')
      const untouched = restampRuntimeConfig({ dshHome, registryQuery: () => '' })
      expect(untouched).toBeDefined()
      expect(untouched?.sCfgAppliedAt).toBeUndefined()
      expect(untouched?.sCfg).toBe(captured.sCfg)

      // A receipt that does NOT vouch the hand-edited path: adoption still
      // refuses it (only the vouched hot part may move), while the receipt
      // itself stamps the applied instant.
      const partial = restampRuntimeConfig({
        dshHome,
        registryQuery: () => '',
        receipt: { paths: ['C:/somewhere/else/cordis.patch.yml'] },
      })
      expect(partial?.sCfgAppliedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
      expect(partial?.sCfg).toBe(captured.sCfg)
    } finally {
      resetRestartStampForTest()
    }
  })
})

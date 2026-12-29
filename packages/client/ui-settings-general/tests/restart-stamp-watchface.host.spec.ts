/**
 * `pending-refresh` 触发面 = hmr watch 面 (残余①② 收口,
 * config-stamp-residuals-1228): the activation word that reaches the wire as
 * `pending-refresh` may only fire for a file `hmr/index.ts` watches and
 * reconciles. Three legs, one per residual reading:
 *
 * ① 词面空转 — `settings.yaml` (home or profile, any section) is read by
 *    nobody at runtime, so it must classify `restart`: no settings.yaml move
 *    may ever feed `pending-refresh`.
 * ② 判热扩面 — the HOME `cordis.patch.yml` IS on that watch face (hmr
 *    `basePatchFiles` → `readProfilePatches` home layer →
 *    `app-boot/config-reload`), so it classifies `refresh` AND rides the
 *    reload vouch: a `refresh` that can never clear would be a new lie.
 * 守恒 — the watch face itself is probed at its source, so a future edit to
 *    `hmr/index.ts` that drops `settings.yaml` onto the face (or drops the
 *    home patch off it) fails here instead of silently drifting.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { classifyConfigParts, computeConfigParts, configReloadVouchPaths, hotAppliedPart } from '../src/restart-stamp.ts'

const temporary: string[] = []

function fixtureRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  temporary.push(root)
  return root
}

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

/** The hmr watch face (`hmr/index.ts` `basePatchFiles`, :387-415): the profile
 * patch, the HOME patch, the profile's local patch and every `--patch`
 * overlay — each watched with `watchConfig` → `reconcileProfile`. */
const HMR_WATCH_FACE: readonly string[] = [
  'C:/home/profiles/web/cordis.patch.yml',
  'C:/home/cordis.patch.yml',
  'C:/home/profiles/web/cordis.local.patch.yml',
  'C:/home/overlay.patch.yml',
]

/** Fingerprint parts the enumeration can actually produce (`computeConfigParts`):
 * the home three-piece, each profile's four files, env and data-root keys.
 * The local patch and the overlays are NOT fingerprinted, so they can never be
 * a moved part — the watch face's fingerprint-carried half is the two patches. */
const FINGERPRINT_PARTS: readonly { readonly path: string; readonly section?: string }[] = [
  { path: 'C:/home/cordis.patch.yml' },
  { path: 'C:/home/profiles/web/cordis.patch.yml' },
  { path: 'C:/home/cordis.yml' },
  { path: 'C:/home/settings.yaml', section: 'ui' },
  { path: 'C:/home/settings.yaml', section: 'server' },
  { path: 'C:/home/profiles/web/cordis.yml' },
  { path: 'C:/home/profiles/web/settings.yaml', section: 'ui-theme' },
  { path: 'C:/home/profiles/web/settings.yaml', section: 'server' },
  { path: 'C:/home/profiles/web/settings.yaml' },
  { path: 'C:/home/profiles/web/pnpm-lock.yaml' },
  { path: 'env:DSH_HOME' },
]

describe('pending-refresh trigger face = hmr watch face (config-stamp-residuals-1228)', () => {
  it('① classifies ONLY watch-face patches as refresh — settings.yaml can never feed pending-refresh', () => {
    for (const fixture of FINGERPRINT_PARTS) {
      const part = { ...fixture, hash: 'a'.repeat(64) }
      const onWatchFace = HMR_WATCH_FACE.includes(part.path)
      const action = classifyConfigParts([part])
      expect(action, `${part.path}${part.section === undefined ? '' : `#${part.section}`} → ${action}`)
        .toBe(onWatchFace ? 'refresh' : 'restart')
      expect(hotAppliedPart(part)).toBe(onWatchFace)
    }
    // Every spelling of the legacy document (残余① 词面空转): home + profile,
    // per-section + parse-fallback whole file → restart, never refresh.
    for (const path of ['C:/home/settings.yaml', 'C:/home/profiles/web/settings.yaml']) {
      for (const section of ['ui', 'ui-theme', 'server'] as const) {
        expect(classifyConfigParts([{ path, section, hash: 'a'.repeat(64) }])).toBe('restart')
      }
      expect(classifyConfigParts([{ path, hash: 'a'.repeat(64) }])).toBe('restart')
    }
    // A mixed move follows the every-leg rule: one cold part drags it to restart.
    expect(classifyConfigParts([
      { path: 'C:/home/cordis.patch.yml', hash: 'a'.repeat(64) },
      { path: 'C:/home/settings.yaml', section: 'ui', hash: 'b'.repeat(64) },
    ])).toBe('restart')
  })

  it('② the HOME patch refreshes AND rides the reload vouch (扩面不产生永不熄灯的 pending-refresh)', () => {
    const dshHome = fixtureRoot('dsh-watchface-home-')
    mkdirSync(join(dshHome, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), '[]\n')
    writeFileSync(join(dshHome, 'cordis.patch.yml'), '[]\n')
    writeFileSync(join(dshHome, 'settings.yaml'), 'ui:\n  theme: dark\n')

    const homePatch = join(dshHome, 'cordis.patch.yml').replace(/\\/g, '/')
    expect(classifyConfigParts([{ path: homePatch, hash: 'a'.repeat(64) }])).toBe('refresh')

    // Every refresh-classifying part this home actually enumerates is vouched
    // by the config-reload receipt, so the adopted fresh read can clear the
    // comparison — an扩面 without this leg would leave `pending-refresh` stuck.
    const refreshParts = computeConfigParts(dshHome, '').filter(hotAppliedPart)
    expect(refreshParts.map(part => part.path).sort()).toEqual([
      homePatch,
      join(dshHome, 'profiles', 'web', 'cordis.patch.yml').replace(/\\/g, '/'),
    ].sort())
    const vouch = new Set(configReloadVouchPaths(dshHome))
    for (const part of refreshParts) {
      expect(vouch.has(part.path), `${part.path} classifies refresh but is not vouched by config-reload`).toBe(true)
    }
    // …while the settings write's local document and the legacy settings.yaml
    // stay out of the reload vouch (chain A vouches the document itself).
    expect([...vouch].some(path => path.endsWith('cordis.local.patch.yml'))).toBe(false)
    expect([...vouch].some(path => path.endsWith('settings.yaml'))).toBe(false)
  })

  it('守恒 probes the watch face at its source: hmr watches both patches and no settings.yaml', () => {
    // packages/client/ui-settings-general/tests → packages/ → boot/hmr/src/index.ts
    const source = readFileSync(
      fileURLToPath(new URL('../../../boot/hmr/src/index.ts', import.meta.url)),
      'utf8',
    )
    const declaration = /const basePatchFiles = \[([^\]]*)\]/u.exec(source)?.[1]
    expect(declaration, 'hmr/index.ts `basePatchFiles` (the watch face) not found — re-read hmr/index.ts:387-415 and re-point this spec').toBeDefined()
    // Profile patch + HOME patch + local patch…
    expect(declaration).toContain('profile.patchPath')
    expect(declaration).toContain('PROFILE_PATCH_FILENAME')
    expect(declaration).toContain('LOCAL_PATCH_FILENAME')
    // …the overlays join on the `patchFiles` line…
    expect(source).toMatch(/const patchFiles = \[\.\.\.basePatchFiles, \.\.\.profile\.overlayPaths\]/u)
    // …and NO settings.yaml anywhere on the face: the word's trigger face and
    // the watch face agree (残余①).
    expect(declaration).not.toContain('settings')
    // The face is actually watched: each patch file gets its own watcher.
    expect(source).toContain('for (const filename of patchFiles) await this.watchConfig(filename')
  })
})

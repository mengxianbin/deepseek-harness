// @vitest-environment jsdom
/** Five-state lamp color map (五态同构同色, prod-version-mgmt-1211 P1).
 *
 * PREMISE CHANGE (restart-lamp-buildfail-red-1201 → prod-version-mgmt-1211):
 * the old spec walked RestartServerButton.module.css for a SECOND lamp tier —
 * `data-linked-build` repainting a linked-only NEED_BUILD red — plus the
 * `.restartLit` button class. Both died with RestartServerButton.tsx: the
 * version button paints ONE lamp per axis keyed only on `data-lamp-state`, a
 * NEED_BUILD lamp carries the machine (business) colour regardless of the
 * linked tree's machine build state (that state moved into the panel copy),
 * and the old module file is
 * deleted. What survives is the shared five-state color map in
 * VersionButton.module.css — this spec pins that map, the hollow absent ring,
 * and the render seat (a linked failure never repaints the lamp). */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { VersionButton, type VersionButtonProps } from '../src/client/VersionButton.tsx'
import type { RestartSignalView } from '../src/restart.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => { cleanup() })

const t: VersionButtonProps['t'] = key => (en as Record<string, string>)[key] ?? key
const base: VersionButtonProps = { t, configured: true, runningSessions: 0, wide: true }

const SUCCESS = 'var(--dsw-alias-state-success-primary)'
const WARN = 'var(--dsw-alias-state-warn-primary)'
const ERROR = 'var(--dsw-alias-state-error-primary)'
const BUSINESS = 'var(--dsw-alias-state-business-primary)'

// The stylesheet is a CSS module: tests never inject it, jsdom does not
// substitute `var()`, and vitest stubs the module import — the rendered
// button carries NO class names. Walk the module's own source instead and
// read the rule that hangs off each `[data-lamp-state]` seat.
const moduleCss = readFileSync(resolve(import.meta.dirname, '../src/client/VersionButton.module.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')

/** The declarations of one exact-selector rule in the module source. */
function ruleBody(selector: string): string | undefined {
  for (const [, rawSelector, body] of moduleCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if ((rawSelector ?? '').trim() === selector) return body
  }
  return undefined
}

/** The paint (background) one state's lamp rule resolves to. */
function lampPaint(state: string): string | undefined {
  const body = ruleBody(`.lamp[data-lamp-state='${state}']`)
  if (body === undefined) return undefined
  return /(?:^|[\s;])background:\s*([^;]+)/.exec(body)?.[1]?.trim()
}

/** The rendered face lamps' `data-lamp-state` values, host first. */
function renderLamps(signal?: RestartSignalView): (string | null)[] {
  render(<VersionButton {...base} signal={signal} />)
  const button = screen.getByRole('button', { name: en['version.button'] })
  return [...button.querySelectorAll('[data-lamp-state]')].map(lamp => lamp.getAttribute('data-lamp-state'))
}

describe('version button lamp color map (prod-version-mgmt-1211 P1 五态同构同色)', () => {
  it('paints every one of the five states from its own rule', () => {
    // 2026-12-12 实拍改判 (判据源 = 用户原话「等激活 应该是 黄灯，蓝灯 应该是
    // 构建中」): NEED_ACTIVATE = warn 黄 (待人动手), BUILDING = business 蓝
    // (机器在干活); idle 灰退出灯面.
    // 2026-12-16 灯色改判 (判据源 = 用户原话「【need build】不应该黄灯。按设计，
    // 应该是青色灯。」): NEED_BUILD 由 warn 黄 → business 青——黄只留「等你动手」，
    // 欠构建 = 机器自动构建的活 = 词表「青 = 在跑/机器干活」.
    expect(lampPaint('OK')).toBe(SUCCESS)
    expect(lampPaint('NEED_BUILD')).toBe(BUSINESS)
    expect(lampPaint('BUILDING')).toBe(BUSINESS)
    expect(lampPaint('BUILD_FAILED')).toBe(ERROR)
    expect(lampPaint('NEED_ACTIVATE')).toBe(WARN)
    // One map per state — no second tier may exist beside it.
    expect([...moduleCss.matchAll(/\.lamp\[data-lamp-state=/g)]).toHaveLength(5)
  })

  it('keeps an absent judgment as a hollow ring — fail-soft gray, never a false green', () => {
    // No state rule owns `absent`: the base `.lamp` ring does (transparent
    // fill + inset stroke), and no `data-lamp-state='absent'` rule may appear.
    expect(lampPaint('absent')).toBeUndefined()
    const baseRule = ruleBody('.lamp')
    expect(baseRule).toContain('background: transparent')
    expect(baseRule).toContain('inset 0 0 0 1.5px')
  })

  it('renders both axis lamps from the judgment (host first) with no legacy seat', () => {
    expect(renderLamps()).toEqual(['absent', 'absent'])
    cleanup()
    expect(renderLamps({ host: { state: 'BUILDING' }, client: { state: 'OK' } })).toEqual(['BUILDING', 'OK'])
    cleanup()
    expect(renderLamps({ host: { state: 'OK' }, client: { state: 'NEED_ACTIVATE', reasons: ['built'] } }))
      .toEqual(['OK', 'NEED_ACTIVATE'])
  })

  it('never repaints a NEED_BUILD lamp for a linked failure — the linked tier is copy, not color (restart-lamp-buildfail-red-1201 retired)', () => {
    const failed: RestartSignalView = {
      host: { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'failed', linkedBuildFailures: 35 },
      client: { state: 'OK' },
    }
    const building: RestartSignalView = {
      host: { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'building' },
      client: { state: 'OK' },
    }
    // The lamp keys on the state alone: linked `failed` / `building` are no
    // longer a second attribute, so NEED_BUILD keeps the machine colour in
    // both shapes…
    expect(renderLamps(failed)).toEqual(['NEED_BUILD', 'OK'])
    cleanup()
    expect(renderLamps(building)).toEqual(['NEED_BUILD', 'OK'])
    expect(lampPaint('NEED_BUILD')).toBe(BUSINESS)
    // …and the retired seats are gone from the DOM entirely.
    const button = screen.getByRole('button', { name: en['version.button'] })
    expect(button.hasAttribute('data-restart-signal')).toBe(false)
    expect(button.hasAttribute('data-linked-build')).toBe(false)
  })

  it('keeps the own-tree BUILD_FAILED lamp red (zero regression)', () => {
    expect(renderLamps({ host: { state: 'BUILD_FAILED' }, client: { state: 'OK' } }))
      .toEqual(['BUILD_FAILED', 'OK'])
    expect(lampPaint('BUILD_FAILED')).toBe(ERROR)
  })
})

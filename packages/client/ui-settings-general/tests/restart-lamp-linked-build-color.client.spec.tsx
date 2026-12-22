// @vitest-environment jsdom
/** Five-state lamp color map (五态同构同色, prod-version-mgmt-1211 P1).
 *
 * PREMISE CHANGE (restart-lamp-buildfail-red-1201 → prod-version-mgmt-1211):
 * the old spec walked RestartServerButton.module.css for a SECOND lamp tier —
 * `data-linked-build` repainting a linked-only NEED_BUILD red — plus the
 * `.restartLit` button class. Both died with RestartServerButton.tsx: the
 * version button paints ONE lamp per axis keyed on `data-lamp-state`, and the
 * old module file is deleted.
 * PREMISE CHANGE AGAIN (prod-version-mgmt-1211 → linked-lamp-red-reopen-1219):
 * the 12-12 repeal above carried NO 判据源 (audit gap — 同期灯色改判都逐字记了
 * 用户原话，唯独这条没有), and on 2026-12-19 the user ruled the tier BACK
 * (ask 回执 note 逐字「1. Q4 恢复红档 2. Q3 全选」，date 实读 2026-12-19).
 * The restored tier hangs on the LAMP (not the button): an optional
 * `data-linked-build` seat beside `data-lamp-state`, repainted by ONE compound
 * rule — linked failure red; `building` and absent seats keep the machine cyan
 * (不假红); BUILD_FAILED keeps its own red (零回退). This spec pins that map,
 * the hollow absent ring, the render seats, and the restored second tier. */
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
const NEEDBUILD = 'var(--dsw-alias-state-needbuild-primary)'
const BUILDING = 'var(--dsw-alias-state-building-primary)'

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

/** The host face lamp's restored `data-linked-build` tier seat (null = absent). */
function renderLampTier(signal?: RestartSignalView): string | null {
  render(<VersionButton {...base} signal={signal} />)
  const button = screen.getByRole('button', { name: en['version.button'] })
  const [hostLamp] = button.querySelectorAll('[data-lamp-state]')
  return hostLamp?.getAttribute('data-linked-build') ?? null
}

describe('version button lamp color map (prod-version-mgmt-1211 P1 五态同构同色)', () => {
  it('paints every one of the five states from its own rule', () => {
    // 2026-12-12 实拍改判 (判据源 = 用户原话「等激活 应该是 黄灯，蓝灯 应该是
    // 构建中」): NEED_ACTIVATE = warn 黄 (待人动手), BUILDING = 蓝 (机器在干活);
    // idle 灰退出灯面. (2026-12-16 起 BUILDING 改挂 state-building 加深蓝.)
    // 2026-12-16 灯色改判 (判据源 = 用户原话「【need build】不应该黄灯。按设计，
    // 应该是青色灯。」): NEED_BUILD 由 warn 黄 → 青——黄只留「等你动手」，
    // 欠构建 = 机器自动构建的活 = 词表「青 = 在跑/机器干活」.
    // 2026-12-16 定稿·明暗拉开 (判据源 = 用户原话「building 蓝色深一点，need-build
    // 改用青色提亮，相当于靠明暗补足对比度」+「配色 这版 定稿」): 两态必须分漆——
    // NEED_BUILD = state-needbuild 青(亮), BUILDING = state-building 蓝(暗),
    // 深色主题 ΔE67 / ΔL*+22.3; 尺寸维持 7+6 (用户裁定「尺寸维持 7+6」).
    expect(lampPaint('OK')).toBe(SUCCESS)
    expect(lampPaint('NEED_BUILD')).toBe(NEEDBUILD)
    expect(lampPaint('BUILDING')).toBe(BUILDING)
    expect(lampPaint('BUILD_FAILED')).toBe(ERROR)
    expect(lampPaint('NEED_ACTIVATE')).toBe(WARN)
    // One rule per state — the restored linked tier (1219) hangs off a
    // compound selector, never a second single-state map beside it.
    expect([...moduleCss.matchAll(/\.lamp\[data-lamp-state='[A-Z_]+'\]\s*\{/g)]).toHaveLength(5)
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

  it('repaints a NEED_BUILD lamp red for a linked build failure — second tier restored (linked-lamp-red-reopen-1219)', () => {
    // 2026-12-19 恢复红档 (判据源 = ask 回执 note 逐字「1. Q4 恢复红档 2. Q3 全选」,
    // date 实读 2026-12-19): linked 建败 = NEED_BUILD 的第二档色。12-12 废止
    // (95636cbedb) 无判据源 = 审计缺口, 本用例补链 (spec 头注 PREMISE CHANGE AGAIN)。
    const failed: RestartSignalView = {
      host: { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'failed', linkedBuildFailures: 35 },
      client: { state: 'OK' },
    }
    const building: RestartSignalView = {
      host: { state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'building' },
      client: { state: 'OK' },
    }
    // failed → the host lamp carries the tier seat AND the compound rule paints
    // it error (色档命中 error)…
    expect(renderLampTier(failed)).toBe('failed')
    expect(ruleBody(".lamp[data-lamp-state='NEED_BUILD'][data-linked-build='failed']")).toContain(ERROR)
    expect([...moduleCss.matchAll(/\.lamp\[data-lamp-state='NEED_BUILD'\]\[data-linked-build=/g)]).toHaveLength(1)
    cleanup()
    // …building → seat present, colour untouched: stays the machine cyan
    // (不假红也不改青)…
    expect(renderLampTier(building)).toBe('building')
    expect(lampPaint('NEED_BUILD')).toBe(NEEDBUILD)
    cleanup()
    // no linked reading → NO seat at all, NEED_BUILD keeps cyan (缺省不写)…
    expect(renderLampTier({ host: { state: 'NEED_BUILD' }, client: { state: 'OK' } })).toBeNull()
    expect(lampPaint('NEED_BUILD')).toBe(NEEDBUILD)
    // …and the seat lives on the lamp, never on the button (per-axis honesty);
    // the legacy `data-restart-signal` button seat stays retired too.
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

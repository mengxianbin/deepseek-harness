// @vitest-environment jsdom
/** The linked-build lamp tier: `data-linked-build` decides red vs amber for a
 *  linked-only NEED_BUILD, and the module's own rules resolve that seat
 *  (restart-lamp-buildfail-red-1201). Three-way fixture — failed → red,
 *  no failure seat → amber with the attribute absent, BUILD_FAILED → still red. */
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { RestartServerButton, type RestartServerButtonProps } from '../src/client/RestartServerButton.tsx'
import type { RestartSignalView } from '../src/restart.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => { cleanup() })

const t: RestartServerButtonProps['t'] = key => (en as Record<string, string>)[key] ?? key
const base: RestartServerButtonProps = { t, configured: true, runningSessions: 0, wide: true }

const ERROR = 'var(--dsw-alias-state-error-primary)'
const WARN = 'var(--dsw-alias-state-warn-primary)'
const SECONDARY = 'var(--dsw-alias-label-secondary)'

// The stylesheet is a CSS module: tests never inject it, and jsdom does not
// substitute `var()`, so getComputedStyle cannot read the tier. Walk the
// module's own source instead — same selectors jsdom matches against the
// RENDERED button, the same specificity + source-order cascade the browser
// runs for this file — and report the winning `color` declaration.
const moduleCss = readFileSync(new URL('../src/client/RestartServerButton.module.css', import.meta.url), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')

function lampColor(button: Element): string | undefined {
  let winner: { weight: number; order: number; color: string } | undefined
  for (const [order, rule] of [...moduleCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].entries()) {
    const selector = rule[1]?.trim() ?? ''
    if (selector === '') continue
    let matched: boolean
    try { matched = button.matches(selector) } catch { continue }
    if (!matched) continue
    const color = /(?:^|[\s;])color:\s*([^;]+)/.exec(rule[2] ?? '')
    if (color === null) continue
    const value = color[1]?.trim()
    if (value === undefined || value === '') continue
    const weight = (selector.match(/\./g) ?? []).length + (selector.match(/\[/g) ?? []).length
    if (winner === undefined || weight > winner.weight || (weight === winner.weight && order > winner.order)) {
      winner = { weight, order, color: value }
    }
  }
  return winner?.color
}

function renderSignal(signal: RestartSignalView): Element {
  render(<RestartServerButton {...base} signal={signal} />)
  return screen.getByRole('button')
}

describe('restart lamp linked-build color tier (restart-lamp-buildfail-red-1201)', () => {
  it('paints a confirmed linked build FAILURE red through the optional seat', () => {
    const button = renderSignal({ state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'failed', linkedBuildFailures: 35 })
    expect(button.getAttribute('data-restart-signal')).toBe('NEED_BUILD')
    expect(button.getAttribute('data-linked-build')).toBe('failed')
    expect(lampColor(button)).toBe(ERROR)
  })

  it('keeps a plain NEED_BUILD amber and writes no failure seat at all (no false red)', () => {
    const button = renderSignal({ state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web' })
    expect(button.getAttribute('data-restart-signal')).toBe('NEED_BUILD')
    // The seat rides only when the collector confirmed it — an old Host or an
    // unconfirmed pair must not paint red by default.
    expect(button.hasAttribute('data-linked-build')).toBe(false)
    expect(lampColor(button)).toBe(WARN)
  })

  it('reads a linked build still IN PROGRESS as the same gray as BUILDING', () => {
    const button = renderSignal({ state: 'NEED_BUILD', linkedRepo: 'D:/tech/dsh-web', linkedBuild: 'building' })
    expect(button.getAttribute('data-linked-build')).toBe('building')
    expect(lampColor(button)).toBe(SECONDARY)
  })

  it('keeps the own-tree BUILD_FAILED lamp red with the seat absent (zero regression)', () => {
    const button = renderSignal({ state: 'BUILD_FAILED' })
    expect(button.getAttribute('data-restart-signal')).toBe('BUILD_FAILED')
    expect(button.hasAttribute('data-linked-build')).toBe(false)
    expect(lampColor(button)).toBe(ERROR)
  })

  it('drops the lamp and the seat together when the judgment goes dark', () => {
    const button = renderSignal({ state: 'OK' })
    expect(button.hasAttribute('data-restart-signal')).toBe(false)
    expect(button.hasAttribute('data-linked-build')).toBe(false)
  })
})

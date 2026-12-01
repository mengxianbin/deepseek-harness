// @vitest-environment jsdom
/** The linked-build lamp tier: `data-linked-build` decides red vs amber for a
 *  linked-only NEED_BUILD, and the module's own rules resolve that seat
 *  (restart-lamp-buildfail-red-1201). Three-way fixture — failed → red,
 *  no failure seat → amber with the attribute absent, BUILD_FAILED → still red. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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

// The stylesheet is a CSS module: tests never inject it, jsdom does not
// substitute `var()`, and vitest stubs the module import — the rendered
// button carries NO class names, so `element.matches('.restart')` can never
// fire. Walk the module's own source instead and run the same specificity +
// source-order cascade the browser runs for this file, anchoring the match on
// the element's data attributes (the seat that survives the stub) plus the
// component's own button class ids.
const moduleCss = readFileSync(resolve(import.meta.dirname, '../src/client/RestartServerButton.module.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')

/** Class ids RestartServerButton.tsx composes onto this one `<button>`. */
const BUTTON_CLASS_IDS = new Set(['restart', 'restartWide', 'restartRail', 'restartLit'])

/** Whether one raw-source selector applies to the rendered button. */
function selectorFires(selector: string, button: Element): boolean {
  // A pseudo state (`:hover`) never decides the lamp's hue.
  if (selector.includes(':')) return false
  // Only rules hanging off the button itself qualify — `.notice` and
  // `.signalDot` are other elements living in the same module.
  const classes = [...selector.matchAll(/\.([\w-]+)/g)].map(match => match[1] ?? '')
  if (classes.length === 0 || !classes.every(id => BUTTON_CLASS_IDS.has(id))) return false
  for (const [, name, value] of selector.matchAll(/\[([\w-]+)(?:='([^']*)')?\]/g)) {
    if (name === undefined) continue
    if (value === undefined) {
      if (!button.hasAttribute(name)) return false
      continue
    }
    if (button.getAttribute(name) !== value) return false
  }
  return true
}

function lampColor(button: Element): string | undefined {
  let winner: { weight: number; order: number; color: string } | undefined
  for (const [order, rule] of [...moduleCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].entries()) {
    const selector = rule[1]?.trim() ?? ''
    if (selector === '' || !selectorFires(selector, button)) continue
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

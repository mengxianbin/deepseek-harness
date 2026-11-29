/**
 * QuestionToolRow's yellow grounds as CSS text. The pending-row spec asserts
 * the behavior jsdom can see; this reads the declarations behind修正③, which
 * no DOM assertion can prove without layout.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL(
  '../src/client/tool/components/QuestionToolRow.module.css', import.meta.url)), 'utf8')

describe('QuestionToolRow.module.css', () => {
  it('grounds the question area in deep yellow and its options in pale yellow', () => {
    const area = css.match(/\.area\s*\{[^}]*\}/)?.[0] ?? ''
    const option = css.match(/\.option\s*\{[^}]*\}/)?.[0] ?? ''
    expect(area).toContain('background: var(--dsw-alias-state-warn-secondary)')
    expect(option).toContain('background: var(--dsw-alias-state-warn-tertiary)')
  })

  it('never draws a stroke instead of the background', () => {
    // 修正③ ⛔: no left border / outline standing in for the yellow grounds.
    expect(css).not.toMatch(/border-left/)
    expect(css).not.toMatch(/\bborder:/)
    expect(css).not.toMatch(/outline/)
  })
})

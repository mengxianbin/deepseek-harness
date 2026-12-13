/**
 * The turn rail's horizontal anchor as CSS text. jsdom has no layout, so this
 * reads the declaration that parks the rail in the transcript's end lane and
 * evaluates it in the two states that lane takes: no Session panel, where the
 * column fills the body, and one docked in the 40px clear the column leaves.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/chat/TurnNavigator.module.css', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')

/** Declarations of the rule with exactly this selector, with whitespace collapsed. */
function declarationsOf(selector: string): Record<string, string> {
  const rule = new RegExp(`(?:^|[{}])\\s*${selector.replace(/[.[\]():*+^$\\'=]/g, '\\$&')}\\s*\\{([^{}]*)\\}`).exec(css)
  if (rule === null) throw new Error(`TurnNavigator.module.css has no \`${selector}\` rule`)
  return Object.fromEntries((rule[1] ?? '').split(';').map(part => part.trim()).filter(Boolean).map((part): [string, string] => {
    const colon = part.indexOf(':')
    return [part.slice(0, colon).trim(), part.slice(colon + 1).replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim()]
  }))
}

describe('turn rail end lane', () => {
  const rail = declarationsOf('.rail')

  it('anchors the rail to the column’s end edge rather than to the frame', () => {
    expect(rail['right']).toBe('max(12px, calc((100% - var(--dsh-chat-content-width)) / 2 - 34px))')
  })

  it('keeps 6px between the rail and the column and 6px between the rail and a docked panel', () => {
    /** The declaration above, for a box `slot` wide holding a centered column `column` wide. */
    const offset = (slot: number, column: number): number => Math.max(12, (slot - column) / 2 - 34)
    const columnRight = (slot: number, column: number): number => (slot + column) / 2
    const railBox = (slot: number, column: number): [number, number] => {
      const right = slot - offset(slot, column)
      return [right - 28, right]
    }
    // A body the column fills: its gutter is 52.5px, so the rail sits 6px
    // past the column and 18.5px short of the frame's end edge.
    expect(railBox(993, 888)).toEqual([946.5, 974.5])
    expect(railBox(993, 888)[0] - columnRight(993, 888)).toBe(6)
    // A docked panel: the 40px lane the column leaves splits 6 / 28 / 6, and
    // the end inset moves the box without moving the rail off that lane.
    const [start, end] = railBox(1182, 1068)
    expect([start - columnRight(1182, 1068), columnRight(1182, 1068) + 40 - end]).toEqual([6, 6])
    // An occurrence whose column fills its box would push the rail outside,
    // so the offset floors at 12px there, inside the box as it always was.
    expect(offset(500, 468)).toBe(12)
  })
})

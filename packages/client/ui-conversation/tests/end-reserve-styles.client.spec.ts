/**
 * The Conversation body's end reserve as CSS text. jsdom has no layout, so
 * this reads the declarations that turn a requested reserve into the
 * scrollport's end inset and evaluates them around their boundaries; the Web
 * e2e suite measures the resulting layout.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/skeleton/ConversationRoot.module.css', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')

/** Declarations of the rule with exactly this selector, with whitespace collapsed. */
function declarationsOf(selector: string): Record<string, string> {
  const rule = new RegExp(`(?:^|[{}])\\s*${selector.replace(/[.[\]():*+^$\\'=]/g, '\\$&')}\\s*\\{([^{}]*)\\}`).exec(css)
  if (rule === null) throw new Error(`ConversationRoot.module.css has no \`${selector}\` rule`)
  return Object.fromEntries((rule[1] ?? '').split(';').map(part => part.trim()).filter(Boolean).map((part): [string, string] => {
    const colon = part.indexOf(':')
    return [part.slice(0, colon).trim(), part.slice(colon + 1).replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim()]
  }))
}

describe('Conversation body end reserve', () => {
  const body = declarationsOf('.body')

  /** The declarations of `.body`, evaluated for a body `width` wide and a transcript `content` wide. */
  const side = 32
  /** The step the column takes its clearance from: 0px under 1092px of body, 1000px at and above it. */
  const yieldStep = (width: number): number => (width >= 1092 ? 1000 : 0)
  /** The clearance the column may give up: the fill's 112px, plus 0.3 of the yield step. */
  const clearanceMax = (width: number): number => 112 + yieldStep(width) * 0.3
  /** The largest reserve the start gutter can give: the clearance it may give up, less the side inset it keeps. */
  const reserveMax = (width: number): number => clearanceMax(width) - side
  /** The column the fill stands at for a body `width` and a requested `reserve`. */
  const fill = (width: number, reserve = 0): number => width - Math.max(112, Math.min(reserve + 64, clearanceMax(width)))
  const inset = (width: number, content: number, reserve: number): number => Math.min(
    Math.max(0, (reserveMax(width) - reserve) * 10000000 + 1000),
    2 * Math.max(0, reserve - (width - content) / 2),
  )
  /** The space before and after the column once the scrollport pads its end. */
  const gutters = (width: number, content: number, reserve: number): [number, number] => {
    const frame = width - inset(width, content, reserve)
    const column = Math.min(content, frame - 2 * side)
    return [(frame - column) / 2, width - (frame + column) / 2]
  }

  it('derives the largest reserve from the yield step and the side inset, and the inset from that maximum', () => {
    expect(body['--dsh-composer-side-clearance']).toBe('16px')
    expect(body['--dsh-chat-end-reserve-max']).toBe(
      'calc(112px + var(--dsh-chat-yield-step) * 0.3 - var(--dsh-composer-side-clearance) - 16px)',
    )
    expect(body['--dsh-chat-end-inset-resolved']).toBe(
      'min(max(0px, calc((var(--dsh-chat-end-reserve-max) - var(--dsh-chat-end-reserve, 0px)) * 10000000 + 1000px)),'
      + ' calc(2 * max(0px, var(--dsh-chat-end-reserve, 0px)'
      + ' - (var(--dsh-conversation-viewport-width) - var(--dsh-chat-content-width-resolved)) / 2)))',
    )
    expect(body['--dsh-chat-end-inset']).toBe('var(--dsh-chat-end-inset-resolved)')
  })

  it('keeps the continuously varying lengths on the body and publishes resolved lengths to its descendants', () => {
    // Registered without inheritance: a resize that changes them every frame does not restyle the transcript.
    const registered = Object.fromEntries([...css.matchAll(/@property\s+(--[\w-]+)\s*\{([^{}]*)\}/g)]
      .map((match): [string, string] => [match[1] ?? '', (match[2] ?? '').replace(/\s+/g, ' ').trim()]))
    expect(registered).toEqual({
      '--dsh-conversation-column-width': "syntax: '<length>'; inherits: false; initial-value: 0px;",
      '--dsh-conversation-viewport-width': "syntax: '<length>'; inherits: false; initial-value: 0px;",
      '--dsh-chat-content-width-resolved': "syntax: '<length>'; inherits: false; initial-value: 0px;",
      '--dsh-chat-end-reserve-max': "syntax: '<length>'; inherits: false; initial-value: 0px;",
      '--dsh-chat-end-inset-resolved': "syntax: '<length>'; inherits: false; initial-value: 0px;",
    })
    // The inherited public names repeat a computed length, whose text changes only with the resolved width.
    // The step decides whether the column yields the Session panel's room: 0px
    // under 1092px of body, 1000px at and above it, and the clearance takes
    // 0.3 of it (300px) on top of the fill.
    expect(body['--dsh-chat-yield-step']).toBe(
      'min(max(0px, calc((var(--dsh-conversation-column-width) - 1092px) * 10000000 + 1000px)), 1000px)',
    )
    expect(body['--dsh-chat-content-width-resolved']).toBe(
      'calc(var(--dsh-conversation-column-width) - max(112px, min(calc(var(--dsh-chat-end-reserve, 0px) + 64px),'
      + ' calc(112px + var(--dsh-chat-yield-step) * 0.3))))',
    )
    expect(body['--dsh-chat-content-width']).toBe('var(--dsh-chat-content-width-resolved)')
  })

  it('moves the column aside by twice the missing gutter at its own width, and makes no room once the start gutter is at the side inset', () => {
    // Evaluated for a body `width` wide, with the transcript at the column the
    // fill stands at for the reserve it asks for.
    // No reserve: the column fills every pixel but the side inset, centred both ways.
    expect([inset(1153, fill(1153, 0), 0), gutters(1153, fill(1153, 0), 0)]).toEqual([0, [56, 56]])
    expect([inset(640, fill(640, 0), 0), gutters(640, fill(640, 0), 0)]).toEqual([0, [56, 56]])
    // A panel asking for its 348px: the end gutter holds exactly the reserve
    // and the start gutter keeps its lane, at every width that yields the room.
    for (const width of [1092, 1200, 1600, 2013]) {
      expect([inset(width, fill(width, 348), 348), gutters(width, fill(width, 348), 348)])
        .toEqual([284, [64, 348]])
    }
    // Under 1092px the maximum covers none of it: no inset, and the column
    // fills instead of moving aside.
    for (const width of [1091, 800, 640]) {
      expect([reserveMax(width), inset(width, fill(width, 348), 348), gutters(width, fill(width, 348), 348)])
        .toEqual([80, 0, [56, 56]])
    }
    // The maximum is what the start gutter can give: the column keeps its
    // side inset and the end takes everything over it, so a reserve at the
    // maximum leaves 32px before the column and the reserve after it.
    expect([reserveMax(1091), reserveMax(1092), reserveMax(1600)]).toEqual([80, 380, 380])
    expect([inset(1600, fill(1600, 380), 380), gutters(1600, fill(1600, 380), 380)]).toEqual([348, [32, 380]])
    // One pixel above the maximum gets no inset at all, one just inside it
    // still gets the gutter it asked for: the gate is all or nothing, to a
    // ten-thousandth of a pixel.
    expect(inset(1600, fill(1600, 381), 381)).toBe(0)
    expect(inset(1600, fill(1600, 379.96), 379.96)).toBeCloseTo(347.92, 6)
    // A body too narrow for the panel's room gets none of it: the maximum
    // gates the inset before the missing gutter is even measured.
    expect([reserveMax(600), inset(600, fill(600, 348), 348)]).toEqual([80, 0])
    // And the fill never stands wider than the body it fills — its clearance
    // is at least the side inset — so the content-wider-than-body case the
    // old maximum used to gate out cannot arise any more.
    expect(fill(600, 348)).toBeLessThan(600)
    expect(fill(600)).toBeLessThan(600)
  })

  it('pads the scrollport end by the inset and makes no room in an embedded occurrence', () => {
    expect(declarationsOf('.scrollBody')['padding-inline-end']).toBe('var(--dsh-chat-end-inset)')
    // The inset applies at once unless a stylesheet sets the transition for a change it wants animated.
    expect(declarationsOf('.scrollBody')['transition']).toBe('padding-inline-end var(--dsh-chat-end-reserve-transition, 0s)')
    const embedded = declarationsOf('.embeddedBody')
    expect([embedded['--dsh-chat-end-reserve-max'], embedded['--dsh-chat-end-inset']]).toEqual(['0px', '0px'])
  })

  it('fills the body to its side inset, keeps the Session panel\u2019s room, and leaves the turn rail its lane', () => {
    // No panel: the column takes every pixel but the inset on each edge.
    expect(fill(1600)).toBe(1488)
    expect(gutters(1600, fill(1600), 0)).toEqual([56, 56])
    // A panel asking for its 348px: the start inset keeps its lane and the
    // end gutter holds exactly the reserve, so the panel docks at its minimum.
    const content = fill(1600, 348)
    expect(content).toBe(1188)
    expect([inset(1600, content, 348), gutters(1600, content, 348)]).toEqual([284, [64, 348]])
    // The turn rail parks 12px inside the frame's end edge, 28px wide: it sits
    // in the lane the column leaves before the panel, on neither of them.
    expect(1600 - inset(1600, content, 348) - 40 - (64 + content)).toBe(24)
    // Under 1092px of body the panel reads no room at a filled width, so it
    // hides and the column keeps every pixel but the 48px side inset.
    expect([fill(1091, 348), fill(900, 348), fill(700, 348), fill(500, 348)]).toEqual([979, 788, 588, 388])
    // At 1092px the column still stands at the 680px it always had, and the
    // panel's probe first reads its room there: the probe, the maximum, and
    // the clearance all take their value from the same width, so the dock
    // decision and the inset flip together with nothing left to disagree.
    expect(fill(1092, 348)).toBe(680)
    expect(reserveMax(1092)).toBeGreaterThanOrEqual(348)
    expect(reserveMax(1091)).toBeLessThan(348)
  })
})

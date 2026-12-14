// @vitest-environment jsdom
/**
 * A transcript width change reflows the whole column, and native scroll anchoring does not follow it:
 * a 224px sidebar toggle left `scrollTop` byte-identical while the row under the reading line slid
 * 8-22px (2026-12-13). `realignWidth` writes the sampled reading line back instead. These cases pin
 * the correction itself, the four states that must defer to it, and the sampling lifecycle.
 */
import { expect, it, onTestFinished, vi } from 'vitest'
import { ChatViewport } from '../src/client/chat/use-chat-viewport.ts'

interface Harness {
  viewport: ChatViewport
  scroller: HTMLElement
  rows: Record<string, HTMLElement>
  /** Fire the size observer the harness captured from `attach`. */
  notify: () => void
  setWidth: (width: number) => void
  setTop: (key: string, top: number) => void
}

/**
 * A scrollport with two mocked rows: `above` sits off-screen, `reading` is the row straddling the 120px reading
 * line (top at 100px), and the reader is 500px into a 2000px document.
 * @param sampled - whether rows exist when `attach` samples the first reading line.
 */
function harness(sampled = true): Harness {
  let resize: ResizeObserverCallback | undefined
  class Observer implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) { resize = callback }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', Observer)
  onTestFinished(() => { vi.unstubAllGlobals() })

  const scroller = document.createElement('div')
  document.body.append(scroller)
  const viewport = new ChatViewport()
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint')
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: undefined })
  onTestFinished(() => {
    viewport.detach()
    scroller.remove()
    if (hitTest === undefined) Reflect.deleteProperty(document, 'elementsFromPoint')
    else Object.defineProperty(document, 'elementsFromPoint', hitTest)
    vi.restoreAllMocks()
  })

  let width = 500
  const tops: Record<string, number> = {}
  const rows: Record<string, HTMLElement> = {}
  Object.defineProperties(scroller, {
    clientHeight: { configurable: true, value: 300 },
    scrollHeight: { configurable: true, value: 2_000 },
    clientWidth: { configurable: true, get: () => width },
  })
  vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 300))

  const row = (key: string, top: number): HTMLElement => {
    const element = document.createElement('div')
    element.textContent = key
    element.dataset.chatAnchorKey = key
    element.dataset.chatFlowKey = key
    tops[key] = top
    scroller.append(element)
    vi.spyOn(element, 'getBoundingClientRect').mockImplementation(() =>
      new DOMRect(0, tops[key]! - scroller.scrollTop, 500, 60))
    rows[key] = element
    return element
  }

  if (sampled) { row('above', 400); row('reading', 600) }
  scroller.scrollTop = 500
  viewport.attach(scroller, scroller)

  const notify = (): void => {
    const entry: ResizeObserverEntry = {
      target: scroller, contentRect: new DOMRect(),
      borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [],
    }
    resize?.([entry], {} as ResizeObserver)
  }
  return {
    viewport, scroller, rows, notify,
    setWidth: (next: number) => { width = next },
    setTop: (key, next) => { tops[key] = next },
  }
}

it('carries the reading line through a transcript width change', () => {
  const h = harness()
  // The column narrows and the rows above the reader grow by 60px, so the reading line would slide.
  h.setTop('reading', 660)
  h.setWidth(300)
  h.notify()
  // The row is back at the 100px offset it held before the reflow, at the cost of 60px of scrollTop.
  expect(h.scroller.scrollTop).toBe(560)
  expect(h.rows.reading!.getBoundingClientRect().top).toBe(100)
})

it('leaves the reading line alone when the width did not change', () => {
  const h = harness()
  h.setTop('reading', 660)
  h.notify()
  expect(h.scroller.scrollTop).toBe(500)
  expect(h.rows.reading!.getBoundingClientRect().top).toBe(160)
})

it('leaves the reading line alone before a position has been sampled', () => {
  const h = harness(false)
  h.rows.above = document.createElement('div')
  h.rows.above.dataset.chatAnchorKey = 'above'
  h.rows.above.dataset.chatFlowKey = 'above'
  h.rows.above.textContent = 'above'
  h.scroller.append(h.rows.above)
  h.setTop('reading', 660)
  h.setWidth(300)
  h.notify()
  expect(h.scroller.scrollTop).toBe(500)
})

it('defers to paging that already owns the correction', () => {
  const h = harness()
  h.viewport.beginPreserving()
  expect(h.viewport.preserving).toBe(true)
  h.setTop('reading', 660)
  h.setWidth(300)
  h.notify()
  expect(h.scroller.scrollTop).toBe(500)
})

it('defers to a fold that is still in flight', () => {
  const h = harness()
  vi.spyOn(h.viewport.motion, 'foldActive').mockReturnValue(true)
  h.setTop('reading', 660)
  h.setWidth(300)
  h.notify()
  expect(h.scroller.scrollTop).toBe(500)
})

it('re-samples on scrollend so the next width change restores the newer position', () => {
  const h = harness()
  // A later reflow moves the reading line to 120px and the reader settles there.
  h.setTop('reading', 620)
  h.scroller.dispatchEvent(new Event('scrollend'))
  h.setTop('reading', 680)
  h.setWidth(300)
  h.notify()
  // The attach-time sample (100px) would have landed at 680; the scrollend sample lands at 560.
  expect(h.scroller.scrollTop).toBe(560)
  expect(h.rows.reading!.getBoundingClientRect().top).toBe(120)
})

it('writes nothing from a size observation that outlives detach', () => {
  const h = harness()
  h.setTop('reading', 660)
  h.setWidth(300)
  h.viewport.detach()
  h.notify()
  expect(h.scroller.scrollTop).toBe(500)
})

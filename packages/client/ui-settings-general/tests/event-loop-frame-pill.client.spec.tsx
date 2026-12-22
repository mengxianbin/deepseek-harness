// @vitest-environment jsdom
/**
 * Frame-interval pill fixtures (event-loop-frame-pill-1123 +
 * event-loop-pill-placeholder-1123): the fail-soft contract both ways — a
 * refused `GET /api/event-loop/state` must leave no face at all (pill 消失,
 * no console error, no unhandled rejection, and NO lingering placeholder),
 * a healthy answer must render the rounded value with the monitor's light —
 * the p99 wording rides hover/aria only (2026-11-23 口径: 只去 p99 文字) —
 * and the first pull in flight paints the in-flight placeholder immediately,
 * replaced by the real reading once it settles. The pull rides the shared
 * chain (pullEventLoopHealth), so the fetch seam here is the page-global one
 * the chain resolves at call time. The hover label additionally carries the
 * routine p50 line (freshness-pill-1201) while the body keeps its single
 * value and its single lamp (禁双灯断言钉在这里), and the cadence block pins
 * the two pull rhythms (event-loop-roll-1213): `HEALTH_POLL_MS` (5 s) while
 * idle, `HOVER_POLL_MS` (1 s) while the pointer rests on the pill.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { EventLoopFramePill } from '../src/client/EventLoopFramePill.tsx'
import { HEALTH_POLL_MS, HOVER_POLL_MS } from '../src/client/event-loop-health.ts'
import { en } from '../src/client/locales.ts'
import type { EventLoopFramePillProps } from '../src/client/EventLoopFramePill.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** Dictionary stub: the seat's keys resolve, params interpolate (copy shape is asserted elsewhere). */
const t: EventLoopFramePillProps['t'] = (key, params) => {
  const template = (en as Record<string, string>)[key] ?? key
  return Object.entries(params ?? {}).reduce(
    (message, [name, value]) => message.replaceAll(`{${name}}`, String(value)),
    template,
  )
}

const VALID_LOOP = {
  at: 1_795_400_000_000,
  windowSec: 60,
  p99: 12.4,
  max: 30,
  p50: 4,
  mean: 6,
  elu: 0.12,
  light: 'green',
  consecutiveOver: 0,
  consecutiveNormal: 5,
  overWindows: 0,
  history: [],
  attribution: [],
  unattributed: { count: 0, worstMs: 0, lastAt: 0, dumps: 0 },
  events: [],
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

describe('EventLoopFramePill fail-soft', () => {
  it('renders nothing when the state probe is refused (pill 消失, 页面无报错)', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('fixture: connection refused'))))

    const { container } = render(<EventLoopFramePill t={t} wide />)
    // The refused pull settles into the null state; give the microtasks a beat.
    await waitFor(() => {
      expect(fetch).toHaveBeenCalled()
    })
    await waitFor(() => {
      expect(container.querySelector('[data-event-loop-pill]')).toBeNull()
      // 反例判据：占位不得在拒答态常驻 — refusal drops the placeholder too.
      expect(container.querySelector('[data-event-loop-pill-loading]')).toBeNull()
    })
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('renders the rounded value (no p99 text) with the monitor light when the probe answers', async () => {
    vi.stubGlobal('fetch', vi.fn((input: string) => Promise.resolve(
      input.includes('/api/event-loop/state')
        ? jsonResponse(VALID_LOOP)
        : jsonResponse({ at: 1, maxSlots: 4, held: 0, queued: 0, queueOldestMs: 0, waitP95: 0 }),
    )))

    const { container } = render(<EventLoopFramePill t={t} wide />)
    const pill = await waitFor(() => {
      const node = container.querySelector('[data-event-loop-pill]')
      expect(node).not.toBeNull()
      return node as HTMLElement
    })
    // formatDelay(12.4) === '12ms' (round), light comes straight from the probe.
    expect(pill.getAttribute('data-event-loop-pill')).toBe('12ms')
    expect(pill.getAttribute('data-light')).toBe('green')
    expect(pill.textContent).toContain('12ms')
    // 只去 p99 文字：可见面不带标签，p99 措辞只活在 hover/aria（2026-11-23 口径）。
    expect(pill.textContent).not.toContain('p99')
    expect(pill.getAttribute('aria-label')).toContain('p99')
    // The lamp dot carries the probe's green class (CSS-module hashed name).
    expect(pill.querySelector('[aria-hidden="true"]')?.className).toMatch(/dot_green|dot_/)
    // 真数据到达即替换：the in-flight placeholder is gone once the value lands.
    expect(container.querySelector('[data-event-loop-pill-loading]')).toBeNull()
  })

  it('renders the gray no-data face (`--`) when the probe reports dataMs null', async () => {
    // 无数据态（eventloop-nodata-lamp-1129）：dataMs=null + light=gray → 灯面
    // `--` + 灰点，⛔ 不折毫秒数（读不到数 ≠ 0ms、 ≠ 慢/坏）。
    vi.stubGlobal('fetch', vi.fn((input: string) => Promise.resolve(
      input.includes('/api/event-loop/state')
        ? jsonResponse({
          ...VALID_LOOP,
          p50: null, p99: null, max: null, mean: null,
          light: 'gray', dataMs: null,
          history: [{ at: 1, p50: null, p99: null, max: null, mean: null, elu: 0.1, over: false, light: 'gray', dataMs: null }],
          events: [{ at: 2, kind: 'unavailable', nodata: 300 }],
        })
        : jsonResponse({ at: 1, maxSlots: 4, held: 0, queued: 0, queueOldestMs: 0, waitP95: 0 }),
    )))

    const { container } = render(<EventLoopFramePill t={t} wide />)
    const pill = await waitFor(() => {
      const node = container.querySelector('[data-event-loop-pill]')
      expect(node).not.toBeNull()
      return node as HTMLElement
    })
    expect(pill.getAttribute('data-event-loop-pill')).toBe('--')
    expect(pill.getAttribute('data-light')).toBe('gray')
    expect(pill.textContent).toContain('--')
    // 零假读数：灰面不出现任何毫秒数。
    expect(pill.textContent).not.toMatch(/\d+ms|\d+\.\d+s/)
    // aria label carries the gray wording (en dictionary).
    expect(pill.getAttribute('aria-label')).toContain('No data')
    // 灰点 class 在场（CSS-module 哈希名）。
    expect(pill.querySelector('[aria-hidden="true"]')?.className).toMatch(/dot_gray|dot_/)
    expect(container.querySelector('[data-event-loop-pill-loading]')).toBeNull()
  })

  it('shows the in-flight placeholder face while the first pull has not settled', async () => {
    // 段1 反转（原「keeps the pill hidden」）：never-resolving fetch paints the
    // placeholder immediately — no value claim (data-event-loop-pill absent),
    // but the seat is never blank.
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))
    const { container } = render(<EventLoopFramePill t={t} wide />)
    const loading = container.querySelector('[data-event-loop-pill-loading]')
    expect(loading).not.toBeNull()
    expect(loading?.getAttribute('aria-busy')).toBe('true')
    // No stale guess: the value face stays absent until the probe settles.
    expect(container.querySelector('[data-event-loop-pill]')).toBeNull()
  })

  it('replaces the placeholder with the real reading once the first pull settles', async () => {
    // Deferred first answer: placeholder first, real value swaps in on settle.
    let answer: ((response: Response) => void) | undefined
    vi.stubGlobal('fetch', vi.fn((input: string) => new Promise<Response>((resolve) => {
      if (input.includes('/api/event-loop/state')) answer = resolve
      else resolve(jsonResponse({ at: 1, maxSlots: 4, held: 0, queued: 0, queueOldestMs: 0, waitP95: 0 }))
    })))

    const { container } = render(<EventLoopFramePill t={t} wide />)
    expect(container.querySelector('[data-event-loop-pill-loading]')).not.toBeNull()
    expect(container.querySelector('[data-event-loop-pill]')).toBeNull()

    answer?.(jsonResponse(VALID_LOOP))
    const pill = await waitFor(() => {
      const node = container.querySelector('[data-event-loop-pill]')
      expect(node).not.toBeNull()
      return node as HTMLElement
    })
    expect(pill.getAttribute('data-event-loop-pill')).toBe('12ms')
    expect(container.querySelector('[data-event-loop-pill-loading]')).toBeNull()
  })
})

describe('EventLoopFramePill hover p50 (freshness-pill-1201)', () => {
  it('carries the routine p50 line in the hover text with exactly one lamp on the body', async () => {
    // jsdom has no ResizeObserver; the tooltip measures its bubble through it.
    vi.stubGlobal('ResizeObserver', class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    })
    vi.stubGlobal('fetch', vi.fn((input: string) => Promise.resolve(
      input.includes('/api/event-loop/state')
        ? jsonResponse(VALID_LOOP)
        : jsonResponse({ at: 1, maxSlots: 4, held: 0, queued: 0, queueOldestMs: 0, waitP95: 0 }),
    )))

    const { container } = render(<EventLoopFramePill t={t} wide />)
    const pill = await waitFor(() => {
      const node = container.querySelector('[data-event-loop-pill]')
      expect(node).not.toBeNull()
      return node as HTMLElement
    })
    // Keyboard focus opens the tooltip immediately (focusDelayMs defaults to
    // 0); the keydown first clears any pointer modality left by other tests.
    fireEvent.keyDown(document.body, { key: 'Tab' })
    fireEvent.focus(pill)
    const bubble = container.querySelector('[role="tooltip"]')
    expect(bubble).not.toBeNull()
    const hover = bubble?.textContent ?? ''
    // p50 rides the hover as its own line (VALID_LOOP.p50 = 4 → formatDelay →
    // '4ms'), beside the untouched p99 verdict wording — both readings in the
    // tooltip, the join is a line break (加一行).
    expect(hover).toContain('p50')
    expect(hover).toContain('4ms')
    expect(hover).toContain('p99')
    expect(hover).toContain('\n')
    // 反例判据（禁双灯）: exactly ONE lamp element on the pill body.
    expect(pill.querySelectorAll('[class*="dot"]')).toHaveLength(1)
    // Body face unchanged: single value, no percentile wording outside hover.
    expect(pill.getAttribute('data-event-loop-pill')).toBe('12ms')
    expect(pill.textContent).not.toContain('p50')
    expect(pill.textContent).not.toContain('p99')
  })
})

describe('EventLoopFramePill hover CPU (cpu-hover-live-1209)', () => {
  it('carries the single-core CPU reading in the hover text with the body untouched', async () => {
    // 判据① 三断言：hover 含 CPU 读数 + 药丸仍恰一灯 + body 仍零 p50 文字。
    // 裁定 T3 = 「药丸不变，cpu% 只加 hover」——CPU 是 hover 第三行，不进 body。
    vi.stubGlobal('ResizeObserver', class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    })
    vi.stubGlobal('fetch', vi.fn((input: string) => Promise.resolve(
      input.includes('/api/event-loop/state')
        ? jsonResponse(VALID_LOOP)
        : jsonResponse({ at: 1, maxSlots: 4, held: 0, queued: 0, queueOldestMs: 0, waitP95: 0 }),
    )))

    const { container } = render(<EventLoopFramePill t={t} wide />)
    const pill = await waitFor(() => {
      const node = container.querySelector('[data-event-loop-pill]')
      expect(node).not.toBeNull()
      return node as HTMLElement
    })
    fireEvent.keyDown(document.body, { key: 'Tab' })
    fireEvent.focus(pill)
    const bubble = container.querySelector('[role="tooltip"]')
    expect(bubble).not.toBeNull()
    const hover = bubble?.textContent ?? ''
    // ① hover 含 CPU 读数：VALID_LOOP.elu = 0.12 → Math.round(0.12 * 100) = 12%.
    expect(hover).toContain('12%')
    expect(hover).toContain('CPU')
    // ② 反例判据（禁双灯）: exactly ONE lamp element on the pill body.
    expect(pill.querySelectorAll('[class*="dot"]')).toHaveLength(1)
    // ③ body 零改：单值、零百分位文字（p50 只活在 hover）。
    expect(pill.getAttribute('data-event-loop-pill')).toBe('12ms')
    expect(pill.textContent).not.toContain('p50')
    expect(pill.textContent).not.toContain('12%')
  })
})

describe('EventLoopFramePill collapsed rail (rail-frame-pill-1213)', () => {
  it('keeps the lamp on the compact face and moves the readout into the hover', async () => {
    // 判据①②③：窄栏恰一灯 + body 零读数文字 + 数值改由 hover 承载。
    // 收窄后帧延迟灯不能消失（原 `wide &&` 门正是它缺席的原因）；36px 栏放
    // 不下 `12ms`，所以灯留下、数字挪走——数字没有丢，只换了位置。
    vi.stubGlobal('ResizeObserver', class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    })
    vi.stubGlobal('fetch', vi.fn((input: string) => Promise.resolve(
      input.includes('/api/event-loop/state')
        ? jsonResponse(VALID_LOOP)
        : jsonResponse({ at: 1, maxSlots: 4, held: 0, queued: 0, queueOldestMs: 0, waitP95: 0 }),
    )))

    const { container } = render(<EventLoopFramePill t={t} wide={false} />)
    const pill = await waitFor(() => {
      const node = container.querySelector('[data-event-loop-pill]')
      expect(node).not.toBeNull()
      return node as HTMLElement
    })
    // ① 恰一灯（禁双灯断言沿用）。
    expect(pill.querySelectorAll('[class*="dot"]')).toHaveLength(1)
    // ② body 零读数文字——窄栏唯一放得下的就是灯。
    expect(pill.textContent).toBe('')
    // 数值没丢：仍挂 data 属性与 aria-label，hover 里照旧。
    expect(pill.getAttribute('data-event-loop-pill')).toBe('12ms')
    expect(pill.getAttribute('aria-label')).toContain('12ms')
    // ③ hover 是窄栏读到数字的唯一通道。
    fireEvent.keyDown(document.body, { key: 'Tab' })
    fireEvent.focus(pill)
    const bubble = container.querySelector('[role="tooltip"]')
    expect(bubble).not.toBeNull()
    expect(bubble?.textContent ?? '').toContain('12ms')
  })

  it('paints the in-flight placeholder as a bare lamp in the rail', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))
    const { container } = render(<EventLoopFramePill t={t} wide={false} />)
    const loading = container.querySelector('[data-event-loop-pill-loading]')
    expect(loading).not.toBeNull()
    expect(loading?.getAttribute('aria-busy')).toBe('true')
    // 占位在窄栏也只有灯：宽栏的 `…` 不挤进 36px。
    expect(loading?.querySelectorAll('[class*="dot"]')).toHaveLength(1)
    expect(loading?.textContent).toBe('')
    expect(container.querySelector('[data-event-loop-pill]')).toBeNull()
  })

  it('still renders nothing at all when the probe refuses (fail-soft 不因窄栏改变)', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('fixture: connection refused'))))

    const { container } = render(<EventLoopFramePill t={t} wide={false} />)
    await waitFor(() => {
      expect(fetch).toHaveBeenCalled()
    })
    await waitFor(() => {
      expect(container.querySelector('[data-event-loop-pill]')).toBeNull()
      expect(container.querySelector('[data-event-loop-pill-loading]')).toBeNull()
    })
    expect(consoleError).not.toHaveBeenCalled()
  })
})

describe('EventLoopFramePill pull cadence (event-loop-roll-1213)', () => {
  /** jsdom has no ResizeObserver; the tooltip measures its bubble through it. */
  function stubResizeObserver(): void {
    vi.stubGlobal('ResizeObserver', class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    })
  }

  /** Both probe halves answer with valid payloads, so every pull round is two fetches. */
  function stubCadenceFetch(): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn((input: string) => Promise.resolve(
      input.includes('/api/event-loop/state')
        ? jsonResponse(VALID_LOOP)
        : jsonResponse({ at: 1, maxSlots: 4, held: 0, queued: 0, queueOldestMs: 0, waitP95: 0 }),
    ))
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('pulls at 5s while idle and at 1s while hovered (hover re-pulls at once)', async () => {
    vi.useFakeTimers()
    stubResizeObserver()
    const fetchMock = stubCadenceFetch()

    const { container } = render(<EventLoopFramePill t={t} wide />)
    // 挂载即拉一次：one round = the two probe halves.
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Idle rhythm = HEALTH_POLL_MS (5 s): 4 999 ms of nothing, then a round.
    await act(async () => { await vi.advanceTimersByTimeAsync(4_999) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(fetchMock).toHaveBeenCalledTimes(4)

    // Entering the pill re-arms the effect: one immediate pull, then 1 s ticks.
    const pill = container.querySelector('[data-event-loop-pill]') as HTMLElement
    await act(async () => { fireEvent.pointerEnter(pill) })
    expect(fetchMock).toHaveBeenCalledTimes(6)
    await act(async () => { await vi.advanceTimersByTimeAsync(999) })
    expect(fetchMock).toHaveBeenCalledTimes(6)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(fetchMock).toHaveBeenCalledTimes(8)

    // Leaving the pill drops back to the idle 5 s rhythm (again with one pull).
    await act(async () => { fireEvent.pointerLeave(pill) })
    expect(fetchMock).toHaveBeenCalledTimes(10)
    await act(async () => { await vi.advanceTimersByTimeAsync(4_999) })
    expect(fetchMock).toHaveBeenCalledTimes(10)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(fetchMock).toHaveBeenCalledTimes(12)
  })

  it('pins the two cadence constants (5 s idle / 1 s hover)', () => {
    expect(HEALTH_POLL_MS).toBe(5_000)
    expect(HOVER_POLL_MS).toBe(1_000)
  })
})

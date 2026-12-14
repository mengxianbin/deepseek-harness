/**
 * Server main-loop frame-interval pill in the settings trigger row
 * (event-loop-frame-pill-1123): the gear-adjacent glance chip carrying the
 * recent window's value plus the monitor's lamp color — the p99 wording rides
 * the hover label and aria only (2026-11-23 口径: 只去 p99 文字、数值保留) —
 * and the hover carries one extra line with the routine p50 reading
 * (freshness-pill-1201: display-only, hover face; the pill body keeps its
 * single value and the 250ms/2000ms
 * judgments stay server-side in event-loop-monitor, this seat only renders
 * them (⛔ no threshold copy of its own). Rides the System-health card's
 * pull chain verbatim (`pullEventLoopHealth`, same visibility re-pull): no
 * new endpoint, no second poller — only the cadence is pill-specific
 * (`event-loop-roll-1213`): `HEALTH_POLL_MS` (5 s) while idle and
 * `HOVER_POLL_MS` (1 s) while the pointer rests on the pill, so the glance
 * chip tracks the sampler's rolling readout the moment anyone looks at it.
 * First pull in flight (`undefined`) paints the in-flight placeholder face
 * immediately (event-loop-pill-placeholder-1123) so a sidebar re-expand is
 * never blank for the ~1.3s the overview sweep blocks the probe; the real
 * value replaces it the moment the pull settles. Fail-soft by construction:
 * a refused or absent probe (403 fence, dead server, malformed body) settles
 * to `null` and the pill unrendered — the placeholder covers the in-flight
 * state only, so 面消失 ≠ 面变坏 holds on the refusal path, and never a
 * second red light (one fact, one lamp face).
 */
import { useEffect, useState } from 'react'
import clsx from 'clsx'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { HEALTH_POLL_MS, HOVER_POLL_MS, pullEventLoopHealth, type EventLoopStateView } from './event-loop-health.ts'
import css from './EventLoopFramePill.module.css'

/** Copy seat; the value below arrives from the shared probe pull. */
export type EventLoopFramePillProps = PropsLocale<'settings'> & {
  /** Expanded sidebar column — the collapsed rail renders the compact lamp face
   * (rail-frame-pill-1213): the 36px rail cannot carry the value, so the
   * readout rides the hover exactly as the wide pill's extra lines do. */
  wide: boolean
}

/** Lamp key per probe light (the server owns these judgments, not this seat). */
const LIGHT_KEYS = {
  green: 'eventLoop.light.green',
  yellow: 'eventLoop.light.yellow',
  red: 'eventLoop.light.red',
  gray: 'eventLoop.light.gray',
} as const

/** Delay formatting identical to the System-health card's metric row. */
function formatDelay(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
}

/**
 * Render the frame-interval pill: value + lamp while the probe answers, the
 * in-flight placeholder face while the first pull has not settled (no stale
 * guess, but never blank either), and nothing at all once the probe refuses.
 * @param props - composed Settings slot copy seat plus the sidebar width share.
 * @returns the pill element, or `null` when there is no face to show.
 */
export function EventLoopFramePill({ t, wide }: EventLoopFramePillProps) {
  const [loop, setLoop] = useState<EventLoopStateView | null | undefined>(undefined)
  // Pointer resting on the pill arms the fast cadence (event-loop-roll-1213);
  // the body face itself never changes with it — only how fresh the number is.
  const [hovered, setHovered] = useState(false)

  // Same pull lifecycle as EventLoopHealthCard (immediate pull, re-pull on tab
  // return) with one cadence switch (event-loop-roll-1213): HOVER_POLL_MS
  // (1 s) while hovered, HEALTH_POLL_MS (5 s) otherwise. The effect re-arms on
  // every hover change, so entering/leaving re-pulls once right away.
  useEffect(() => {
    let alive = true
    const pull = (): void => {
      void pullEventLoopHealth().then((next) => {
        if (alive) setLoop(next.eventLoop)
      })
    }
    pull()
    const timer = setInterval(pull, hovered ? HOVER_POLL_MS : HEALTH_POLL_MS)
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') pull()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [hovered])

  // In-flight first pull: the placeholder face paints immediately and the
  // real reading replaces it the moment the pull settles (段1 立即有脸).
  // No metric key here: the merged p99-only-in-hover 口径 deleted
  // `eventLoop.pill.metric`, and the placeholder claims no value anyway.
  if (loop === undefined) {
    return (
      <span className={clsx(css.pill, !wide && css.pillRail)} data-event-loop-pill-loading aria-busy="true">
        <span className={`${css.dot} ${css.dot_loading}`} aria-hidden="true" />
        {wide && <span aria-hidden="true">…</span>}
      </span>
    )
  }
  // Fail-soft: refused probe or malformed payload → no face (占位不覆盖拒答态).
  if (loop === null) return null
  // 无数据态（eventloop-nodata-lamp-1129）：dataMs=null → 灯面 `--`（读不到数
  // ≠ 慢/坏，不折毫秒数)；旧格式 state（无 dataMs 键）仍按 p99 数值渲染。
  const value = loop.dataMs === null ? '--' : formatDelay(loop.p99 ?? 0)
  // p50 rides the hover only (freshness-pill-1201): the routine median is
  // context for the p99 verdict, not a second face — pill body, the single
  // lamp and the 250/2000 p99 criteria are all untouched. `== null` also
  // covers a pre-p50 state key; the no-data face shows `--`, never a
  // fabricated reading.
  const p50 = loop.dataMs === null || loop.p50 == null ? '--' : formatDelay(loop.p50)
  // The single-core CPU reading rides the hover as its THIRD line
  // (cpu-hover-live-1209;裁定 T3 = 「药丸不变，cpu% 只加 hover」): the ratio
  // already travels the shared pull as `elu` (server-side `host_cpu_ratio`),
  // so this seat only renders it — body, the single lamp and the 250/2000 p99
  // criteria all stay untouched (⛔ no threshold copy, no second face).
  const cpu = `${Math.round(loop.elu * 100)}%`
  const light = t(LIGHT_KEYS[loop.light])
  return (
    <Tooltip
      label={() => [
        t('eventLoop.pill.label', { value, light }),
        t('eventLoop.pill.p50', { p50 }),
        t('eventLoop.pill.cpu', { cpu }),
        t('eventLoop.pill.tooltip', { n: String(loop.windowSec) }),
      ].join('\n')}
      delayMs={500}
      side={wide ? 'top' : 'right'}
    >
      <span
        className={clsx(css.pill, !wide && css.pillRail)}
        data-event-loop-pill={value}
        data-light={loop.light}
        aria-label={t('eventLoop.pill.label', { value, light })}
        onPointerEnter={() => { setHovered(true) }}
        onPointerLeave={() => { setHovered(false) }}
      >
        <span className={`${css.dot} ${css[`dot_${loop.light}`] ?? ''}`} aria-hidden="true" />
        {wide && <span aria-hidden="true">{value}</span>}
      </span>
    </Tooltip>
  )
}

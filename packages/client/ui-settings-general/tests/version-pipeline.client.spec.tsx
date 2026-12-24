// @vitest-environment jsdom
/**
 * version-lamp-selfconsistency-1224 · G3 焊点 — the pipeline display seat's
 * own spec (判据② three fixtures: host NEED_BUILD / client OK / client ABSENT;
 * 判据③ the seat note saying the numbers never feed a judgment; plus the
 * fail-soft and wire-validator legs). Existing panel specs stay untouched:
 * every fixture here either carries the seat or proves its absence renders
 * nothing. The collector-side same-source unit tests live in the host spec
 * (`version-pipeline.host.spec.ts`) — `restart-signal.ts` belongs to the host
 * program, not this client one (TS6307).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { VersionButton, axisSignalCopy, type VersionButtonProps } from '../src/client/VersionButton.tsx'
import type { RestartPipeline, RestartSignalAxisView } from '../src/restart.ts'
import { resolvePipelineSeat, resolveRestartSignal } from '../src/restart.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => { cleanup() })

const t = makeTranslate(en)
const base: VersionButtonProps = { t, configured: true, runningSessions: 0, wide: true }

/** Click the version face and return the portalled panel (components spec's habit). */
function openPanel(): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: en['version.button'] }))
  return screen.getByRole('dialog', { name: en['version.panel.title'] })
}

/** The judged axes of fixture ①: host NEED_BUILD(source), client OK. */
const hostNeedBuild: RestartSignalAxisView = { state: 'NEED_BUILD', reasons: ['source'] }
const clientOk: RestartSignalAxisView = { state: 'OK' }

/** Fixture seat: host source-moved (edge ① yellow), client clean (agree). */
const SEAT: RestartPipeline = {
  host: {
    nodes: {
      current: { hash: 'a1b2c3d4e5f60718', at: '2026-12-25T08:00:00.000Z' },
      baseline: { hash: 'ffffeeee11112222', at: '2026-12-24T10:30:00.000Z' },
      runtime: { hash: '9999888877776666', at: '2026-12-25T07:59:00.000Z' },
      config: { hash: '1212343456567878' },
    },
    conditions: {
      building: false,
      'fresh-missing': false,
      'build-failed': false,
      'stamps-unavailable': false,
      'source-moved': true,
      'config-moved': false,
      'runtime-moved': false,
      agree: false,
    },
  },
  client: {
    nodes: {
      current: { hash: 'cafebabedeadbeef', at: '2026-12-25T08:00:00.000Z' },
      baseline: { hash: 'cafebabedeadbeef', at: '2026-12-24T10:30:00.000Z' },
    },
    conditions: {
      building: false,
      'fresh-missing': false,
      'build-failed': false,
      'baseline-missing': false,
      'stamps-unavailable': false,
      'source-moved': false,
      agree: true,
    },
  },
}

/** The same seat with two repositories that never produced a client bundle. */
const SEAT_ABSENT: RestartPipeline = {
  host: SEAT.host,
  client: { ...SEAT.client, absent: ['dsh-web', 'dsh-cli'] },
}

describe('Version pipeline panel seat', () => {
  it('renders fixture ① host NEED_BUILD / client OK: chips, edges, state boxes, seat note (判据②③)', () => {
    render(<VersionButton {...base} signal={{ host: hostNeedBuild, client: clientOk, pipeline: SEAT }} />)
    const panel = openPanel()
    const pipeline = panel.querySelector('[data-pipeline]')
    expect(pipeline).toBeTruthy()
    const hostAxis = pipeline!.querySelector('[data-pipeline-axis="host"]')!
    const clientAxis = pipeline!.querySelector('[data-pipeline-axis="client"]')!
    expect(hostAxis).toBeTruthy()
    expect(clientAxis).toBeTruthy()

    // 同源文案: the pipeline header prints the SAME line as the panel row.
    const hostLine = axisSignalCopy(t, 'host', hostNeedBuild)
    expect(hostAxis.textContent).toContain(hostLine)
    expect(panel.querySelector('[data-axis="host"]')!.textContent).toContain(hostLine)

    // Host leg: C5 (source-moved) lit, C8 (agree) dark, edge ① yellow.
    expect(hostAxis.querySelectorAll('[data-condition]')).toHaveLength(8)
    expect(hostAxis.querySelector('[data-condition="C5"]')!.getAttribute('data-lit')).toBe('true')
    expect(hostAxis.querySelector('[data-condition="C8"]')!.getAttribute('data-lit')).toBe('false')
    expect(hostAxis.querySelector('[data-edge="1"]')!.getAttribute('data-lit')).toBe('yellow')
    expect(hostAxis.querySelector('[data-edge="2"]')!.getAttribute('data-lit')).toBe('green')
    expect(hostAxis.querySelector('[data-edge="3"]')!.getAttribute('data-lit')).toBe('green')

    // Five-state diagram: NEED_BUILD lit, legend row for C5 lit in step.
    expect(hostAxis.querySelector('[data-state="NEED_BUILD"]')!.getAttribute('data-lit')).toBe('true')
    expect(hostAxis.querySelector('[data-state="OK"]')!.getAttribute('data-lit')).toBe('false')
    expect(hostAxis.querySelector('[data-legend-condition="C5"]')!.getAttribute('data-lit')).toBe('true')

    // Node cards: hash8 · freeze stamp (the freshness signal), config frozen too.
    const currentNode = hostAxis.querySelector('[data-node="current"]')!
    expect(currentNode.textContent).toContain('a1b2c3d4')
    // textContent joins the divs without spaces, so no trailing \b here.
    expect(currentNode.textContent).toMatch(/\d{6}\.\d{6}/)
    expect(hostAxis.querySelector('[data-node="config"]')!.textContent).toContain('12123434')

    // Client leg: agree lit, edge ① green, browser gate on, state box OK.
    expect(clientAxis.querySelectorAll('[data-condition]')).toHaveLength(8)
    expect(clientAxis.querySelector('[data-condition="C8"]')!.getAttribute('data-lit')).toBe('true')
    expect(clientAxis.querySelector('[data-condition="C6"]')!.getAttribute('data-lit')).toBe('false')
    expect(clientAxis.querySelector('[data-edge="1"]')!.getAttribute('data-lit')).toBe('green')
    expect(clientAxis.querySelector('[data-gate]')!.getAttribute('data-gate')).toBe('on')
    expect(clientAxis.querySelector('[data-state="OK"]')!.getAttribute('data-lit')).toBe('true')

    // 判据③: the display-seat note is on the panel, verbatim copy.
    expect(pipeline!.querySelector('[data-seat-note]')!.textContent).toBe(en['version.pipeline.seatNote'])
    // The four-step reading guide rides with it.
    expect(pipeline!.textContent).toContain(en['version.pipeline.read.1'])
    expect(pipeline!.textContent).toContain(en['version.pipeline.read.4'])
  })

  it('renders fixture ③ client ABSENT as unavailable / not applicable — never a silent OK (判据②)', () => {
    render(<VersionButton {...base} signal={{ host: { state: 'OK' }, client: clientOk, pipeline: SEAT_ABSENT }} />)
    const panel = openPanel()
    const absent = panel.querySelector('[data-absent]')
    // The client lamp itself reads OK, yet the absent repositories still speak:
    // they are not folded into that OK (不装 OK).
    expect(absent).toBeTruthy()
    const title = en['version.pipeline.absent.title'].replace('{repos}', 'dsh-web, dsh-cli')
    expect(absent!.textContent).toContain(title)
    expect(absent!.textContent).toContain('unavailable / not applicable')
    expect(absent!.textContent).toContain(en['version.pipeline.absent.impact1'])
    expect(absent!.textContent).toContain(en['version.pipeline.absent.impact2'])
    expect(absent!.textContent).toContain(en['version.pipeline.absent.impact3'])
    // No OK copy anywhere inside the ABSENT block.
    expect(absent!.textContent).not.toContain(en['version.state.ok'])
  })

  it('renders no pipeline at all without the seat — the pre-pipeline panel stays intact (fail-soft)', () => {
    render(<VersionButton {...base} signal={{ host: { state: 'OK' }, client: { state: 'OK' } }} />)
    const panel = openPanel()
    expect(panel.querySelector('[data-pipeline]')).toBeNull()
    expect(panel.querySelector('[data-seat-note]')).toBeNull()
    expect(panel.querySelector('[data-axis="host"]')).toBeTruthy()
    expect(panel.querySelector('[data-axis="client"]')).toBeTruthy()
  })
})

describe('resolvePipelineSeat (wire validator)', () => {
  it('accepts a well-formed seat verbatim', () => {
    expect(resolvePipelineSeat(SEAT)).toEqual(SEAT)
    expect(resolvePipelineSeat(JSON.parse(JSON.stringify(SEAT_ABSENT)))).toEqual(SEAT_ABSENT)
  })

  it('fails soft to undefined on any malformed leg — never a half-render', () => {
    expect(resolvePipelineSeat(undefined)).toBeUndefined()
    expect(resolvePipelineSeat('pipeline')).toBeUndefined()
    expect(resolvePipelineSeat([])).toBeUndefined()
    // Missing client conditions.
    expect(resolvePipelineSeat({ host: SEAT.host, client: { nodes: {} } })).toBeUndefined()
    // Non-boolean condition value.
    expect(resolvePipelineSeat({
      host: { ...SEAT.host, conditions: { ...SEAT.host.conditions, building: 1 } },
      client: SEAT.client,
    })).toBeUndefined()
    // Extra condition key (vocabulary is exact).
    expect(resolvePipelineSeat({
      host: SEAT.host,
      client: { ...SEAT.client, conditions: { ...SEAT.client.conditions, extra: false } },
    })).toBeUndefined()
    // Node with an empty hash / an unreadable freeze instant.
    expect(resolvePipelineSeat({
      host: { ...SEAT.host, nodes: { current: { hash: '' } } },
      client: SEAT.client,
    })).toBeUndefined()
    expect(resolvePipelineSeat({
      host: { ...SEAT.host, nodes: { current: { hash: 'x', at: 'someday' } } },
      client: SEAT.client,
    })).toBeUndefined()
    // Unknown node key.
    expect(resolvePipelineSeat({
      host: { ...SEAT.host, nodes: { ...SEAT.host.nodes, bogus: { hash: 'x' } } },
      client: SEAT.client,
    })).toBeUndefined()
    // Absent seat not a list of repositories.
    expect(resolvePipelineSeat({ host: SEAT.host, client: { ...SEAT.client, absent: 'dsh-web' } })).toBeUndefined()
    expect(resolvePipelineSeat({ host: SEAT.host, client: { ...SEAT.client, absent: [42] } })).toBeUndefined()
  })

  it('carries a well-formed seat on the wire and drops only a malformed one', () => {
    const good = resolveRestartSignal({ host: { state: 'OK' }, client: { state: 'OK' }, pipeline: SEAT })
    expect(good?.pipeline).toEqual(SEAT)
    const broken = resolveRestartSignal({
      host: { state: 'OK' },
      client: { state: 'OK' },
      pipeline: { host: { conditions: {} } },
    })
    expect(broken?.pipeline).toBeUndefined()
    expect(broken?.host.state).toBe('OK')
  })
})

// @vitest-environment jsdom
/**
 * version-lamp-selfconsistency-1224 · G3 焊点, reworked by panel-v2-1227 —
 * the pipeline display seat's own spec: the conclusion head row (status
 * word + summary + the zero-button action position), the three axes (host /
 * client code layers + the independent config axis with its activation
 * lanes), the five-state row (slim boxes + per-state condition chips), the
 * display-seat note (判据③), and the
 * fail-soft + wire-validator legs. The unavailable-repos explanation block
 * and the four-step reading guide left the panel (their copy lives in the
 * ticket's details document) — this spec proves they are gone.
 *
 * The collector-side same-source unit tests live in the host spec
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

/** Fixture seat: host source-moved (edge ① yellow), client clean (agree),
 * config agreed (both lanes applied, no moved part). */
const SEAT: RestartPipeline = {
  host: {
    nodes: {
      current: { hash: 'a1b2c3d4e5f60718', at: '2026-12-25T08:00:00.000Z' },
      baseline: { hash: 'ffffeeee11112222', at: '2026-12-24T10:30:00.000Z' },
      runtime: { hash: '9999888877776666', at: '2026-12-25T07:59:00.000Z' },
    },
    conditions: {
      building: false,
      'fresh-missing': false,
      'build-failed': false,
      'stamps-unavailable': false,
      'source-moved': true,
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
  config: {
    nodes: {
      current: { hash: '1212343456567878', at: '2026-12-25T08:00:00.000Z' },
      effective: { hash: 'deadbeefdeadbeef', at: '2026-12-25T07:58:00.000Z' },
    },
    conditions: { moved: false, 'load-failed': false, agree: true },
    lanes: {
      hot: { items: [], status: 'applied' },
      restart: { items: [], status: 'applied' },
    },
  },
}

/** The same seat with two repositories that never produced a client bundle. */
const SEAT_ABSENT: RestartPipeline = {
  host: SEAT.host,
  client: { ...SEAT.client, absent: ['dsh-web', 'dsh-cli'] },
  config: SEAT.config,
}

/** Config pending: the ui-general section moved onto the refresh lane. */
const SEAT_PENDING: RestartPipeline = {
  ...SEAT,
  config: {
    nodes: SEAT.config.nodes,
    conditions: { moved: true, 'load-failed': false, agree: false },
    lanes: {
      hot: {
        items: [{ path: 'D:/dsh-home/settings.yaml', section: 'ui-general', owner: 'client' }],
        status: 'pending',
      },
      restart: { items: [], status: 'applied' },
    },
    action: 'refresh',
  },
}

describe('Version pipeline panel seat', () => {
  it('renders fixture ① head row + host/client code axes: chips, edges, five-state row, seat note (判据②③)', () => {
    render(<VersionButton {...base} signal={{ host: hostNeedBuild, client: clientOk, pipeline: SEAT }} />)
    const panel = openPanel()
    const pipeline = panel.querySelector('[data-pipeline]')
    expect(pipeline).toBeTruthy()
    const hostAxis = pipeline!.querySelector('[data-pipeline-axis="host"]')!
    const clientAxis = pipeline!.querySelector('[data-pipeline-axis="client"]')!
    const configAxis = pipeline!.querySelector('[data-pipeline-axis="config"]')!
    expect(hostAxis).toBeTruthy()
    expect(clientAxis).toBeTruthy()
    expect(configAxis).toBeTruthy()

    // 头行 (panel-v2-1227): conclusion word leads with the same host line the
    // row prints (no config receipt in this fixture), the dot wears the host
    // state, and the sole action position stays empty guidance text — no button.
    const head = pipeline!.querySelector('[data-head]')!
    expect(head).toBeTruthy()
    expect(head.textContent).toContain(axisSignalCopy(t, 'host', hostNeedBuild))
    expect(head.querySelector('[data-lamp-state]')!.getAttribute('data-lamp-state')).toBe('NEED_BUILD')
    expect(head.querySelector('[data-act]')!.textContent).toBe('')
    expect(head.querySelector('button')).toBeNull()

    // 同源文案: the pipeline header prints the SAME line as the panel row.
    const hostLine = axisSignalCopy(t, 'host', hostNeedBuild)
    expect(hostAxis.textContent).toContain(hostLine)
    expect(panel.querySelector('[data-axis="host"]')!.textContent).toContain(hostLine)

    // Host leg (code layer, 拆轴): C5 (source-moved) lit, C7 (agree) dark,
    // edges ①② only — the config comparison left with its own axis, and the
    // config node left the host nodes.
    expect(hostAxis.querySelectorAll('[data-condition]')).toHaveLength(7)
    expect(hostAxis.querySelector('[data-condition="C5"]')!.getAttribute('data-lit')).toBe('true')
    expect(hostAxis.querySelector('[data-condition="C7"]')!.getAttribute('data-lit')).toBe('false')
    expect(hostAxis.querySelector('[data-edge="1"]')!.getAttribute('data-lit')).toBe('yellow')
    expect(hostAxis.querySelector('[data-edge="2"]')!.getAttribute('data-lit')).toBe('green')
    expect(hostAxis.querySelector('[data-edge="3"]')).toBeNull()
    expect(hostAxis.querySelector('[data-node="config"]')).toBeNull()

    // Five-state row: NEED_BUILD lit, legend row for C5 lit in step — and the
    // box carries its OWN condition C-numbers (C2/C4/C5 for NEED_BUILD), each
    // lit in step with its own value (亮没亮一眼可辨, 2026-12-29 用户裁定).
    expect(hostAxis.querySelector('[data-state="NEED_BUILD"]')!.getAttribute('data-lit')).toBe('true')
    expect(hostAxis.querySelector('[data-state="OK"]')!.getAttribute('data-lit')).toBe('false')
    expect(hostAxis.querySelector('[data-legend-condition="C5"]')!.getAttribute('data-lit')).toBe('true')
    const needBuildCell = hostAxis.querySelector('[data-state="NEED_BUILD"]')!
    expect(Array.from(needBuildCell.querySelectorAll('[data-state-cond]'))
      .map(el => el.getAttribute('data-state-cond'))).toEqual(['C2', 'C4', 'C5'])
    expect(needBuildCell.querySelector('[data-state-cond="C5"]')!.getAttribute('data-lit')).toBe('true')
    expect(needBuildCell.querySelector('[data-state-cond="C2"]')!.getAttribute('data-lit')).toBe('false')

    // Node cards: hash8 · freeze stamp (the freshness signal).
    const currentNode = hostAxis.querySelector('[data-node="current"]')!
    expect(currentNode.textContent).toContain('a1b2c3d4')
    // textContent joins the divs without spaces, so no trailing \b here.
    expect(currentNode.textContent).toMatch(/\d{6}\.\d{6}/)

    // Client leg: agree lit, edge ① green, browser gate on, five-state row
    // OK lit — the OK box carries only C8, lit in step.
    expect(clientAxis.querySelectorAll('[data-condition]')).toHaveLength(8)
    expect(clientAxis.querySelector('[data-condition="C8"]')!.getAttribute('data-lit')).toBe('true')
    expect(clientAxis.querySelector('[data-condition="C6"]')!.getAttribute('data-lit')).toBe('false')
    expect(clientAxis.querySelector('[data-edge="1"]')!.getAttribute('data-lit')).toBe('green')
    expect(clientAxis.querySelector('[data-gate]')!.getAttribute('data-gate')).toBe('on')
    const okCell = clientAxis.querySelector('[data-state="OK"]')!
    expect(okCell.getAttribute('data-lit')).toBe('true')
    expect(Array.from(okCell.querySelectorAll('[data-state-cond]'))
      .map(el => el.getAttribute('data-state-cond'))).toEqual(['C8'])
    expect(okCell.querySelector('[data-state-cond="C8"]')!.getAttribute('data-lit')).toBe('true')

    // Config axis (panel-v2-1227): both nodes printed, comparison ① green,
    // both lanes applied, both chips dark.
    expect(configAxis.querySelector('[data-node="cfgNow"]')!.textContent).toContain('12123434')
    expect(configAxis.querySelector('[data-node="effective"]')!.textContent).toContain('deadbeef')
    expect(configAxis.querySelector('[data-edge="1"]')!.getAttribute('data-lit')).toBe('green')
    expect(configAxis.querySelector('[data-lane="hot"]')!.getAttribute('data-status')).toBe('applied')
    expect(configAxis.querySelector('[data-lane="restart"]')!.getAttribute('data-status')).toBe('applied')
    expect(configAxis.querySelector('[data-condition="config-moved"]')!.getAttribute('data-lit')).toBe('false')
    expect(configAxis.querySelector('[data-condition="load-failed"]')!.getAttribute('data-lit')).toBe('false')

    // 判据③: the display-seat note is on the panel, verbatim copy.
    expect(pipeline!.querySelector('[data-seat-note]')!.textContent).toBe(en['version.pipeline.seatNote'])
    // The four-step reading guide and the unavailable-repos block are OUT of
    // the panel (panel-v2-1227 出面板): their copy must not render.
    expect(pipeline!.textContent).not.toContain(en['version.pipeline.read.1'])
    expect(pipeline!.querySelector('[data-absent]')).toBeNull()
  })

  it('renders the pending config lane with its owner-tagged item and the head action text', () => {
    render(
      <VersionButton
        {...base}
        signal={{ host: { state: 'OK' }, client: clientOk, pipeline: SEAT_PENDING, configLoad: { status: 'pending-refresh' } }}
      />,
    )
    const panel = openPanel()
    const configAxis = panel.querySelector('[data-pipeline-axis="config"]')!
    const hot = configAxis.querySelector('[data-lane="hot"]')!
    expect(hot.getAttribute('data-status')).toBe('pending')
    expect(hot.textContent).toContain('ui-general')
    expect(hot.textContent).toContain(en['version.pipeline.owner.client'])
    expect(configAxis.querySelector('[data-condition="config-moved"]')!.getAttribute('data-lit')).toBe('true')
    // The receipt drives the head word and the sole action position (guidance
    // text — zero buttons; the real restart entry is the settings version button).
    const head = panel.querySelector('[data-head]')!
    expect(head.textContent).toContain(en['config.load.pendingRefresh'])
    expect(head.querySelector('[data-act]')!.textContent).toBe(en['version.pipeline.act.refresh'])
    expect(head.querySelector('button')).toBeNull()
  })

  it('keeps the unavailable-repos seat on the wire but renders no explanation block (出面板)', () => {
    render(<VersionButton {...base} signal={{ host: { state: 'OK' }, client: clientOk, pipeline: SEAT_ABSENT }} />)
    const panel = openPanel()
    expect(panel.querySelector('[data-absent]')).toBeNull()
    // The wire still carries the seat (the validator leg below proves it).
    expect(SEAT_ABSENT.client.absent).toEqual(['dsh-web', 'dsh-cli'])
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
    expect(resolvePipelineSeat(SEAT_PENDING)).toEqual(SEAT_PENDING)
  })

  it('fails soft to undefined on any malformed leg — never a half-render', () => {
    expect(resolvePipelineSeat(undefined)).toBeUndefined()
    expect(resolvePipelineSeat('pipeline')).toBeUndefined()
    expect(resolvePipelineSeat([])).toBeUndefined()
    // Missing config axis (pre-split seat) hides the whole pipeline.
    expect(resolvePipelineSeat({ host: SEAT.host, client: SEAT.client })).toBeUndefined()
    // Missing client conditions.
    expect(resolvePipelineSeat({ host: SEAT.host, client: { nodes: {} }, config: SEAT.config })).toBeUndefined()
    // Non-boolean condition value.
    expect(resolvePipelineSeat({
      host: { ...SEAT.host, conditions: { ...SEAT.host.conditions, building: 1 } },
      client: SEAT.client,
      config: SEAT.config,
    })).toBeUndefined()
    // Extra condition key (vocabulary is exact) — on any of the three axes.
    expect(resolvePipelineSeat({
      host: SEAT.host,
      client: { ...SEAT.client, conditions: { ...SEAT.client.conditions, extra: false } },
      config: SEAT.config,
    })).toBeUndefined()
    expect(resolvePipelineSeat({
      host: SEAT.host,
      client: SEAT.client,
      config: { ...SEAT.config, conditions: { ...SEAT.config.conditions, extra: false } },
    })).toBeUndefined()
    // Node with an empty hash / an unreadable freeze instant.
    expect(resolvePipelineSeat({
      host: { ...SEAT.host, nodes: { current: { hash: '' } } },
      client: SEAT.client,
      config: SEAT.config,
    })).toBeUndefined()
    expect(resolvePipelineSeat({
      host: { ...SEAT.host, nodes: { current: { hash: 'x', at: 'someday' } } },
      client: SEAT.client,
      config: SEAT.config,
    })).toBeUndefined()
    // Unknown node key (host and config axes).
    expect(resolvePipelineSeat({
      host: { ...SEAT.host, nodes: { ...SEAT.host.nodes, bogus: { hash: 'x' } } },
      client: SEAT.client,
      config: SEAT.config,
    })).toBeUndefined()
    expect(resolvePipelineSeat({
      host: SEAT.host,
      client: SEAT.client,
      config: { ...SEAT.config, nodes: { ...SEAT.config.nodes, bogus: { hash: 'x' } } },
    })).toBeUndefined()
    // Config lane with a bad status / a bad item owner / an unknown action.
    expect(resolvePipelineSeat({
      host: SEAT.host,
      client: SEAT.client,
      config: { ...SEAT.config, lanes: { ...SEAT.config.lanes, hot: { items: [], status: 'waiting' } } },
    })).toBeUndefined()
    expect(resolvePipelineSeat({
      host: SEAT.host,
      client: SEAT.client,
      config: {
        ...SEAT.config,
        lanes: { ...SEAT.config.lanes, hot: { items: [{ path: 'x', owner: 'nobody' }], status: 'applied' } },
      },
    })).toBeUndefined()
    expect(resolvePipelineSeat({
      host: SEAT.host,
      client: SEAT.client,
      config: { ...SEAT.config, action: 'later' },
    })).toBeUndefined()
    // Absent seat not a list of repositories.
    expect(resolvePipelineSeat({ host: SEAT.host, client: { ...SEAT.client, absent: 'dsh-web' }, config: SEAT.config })).toBeUndefined()
    expect(resolvePipelineSeat({ host: SEAT.host, client: { ...SEAT.client, absent: [42] }, config: SEAT.config })).toBeUndefined()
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

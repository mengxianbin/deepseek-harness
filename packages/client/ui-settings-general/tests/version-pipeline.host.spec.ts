/**
 * version-lamp-selfconsistency-1224 · G3 焊点, reworked by panel-v2-1227 —
 * the collector-side same-source leg: `collectPipelineSeats` mirrors the
 * judge operands (unshort-circuited) from the exact inputs the judgment
 * consumed, keeps `agree` the exact negation of the axis's other conditions,
 * and carries the split-out `pipeline.config` seat — 现读 ↔ 生效戳 nodes, the
 * two activation lanes whose items are the moved parts owner-tagged through
 * the single-source hot predicate. Display data only — nothing here feeds a
 * judgment back (判据③'s code-side twin).
 *
 * Lives as a HOST spec because `restart-signal.ts` belongs to the host
 * program; a client spec importing it hits TS6307 (not in the client file
 * list) — the render half of this work sits in `version-pipeline.client.spec.tsx`.
 */
import { describe, expect, it } from 'vitest'
import type { RestartSignalInputs } from '../src/restart-signal.ts'
import { collectPipelineSeats, combineHostFace } from '../src/restart-signal.ts'
import type { RestartConfigPart, RestartManifestComponent } from '../src/restart-stamp.ts'

describe('collectPipelineSeats (same-source operands)', () => {
  const collectedAt = '2026-12-25T08:00:00.000Z'
  const ownTime = '2026-12-24T10:30:00.000Z'
  const component = (repository: string, host: string | null, client: string | null): RestartManifestComponent => ({
    repository,
    kind: 'harness',
    time: ownTime,
    builtFaces: ['host', 'client'],
    midBuildDirty: false,
    hostFaceHash: host,
    clientFaceHash: client,
  })
  const components: readonly RestartManifestComponent[] = [
    component('D:\\tech\\deepseek-harness', 'BHH', 'CF1'),
    component('D:\\tech\\dsh-web', 'WHH', null),
  ]
  const clientBaseline = combineHostFace(
    components.map(item => [item.repository, item.clientFaceHash ?? 'ABSENT'] as const),
  )
  // Config parts: R captured the old ui-general section; the fresh read sees
  // it moved (cordis.patch.yml unchanged) — the one moved part sits on the
  // profile hot surface (`/profiles/…/settings.yaml`, hotAppliedPart's own
  // predicate), so the refresh lane owns it (client face).
  const runtimeParts: readonly RestartConfigPart[] = [
    { path: 'D:/dsh-home/profiles/default/cordis.patch.yml', hash: 'AAAA' },
    { path: 'D:/dsh-home/profiles/default/settings.yaml', section: 'ui-general', hash: 'BBBB' },
  ]
  const freshParts: readonly RestartConfigPart[] = [
    { path: 'D:/dsh-home/profiles/default/cordis.patch.yml', hash: 'AAAA' },
    { path: 'D:/dsh-home/profiles/default/settings.yaml', section: 'ui-general', hash: 'CCCC' },
  ]
  const inputs: RestartSignalInputs = {
    runtime: {
      state: 'BASELINE', reasons: [], notices: [], hostFaceHash: 'BHH',
      sCfg: 'cfg-old', sCfgParts: runtimeParts,
      sCfgAppliedAt: '2026-12-25T07:58:00.000Z',
      capturedAt: '2026-12-25T07:59:00.000Z', components,
    },
    fresh: {
      state: 'BASELINE', reasons: [], notices: [], hostFaceHash: 'BHH',
      sCfg: 'cfg-new', sCfgParts: freshParts, capturedAt: ownTime, components,
    },
    configStamp: 'cfg-new',
    configAction: 'refresh',
    buildingFaces: undefined,
    failed: false,
    currentHostFace: 'MOVED-HASH',
    currentClientFace: clientBaseline,
  }

  it('mirrors the judge operands unshort-circuited from the same inputs', () => {
    const seat = collectPipelineSeats(inputs, { collectedAt })
    // Host (code layer only, panel-v2-1227): ① source moved, ② runtime agrees,
    // stamps readable — and the config comparison is NOT its concern anymore.
    expect(seat.host.conditions['stamps-unavailable']).toBe(false)
    expect(seat.host.conditions['source-moved']).toBe(true)
    expect(seat.host.conditions['runtime-moved']).toBe(false)
    expect(seat.host.conditions.agree).toBe(false)
    expect('config-moved' in seat.host.conditions).toBe(false)
    expect(seat.host.nodes).not.toHaveProperty('config')
    // Client: its combined baseline agrees (folded with the null row).
    expect(seat.client.conditions['source-moved']).toBe(false)
    expect(seat.client.conditions.agree).toBe(true)
    // The null-face repositories are still named on the wire.
    expect(seat.client.absent).toEqual(['D:\\tech\\dsh-web'])
    // Node freeze instants: current = collection, baseline = own manifest time.
    expect(seat.host.nodes.current).toEqual({ hash: 'MOVED-HASH', at: collectedAt })
    expect(seat.host.nodes.baseline).toEqual({ hash: 'BHH', at: ownTime })
    // The config axis (panel-v2-1227): 现读 ↔ 生效戳 nodes, comparison ① moved,
    // the classified action, and the moved hot part on the refresh lane.
    expect(seat.config.conditions.moved).toBe(true)
    expect(seat.config.conditions['load-failed']).toBe(false)
    expect(seat.config.conditions.agree).toBe(false)
    expect(seat.config.nodes.current).toEqual({ hash: 'cfg-new', at: collectedAt })
    expect(seat.config.nodes.effective).toEqual({ hash: 'cfg-old', at: '2026-12-25T07:58:00.000Z' })
    expect(seat.config.action).toBe('refresh')
    expect(seat.config.lanes.hot).toEqual({
      items: [{ path: 'D:/dsh-home/profiles/default/settings.yaml', section: 'ui-general', owner: 'client' }],
      status: 'pending',
    })
    expect(seat.config.lanes.restart).toEqual({ items: [], status: 'applied' })
  })

  it('never claims a move it cannot read: stamps unavailable = conservative, agree exact', () => {
    const seat = collectPipelineSeats({
      ...inputs,
      currentHostFace: undefined,
      currentClientFace: undefined,
      configStamp: inputs.runtime.sCfg,
      fresh: { ...inputs.fresh, sCfgParts: runtimeParts },
    }, { collectedAt })
    expect(seat.host.conditions['stamps-unavailable']).toBe(true)
    expect(seat.host.conditions['source-moved']).toBe(false)
    expect(seat.host.conditions.agree).toBe(false)
    // An unreadable source shows no node — the panel prints `—`, never a guess.
    expect(seat.host.nodes.current).toBeUndefined()
    expect(seat.client.conditions['stamps-unavailable']).toBe(true)
    expect(seat.client.conditions.agree).toBe(false)
    // Config agrees (its stamp equals the effective one, no parts moved).
    expect(seat.config.conditions.moved).toBe(false)
    expect(seat.config.conditions.agree).toBe(true)
    expect(seat.config.lanes.hot).toEqual({ items: [], status: 'applied' })
  })

  it('lights agree only when every other condition is false (exact negation)', () => {
    const seat = collectPipelineSeats({
      ...inputs,
      currentHostFace: 'BHH',
      currentClientFace: clientBaseline,
      configStamp: inputs.runtime.sCfg,
      fresh: { ...inputs.fresh, sCfgParts: runtimeParts },
    }, { collectedAt })
    for (const [name, lit] of Object.entries(seat.host.conditions)) {
      expect(lit, `host ${name}`).toBe(name === 'agree')
    }
    for (const [name, lit] of Object.entries(seat.client.conditions)) {
      expect(lit, `client ${name}`).toBe(name === 'agree')
    }
    for (const [name, lit] of Object.entries(seat.config.conditions)) {
      expect(lit, `config ${name}`).toBe(name === 'agree')
    }
  })

  it('groups a cold moved part onto the restart lane with its host owner (panel-v2-1227)', () => {
    const seat = collectPipelineSeats({
      ...inputs,
      configAction: 'restart',
      runtime: {
        ...inputs.runtime,
        sCfgParts: [
          { path: 'D:/dsh-home/.dsh/cordis.patch.yml', hash: 'AAAA' },
          { path: 'D:/dsh-home/settings.yaml', section: 'ui-general', hash: 'BBBB' },
        ],
      },
      fresh: {
        ...inputs.fresh,
        sCfgParts: [
          { path: 'D:/dsh-home/.dsh/cordis.patch.yml', hash: 'DDDD' },
          { path: 'D:/dsh-home/settings.yaml', section: 'ui-general', hash: 'BBBB' },
        ],
      },
    }, { collectedAt })
    expect(seat.config.action).toBe('restart')
    expect(seat.config.lanes.restart).toEqual({
      items: [{ path: 'D:/dsh-home/.dsh/cordis.patch.yml', owner: 'host' }],
      status: 'pending',
    })
    // The hot lane carries nothing waiting — its part did not move.
    expect(seat.config.lanes.hot).toEqual({ items: [], status: 'applied' })
  })
})

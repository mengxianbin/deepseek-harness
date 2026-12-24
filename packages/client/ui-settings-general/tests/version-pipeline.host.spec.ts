/**
 * version-lamp-selfconsistency-1224 · G3 焊点 — the collector-side same-source
 * leg: `collectPipelineSeats` mirrors the judge operands (unshort-circuited)
 * from the exact inputs the judgment consumed, names ABSENT repositories, and
 * keeps `agree` the exact negation of the axis's other conditions. Display
 * data only — nothing here feeds a judgment back (判据③'s code-side twin).
 *
 * Lives as a HOST spec because `restart-signal.ts` belongs to the host
 * program; a client spec importing it hits TS6307 (not in the client file
 * list) — the render half of this work sits in `version-pipeline.client.spec.tsx`.
 */
import { describe, expect, it } from 'vitest'
import type { RestartSignalInputs } from '../src/restart-signal.ts'
import { collectPipelineSeats, combineHostFace } from '../src/restart-signal.ts'
import type { RestartManifestComponent } from '../src/restart-stamp.ts'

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
  const inputs: RestartSignalInputs = {
    runtime: {
      state: 'BASELINE', reasons: [], notices: [], hostFaceHash: 'BHH',
      sCfg: 'cfg-old', capturedAt: '2026-12-25T07:59:00.000Z', components,
    },
    fresh: {
      state: 'BASELINE', reasons: [], notices: [], hostFaceHash: 'BHH',
      sCfg: 'cfg-old', capturedAt: ownTime, components,
    },
    configStamp: 'cfg-new',
    buildingFaces: undefined,
    failed: false,
    currentHostFace: 'MOVED-HASH',
    currentClientFace: clientBaseline,
  }

  it('mirrors the judge operands unshort-circuited from the same inputs', () => {
    const seat = collectPipelineSeats(inputs, { collectedAt })
    // Host: ① source moved, ③ config moved, ② runtime agrees, stamps readable.
    expect(seat.host.conditions['stamps-unavailable']).toBe(false)
    expect(seat.host.conditions['source-moved']).toBe(true)
    expect(seat.host.conditions['config-moved']).toBe(true)
    expect(seat.host.conditions['runtime-moved']).toBe(false)
    expect(seat.host.conditions.agree).toBe(false)
    // Client: its combined baseline agrees (folded with the ABSENT row).
    expect(seat.client.conditions['source-moved']).toBe(false)
    expect(seat.client.conditions.agree).toBe(true)
    // ABSENT repositories are named (dsh-web's null client face).
    expect(seat.client.absent).toEqual(['D:\\tech\\dsh-web'])
    // Node freeze instants: current = collection, baseline = own manifest time,
    // config has no instant of its own (its stamp never carried one).
    expect(seat.host.nodes.current).toEqual({ hash: 'MOVED-HASH', at: collectedAt })
    expect(seat.host.nodes.baseline).toEqual({ hash: 'BHH', at: ownTime })
    expect(seat.host.nodes.config).toEqual({ hash: 'cfg-new' })
  })

  it('never claims a move it cannot read: stamps unavailable = conservative, agree exact', () => {
    const seat = collectPipelineSeats({
      ...inputs,
      currentHostFace: undefined,
      currentClientFace: undefined,
      configStamp: inputs.runtime.sCfg,
    }, { collectedAt })
    expect(seat.host.conditions['stamps-unavailable']).toBe(true)
    expect(seat.host.conditions['source-moved']).toBe(false)
    expect(seat.host.conditions['config-moved']).toBe(false)
    expect(seat.host.conditions.agree).toBe(false)
    // An unreadable source shows no node — the panel prints `—`, never a guess.
    expect(seat.host.nodes.current).toBeUndefined()
    expect(seat.client.conditions['stamps-unavailable']).toBe(true)
    expect(seat.client.conditions.agree).toBe(false)
  })

  it('lights agree only when every other condition is false (exact negation)', () => {
    const seat = collectPipelineSeats({
      ...inputs,
      currentHostFace: 'BHH',
      currentClientFace: clientBaseline,
      configStamp: inputs.runtime.sCfg,
    }, { collectedAt })
    for (const [name, lit] of Object.entries(seat.host.conditions)) {
      expect(lit, `host ${name}`).toBe(name === 'agree')
    }
    for (const [name, lit] of Object.entries(seat.client.conditions)) {
      expect(lit, `client ${name}`).toBe(name === 'agree')
    }
  })
})

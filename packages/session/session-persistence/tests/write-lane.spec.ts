/**
 * Write-lane acceptance (session-write-serialize-1209): the mechanism-level
 * 单写 + 串行写 ruling, pinned at the lane itself.
 *
 * The incident this unit exists for: a human-thaw cold open raced an attach
 * window (the owner claims the write handle BEFORE the store registers the
 * session), the open threw the raw `SessionAlreadyOwnedError`, and the route
 * surfaced the English storage sentence with zero logging. These cases pin the
 * construction that replaces it:
 *
 *  · FIFO per id — two concurrent writers on one log can never interleave
 *    (the lost-update shape: the second writer MUST observe the first's write).
 *  · Busy claim → store re-check → live switch (the attach window heals
 *    itself), else a bounded wait ending in {@link SessionWriteBusyError}
 *    whose message keeps the translator substring.
 *  · Only busy claims retry; any other error is the caller's, immediately.
 *
 * test-standards-allow: dsh-session-persistence machine-behavior fixture — no
 * user role exists for an in-process write channel (bdd-title would be
 * fiction).
 */
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SessionWriteBusyError,
  SessionWriteLane,
  registerSessionWriteLane,
} from '../src/write-lane.ts'
import { SessionAlreadyOwnedError } from '../src/errors.ts'

const SID = 'session-11111111-2222-3333-4444-555555555555' as SessionId

/** One fake live Session (the lane only hands it to `ops.live`). */
interface FakeLive { readonly id: string }

interface Harness {
  ctx: Context
  lane: SessionWriteLane
  live: Map<SessionId, FakeLive>
  open: ReturnType<typeof vi.fn>
}

/**
 * A bare cordis Context with controllable `sessions` / `sessionPersistence`
 * faces plus a lane tuned for tests (short wait, fast poll).
 * @param waitMs - lifecycle wait for busy claims.
 * @returns the harness (ctx + lane + the two faces).
 */
function harness(waitMs = 40): Harness {
  const ctx = new Context()
  const live = new Map<SessionId, FakeLive>()
  const open = vi.fn()
  ctx.provide('sessions', { get: (id: SessionId) => live.get(id) } as never)
  ctx.provide('sessionPersistence', { open } as never)
  const lane = new SessionWriteLane(ctx, { waitMs, pollMs: 5 })
  return { ctx, lane, live, open }
}

/** A handle good enough for ops that only touch the lane's `open` seam. */
function fakeHandle(): never {
  return {
    header: {},
    inheritedEventCount: 0,
    read: async () => ({ events: [] }),
    append: async () => undefined,
    flush: async () => undefined,
    close: async () => undefined,
  } as never
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('SessionWriteLane — 单写 + 串行写 (session-write-serialize-1209)', () => {
  it('registers itself on the ctx so writers can probe ctx.get', async () => {
    const { ctx, live } = harness()
    live.set(SID, { id: SID })
    // cordis hands back a Context proxy, not the raw instance — prove the
    // probe USABLE (writers only ever touch it through this seam).
    const probed = ctx.get('sessionWriteLane')
    expect(probed).toBeDefined()
    if (probed === undefined) throw new Error('lane probe failed')
    const seen = await probed.withSessionWrite(SID, {
      live: session => `live:${(session as FakeLive).id}`,
      cold: async () => 'cold',
    })
    expect(seen).toBe(`live:${SID}`)
  })

  it('registerSessionWriteLane mounts once per tree — a second backend instance reuses it (provider replacement)', () => {
    // The incident shape from the first cut: a per-instance mount collided
    // with the provision still tearing down —
    // `service "sessionWriteLane" has been registered at <...>` — and broke
    // every SQLite contract test. The guarded root mount must not throw.
    const ctx = new Context()
    registerSessionWriteLane(ctx)
    registerSessionWriteLane(ctx)
    expect(ctx.get('sessionWriteLane')).toBeDefined()
  })

  it('live fast path: a store hit runs ops.live and never opens a handle', async () => {
    const { lane, live, open } = harness()
    live.set(SID, { id: SID })
    const seen = await lane.withSessionWrite(SID, {
      live: session => `live:${(session as FakeLive).id}`,
      cold: async () => 'cold',
    })
    expect(seen).toBe(`live:${SID}`)
    expect(open).not.toHaveBeenCalled()
  })

  it('cold path: no store hit opens a write handle for the op', async () => {
    const { lane, open } = harness()
    open.mockResolvedValue(fakeHandle())
    const seen = await lane.withSessionWrite(SID, {
      live: () => 'live',
      cold: async (openHandle) => {
        const handle = await openHandle()
        return handle === undefined ? 'no-handle' : 'cold'
      },
    })
    expect(seen).toBe('cold')
    expect(open).toHaveBeenCalledWith(SID, 'write')
  })

  it('FIFO per id: concurrent cold writers serialize — event seq 无交错无丢更新', async () => {
    const { lane } = harness()
    const events: string[] = []
    let releaseFirst: () => void = () => {}
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const first = lane.withSessionWrite(SID, {
      live: () => { throw new Error('live must not run') },
      cold: async () => {
        const snapshot = [...events] // read step of the read-modify-write
        await firstGate // hold the lane while the second writer is queued
        events.push(`e1:${snapshot.length}`)
        return snapshot.length
      },
    })
    const second = lane.withSessionWrite(SID, {
      live: () => { throw new Error('live must not run') },
      cold: async () => {
        const snapshot = [...events]
        events.push(`e2:${snapshot.length}`)
        return snapshot.length
      },
    })

    // The second op must NOT have started while the first holds the lane.
    await new Promise((resolve) => { setTimeout(resolve, 15) })
    releaseFirst()
    const [firstRead, secondRead] = await Promise.all([first, second])
    expect(firstRead).toBe(0)
    expect(secondRead).toBe(1) // serialized: saw the first writer's event
    expect(events).toEqual(['e1:0', 'e2:1']) // no interleave, no lost update
  })

  it('busy claim during an attach window: store re-check switches the op to the live path', async () => {
    const { lane, live, open } = harness()
    open.mockImplementationOnce(() => {
      // The attach owner finished between our probe and the claim — the
      // session is NOW live and the claim is busy (the incident's window).
      live.set(SID, { id: SID })
      throw new SessionAlreadyOwnedError(SID)
    })
    const seen = await lane.withSessionWrite(SID, {
      live: session => `live:${(session as FakeLive).id}`,
      cold: async (openHandle) => {
        await openHandle()
        return 'cold'
      },
    })
    expect(seen).toBe(`live:${SID}`)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('busy claim that never clears: bounded wait, then SessionWriteBusyError (translator substring kept)', async () => {
    const { lane, open } = harness(30)
    open.mockImplementation(() => { throw new SessionAlreadyOwnedError(SID) })
    const started = Date.now()
    const failure = await lane.withSessionWrite(SID, {
      live: () => 'live',
      cold: async (openHandle) => { await openHandle(); return 'cold' },
    }).then(
      () => { throw new Error('expected a busy rejection') },
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(SessionWriteBusyError)
    expect((failure as Error).message).toContain('already owned by an active write handle')
    expect((failure as Error).message).toContain(String(SID))
    expect(Date.now() - started).toBeGreaterThanOrEqual(25) // waited out the window
    expect(open.mock.calls.length).toBeGreaterThanOrEqual(2) // polled, not one-shot
  })

  it('claim released mid-close: the lane re-acquires and the cold write lands (关闭中→再认领)', async () => {
    const { lane, open, live } = harness()
    open
      .mockRejectedValueOnce(new SessionAlreadyOwnedError(SID))
      .mockResolvedValueOnce(fakeHandle())
    const seen = await lane.withSessionWrite(SID, {
      live: () => 'live-must-not-run',
      cold: async (openHandle) => {
        const handle = await openHandle()
        return handle === undefined ? 'no-handle' : 'cold'
      },
    })
    expect(seen).toBe('cold')
    expect(open).toHaveBeenCalledTimes(2) // waited out the closing claim, then re-acquired
    expect(live.get(SID)).toBeUndefined() // never registered → never switched to live
  })

  it('non-busy errors are the caller’s: thrown immediately, no retry', async () => {
    const { lane, open } = harness()
    open.mockImplementation(() => { throw new TypeError('boom') })
    const failure = await lane.withSessionWrite(SID, {
      live: () => 'live',
      cold: async (openHandle) => { await openHandle(); return 'cold' },
    }).then(
      () => { throw new Error('expected the raw error') },
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(TypeError)
    expect((failure as Error).message).toBe('boom')
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('a failed op does not poison the lane: the next writer on the id still runs', async () => {
    const { lane } = harness()
    const first = lane.withSessionWrite(SID, {
      live: () => 'live',
      cold: async () => { throw new Error('first-fail') },
    }).then(() => 'ok', () => 'failed')
    const second = lane.withSessionWrite(SID, {
      live: () => 'live',
      cold: async () => 'second-ok',
    })
    expect(await first).toBe('failed')
    expect(await second).toBe('second-ok')
  })

  it('an absent persistence surface fails loud — never an unserialized open', async () => {
    const ctx = new Context() // no sessionPersistence provided
    const lane = new SessionWriteLane(ctx, { waitMs: 10, pollMs: 2 })
    const failure = await lane.withSessionWrite(SID, {
      live: () => 'live',
      cold: async () => 'cold',
    }).then(
      () => { throw new Error('expected a loud absence') },
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toContain('sessionWriteLane: no session write surface')
  })
})

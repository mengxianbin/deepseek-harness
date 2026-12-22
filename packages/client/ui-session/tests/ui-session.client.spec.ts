import { Context } from '@deepseek-ai/cordis'
import type {
  AgentContext,
  ISessions,
  SessionBinding,
  SessionListState,
  SessionReference,
  SessionRetainInfo,
  SessionSnapshot,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { MutableSessionEventSource } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IJobs, JobView } from '@deepseek-ai/dsh-api-job-controller/client'
import type { ConnectionState, ConnectionStateSource } from '@deepseek-ai/dsh-client-connection/client'
import type { GoalProjection } from '@deepseek-ai/dsh-goal/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { StaticRemoteAccess } from '@deepseek-ai/dsh-client-test-runtime'
import type { HostObservable, RootStandardSourceContribution } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionHealthReport } from '@deepseek-ai/dsh-api-session-controller/types'
import {
  apply,
  SESSION_HEALTH_STALE_MS,
  SESSION_HEARTBEAT_STALE_MS,
  type SessionPendingInteractionBase,
  UiSession,
} from '../src/client/index.ts'
import { apply as nodeApply } from '../src/index.ts'

interface SessionsBench {
  readonly sessions: ISessions
  readonly list: ReturnType<typeof createSnapshotStore<SessionListState>>
  readonly resolveBinding: ReturnType<typeof vi.fn<(id: SessionId) => SessionBinding | undefined>>
  readonly createSession: ReturnType<typeof vi.fn<ISessions['create']>>
  readonly retainInfo: ReturnType<typeof vi.fn<ISessions['retainInfo']>>
  binding(id: SessionId): SessionBinding
  reference(binding: SessionBinding): SessionReference
  setMainView(id: SessionId, count: number): void
  setRetainInfo(id: SessionId, count: number): void
  emitStatus(id: SessionId, running: boolean, attention?: 'question'): void
  emitError(id: SessionId, message: string): void
  emitHealth(report: SessionHealthReport): void
  release(id: SessionId): Promise<void>
}

const sessionId = (value: string): SessionId => value as SessionId

const roots: Context[] = []

function createSessionsBench(ctx: Context): SessionsBench {
  roots.push(ctx)
  const listeners = new Map<string, (id: SessionId, value: boolean | string, attention?: 'question') => void>()
  ctx.provide('remote', {
    $on: (event: string, listener: (id: SessionId, value: boolean | string, attention?: 'question') => void) => {
      listeners.set(event, listener)
      return () => {
        if (listeners.get(event) === listener) listeners.delete(event)
      }
    },
  } as never)
  const remoteListener = (event: string) => {
    const listener = listeners.get(event)
    if (listener === undefined) throw new Error(`${event} is not subscribed`)
    return listener
  }
  const list = createSnapshotStore<SessionListState>({
    ids: [],
    byId: {},
    phase: 'ready',
    projectionsBySession: {},
  })
  const bindings = new Map<SessionId, SessionBinding>()
  const scopes = new Map<SessionId, Context>()
  const retention = new Map<SessionId, ReturnType<typeof createSnapshotStore<SessionRetainInfo>>>()
  const retainSource = (id: SessionId): ReturnType<typeof createSnapshotStore<SessionRetainInfo>> => {
    let source = retention.get(id)
    if (source === undefined) {
      source = createSnapshotStore<SessionRetainInfo>({ referenceCount: 0, retainedBy: {} })
      retention.set(id, source)
    }
    return source
  }
  const resolveBinding = vi.fn((id: SessionId) => bindings.get(id))
  const createSession = vi.fn<ISessions['create']>(async options =>
    options?.sessionId ?? sessionId(`created-${String(options?.workspaceId ?? 'none')}`))
  const retainInfo = vi.fn<ISessions['retainInfo']>(id => retainSource(id))
  const sessions = {
    list,
    create: createSession,
    binding: resolveBinding,
    retainInfo,
  } as unknown as ISessions

  return {
    sessions,
    list,
    resolveBinding,
    createSession,
    retainInfo,
    binding(id) {
      const scopeCtx = new Context()
      ctx.effect(() => () => scopeCtx.fiber.dispose())
      const snapshot = createSnapshotStore<SessionSnapshot>({
        sessionId: id,
        pendingSubmissions: [],
        running: false,
        subagent: null,
        removed: false,
        openState: 'open',
        openError: null,
        hasMore: false,
        loadingOlder: false, historyLoadStatus: 'idle', historyWasPartial: false,
        promptError: null,
        blank: false,
        lastAgentError: null,
        promptAttempted: false,
        awaitingFirstTurn: false,
      })
      const projections = new Map<string, HostObservable<unknown>>()
      const session = {
        sessionId: id,
        projections: {
          faceOf(key: string) {
            let source = projections.get(key)
            if (source === undefined) {
              source = createSnapshotStore<unknown>(undefined)
              projections.set(key, source)
            }
            return source
          },
        },
        getSnapshot: () => snapshot.getSnapshot(),
        subscribe: (listener: () => void) => snapshot.subscribe(listener),
      } as unknown as SessionBinding['session']
      const binding: SessionBinding = {
        sessionId: id,
        session,
        eventSource: new MutableSessionEventSource(),
        ctx: scopeCtx as AgentContext,
      }
      bindings.set(id, binding)
      scopes.set(id, scopeCtx)
      list.update((draft) => {
        if (!draft.ids.includes(id)) draft.ids.push(id)
        draft.byId[id] = {
          id,
          displayTitle: id,
          running: false,
          retainedBy: {},
          blank: false,
          updatedAt: 1,
        }
      })
      return binding
    },
    reference(binding) {
      let released = false
      const release = vi.fn(() => { released = true })
      return {
        sessionId: binding.sessionId,
        ready: Promise.resolve(binding),
        get binding() {
          if (released || bindings.get(binding.sessionId) !== binding) throw new Error('Session reference is released')
          return binding
        },
        release,
        [Symbol.dispose]: release,
      }
    },
    setMainView(id, count) {
      this.setRetainInfo(id, count)
      list.update((draft) => {
        const row = draft.byId[id]
        if (row === undefined) throw new Error(`unknown test Session ${id}`)
        draft.byId[id] = {
          ...row,
          retainedBy: count === 0 ? {} : { mainView: count },
        }
      })
    },
    setRetainInfo(id, count) {
      retainSource(id).set({
        referenceCount: count,
        retainedBy: count === 0 ? {} : { mainView: count },
      })
    },
    emitStatus(id, running, attention) {
      remoteListener('api-session/status')(id, running, attention)
    },
    emitError(id, message) {
      remoteListener('api-session/error')(id, message)
    },
    emitHealth(report) {
      ;(remoteListener('api-session/health') as unknown as (report: SessionHealthReport) => void)(report)
    },
    async release(id) {
      bindings.delete(id)
      const scopeCtx = scopes.get(id)
      scopes.delete(id)
      await scopeCtx?.fiber.dispose()
    },
  }
}

function createUiSession(ctx: Context, bench: SessionsBench): UiSession {
  ctx.provide('slots', { bindStoreScope: vi.fn() } as never)
  return new UiSession(ctx, bench.sessions)
}

/** One live owned job with nothing retained yet; ownership marks it this Session's own work. */
function statusJob(over: Partial<JobView> = {}): JobView {
  return {
    id: 'bash-1' as JobView['id'],
    kind: 'bash',
    label: 'heavy test',
    status: 'running',
    startedAt: 1_700_000_000_000,
    output: { total: 0, earliest: 0 },
    ...over,
  }
}

/** Minimal jobs-service double: one roster table, change notifications, and a watchRows log. */
function createJobsBench() {
  const rows: Record<string, readonly JobView[]> = {}
  // Mirrors the real model's framed mark: a setRows frame proves the Host
  // authoritatively delivered the roster (even an empty one); a setDropped
  // step takes the key away without a frame, the transitional absence a dead
  // generation leaves (statusdot-falsered-1214).
  const framed = new Set<string>()
  const listeners = new Set<() => void>()
  const watched: SessionId[] = []
  const released: (() => void)[] = []
  const jobs = {
    state: {
      getSnapshot: () => ({ rows, observed: {}, framed }),
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    watchRows: (sessionId: SessionId) => {
      watched.push(sessionId)
      const release = vi.fn()
      released.push(() => { release() })
      return release
    },
    observe: () => () => {},
    kill: async () => ({ ok: true }),
  } as unknown as IJobs
  const setRows = (sessionId: SessionId, roster: readonly JobView[]): void => {
    framed.add(String(sessionId))
    if (roster.length === 0) Reflect.deleteProperty(rows, String(sessionId))
    else rows[String(sessionId)] = roster
    for (const listener of listeners) listener()
  }
  const setDropped = (sessionId: SessionId): void => {
    Reflect.deleteProperty(rows, String(sessionId))
    framed.delete(String(sessionId))
    for (const listener of listeners) listener()
  }
  return { jobs, setRows, setDropped, watched, released }
}

/** Connection-state double: one mutable snapshot plus subscribers. */
function createConnectionBench() {
  let value: ConnectionState | undefined = 'connected'
  const listeners = new Set<() => void>()
  const source: ConnectionStateSource = {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const set = (next: ConnectionState | undefined): void => {
    value = next
    for (const listener of listeners) listener()
  }
  return { source, set }
}

/** A durable goal projection as a list row carries it; phase defaults to active. */
function goalProjection(phase: GoalProjection['goal']['phase'] = 'active'): GoalProjection {
  return {
    goal: {
      id: 'goal-1' as GoalProjection['goal']['id'],
      revision: 1,
      objective: 'ship the status dots',
      phase,
      maxGoalRounds: 5,
    },
    roundsStarted: 0,
    createdAt: 1,
    updatedAt: 1,
  }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.restoreAllMocks()
})

describe('UiSession bindings', () => {
  it('tracks the main-view source and moves its retention watcher between Sessions', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const first = bench.reference(bench.binding(sessionId('s1')))
    const second = bench.reference(bench.binding(sessionId('s2')))
    const service = createUiSession(ctx, bench)
    const firstSource = service.bindingSource(first)
    const secondSource = service.bindingSource(second)
    const current = service.adapter.current
    const changed = vi.fn()
    current.subscribe(changed)

    expect(current.getSnapshot().key).toBeUndefined()
    bench.setMainView(first.sessionId, 1)
    expect(current.getSnapshot()).toBe(firstSource.getSnapshot())
    const missing = sessionId('missing')
    bench.list.update((draft) => { draft.byId[missing] = undefined as never })
    expect(current.getSnapshot()).toBe(firstSource.getSnapshot())
    bench.list.update((draft) => { Reflect.deleteProperty(draft.byId, missing) })

    bench.retainInfo.mockClear()
    bench.setRetainInfo(first.sessionId, 2)
    expect(bench.retainInfo).toHaveBeenCalledOnce()
    expect(current.getSnapshot()).toBe(firstSource.getSnapshot())

    bench.setRetainInfo(second.sessionId, 1)
    bench.list.update((draft) => {
      draft.byId[first.sessionId] = { ...draft.byId[first.sessionId]!, retainedBy: {} }
      draft.byId[second.sessionId] = {
        ...draft.byId[second.sessionId]!,
        retainedBy: { mainView: 1 },
      }
    })
    bench.setRetainInfo(first.sessionId, 0)
    expect(current.getSnapshot()).toBe(secondSource.getSnapshot())

    bench.retainInfo.mockClear()
    bench.setRetainInfo(first.sessionId, 1)
    expect(bench.retainInfo).not.toHaveBeenCalled()
    bench.list.update((draft) => {
      draft.byId[second.sessionId] = { ...draft.byId[second.sessionId]!, retainedBy: {} }
    })
    bench.setRetainInfo(second.sessionId, 0)
    expect(current.getSnapshot().key).toBeUndefined()

    bench.retainInfo.mockClear()
    bench.setRetainInfo(second.sessionId, 1)
    expect(bench.retainInfo).not.toHaveBeenCalled()
    expect(changed).toHaveBeenCalledTimes(3)
  })

  it('shares one stable source between references to the same generation', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const bindStoreScope = vi.fn()
    ctx.provide('slots', { bindStoreScope } as never)
    const service = new UiSession(ctx, bench.sessions)
    const binding = bench.binding(sessionId('s1'))
    const firstRef = bench.reference(binding)
    const secondRef = bench.reference(binding)
    const source = service.bindingSource(firstRef)
    const value = source.getSnapshot()

    expect(service.bindingSource(secondRef)).toBe(source)
    expect(service.adapter.bindingSource(firstRef)).toBe(source)
    expect(source.getSnapshot()).toBe(value)
    expect(value.key).toBe(binding.sessionId)
    expect(value.hooks.session).toBe(binding.session)
    expect(value.props.sessionId).toBe(binding.sessionId)
    expect(value.keyedHooks.projection?.('status')).toBe(binding.session.projections.faceOf('status'))
    expect(bindStoreScope).toHaveBeenCalledOnce()
    expect(bindStoreScope).toHaveBeenCalledWith(value)
    firstRef.release()
    expect(service.bindingSource(secondRef)).toBe(source)
  })

  it('keeps explicit absence stable and independent from catalog changes', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    const absent = service.bindingSource(undefined)
    const changed = vi.fn()
    absent.subscribe(changed)
    bench.binding(sessionId('s1'))

    expect(service.adapter.bindingSource(undefined)).toBe(absent)
    expect(absent.getSnapshot()).toEqual({
      key: undefined,
      hooks: { session: undefined },
      keyedHooks: { projection: undefined },
      props: { sessionId: undefined },
    })
    expect(changed).not.toHaveBeenCalled()
    expect(bench.resolveBinding).not.toHaveBeenCalled()
  })

  it('rejects foreign and released references before resolving UI sources', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    const binding = bench.binding(sessionId('s1'))
    const reference = bench.reference(binding)
    const foreign = createSessionsBench(new Context())
    const foreignRef = foreign.reference(foreign.binding(binding.sessionId))

    expect(() => service.bindingSource(foreignRef)).toThrow('not active in this Controller')
    reference.release()
    expect(() => service.bindingSource(reference)).toThrow('released')
  })

  it('publishes disposal only to the ended generation and rejects its reference', async () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    const firstRef = bench.reference(bench.binding(sessionId('s1')))
    const secondRef = bench.reference(bench.binding(sessionId('s2')))
    const first = service.bindingSource(firstRef)
    const second = service.bindingSource(secondRef)
    const firstChanged = vi.fn()
    const secondChanged = vi.fn()
    first.subscribe(firstChanged)
    second.subscribe(secondChanged)
    const secondSnapshot = second.getSnapshot()

    await bench.release(firstRef.sessionId)

    expect(first.getSnapshot()).toBe(service.bindingSource(undefined).getSnapshot())
    expect(firstChanged).toHaveBeenCalledOnce()
    expect(second.getSnapshot()).toBe(secondSnapshot)
    expect(secondChanged).not.toHaveBeenCalled()
    expect(() => service.bindingSource(firstRef)).toThrow('released')
  })

  it('does not let old Context cleanup remove a same-id replacement source', async () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    const oldBinding = bench.binding(sessionId('same'))
    const oldSource = service.bindingSource(bench.reference(oldBinding))
    const replacement = bench.reference(bench.binding(oldBinding.sessionId))
    const nextSource = service.bindingSource(replacement)
    const nextSnapshot = nextSource.getSnapshot()
    const changed = vi.fn()
    nextSource.subscribe(changed)

    expect(nextSource).not.toBe(oldSource)
    expect(oldSource.getSnapshot().key).toBe(oldBinding.sessionId)
    await oldBinding.ctx.fiber.dispose()
    expect(oldSource.getSnapshot().key).toBeUndefined()
    expect(service.bindingSource(replacement)).toBe(nextSource)
    expect(nextSource.getSnapshot()).toBe(nextSnapshot)
    expect(changed).not.toHaveBeenCalled()
  })


  it('contains a failing binding subscriber and continues dispatch', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    const source = service.bindingSource(bench.reference(bench.binding(sessionId('s1'))))
    const failure = new Error('subscriber failed')
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    const off = source.subscribe(() => { throw failure })
    const after = vi.fn()
    source.subscribe(after)

    service.provide({ props: ['extra'], resolve: () => ({ props: { extra: true } }) })

    expect(after).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledWith('[ui-session] Session binding subscriber failed:', failure)
    off()
  })

  it('releases cached sources without rematerializing while the Controller binding stays live', async () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const binding = bench.binding(sessionId('s1'))
    const reference = bench.reference(binding)
    bench.setMainView(binding.sessionId, 1)
    const bindStoreScope = vi.fn()
    ctx.provide('slots', { bindStoreScope } as never)
    let service: UiSession | undefined
    const fiber = ctx.plugin({
      apply(scope: Context) { service = new UiSession(scope, bench.sessions) },
    })
    await fiber.await()
    if (service === undefined) throw new Error('UiSession did not start')
    const source = service.bindingSource(reference)
    expect(service.adapter.current.getSnapshot().key).toBe(binding.sessionId)
    expect(bindStoreScope).toHaveBeenCalledOnce()

    await fiber.dispose()

    expect(source.getSnapshot().key).toBeUndefined()
    expect(service.bindingSource(reference).getSnapshot().key).toBeUndefined()
    expect(bindStoreScope).toHaveBeenCalledOnce()
    expect(binding.ctx.fiber.uid).not.toBeNull()
  })

  it('assembles all descriptor snapshots before notifying independent Session sources', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    const a = bench.reference(bench.binding(sessionId('a')))
    const b = bench.reference(bench.binding(sessionId('b')))
    const sourceA = service.bindingSource(a)
    const sourceB = service.bindingSource(b)
    const absent = service.bindingSource(undefined)
    expect(sourceA).not.toBe(sourceB)
    const values: unknown[] = []
    sourceA.subscribe(() => { values.push(sourceB.getSnapshot().props.feature) })
    const changedB = vi.fn()
    sourceB.subscribe(changedB)
    const custom = createSnapshotStore(1)
    const keyed = (key: string): HostObservable<unknown> => createSnapshotStore(key)
    const remove = service.provide({
      hooks: ['custom'], keyedHooks: ['customKeyed'], props: ['feature'],
      resolve: binding => ({
        hooks: { custom }, keyedHooks: { customKeyed: keyed }, props: { feature: binding.sessionId },
      }),
    })
    const removeNeighbor = service.provide({
      props: ['neighbor'], resolve: () => ({ props: { neighbor: 'kept' } }),
    })

    expect(service.bindingSource(a)).toBe(sourceA)
    expect(service.bindingSource(b)).toBe(sourceB)
    expect(sourceA.getSnapshot().props.feature).toBe(a.sessionId)
    expect(sourceB.getSnapshot().props.feature).toBe(b.sessionId)
    expect(sourceA.getSnapshot().hooks.custom).toBe(custom)
    expect(sourceA.getSnapshot().keyedHooks.customKeyed).toBe(keyed)
    expect(absent.getSnapshot().hooks).toHaveProperty('custom', undefined)
    expect(values).toEqual([b.sessionId, b.sessionId])
    remove()
    expect(values.at(-1)).toBeUndefined()
    expect(sourceA.getSnapshot().props).not.toHaveProperty('feature')
    expect(sourceB.getSnapshot().props).not.toHaveProperty('feature')
    expect(sourceA.getSnapshot().props.neighbor).toBe('kept')
    expect(absent.getSnapshot().hooks).not.toHaveProperty('custom')
    remove()
    expect(changedB).toHaveBeenCalledTimes(3)
    removeNeighbor()
    expect(sourceA.getSnapshot().props).not.toHaveProperty('neighbor')
  })

  it.each([
    ['hook', { resolve: () => ({ hooks: { surprise: createSnapshotStore(1) } }) }],
    ['keyed hook', { resolve: () => ({ keyedHooks: { surprise: () => createSnapshotStore(1) } }) }],
    ['prop', { resolve: () => ({ props: { surprise: 1 } }) }],
  ] as const)('rejects an undeclared %s returned by a contribution', (kind, descriptor) => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    service.bindingSource(bench.reference(bench.binding(sessionId('s1'))))
    expect(() => service.provide(descriptor as never)).toThrow(`uiSession.provide: undeclared ${kind} 'surprise'`)
  })

  it.each([
    ['hook', { hooks: ['missing'], resolve: () => ({}) }],
    ['keyed hook', { keyedHooks: ['missing'], resolve: () => ({}) }],
    ['prop', { props: ['missing'], resolve: () => ({}) }],
  ] as const)('rejects a missing declared %s', (kind, descriptor) => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    service.bindingSource(bench.reference(bench.binding(sessionId('s1'))))
    expect(() => service.provide(descriptor)).toThrow(`uiSession.provide: missing ${kind} 'missing'`)
  })

  it.each([
    ['hook', { hooks: ['session'], resolve: () => ({ hooks: { session: createSnapshotStore(1) } }) }],
    ['keyed hook', { keyedHooks: ['projection'], resolve: () => ({ keyedHooks: { projection: () => createSnapshotStore(1) } }) }],
    ['prop', { props: ['sessionId'], resolve: () => ({ props: { sessionId: 'other' } }) }],
  ] as const)('rejects a duplicate declared %s', (kind, descriptor) => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    expect(() => service.provide(descriptor)).toThrow(`uiSession.provide: duplicate ${kind}`)
  })

  it('rejects cross-compartment collisions at the final standard prop name', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    const source = createSnapshotStore(1)
    service.provide({ hooks: ['feature'], resolve: () => ({ hooks: { feature: source } }) })
    const absent = service.bindingSource(undefined)
    const before = absent.getSnapshot()

    expect(() => service.provide({
      keyedHooks: ['feature'], resolve: () => ({ keyedHooks: { feature: () => source } }),
    })).toThrow("uiSession.provide: duplicate keyed hook 'feature' at prop 'useFeature'")
    expect(() => service.provide({
      props: ['useFeature'], resolve: () => ({ props: { useFeature: true } }),
    })).toThrow("uiSession.provide: duplicate prop 'useFeature' at prop 'useFeature'")
    expect(absent.getSnapshot()).toBe(before)
  })

  it('keeps every source unchanged when a later Session contribution fails', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    const first = service.bindingSource(bench.reference(bench.binding(sessionId('s1'))))
    const second = service.bindingSource(bench.reference(bench.binding(sessionId('s2'))))
    const beforeFirst = first.getSnapshot()
    const beforeSecond = second.getSnapshot()
    const changed = vi.fn()
    first.subscribe(changed)
    second.subscribe(changed)
    let calls = 0

    expect(() => service.provide({
      props: ['partial'],
      resolve: () => {
        calls += 1
        if (calls === 2) throw new Error('second binding failed')
        return { props: { partial: true } }
      },
    })).toThrow('second binding failed')
    expect(calls).toBe(2)
    expect(first.getSnapshot()).toBe(beforeFirst)
    expect(second.getSnapshot()).toBe(beforeSecond)
    expect(changed).not.toHaveBeenCalled()
  })
})

describe('UiSession status', () => {
  it('keeps synthetic-row status unknown until an event or Host baseline establishes it', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('catalog-only')
    bench.list.update((draft) => {
      draft.byId[id] = { id, displayTitle: id, running: false, retainedBy: {}, blank: false, updatedAt: 0 }
    })
    const service = createUiSession(ctx, bench)
    expect(service.sessionStatus.getSnapshot().get(id)?.running).toBeUndefined()
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(false)

    bench.emitStatus(id, true)
    bench.list.update((draft) => { draft.byId[id]!.displayTitle = 'Renamed child' })
    expect(service.sessionStatus.getSnapshot().get(id)?.running).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(false)

    bench.list.update((draft) => { draft.ids.push(id) })
    expect(service.sessionStatus.getSnapshot().get(id)?.running).toBe(false)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
  })

  it('keeps completions lit through main-view entry and records stops that happen there (点名不改态)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('s1')
    bench.binding(id)
    const service = createUiSession(ctx, bench)
    const changed = vi.fn()
    const off = service.sessionStatus.subscribe(changed)

    expect(service.sessionStatus.getSnapshot().get(id)).toEqual({
      running: false,
      pendingInteraction: undefined,
      completionUnread: false,
    })
    bench.list.update((draft) => { draft.byId[id]!.running = true })
    expect(service.sessionStatus.getSnapshot().get(id)?.running).toBe(true)
    bench.list.update((draft) => { draft.byId[id]!.running = false })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('completed')
    // 点名不改态 (collab step3 §四): opening the row keeps the reminder lit and
    // arms only the secondary 已阅 check.
    bench.setMainView(id, 1)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.readMarked).toBe(true)
    bench.setMainView(id, 0)

    // A stop observed while the row is open records there too — opening never
    // suppresses the acknowledgment it used to — and drops the earlier check.
    bench.emitStatus(id, true)
    expect(service.sessionStatus.getSnapshot().get(id)?.readMarked).toBeUndefined()
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)

    // Re-opening re-arms the check; the next signed change drops it again.
    bench.setMainView(id, 1)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.readMarked).toBe(true)
    bench.setMainView(id, 0)
    bench.emitStatus(id, true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(false)
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.readMarked).toBeUndefined()

    // A rerun clears the reminder without any main-view involvement.
    bench.emitStatus(id, true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(false)
    expect(changed).toHaveBeenCalled()
    off()
  })

  it('marks a stop whose run reported a failure as failed until a rerun clears it (点名不改态 keeps it lit)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('f1')
    bench.binding(id)
    const service = createUiSession(ctx, bench)

    // The failure report arrives while the run is still open, before its stop.
    bench.emitStatus(id, true)
    bench.emitError(id, 'Connection error')
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)).toEqual({
      running: false,
      pendingInteraction: undefined,
      completionUnread: true,
      completionOutcome: 'failed',
    })

    // 点名不改态 (collab step3 §四): opening keeps the failure lit and arms
    // only the secondary 已阅 check.
    bench.setMainView(id, 1)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')
    expect(service.sessionStatus.getSnapshot().get(id)?.readMarked).toBe(true)
    bench.setMainView(id, 0)

    // A rerun clears the reminder and the check alike (重跑开始 = the legal channel).
    bench.emitStatus(id, true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(false)
    expect(service.sessionStatus.getSnapshot().get(id)?.readMarked).toBeUndefined()

    // A failure report with no open run cannot upgrade the next clean stop.
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('completed')
    bench.emitError(id, 'stale failure without its stop')
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('completed')
    bench.emitStatus(id, true)

    // A failure observed while the run is open marks that run's stop failed.
    bench.emitError(id, 'Connection error')
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')
  })

  it('lights the durable clean completion after a reload clears the map (绿点耐久, ruling 2026-11-01)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('durable-green')
    bench.binding(id)
    const service = createUiSession(ctx, bench)

    // The Host folds a clean end into the projection: the green mark lights
    // with no in-memory stop at all — the F5 / restart scenario.
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = { lastTurnOutcome: { kind: 'completed', at: 5 } }
    })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('completed')

    // A blocked end still reads green — only `aborted` joined the red side
    // (统一红裁定 2026-11-04), so the clean side keeps a non-completed case.
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = { lastTurnOutcome: { kind: 'blocked', at: 6 } }
    })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('completed')

    // An aborted end reads red: a turn an outside force cut short (a profile
    // hot-reload tearing the agent-loop fiber down) used to light「有新完成」
    // on a row holding nothing completed — the icon promised work that was
    // not there.
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = { lastTurnOutcome: { kind: 'aborted', at: 6 } }
    })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')

    // A live in-memory failure outranks the stale clean projection — the
    // observation is the fresher fact. The projection is restored to a clean
    // end first so the rank order is what this asserts, not the abort flip.
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = { lastTurnOutcome: { kind: 'completed', at: 6 } }
    })
    bench.emitStatus(id, true)
    bench.emitError(id, 'Connection error')
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')

    // A rerun clears the live map; the projection's exception receipt then
    // refines its durable clean end into the red ! (待收讫·例外, step3 §3.1).
    // The baseline row rides along so the reconcile pass sees a live run, not
    // a fresh stop (the Host list summary keeps pace with the running state).
    bench.emitStatus(id, true)
    bench.list.update((draft) => {
      draft.byId[id]!.running = true
      draft.byId[id]!.projectionValues = {
        lastTurnOutcome: { kind: 'completed', at: 7 },
        lastReceipt: { verdict: 'exception', summary: 'two 机检红留人工', at: 7 },
      }
    })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')
  })

  it('lights the durable red mark after a crash-interrupted turn (任务已停止红点, ruling 2026-11-01)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('durable-interrupted')
    bench.binding(id)
    const service = createUiSession(ctx, bench)

    // The Host closes the crash-orphaned turn with the `interrupted` closer;
    // the projection carries it and the row lights red with no in-memory
    // stop at all — the restart scenario where the map is empty.
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = { lastTurnOutcome: { kind: 'interrupted', at: 5 } }
    })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')

    // A live in-memory clean stop still wins — the observation is fresher.
    bench.emitStatus(id, true)
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('completed')

    // A rerun clears the in-memory map only; the durable interruption keeps
    // the row red until a later turn/end supersedes the projection.
    bench.emitStatus(id, true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')
  })

  it('lights the durable red mark for an aborted turn (中止统一红, ruling 2026-11-04)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('durable-aborted')
    bench.binding(id)
    const service = createUiSession(ctx, bench)

    // The Host folds the abort's end reason into the projection; the row
    // lights red with no in-memory stop at all — the profile hot-reload /
    // host-dispose scenario where the map is empty and nothing completed.
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = { lastTurnOutcome: { kind: 'aborted', at: 5 } }
    })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')

    // A later clean end supersedes the abort — the durable red is not sticky
    // past a turn that did complete.
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = { lastTurnOutcome: { kind: 'completed', at: 9 } }
    })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('completed')
  })

  it('lights the durable red mark for a turn nothing closed (被打断未重开红点, ruling 2026-11-02)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('died-mid-turn')
    bench.binding(id)
    const service = createUiSession(ctx, bench)

    const openTurn = {
      turnBoundary: {
        openTurnStartSeq: SessionSeq(42),
        lastStepStartSeq: SessionSeq(43),
        lastStepBoundary: { kind: 'start' as const, seq: SessionSeq(43) },
        lastTurn: 1,
      },
    }
    const closedTurn = {
      turnBoundary: {
        openTurnStartSeq: null,
        lastStepStartSeq: SessionSeq(43),
        lastStepBoundary: { kind: 'end' as const, seq: SessionSeq(44) },
        lastTurn: 1,
      },
    }
    const status = () => service.sessionStatus.getSnapshot().get(id)

    // The Host never reopened this Session, so the `interrupted` closer is
    // absent from its log and `lastTurnOutcome` still reads its pre-crash
    // value (or null when no turn ever ended): the row used to stay silent or
    // green until someone opened it. The turn it left open is the fact that
    // survives in the transcript.
    bench.list.update((draft) => { draft.byId[id]!.projectionValues = openTurn })
    expect(status()?.completionUnread).toBe(true)
    expect(status()?.completionOutcome).toBe('failed')

    // A pre-crash clean value must not paint the crashed row green either.
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = { ...openTurn, lastTurnOutcome: { kind: 'completed', at: 3 } }
    })
    expect(status()?.completionOutcome).toBe('failed')

    // Closing the turn restores the ordinary clean mark.
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = { ...closedTurn, lastTurnOutcome: { kind: 'completed', at: 3 } }
    })
    expect(status()?.completionUnread).toBe(true)
    expect(status()?.completionOutcome).toBe('completed')

    // The mark follows the open turn itself, not a stale outcome.
    bench.list.update((draft) => { draft.byId[id]!.projectionValues = openTurn })
    expect(status()?.completionOutcome).toBe('failed')

    // A live Agent publishes running before it appends `turn/start`, so an
    // open turn on a running Session is ordinary work, never a crash.
    bench.list.update((draft) => { draft.byId[id]!.running = true })
    expect(status()?.completionUnread).toBe(false)
  })

  it('arms the 已阅 check on a pending question and drops it when the question settles (新事件自动清)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('ask1')
    bench.binding(id)
    const service = createUiSession(ctx, bench)

    // A host attention frame (card-free question) signs the row.
    bench.emitStatus(id, false, 'question')
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingInteraction).toBeDefined()
    bench.setMainView(id, 1)
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingInteraction).toBeDefined()
    expect(service.sessionStatus.getSnapshot().get(id)?.readMarked).toBe(true)
    bench.setMainView(id, 0)

    // The question settling is the legal clear channel; the check drops with it.
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingInteraction).toBeUndefined()
    expect(service.sessionStatus.getSnapshot().get(id)?.readMarked).toBeUndefined()
  })

  it('never rings a baseline-only idle row and rings a framed row whose heartbeats stop (件E)', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      const ctx = new Context()
      const bench = createSessionsBench(ctx)
      const idle = sessionId('idle-baseline')
      const framed = sessionId('framed')
      bench.list.update((draft) => {
        draft.byId[idle] = { id: idle, displayTitle: idle, running: false, retainedBy: {}, blank: false, updatedAt: 0 }
        draft.byId[framed] = { id: framed, displayTitle: framed, running: true, retainedBy: {}, blank: false, updatedAt: 0 }
        draft.ids.push(idle, framed)
      })
      const service = createUiSession(ctx, bench)

      // The baseline adopts both rows' running state without arming the stale
      // clock (件E A案): a never-run idle row must not ring 30s after load.
      expect(service.sessionStatus.getSnapshot().get(idle)?.running).toBe(false)
      expect(service.sessionStatus.getSnapshot().get(framed)?.running).toBe(true)
      expect(service.sessionStatus.getSnapshot().get(idle)?.heartbeatStale).toBeUndefined()

      // One real frame arms that row's clock; past the interval with silence
      // the ring lights, and the age counts up on the re-fold tick.
      bench.emitStatus(framed, true)
      vi.advanceTimersByTime(SESSION_HEARTBEAT_STALE_MS + 5_000)
      expect(service.sessionStatus.getSnapshot().get(idle)?.heartbeatStale).toBeUndefined()
      expect(service.sessionStatus.getSnapshot().get(framed)?.heartbeatStale).toBe(true)
      expect(service.sessionStatus.getSnapshot().get(framed)?.heartbeatStaleSeconds)
        .toBeGreaterThanOrEqual(SESSION_HEARTBEAT_STALE_MS / 1000)

      // The next heartbeat confirms again and clears the ring.
      bench.emitStatus(framed, true)
      expect(service.sessionStatus.getSnapshot().get(framed)?.heartbeatStale).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-baselines every row’s heartbeat epoch across a connection outage (重启后闲置行不亮圈)', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      const ctx = new Context()
      const bench = createSessionsBench(ctx)
      const id = sessionId('epoch')
      bench.list.update((draft) => {
        draft.byId[id] = { id, displayTitle: id, running: true, retainedBy: {}, blank: false, updatedAt: 0 }
        draft.ids.push(id)
      })
      const connection = createConnectionBench()
      ctx.provide('slots', { bindStoreScope: vi.fn() } as never)
      const service = new UiSession(ctx, bench.sessions, undefined, connection.source)

      // A real frame arms the row's clock; baseline alone never does (件E).
      bench.emitStatus(id, true)
      vi.advanceTimersByTime(10_000)
      expect(service.sessionStatus.getSnapshot().get(id)?.heartbeatStale).toBeUndefined()

      // The outage withholds confirmation for every row (statusStale) and
      // ends the frame epoch: the old timestamps are dropped, because after a
      // Host restart the memory-only sweep set may never re-send for this row
      // and carrying them across the outage would ring it forever.
      connection.set('disconnected')
      expect(service.sessionStatus.getSnapshot().get(id)?.statusStale).toBe(true)
      expect(service.sessionStatus.getSnapshot().get(id)?.heartbeatStale).toBeUndefined()
      connection.set('connecting')
      connection.set('connected')
      expect(service.sessionStatus.getSnapshot().get(id)?.statusStale).toBeUndefined()

      // No frame arrives after the reconnect — an idle row under a fresh
      // Host sweep set — and time runs well past the stale interval: the row
      // stands exactly where a fresh load stands, ring-free.
      vi.advanceTimersByTime(SESSION_HEARTBEAT_STALE_MS + 5_000)
      expect(service.sessionStatus.getSnapshot().get(id)?.heartbeatStale).toBeUndefined()

      // The first frame of the new epoch re-arms it: genuine silence after
      // that still rings, and the next heartbeat clears again.
      bench.emitStatus(id, true)
      vi.advanceTimersByTime(SESSION_HEARTBEAT_STALE_MS + 5_000)
      expect(service.sessionStatus.getSnapshot().get(id)?.heartbeatStale).toBe(true)
      bench.emitStatus(id, true)
      expect(service.sessionStatus.getSnapshot().get(id)?.heartbeatStale).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('arms the heartbeat clock from status frames only, never from a list-pull divergence (last-帧时刻)', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      const ctx = new Context()
      const bench = createSessionsBench(ctx)
      const id = sessionId('divergence')
      bench.list.update((draft) => {
        draft.byId[id] = { id, displayTitle: id, running: true, retainedBy: {}, blank: false, updatedAt: 0 }
        draft.ids.push(id)
      })
      const service = createUiSession(ctx, bench)

      // Baseline adopts the running state without arming (件E)…
      expect(service.sessionStatus.getSnapshot().get(id)?.running).toBe(true)

      // …and the list-pull divergence that records its stop does not arm it
      // either: the list leg is not a status frame (step2 §4.2「last-帧时刻」).
      bench.list.update((draft) => { draft.byId[id]!.running = false })
      expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
      vi.advanceTimersByTime(SESSION_HEARTBEAT_STALE_MS + 5_000)
      expect(service.sessionStatus.getSnapshot().get(id)?.heartbeatStale).toBeUndefined()

      // A frame is the heartbeat: it arms, silence rings, the next clears.
      bench.emitStatus(id, false)
      vi.advanceTimersByTime(SESSION_HEARTBEAT_STALE_MS + 5_000)
      expect(service.sessionStatus.getSnapshot().get(id)?.heartbeatStale).toBe(true)
      bench.emitStatus(id, false)
      expect(service.sessionStatus.getSnapshot().get(id)?.heartbeatStale).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('records a crash-orphaned list divergence stop as failed (崩溃行绿转红)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('crash-divergence')
    const openTurn = {
      turnBoundary: {
        openTurnStartSeq: SessionSeq(757),
        lastStepStartSeq: SessionSeq(760),
        lastStepBoundary: { kind: 'start' as const, seq: SessionSeq(760) },
        lastTurn: 7,
      },
    }
    bench.list.update((draft) => {
      draft.byId[id] = { id, displayTitle: id, running: true, retainedBy: {}, blank: false, updatedAt: 0 }
      draft.ids.push(id)
    })
    const service = createUiSession(ctx, bench)

    // Pre-crash the durable value was clean; the crashed turn never closed,
    // so the transcript still holds its open start seq (被打断未重开红点).
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = { ...openTurn, lastTurnOutcome: { kind: 'completed', at: 3 } }
    })

    // The Host died mid-turn: the first list pull after the reconnect flips
    // running true→false. No `api-session/error` frame ever arrived (the
    // process died with it), so this passive read must record what the same
    // snapshot says — an inferred「completed」would outrank the durable red
    // forever (绿点耐久) and paint the crashed row green.
    bench.list.update((draft) => { draft.byId[id]!.running = false })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')

    // A rerun clears the in-memory record — the discriminating read is the
    // outcome: a surviving「failed」memory would outrank the durable clean end.
    // The mark itself stays lit either way: the pre-crash durable `completed`
    // still counts until a later turn/end supersedes it (绿点耐久, the same
    // shape L820 pins for the durable red), so unread alone proves nothing.
    bench.list.update((draft) => { draft.byId[id]!.running = true })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('completed')
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = {
        turnBoundary: { ...openTurn.turnBoundary, openTurnStartSeq: null },
        lastTurnOutcome: { kind: 'completed', at: 9 },
      }
    })
    bench.list.update((draft) => { draft.byId[id]!.running = false })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('completed')

    // The Session gets reopened: the Host writes the `interrupted` closer —
    // a divergence after that records the durable verdict too.
    bench.list.update((draft) => { draft.byId[id]!.running = true })
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = {
        turnBoundary: { ...openTurn.turnBoundary, openTurnStartSeq: null },
        lastTurnOutcome: { kind: 'interrupted', at: 11 },
      }
    })
    bench.list.update((draft) => { draft.byId[id]!.running = false })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')
  })

  it('folds 安康位 frames, rings the shield itself after 2× sweep cadence silence, and keeps the last verdict (件C5)', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      const balanced: SessionHealthReport = {
        ok: true, total: 2, counts: { running: 1, awaiting: 0, failed: 0, rest: 1 }, issues: [],
      }
      const broken: SessionHealthReport = {
        ok: false,
        total: 2,
        counts: { running: 1, awaiting: 0, failed: 0, rest: 0 },
        issues: [{ invariant: 'unreadable', sessionIds: [sessionId('ghost')] }],
      }
      const ctx = new Context()
      const bench = createSessionsBench(ctx)
      const service = createUiSession(ctx, bench)

      // No frame yet: nothing known, nothing claimed.
      expect(service.sessionHealth.getSnapshot()).toEqual({ report: undefined })

      // The Host's frame lands: the shield reads the verdict.
      bench.emitHealth(balanced)
      expect(service.sessionHealth.getSnapshot().report).toEqual(balanced)
      expect(service.sessionHealth.getSnapshot().stale).toBeUndefined()

      // An unchanged frame keeps the clock armed without a snapshot change.
      const armed = service.sessionHealth.getSnapshot()
      bench.emitHealth(balanced)
      expect(service.sessionHealth.getSnapshot()).toBe(armed)

      // Past 2× the sweep cadence with silence, the 自指 ring lights — the
      // last known verdict stays painted under it (未知不吞已知).
      vi.advanceTimersByTime(SESSION_HEALTH_STALE_MS + 5_000)
      const stale = service.sessionHealth.getSnapshot()
      expect(stale.stale).toBe(true)
      expect(stale.staleSeconds).toBeGreaterThanOrEqual(SESSION_HEALTH_STALE_MS / 1000)
      expect(stale.report).toEqual(balanced)

      // The next frame proves the chain alive again and carries new truth.
      bench.emitHealth(broken)
      const recovered = service.sessionHealth.getSnapshot()
      expect(recovered.stale).toBeUndefined()
      expect(recovered.report).toEqual(broken)
    } finally {
      vi.useRealTimers()
    }
  })

  it('lights 待收讫 from the durable done receipt, the live stop outranking it (件A)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('receipt1')
    bench.binding(id)
    const service = createUiSession(ctx, bench)

    // The Host folds a pass receipt into the projection: 绿点 ✓ (待收讫·通过).
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = {
        lastReceipt: { verdict: 'pass', summary: 'commit 1a2b3c4; gates green', evidence: ['1a2b3c4'], at: 5 },
      }
    })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('completed')
    expect(service.sessionStatus.getSnapshot().get(id)?.deliverableReceipt).toMatchObject({
      verdict: 'pass', summary: 'commit 1a2b3c4; gates green', evidence: ['1a2b3c4'],
    })

    // An exception verdict maps to the red ! (待收讫·例外, step3 §3.1).
    bench.list.update((draft) => {
      draft.byId[id]!.projectionValues = {
        lastReceipt: { verdict: 'exception', summary: 'two 机检红留人工', at: 6 },
      }
    })
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')
    expect(service.sessionStatus.getSnapshot().get(id)?.deliverableReceipt).toMatchObject({ verdict: 'exception' })

    // A live in-memory stop outranks the receipt — the fresh fact wins.
    bench.emitStatus(id, true)
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('completed')
    // …and a fresh failure report marks that stop failed over the receipt.
    bench.emitStatus(id, true)
    bench.emitError(id, 'Connection error')
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')
  })

  it('records an idle event before the initial catalog baseline and retires absent status later', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('early')
    bench.list.update((draft) => { draft.phase = 'pending' })
    const service = createUiSession(ctx, bench)

    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)).toEqual({
      running: false,
      pendingInteraction: undefined,
      completionUnread: true,
      completionOutcome: 'completed',
    })
    bench.list.update((draft) => { draft.phase = 'ready' })
    expect(service.sessionStatus.getSnapshot().has(id)).toBe(false)
  })

  it('drops a pre-baseline phantom stop when its row lands, so the durable verdict shows (幽灵停记落地对账)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('ghost')
    const control = sessionId('ghost-control')
    const clean = sessionId('ghost-clean')
    // Fresh boot: the catalog has not landed yet, so no row establishes the
    // baseline for the frames below.
    bench.list.update((draft) => { draft.phase = 'pending' })
    const service = createUiSession(ctx, bench)

    // An idle status frame arrives before the baseline: `previous === undefined
    // && beforeBaseline` records a stop the Host never completed (index.ts:978),
    // and with no `api-session/error` riding this frame it reads 'completed' —
    // pre-landing green is by design: the row is not in the catalog yet.
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)).toEqual({
      running: false,
      pendingInteraction: undefined,
      completionUnread: true,
      completionOutcome: 'completed',
    })
    bench.emitStatus(clean, false)

    // The catalog lands WITH all three rows present, each carrying the
    // durable verdict the frames could not see: two turns failed (TRANSPORT,
    // 2026-11-13 06:30:45), one ended clean. The control row got no phantom
    // frame — only the baseline.
    const verdict = (kind: 'error' | 'completed', at: number) => ({
      displayTitle: '',
      running: false,
      retainedBy: {},
      blank: false,
      updatedAt: 1,
      projectionValues: { lastTurnOutcome: { kind, at } },
    })
    bench.list.update((draft) => {
      draft.phase = 'ready'
      draft.ids.push(id, control, clean)
      draft.byId[id] = { ...verdict('error', 1794522645082), id, displayTitle: id }
      draft.byId[control] = { ...verdict('error', 1794522645082), id: control, displayTitle: control }
      draft.byId[clean] = { ...verdict('completed', 1794522999999), id: clean, displayTitle: clean }
    })

    // 落地对账: the phantom memory dies with the landing row, so the fold
    // reads the durable verdict — the ghost row turns red like its control
    // instead of masking the durable red green (幽灵停记压红 was exactly this
    // line reading 'completed' while the durable verdict said 'failed').
    expect(service.sessionStatus.getSnapshot().get(id)?.completionOutcome).toBe('failed')
    expect(service.sessionStatus.getSnapshot().get(id)?.completionUnread).toBe(true)
    // Control: the same durable error with no phantom frame — both rows must
    // agree; the pre-fix divergence between them was the bug.
    expect(service.sessionStatus.getSnapshot().get(control)?.completionOutcome).toBe('failed')
    // And consuming the phantom must not paint a false red over a clean
    // durable end: the clean ghost still reads green.
    expect(service.sessionStatus.getSnapshot().get(clean)?.completionOutcome).toBe('completed')
  })
})

describe('UiSession wake-up, job-count, and stale status sources', () => {
  it('folds own live job counts in, drops them when the roster settles, and delegates the row watch', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('jobs')
    bench.binding(id)
    const jobsBench = createJobsBench()
    ctx.provide('slots', { bindStoreScope: vi.fn() } as never)
    const service = new UiSession(ctx, bench.sessions, jobsBench.jobs)
    const changed = vi.fn()
    service.sessionStatus.subscribe(changed)

    expect(service.sessionStatus.getSnapshot().get(id)?.activeJobCount).toBeUndefined()
    jobsBench.setRows(id, [
      statusJob({ owner: id }),
      statusJob({ id: 'bash-2' as JobView['id'], owner: id, status: 'stopping' }),
      // A roster also carries every unowned job; those belong to no row's work.
      statusJob({ id: 'bash-3' as JobView['id'] }),
      statusJob({ id: 'bash-4' as JobView['id'], owner: id, status: 'completed' }),
    ])
    expect(service.sessionStatus.getSnapshot().get(id)?.activeJobCount).toBe(2)
    expect(changed).toHaveBeenCalled()

    // Settlement leaves the roster without a live own job: the count goes with it.
    jobsBench.setRows(id, [statusJob({ owner: id, status: 'completed' })])
    expect(service.sessionStatus.getSnapshot().get(id)?.activeJobCount).toBeUndefined()

    // The row's watch delegates to the reference-counted client service.
    const release = service.watchSessionJobs(id)
    expect(jobsBench.watched).toEqual([id])
    release()
    expect(jobsBench.released[0]).toBeDefined()
  })

  it('keeps the last framed job count across the roster gap a sidebar collapse leaves, and retires it with the row', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('job-gap')
    bench.binding(id)
    // The row joins the catalog first, so the list folds below read it present.
    bench.list.update((draft) => {
      draft.ids.push(id)
      draft.byId[id] = { id, displayTitle: id, running: false, retainedBy: {}, blank: false, updatedAt: 0 }
    })
    const jobsBench = createJobsBench()
    ctx.provide('slots', { bindStoreScope: vi.fn() } as never)
    const service = new UiSession(ctx, bench.sessions, jobsBench.jobs)
    const status = () => service.sessionStatus.getSnapshot().get(id)

    // The mounted row's watch delivers a framed roster with one live own job.
    const release = service.watchSessionJobs(id)
    jobsBench.setRows(id, [statusJob({ owner: id })])
    expect(status()?.activeJobCount).toBe(1)

    // Collapsing the sidebar unmounts the row: its release drops the roster
    // and the framed mark (the bench mirrors `rowsDropped`). An unframed gap
    // proves nothing, so the last framed count stands instead of folding to
    // zero — the status table does not even republish across the collapse.
    release()
    jobsBench.setDropped(id)
    expect(status()?.activeJobCount).toBe(1)

    // Re-expanding remounts the row before the reopened stream's first frame:
    // the count is already on the status, so the row paints its spinner at
    // once instead of falling back to the green completion dot.
    service.watchSessionJobs(id)
    expect(status()?.activeJobCount).toBe(1)

    // A list fold while the row stays present leaves the held count alone.
    bench.list.update((draft) => { draft.byId[id]!.updatedAt = 1 })
    expect(status()?.activeJobCount).toBe(1)

    // The catalog prune retires the count with the row: the Session leaves,
    // and the same id returning later never resurrects the stale count.
    bench.list.update((draft) => {
      draft.ids = draft.ids.filter(candidate => candidate !== id)
      Reflect.deleteProperty(draft.byId, id)
    })
    expect(service.sessionStatus.getSnapshot().has(id)).toBe(false)
    bench.list.update((draft) => {
      draft.ids.push(id)
      draft.byId[id] = { id, displayTitle: id, running: false, retainedBy: {}, blank: false, updatedAt: 2 }
    })
    expect(status()?.activeJobCount).toBeUndefined()
  })

  it('offers a no-op watch and never a count when the assembly carries no jobs service', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('no-jobs')
    bench.binding(id)
    const service = createUiSession(ctx, bench)
    expect(service.sessionStatus.getSnapshot().get(id)?.activeJobCount).toBeUndefined()
    const release = service.watchSessionJobs(id)
    expect(typeof release).toBe('function')
    release()
  })

  it('adopts a jobs service that resolves after construction, carrying pending row watches with it', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('late-jobs')
    bench.binding(id)
    const jobsBench = createJobsBench()
    ctx.provide('slots', { bindStoreScope: vi.fn() } as never)
    // Constructed the way `apply` runs when its one-shot `ctx.get('jobs')`
    // lost the boot-order race: no service, so no fold and no stream yet.
    const service = new UiSession(ctx, bench.sessions)
    const changed = vi.fn()
    service.sessionStatus.subscribe(changed)

    expect(service.sessionStatus.getSnapshot().get(id)?.activeJobCount).toBeUndefined()
    const earlyRelease = service.watchSessionJobs(id)
    expect(jobsBench.watched).toEqual([])
    earlyRelease()

    // A row still mounted keeps its watch pending; arrival starts the stream,
    // arms the state subscription, and re-folds the roster that follows.
    const heldRelease = service.watchSessionJobs(id)
    service.attachJobs(jobsBench.jobs)
    expect(jobsBench.watched).toEqual([id])
    jobsBench.setRows(id, [statusJob({ owner: id })])
    expect(service.sessionStatus.getSnapshot().get(id)?.activeJobCount).toBe(1)
    expect(changed).toHaveBeenCalled()

    heldRelease()
    expect(jobsBench.released[0]).toBeDefined()

    // Re-adopting the same instance is a no-op: no second stream starts.
    const watchedBefore = jobsBench.watched.length
    service.attachJobs(jobsBench.jobs)
    expect(jobsBench.watched.length).toBe(watchedBefore)
  })

  it('marks a goal-on-book stopped Session as pending wake-up until it runs, clears, or leaves', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('wake')
    bench.binding(id)
    const service = createUiSession(ctx, bench)
    const changed = vi.fn()
    service.sessionStatus.subscribe(changed)

    expect(service.sessionStatus.getSnapshot().get(id)?.pendingWakeup).toBeUndefined()
    bench.list.update((draft) => { draft.byId[id]!.projectionValues = { goal: goalProjection() } })
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingWakeup).toBe(true)
    expect(changed).toHaveBeenCalled()

    // A running Session needs no wake-up while the goal stays on the books…
    bench.emitStatus(id, true)
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingWakeup).toBeUndefined()
    // …and its stop hands the mark straight back (the goal is still waiting).
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingWakeup).toBe(true)

    // Clearing the goal takes the mark with it.
    bench.list.update((draft) => { draft.byId[id]!.projectionValues = {} })
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingWakeup).toBeUndefined()

    // Removal retires the status entry itself.
    bench.list.update((draft) => {
      draft.ids = draft.ids.filter(candidate => candidate !== id)
      Reflect.deleteProperty(draft.byId, id)
    })
    expect(service.sessionStatus.getSnapshot().has(id)).toBe(false)
  })

  it('never lights pendingWakeup for a completed goal, while active/paused/blocked stopped phases do', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('wake-phase')
    bench.binding(id)
    const service = createUiSession(ctx, bench)

    const setPhase = (phase: GoalProjection['goal']['phase']): void => {
      bench.list.update((draft) => { draft.byId[id]!.projectionValues = { goal: goalProjection(phase) } })
    }

    // A completed goal owes nothing: stopped, it still never lights the mark.
    setPhase('complete')
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingWakeup).toBeUndefined()

    // Every phase still owed keeps the mark while the Session is stopped.
    for (const phase of ['active', 'paused', 'blocked'] as const) {
      setPhase(phase)
      expect(service.sessionStatus.getSnapshot().get(id)?.pendingWakeup).toBe(true)
    }

    // Running wins over every phase…
    bench.emitStatus(id, true)
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingWakeup).toBeUndefined()
    // …and a stop hands the mark back to whatever phase is on the books.
    bench.emitStatus(id, false)
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingWakeup).toBe(true)
    setPhase('complete')
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingWakeup).toBeUndefined()
  })

  it('reports status stale only while the connection withholds confirmation', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('stale')
    bench.binding(id)
    const connection = createConnectionBench()
    ctx.provide('slots', { bindStoreScope: vi.fn() } as never)
    const service = new UiSession(ctx, bench.sessions, undefined, connection.source)
    const changed = vi.fn()
    service.sessionStatus.subscribe(changed)

    expect(service.sessionStatus.getSnapshot().get(id)?.statusStale).toBeUndefined()
    connection.set('connecting')
    expect(service.sessionStatus.getSnapshot().get(id)?.statusStale).toBe(true)
    expect(changed).toHaveBeenCalled()
    connection.set('disconnected')
    expect(service.sessionStatus.getSnapshot().get(id)?.statusStale).toBe(true)
    connection.set('connected')
    expect(service.sessionStatus.getSnapshot().get(id)?.statusStale).toBeUndefined()
    connection.set(undefined)
    expect(service.sessionStatus.getSnapshot().get(id)?.statusStale).toBeUndefined()
  })

  it('turns a clean green red when the shutdown killed an in-flight subagent (聚合红·subagent 腿)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const parent = sessionId('agg-parent')
    const child = sessionId('agg-child')
    bench.binding(parent)
    const service = createUiSession(ctx, bench)
    const status = () => service.sessionStatus.getSnapshot().get(parent)
    const openChildTurn = {
      turnBoundary: {
        openTurnStartSeq: SessionSeq(9),
        lastStepStartSeq: SessionSeq(10),
        lastStepBoundary: { kind: 'start' as const, seq: SessionSeq(10) },
        lastTurn: 1,
      },
    }

    // All clean: the main turn ended clean and the child row reads clean too.
    bench.list.update((draft) => {
      if (!draft.ids.includes(child)) draft.ids.push(child)
      draft.byId[parent] = {
        id: parent, displayTitle: parent, running: false, retainedBy: {}, blank: false, updatedAt: 0,
        projectionValues: { lastTurnOutcome: { kind: 'completed', at: 5 } },
      }
      draft.byId[child] = {
        id: child, displayTitle: child, running: false, retainedBy: {}, blank: false, updatedAt: 0,
        projectionValues: { lastTurnOutcome: { kind: 'completed', at: 4 } },
      }
      // Whole-property assignment exactly like the runtime spec's precedent
      // (the store field is Readonly<Record<…>>; this test needs no other key).
      draft.projectionsBySession = {
        [parent]: {
          state: 'ready', error: null,
          values: { subagentCatalog: [{ id: child, createdAt: 1, mode: 'continuable', label: 'worker' }] },
        },
      }
    })
    expect(status()?.completionOutcome).toBe('completed')
    expect(status()?.completionInterrupted).toBeUndefined()

    // The Host died with the child mid-turn: the parent's own turn closed
    // clean, but a stopped child holding an open turn is work left behind —
    // the all-clean green may not stand (整体聚合 §三).
    bench.list.update((draft) => {
      draft.byId[child]!.projectionValues = openChildTurn
    })
    expect(status()?.completionOutcome).toBe('failed')
    expect(status()?.completionInterrupted).toBe(true)

    // Fail-open: a child still running belongs to the busy tier, never red.
    bench.list.update((draft) => {
      draft.byId[child]!.projectionValues = { lastTurnOutcome: { kind: 'completed', at: 4 } }
      draft.byId[child]!.running = true
    })
    expect(status()?.completionOutcome).toBe('completed')

    // Fail-open: a catalog row whose Session row is absent invents nothing.
    bench.list.update((draft) => {
      draft.byId[child]!.running = false
      Reflect.deleteProperty(draft.byId, child)
      draft.ids.splice(draft.ids.indexOf(child), 1)
    })
    expect(status()?.completionOutcome).toBe('completed')

    // Closing the child restores the ordinary clean mark.
    bench.list.update((draft) => {
      if (!draft.ids.includes(child)) draft.ids.push(child)
      draft.byId[child] = {
        id: child, displayTitle: child, running: false, retainedBy: {}, blank: false, updatedAt: 0,
        projectionValues: { lastTurnOutcome: { kind: 'completed', at: 6 } },
      }
    })
    expect(status()?.completionOutcome).toBe('completed')
    expect(status()?.completionInterrupted).toBeUndefined()
  })

  it('keeps a deliberately stopped subagent out of the aggregate red (缺口 H·主动中止不入红)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const parent = sessionId('deliberate-parent')
    const child = sessionId('deliberate-child')
    bench.binding(parent)
    const service = createUiSession(ctx, bench)
    const status = () => service.sessionStatus.getSnapshot().get(parent)
    const childStatus = () => service.sessionStatus.getSnapshot().get(child)

    // All clean to start: the parent's own turn ended clean and so did the child.
    bench.list.update((draft) => {
      if (!draft.ids.includes(child)) draft.ids.push(child)
      draft.byId[parent] = {
        id: parent, displayTitle: parent, running: false, retainedBy: {}, blank: false, updatedAt: 0,
        projectionValues: { lastTurnOutcome: { kind: 'completed', at: 5 } },
      }
      draft.byId[child] = {
        id: child, displayTitle: child, running: false, retainedBy: {}, blank: false, updatedAt: 0,
        projectionValues: { lastTurnOutcome: { kind: 'completed', at: 4 } },
      }
      draft.projectionsBySession = {
        [parent]: {
          state: 'ready', error: null,
          values: { subagentCatalog: [{ id: child, createdAt: 1, mode: 'continuable', label: 'worker' }] },
        },
      }
    })
    expect(status()?.completionOutcome).toBe('completed')

    // 防撞停派: the parent called `interrupt_agent`, so the child's `turn/end`
    // reads `aborted` with cause `parent`. That used to fold into the
    // aggregate and paint the parent「上轮失败」(缺口 H) — now the deliberate
    // stop is counted for the composition line and never for the verdict.
    bench.list.update((draft) => {
      draft.byId[child]!.projectionValues = {
        lastTurnOutcome: { kind: 'aborted', at: 7 },
        deliberateStop: { at: 7 },
      }
    })
    expect(status()?.completionOutcome).toBe('completed')
    expect(status()?.completionInterrupted).toBeUndefined()
    expect(status()?.childComposition).toEqual({ done: 0, stopped: 1, failed: 0 })
    expect(status()?.deliberateStop).toBeUndefined()

    // The child's own row lights nothing either, but the hover card names the stop.
    expect(childStatus()?.completionUnread).toBe(false)
    expect(childStatus()?.completionOutcome).toBeUndefined()
    expect(childStatus()?.deliberateStop).toBe(true)

    // 判据⑥: a real failure still aggregates red — only the deliberate stop is lifted.
    bench.list.update((draft) => {
      draft.byId[child]!.projectionValues = { lastTurnOutcome: { kind: 'error', at: 8 } }
    })
    expect(status()?.completionOutcome).toBe('failed')
    // No deliberate stop left, so no composition line: the red face already says
    // it, and the line exists to explain a stop the red face does NOT show.
    expect(status()?.childComposition).toBeUndefined()

    // An outside cut keeps its red (统一红裁定 2026-11-04): the abort cause is
    // what separates it, so a plain `aborted` child row still fails the fold.
    bench.list.update((draft) => {
      draft.byId[child]!.projectionValues = { lastTurnOutcome: { kind: 'aborted', at: 9 } }
    })
    expect(status()?.completionOutcome).toBe('failed')
    expect(status()?.childComposition).toBeUndefined()
  })

  it('turns a clean green red when an outage killed an in-flight job (聚合红·job 腿)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('agg-job')
    bench.binding(id)
    const jobsBench = createJobsBench()
    const connection = createConnectionBench()
    ctx.provide('slots', { bindStoreScope: vi.fn() } as never)
    const service = new UiSession(ctx, bench.sessions, jobsBench.jobs, connection.source)
    const status = () => service.sessionStatus.getSnapshot().get(id)
    const release = service.watchSessionJobs(id)

    // The row's main turn ended clean — the ordinary green promise.
    bench.list.update((draft) => {
      if (!draft.ids.includes(id)) draft.ids.push(id)
      draft.byId[id] = {
        id, displayTitle: id, running: false, retainedBy: {}, blank: false, updatedAt: 0,
        projectionValues: { lastTurnOutcome: { kind: 'completed', at: 5 } },
      }
    })
    expect(status()?.completionOutcome).toBe('completed')

    // A live own job rides the roster while the link is up.
    jobsBench.setRows(id, [statusJob({ owner: id })])
    expect(status()?.activeJobCount).toBe(1)

    // The link drops with the job in flight: the pin is the only record of
    // what a Host restart would take down.
    connection.set('disconnected')
    expect(status()?.statusStale).toBe(true)

    // The Host comes back and the refreshed roster no longer carries the
    // job — it did not settle, it was killed with the Host (整体聚合 §三).
    connection.set('connected')
    jobsBench.setRows(id, [])
    expect(status()?.completionOutcome).toBe('failed')
    expect(status()?.completionInterrupted).toBe(true)
    expect(status()?.activeJobCount).toBeUndefined()

    // A rerun is the legal channel: it supersedes the interruption. The
    // durable clean end keeps its own green underneath (绿点耐久).
    bench.emitStatus(id, true)
    expect(status()?.completionOutcome).toBe('completed')
    expect(status()?.completionInterrupted).toBeUndefined()
    release()
  })

  it('keeps an outage pin through a frameless generation drop (假红·对账腿)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('outage-gap')
    bench.binding(id)
    const jobsBench = createJobsBench()
    const connection = createConnectionBench()
    ctx.provide('slots', { bindStoreScope: vi.fn() } as never)
    const service = new UiSession(ctx, bench.sessions, jobsBench.jobs, connection.source)
    const status = () => service.sessionStatus.getSnapshot().get(id)
    const release = service.watchSessionJobs(id)

    // The row's main turn ended clean — the ordinary green promise.
    bench.list.update((draft) => {
      if (!draft.ids.includes(id)) draft.ids.push(id)
      draft.byId[id] = {
        id, displayTitle: id, running: false, retainedBy: {}, blank: false, updatedAt: 0,
        projectionValues: { lastTurnOutcome: { kind: 'completed', at: 5 } },
      }
    })
    expect(status()?.completionOutcome).toBe('completed')

    // A live own job rides the roster while the link is up.
    jobsBench.setRows(id, [statusJob({ owner: id })])
    expect(status()?.activeJobCount).toBe(1)
    connection.set('disconnected')

    // The Host's row stream dies and drops its roster wholesale: no frame
    // arrives, only absence. Absence proves nothing — convicting the pin on
    // it lit「停机打断」red on a row whose Host held zero failure facts
    // (statusdot-falsered-1214), so the pin survives the gap.
    connection.set('connected')
    jobsBench.setDropped(id)
    expect(status()?.completionOutcome).toBe('completed')
    expect(status()?.completionInterrupted).toBeUndefined()

    // The next authoritative frame still carries the verdict: a framed empty
    // roster proves the Host reports the job gone with no successor — killed
    // with the Host (聚合红·job 腿), and the conviction lands late, not never.
    jobsBench.setRows(id, [])
    expect(status()?.completionOutcome).toBe('failed')
    expect(status()?.completionInterrupted).toBe(true)

    // The job re-registers under the same deterministic id after the Host
    // restart: the fresh framed roster falsifies the kill verdict and the red
    // retracts (job再现即清, 验收判据③ 腿②负例) — the row reads as the live
    // work it is.
    jobsBench.setRows(id, [statusJob({ owner: id })])
    expect(status()?.completionOutcome).toBe('completed')
    expect(status()?.completionInterrupted).toBeUndefined()
    expect(status()?.activeJobCount).toBe(1)
    release()
  })

  it('lets a durable clean end refute a remembered failed stop while the job still runs (假红·记忆腿)', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const id = sessionId('refute-stop')
    bench.binding(id)
    const jobsBench = createJobsBench()
    const connection = createConnectionBench()
    ctx.provide('slots', { bindStoreScope: vi.fn() } as never)
    const service = new UiSession(ctx, bench.sessions, jobsBench.jobs, connection.source)
    const status = () => service.sessionStatus.getSnapshot().get(id)
    const release = service.watchSessionJobs(id)

    // The incident shape (验收判据① 假红夹具): a live background job rides
    // the roster while the stop is read as failed — red over running work.
    jobsBench.setRows(id, [statusJob({ owner: id })])
    bench.emitStatus(id, true)
    bench.emitError(id, 'transient read before the turn/end landed')
    bench.emitStatus(id, false)
    expect(status()?.completionOutcome).toBe('failed')
    expect(status()?.activeJobCount).toBe(1)

    // The durable projection then folds the same turn clean: the fresher fact
    // is green, so the stale red goes with it and the row reads as live work
    // (ongoing), never error. Crash red survives the same gate — an error /
    // interrupted durable end never folds to `completed`, so `durableFailed`
    // keeps its verdict; the live-verdict rank stays pinned by the
    // durable-green assertion above (stop recorded with the projection
    // already clean keeps its red).
    bench.list.update((draft) => {
      const row = draft.byId[id]
      if (row === undefined) throw new Error(`unknown test Session ${id}`)
      draft.byId[id] = {
        ...row,
        projectionValues: { lastTurnOutcome: { kind: 'completed', at: 6 } },
      }
    })
    expect(status()?.completionOutcome).toBe('completed')
    // The green mark itself is still unread — refutation swaps the stale red
    // for the durable green, it does not acknowledge it.
    expect(status()?.completionUnread).toBe(true)
    expect(status()?.completionInterrupted).toBeUndefined()
    expect(status()?.activeJobCount).toBe(1)
    release()
  })
})

describe('UiSession pending interactions', () => {
  it('publishes the highest-precedence exact object and removes each source independently', async () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    const id = sessionId('s1')
    const listener = vi.fn()
    const off = service.pendingInteractions.subscribe(listener)
    const registerApproval = service.registerPendingInteraction<SessionPendingInteractionBase>(
      () => 0,
    )
    const registerQuestion = service.registerPendingInteraction<SessionPendingInteractionBase>(
      interaction => interaction.kind === 'plan-review' ? 2 : 1,
    )
    const registerBackground = service.registerPendingInteraction<SessionPendingInteractionBase>(
      () => -1,
    )
    listener.mockClear()

    const approval = { key: 'approval:1', kind: 'approval', sessionId: id }
    const duplicate = { key: 'approval:2', kind: 'approval', sessionId: id }
    const question = { key: 'question:1', kind: 'question', sessionId: id }
    const plan = { key: 'question:2', kind: 'plan-review', sessionId: id }
    const background = { key: 'background:1', kind: 'background', sessionId: id }
    const delegate = (): Promise<void> => Promise.resolve()
    const removeApproval = registerApproval(approval, delegate)
    expect(service.pendingInteractions.getSnapshot().get(id)).toBe(approval)
    const removeDuplicate = registerApproval(duplicate, delegate)
    expect(service.pendingInteractions.getSnapshot().get(id)).toBe(duplicate)
    const removeQuestion = registerQuestion(question, delegate)
    expect(service.pendingInteractions.getSnapshot().get(id)).toBe(question)
    const removePlan = registerQuestion(plan, delegate)
    expect(service.pendingInteractions.getSnapshot().get(id)).toBe(plan)
    listener.mockClear()
    const effective = service.pendingInteractions.getSnapshot()
    const removeBackground = registerBackground(background, delegate)
    expect(service.pendingInteractions.getSnapshot()).toBe(effective)

    removeBackground()
    removeQuestion()
    expect(service.pendingInteractions.getSnapshot()).toBe(effective)
    expect(listener).not.toHaveBeenCalled()
    removePlan()
    expect(service.pendingInteractions.getSnapshot().get(id)).toBe(duplicate)
    expect(listener).toHaveBeenCalledOnce()
    removeDuplicate()
    expect(service.pendingInteractions.getSnapshot().get(id)).toBe(approval)
    removeApproval()
    removeApproval()
    expect(service.pendingInteractions.getSnapshot().has(id)).toBe(false)
    expect(listener).toHaveBeenCalledTimes(3)
    off()
    await ctx.fiber.dispose()
  })

  it('fills the host objective attention in and out under any live card domain', async () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    const id = sessionId('s1')

    // No card and no watching tab: the host fact alone carries the amber state.
    bench.emitStatus(id, true, 'question')
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingInteraction).toMatchObject({
      kind: 'question', sessionId: id,
    })

    // Settled: the next status without attention clears it.
    bench.emitStatus(id, true)
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingInteraction).toBeUndefined()

    // A live card domain wins while it holds the session; the objective fill
    // takes the session over the moment the card releases.
    bench.emitStatus(id, true, 'question')
    const registerQuestion = service.registerPendingInteraction<SessionPendingInteractionBase>(() => 1)
    const card = { key: 'question:card', kind: 'question', sessionId: id }
    const removeCard = registerQuestion(card, () => Promise.resolve())
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingInteraction).toBe(card)
    removeCard()
    expect(service.sessionStatus.getSnapshot().get(id)?.pendingInteraction).toMatchObject({
      kind: 'question', sessionId: id,
    })

    // Read receipts never ride attention: unread green and pending amber coexist,
    // and the stop acknowledgment clears only its own fact.
    bench.emitStatus(id, false)
    bench.emitStatus(id, false, 'question')
    const status = service.sessionStatus.getSnapshot().get(id)
    expect(status?.pendingInteraction?.kind).toBe('question')
    expect(status?.completionUnread).toBe(true)
    await ctx.fiber.dispose()
  })

  it('folds the objective question out of list rows with no status frame at all (attention 对账腿)', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      const ctx = new Context()
      const bench = createSessionsBench(ctx)
      const id = sessionId('s-list')
      // A listed Session the Host has never pushed status for — cold after a
      // restart, client freshly loaded: no frame can reach it, so the
      // summary's userQuestions block is the only source that can light amber.
      bench.list.update((draft) => {
        draft.byId[id] = { id, displayTitle: id, running: false, retainedBy: {}, blank: false, updatedAt: 0 }
        draft.ids.push(id)
      })
      const service = createUiSession(ctx, bench)

      // Baseline refill: the list read alone carries the amber state.
      bench.list.update((draft) => {
        // Test data casts: only the fold's read shape (active.length) is under test.
        draft.byId[id]!.projectionValues = {
          userQuestions: { active: [{ callId: 'c1', questions: [], state: 'continued' }], settled: [] },
        } as never
      })
      expect(service.sessionStatus.getSnapshot().get(id)?.pendingInteraction).toMatchObject({
        kind: 'question', sessionId: id,
      })

      // The list leg never arms the heartbeat clock (step4b 件E): past the
      // stale interval a list-folded row stays ring-free while a frame would
      // have rung it.
      vi.advanceTimersByTime(SESSION_HEARTBEAT_STALE_MS + 5_000)
      expect(service.sessionStatus.getSnapshot().get(id)?.heartbeatStale).toBeUndefined()

      // Settled: the next list read with an empty active set clears the fact —
      // the list leg owns both directions off one Host truth.
      bench.list.update((draft) => {
        draft.byId[id]!.projectionValues = { userQuestions: { active: [], settled: [] } }
      })
      expect(service.sessionStatus.getSnapshot().get(id)?.pendingInteraction).toBeUndefined()

      // 未知不吞已知: a summary row without the key leaves a frame-set value
      // standing instead of folding absence into a clear.
      bench.emitStatus(id, false, 'question')
      expect(service.sessionStatus.getSnapshot().get(id)?.pendingInteraction).toMatchObject({ kind: 'question' })
      bench.list.update((draft) => {
        draft.byId[id]!.projectionValues = { lastTurnOutcome: { kind: 'completed', at: 1 } }
      })
      expect(service.sessionStatus.getSnapshot().get(id)?.pendingInteraction).toMatchObject({ kind: 'question' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects duplicate keys and contains a failing aggregate subscriber', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    const registerPendingInteraction = service.registerPendingInteraction<SessionPendingInteractionBase>(
      () => 1,
    )
    const interaction = { key: 'question:1', kind: 'question', sessionId: sessionId('s1') }
    const delegate = () => Promise.resolve()
    const remove = registerPendingInteraction(interaction, delegate)
    expect(() => { registerPendingInteraction(interaction, delegate) })
      .toThrow("ui-session: duplicate pending interaction key 'question:1'")

    const failure = new Error('pending subscriber failed')
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    service.pendingInteractions.subscribe(() => { throw failure })
    const after = vi.fn()
    service.pendingInteractions.subscribe(after)

    remove()

    expect(after).toHaveBeenCalledOnce()
    expect(report).toHaveBeenCalledWith(
      '[ui-session] pending interactions subscriber failed:',
      failure,
    )
  })

  it('removes active values before awaiting their teardown delegation', async () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const service = createUiSession(ctx, bench)
    const gate = Promise.withResolvers<undefined>()
    const delegate = vi.fn(() => gate.promise)
    const publish = service.registerPendingInteraction<SessionPendingInteractionBase>(() => 1)
    const remove = publish(
      { key: 'question:1', kind: 'question', sessionId: sessionId('s1') },
      delegate,
    )

    let disposed = false
    const disposal = ctx.fiber.dispose().then(() => { disposed = true })
    await vi.waitFor(() => { expect(delegate).toHaveBeenCalledOnce() })
    expect(service.pendingInteractions.getSnapshot()).toEqual(new Map())
    expect(disposed).toBe(false)
    remove()
    remove()

    gate.resolve(undefined)
    await disposal
    expect(disposed).toBe(true)
  })
})

describe('ui-session apply', () => {
  it('provides the root sources and installs the Session scope adapter', () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    const slots = {
      provideRoot: vi.fn(),
      installScope: vi.fn(),
      bindStoreScope: vi.fn(),
    }
    const accessSources = new Map<string, HostObservable<boolean>>()
    const remoteAccess = {
      source: vi.fn((kind: string, id: string, action: string): HostObservable<boolean> => {
        const key = `${kind}:${id}:${action}`
        let source = accessSources.get(key)
        if (source === undefined) {
          source = createSnapshotStore(false)
          accessSources.set(key, source)
        }
        return source
      }),
      whenAccess: vi.fn(() => () => {}),
      whenResourceAccess: vi.fn((): () => void => stopGuard),
    }
    const stopGuard = vi.fn()
    ctx.provide('sessions', bench.sessions)
    ctx.provide('slots', slots as never)
    ctx.provide('remoteAccess', remoteAccess)

    apply(ctx)

    expect(ctx.uiSession).toBeInstanceOf(UiSession)
    const retainInfoMatcher: unknown = expect.any(Function)
    const sessionAccessMatcher: unknown = expect.any(Function)
    const watcherMatcher: unknown = expect.any(Function)
    expect(slots.provideRoot).toHaveBeenCalledWith({
      hooks: {
        sessions: bench.sessions.list,
        sessionHealth: ctx.uiSession.sessionHealth,
      },
      keyedHooks: { sessionRetainInfo: retainInfoMatcher, sessionAccess: sessionAccessMatcher },
      props: { watchSessionJobs: watcherMatcher },
    })
    expect(slots.installScope).toHaveBeenCalledWith('session', ctx.uiSession.adapter)
    const root = slots.provideRoot.mock.calls[0]![0] as RootStandardSourceContribution
    expect(root.keyedHooks?.sessionRetainInfo?.(sessionId('s1')))
      .toBe(bench.retainInfo(sessionId('s1')))
    // `useSessionAccess(sessionId, action)` reads the Session resource's answer; a call without an action names no source.
    expect(root.keyedHooks?.sessionAccess?.(sessionId('s1'), 'session/fork'))
      .toBe(remoteAccess.source('session', sessionId('s1'), 'session/fork'))
    expect(root.keyedHooks?.sessionAccess?.(sessionId('s1'))).toBeUndefined()
    // The row-level roster watcher ships as a plain stable prop; with no jobs
    // service behind it every call still returns its release.
    const watcher = root.props?.['watchSessionJobs'] as (id: SessionId) => () => void
    expect(typeof watcher).toBe('function')
    expect(typeof watcher(sessionId('s1'))).toBe('function')

    // The Session scope's `useAccess(action)` reads the bound Session's answer from the same source.
    const binding = bench.binding(sessionId('s2'))
    const scoped = ctx.uiSession.bindingSource(bench.reference(binding)).getSnapshot()
    expect(scoped.keyedHooks.access?.('session/fork')).toBe(remoteAccess.source('session', sessionId('s2'), 'session/fork'))

    // `whenAccess` follows the same Session resource through the service's resource form.
    const guarded = vi.fn(() => () => {})
    expect(ctx.uiSession.whenAccess(sessionId('s1'), 'session/fork', guarded)).toBe(stopGuard)
    expect(remoteAccess.whenResourceAccess).toHaveBeenCalledWith('session', sessionId('s1'), 'session/fork', guarded)
  })

  it('arms a jobs service provided only after apply, so the row watch leaves pending and starts on arrival', async () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    ctx.provide('sessions', bench.sessions)
    ctx.provide('slots', { provideRoot: vi.fn(), installScope: vi.fn(), bindStoreScope: vi.fn() } as never)
    new StaticRemoteAccess(ctx)
    apply(ctx)
    const jobsBench = createJobsBench()
    const id = sessionId('late-apply-jobs')
    bench.binding(id)

    // Boot-order race shape: `jobs` was absent at apply time, so the row's
    // watch holds instead of dying as a no-op…
    const release = ctx.uiSession.watchSessionJobs(id)
    expect(jobsBench.watched).toEqual([])

    // …and the waiter fiber adopts the service the moment it is provided.
    ctx.provide('jobs', jobsBench.jobs)
    await vi.waitFor(() => { expect(jobsBench.watched).toEqual([id]) })
    jobsBench.setRows(id, [statusJob({ owner: id })])
    expect(ctx.uiSession.sessionStatus.getSnapshot().get(id)?.activeJobCount).toBe(1)

    release()
    expect(jobsBench.released[0]).toBeDefined()
  })

  it('hangs Session-guarded effects on the calling plugin, so they leave when it unloads', async () => {
    const ctx = new Context()
    const bench = createSessionsBench(ctx)
    ctx.provide('sessions', bench.sessions)
    ctx.provide('slots', { provideRoot: vi.fn(), installScope: vi.fn(), bindStoreScope: vi.fn() } as never)
    new StaticRemoteAccess(ctx)
    apply(ctx)
    const dispose = vi.fn()
    const caller = ctx.plugin({
      inject: ['uiSession'],
      apply: (callerCtx: Context) => { callerCtx.uiSession.whenAccess(sessionId('s1'), 'session/fork', () => dispose) },
    })
    await caller.await()
    expect(dispose).not.toHaveBeenCalled()
    await caller.dispose()
    expect(dispose).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })

  it('keeps the Host loader half inert', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })
})

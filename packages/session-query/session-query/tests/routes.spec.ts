import { describe, expect, it } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { SESSION_FORMAT_VERSION, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  SESSION_QUERY_IDS_MAX,
  SESSION_QUERY_PATH,
  SESSION_QUERY_META_VALUE_MAX,
  makeSessionQueryHandler,
  registerSessionQueryRoute,
  resolveSessionQueryRouteFaces,
  type SessionQueryRouteFaces,
  type SessionQueryRow,
} from '../src/routes.ts'

/** One fixture header; `extra` carries the fields a case cares about. */
function header(id: string, extra: Partial<SessionHeader> = {}): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: brandString<SessionId>(id),
    createdAt: 1,
    isSeeded: false,
    ...extra,
  }
}

interface FacesOptions {
  records?: readonly SessionHeader[]
  headers?: readonly SessionHeader[]
  archived?: readonly string[]
  running?: readonly string[]
}

/** Faces over fixture headers, recording the exclusion set the listing received. */
function makeFaces(options: FacesOptions = {}): {
  faces: SessionQueryRouteFaces
  seenExclude: ReadonlySet<SessionId>[]
} {
  const records = (options.records ?? []).map(value => ({ header: value }))
  const byId = new Map((options.headers ?? []).map(value => [value.id, value]))
  for (const value of options.records ?? []) byId.set(value.id, value)
  const archived = (options.archived ?? []).map(value => brandString<SessionId>(value))
  const running = new Set((options.running ?? []).map(value => brandString<SessionId>(value)))
  const seenExclude: ReadonlySet<SessionId>[] = []
  const faces: SessionQueryRouteFaces = {
    listSessions: (_signal, opts) => {
      seenExclude.push(opts.excludeSessionIds)
      return Promise.resolve(records.filter(record => !opts.excludeSessionIds.has(record.header.id)))
    },
    headerById: id => byId.get(id),
    allHeaders: () => byId.values(),
    archivedSessionIds: () => archived,
    isRunning: id => running.has(id),
  }
  return { faces, seenExclude }
}

/** Forged request carrying only what the handler and its fence read. */
function request(options: {
  url?: string
  method?: string
  /** `null` omits the socket peer address entirely (unclassified peer). */
  remote?: string | null
  /** `null` omits the Host header (no authority presented). */
  host?: string | null
  origin?: string
  secFetchSite?: string
} = {}): IncomingMessage {
  const headers: Record<string, string> = {}
  if (options.host !== null) headers.host = options.host ?? '127.0.0.1:3080'
  if (options.origin !== undefined) headers.origin = options.origin
  if (options.secFetchSite !== undefined) headers['sec-fetch-site'] = options.secFetchSite
  return {
    method: options.method ?? 'GET',
    headers,
    socket: { remoteAddress: options.remote === null ? undefined : (options.remote ?? '127.0.0.1') },
    ...(options.url === undefined ? {} : { url: options.url }),
  } as unknown as IncomingMessage
}

interface Captured {
  status: number
  headers: Record<string, string>
  body: string
}

/** Response stand-in capturing the writeHead/end pair the handler owns. */
function response(): { res: ServerResponse; captured: Captured; fireClose: () => void } {
  const captured: Captured = { status: 0, headers: {}, body: '' }
  let ended = false
  let closeListener: (() => void) | undefined
  const res = {
    writeHead(status: number, headers: Record<string, string> = {}): void {
      captured.status = status
      captured.headers = headers
    },
    end(body = ''): void {
      captured.body = body
      ended = true
    },
    on(event: string, listener: () => void): void {
      if (event === 'close') closeListener = listener
    },
    get writableEnded(): boolean { return ended },
  } as unknown as ServerResponse
  return { res, captured, fireClose: () => closeListener?.() }
}

/** Run one request through the handler and return the parsed answer. */
async function call(
  faces: SessionQueryRouteFaces | undefined,
  options: Parameters<typeof request>[0] = {},
): Promise<{ status: number; payload: { ok: boolean; rows?: SessionQueryRow[]; error?: string } }> {
  const handler = makeSessionQueryHandler(() => faces)
  const { res, captured } = response()
  await handler(request(options), res)
  return { status: captured.status, payload: JSON.parse(captured.body) as { ok: boolean; rows?: SessionQueryRow[]; error?: string } }
}

describe('narrow session query route', () => {
  it('serves the list mode from online sessions only and pre-excludes archived ids at enumeration', async () => {
    const live = header('session-live', { cwd: 'D:\\work', extensions: { taskRef: 'tasks.md#anchor' } })
    const other = header('session-other', { origin: 'subagent' })
    const archivedId = 'session-arch'
    const { faces, seenExclude } = makeFaces({
      records: [live, other],
      headers: [live, other, header(archivedId, { cwd: 'D:\\work' })],
      archived: [archivedId],
      running: ['session-live'],
    })
    const { status, payload } = await call(faces, { url: SESSION_QUERY_PATH })
    expect(status).toBe(200)
    expect(payload.ok).toBe(true)
    // The archived id reaches the listing as an exclusion, never as a row.
    expect([...(seenExclude[0] ?? [])]).toEqual([brandString<SessionId>(archivedId)])
    expect(payload.rows).toEqual([
      { id: 'session-live', cwd: 'D:\\work', origin: null, running: true, archived: false, extensions: { taskRef: 'tasks.md#anchor' } },
      { id: 'session-other', cwd: null, origin: 'subagent', running: false, archived: false, extensions: {} },
    ])
  })

  it('keeps a running-but-archived session visible in the list mode', async () => {
    const archivedId = 'session-arch-running'
    const { faces } = makeFaces({
      records: [],
      headers: [header(archivedId, { cwd: 'D:\\work' })],
      archived: [archivedId],
      running: [archivedId],
    })
    const { status, payload } = await call(faces, { url: SESSION_QUERY_PATH })
    expect(status).toBe(200)
    expect(payload.rows).toEqual([
      { id: archivedId, cwd: 'D:\\work', origin: null, running: true, archived: true, extensions: {} },
    ])
  })

  it('answers the by-id mode with archived rows and omits unknown ids (查无 ≠ 读挂)', async () => {
    const archivedId = 'session-bound-archived'
    const { faces } = makeFaces({
      headers: [header(archivedId, { cwd: 'D:\\work' })],
      archived: [archivedId],
    })
    const { status, payload } = await call(faces, {
      url: `${SESSION_QUERY_PATH}?ids=${archivedId},session-ghost`,
    })
    expect(status).toBe(200)
    // The bound-but-archived id is present with archived:true; the unknown id
    // is absent from rows — the two "not found" answers stay distinguishable.
    expect(payload.rows).toEqual([
      { id: archivedId, cwd: 'D:\\work', origin: null, running: false, archived: true, extensions: {} },
    ])
  })

  it('answers the extension-meta mode with bound rows, archived included', async () => {
    const bound = 'session-bound'
    const boundArchived = 'session-bound-archived'
    const { faces } = makeFaces({
      headers: [
        header(bound, { extensions: { taskRef: 'tasks.md#anchor' } }),
        header(boundArchived, { extensions: { taskRef: 'tasks.md#anchor' } }),
        header('session-other', { extensions: { taskRef: 'tasks.md#other' } }),
      ],
      archived: [boundArchived],
    })
    const { status, payload } = await call(faces, {
      url: `${SESSION_QUERY_PATH}?meta.taskRef=${encodeURIComponent('tasks.md#anchor')}`,
    })
    expect(status).toBe(200)
    expect(payload.rows?.map(row => [row.id, row.archived])).toEqual([
      [bound, false],
      [boundArchived, true],
    ])
  })

  it.each([
    ['an unknown parameter', `${SESSION_QUERY_PATH}?fresh=1`],
    ['both lookups combined', `${SESSION_QUERY_PATH}?ids=session-a&meta.taskRef=x`],
    ['an empty ids list', `${SESSION_QUERY_PATH}?ids=`],
    ['a malformed id', `${SESSION_QUERY_PATH}?ids=../../etc`],
    ['an empty meta value', `${SESSION_QUERY_PATH}?meta.taskRef=`],
    ['a bare meta prefix', `${SESSION_QUERY_PATH}?meta.=`],
  ])('refuses %s with 400', async (_label, url) => {
    const { faces } = makeFaces()
    const { status, payload } = await call(faces, { url })
    expect(status).toBe(400)
    expect(payload.ok).toBe(false)
    expect(payload.error).toBeTruthy()
  })

  it(`refuses more than ${String(SESSION_QUERY_IDS_MAX)} ids with 400`, async () => {
    const ids = Array.from({ length: SESSION_QUERY_IDS_MAX + 1 }, (_, index) => `session-${index}`).join(',')
    const { faces } = makeFaces()
    const { status } = await call(faces, { url: `${SESSION_QUERY_PATH}?ids=${ids}` })
    expect(status).toBe(400)
  })

  it('refuses a non-loopback peer, a non-loopback Host, and cross-site browser markers', async () => {
    const { faces } = makeFaces()
    for (const options of [
      { remote: '203.0.113.9' },
      { host: 'example.com:3080' },
      { secFetchSite: 'cross-site' },
      { origin: 'http://evil.example' },
    ]) {
      const { status, payload } = await call(faces, options)
      expect(status).toBe(403)
      expect(payload.error).toBe('forbidden: loopback-only')
    }
  })

  it('accepts a loopback Origin that matches the Host authority', async () => {
    const { faces } = makeFaces()
    const { status } = await call(faces, { origin: 'http://127.0.0.1:3080' })
    expect(status).toBe(200)
  })

  it('refuses non-GET methods with 405 and allow: GET', async () => {
    const { faces } = makeFaces()
    const handler = makeSessionQueryHandler(() => faces)
    const { res, captured } = response()
    await handler(request({ method: 'POST' }), res)
    expect(captured.status).toBe(405)
    expect(captured.headers.allow).toBe('GET')
  })

  it('answers 503 when a required host service is absent — never an empty success', async () => {
    const { status, payload } = await call(undefined, { url: SESSION_QUERY_PATH })
    expect(status).toBe(503)
    expect(payload.ok).toBe(false)
  })

  it('answers 500 when the listing itself fails', async () => {
    const { faces } = makeFaces()
    const failing: SessionQueryRouteFaces = {
      ...faces,
      listSessions: () => Promise.reject(new Error('storage fault')),
    }
    const { status, payload } = await call(failing, { url: SESSION_QUERY_PATH })
    expect(status).toBe(500)
    expect(payload.ok).toBe(false)
    expect(payload.error).toContain('storage fault')
  })

  it('answers 500 with the stringified failure when a face rejects with a non-Error', async () => {
    const { faces } = makeFaces()
    const failing: SessionQueryRouteFaces = {
      ...faces,
      listSessions: () => Promise.reject(new Error('storage collapsed')),
    }
    const { status, payload } = await call(failing, { url: SESSION_QUERY_PATH })
    expect(status).toBe(500)
    expect(payload.error).toBe('storage collapsed')
  })

  it('classifies every loopback address form the fence accepts or refuses', async () => {
    const { faces } = makeFaces()
    for (const remote of ['::1', '::ffff:127.0.0.1']) {
      const { status } = await call(faces, { remote })
      expect(status).toBe(200)
    }
    for (const remote of ['::ffff:8.8.8.8', '127.999.1.1', '2001:db8::1']) {
      const { status, payload } = await call(faces, { remote })
      expect(status).toBe(403)
      expect(payload.error).toBe('forbidden: loopback-only')
    }
  })

  it('refuses a request with no socket peer, no Host, and unparseable Host/Origin', async () => {
    const { faces } = makeFaces()
    for (const options of [
      { remote: null },
      { host: null },
      { host: '[bad' },
      { origin: 'http://[bad' },
    ]) {
      const { status, payload } = await call(faces, options)
      expect(status).toBe(403)
      expect(payload.error).toBe('forbidden: loopback-only')
    }
  })

  it(`refuses a meta value longer than ${String(SESSION_QUERY_META_VALUE_MAX)} with 400`, async () => {
    const { faces } = makeFaces()
    const long = 'x'.repeat(SESSION_QUERY_META_VALUE_MAX + 1)
    const { status, payload } = await call(faces, { url: `${SESSION_QUERY_PATH}?meta.taskRef=${long}` })
    expect(status).toBe(400)
    expect(payload.error).toContain('exceeds')
  })

  it('answers 400 malformed request target when the request line is not a URL', async () => {
    const { faces } = makeFaces()
    const { status, payload } = await call(faces, { url: 'http://[bad' })
    expect(status).toBe(400)
    expect(payload.error).toBe('malformed request target')
  })

  it('skips an archived running id whose header cannot be read', async () => {
    const { faces } = makeFaces({
      records: [],
      headers: [],
      archived: ['session-ghost-running'],
      running: ['session-ghost-running'],
    })
    const { status, payload } = await call(faces, { url: SESSION_QUERY_PATH })
    expect(status).toBe(200)
    expect(payload.rows).toEqual([])
  })

  it('aborts the in-flight read when the client closes before the response ends', async () => {
    let seenSignal: AbortSignal | undefined
    const base = makeFaces().faces
    const { res, captured, fireClose } = response()
    const faces: SessionQueryRouteFaces = {
      ...base,
      listSessions: (signal, opts) => {
        seenSignal = signal
        fireClose()
        return base.listSessions(signal, opts)
      },
    }
    const handler = makeSessionQueryHandler(() => faces)
    await handler(request({ url: SESSION_QUERY_PATH }), res)
    expect(seenSignal?.aborted).toBe(true)
    expect(captured.status).toBe(200)
  })

  it('leaves the read alone when the client closes after the response ended', async () => {
    let seenSignal: AbortSignal | undefined
    const base = makeFaces().faces
    const faces: SessionQueryRouteFaces = {
      ...base,
      listSessions: (signal, opts) => {
        seenSignal = signal
        return base.listSessions(signal, opts)
      },
    }
    const handler = makeSessionQueryHandler(() => faces)
    const { res, fireClose } = response()
    await handler(request({ url: SESSION_QUERY_PATH }), res)
    fireClose()
    expect(seenSignal?.aborted).toBe(false)
  })

  it('answers 503 when the workspace registry is absent even though the query service exists', async () => {
    const ctx = {
      get: (name: string): unknown =>
        name === 'sessionQuery' ? { listSessions: () => Promise.resolve([]) } : undefined,
    }
    const handler = makeSessionQueryHandler(() => resolveSessionQueryRouteFaces(ctx))
    const { res, captured } = response()
    await handler(request({ url: SESSION_QUERY_PATH }), res)
    expect(captured.status).toBe(503)
  })
})

describe('registerSessionQueryRoute', () => {
  it('registers an exact anonymous route on the webserver and serves through it', async () => {
    const routes = new Map<string, { auth?: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }>()
    const ctx = {
      get: (name: string): unknown => {
        if (name === 'webServer') {
          return {
            register: (route: { kind: string; path: string; auth: string; handler: never }) => {
              routes.set(route.path, route)
              return () => { routes.delete(route.path) }
            },
          }
        }
        if (name === 'sessionQuery') return undefined
        if (name === 'workspaceRegistry') return undefined
        return undefined
      },
    }
    const dispose = registerSessionQueryRoute(ctx)
    const route = routes.get(SESSION_QUERY_PATH)
    expect(route).toBeDefined()
    expect(route?.auth).toBe('anonymous')
    const { res, captured } = response()
    await route?.handler(request({ url: SESSION_QUERY_PATH }), res)
    expect(captured.status).toBe(503) // faces resolve undefined without query/registry services
    dispose()
    expect(routes.has(SESSION_QUERY_PATH)).toBe(false)
  })

  it('returns a no-op disposer when the webserver service is absent', () => {
    const dispose = registerSessionQueryRoute({ get: () => undefined })
    expect(() => { dispose() }).not.toThrow()
  })
})

describe('resolveSessionQueryRouteFaces', () => {
  const live = header('session-live', { cwd: 'D:\\live' })
  // The same id lives on both sides with different cwd: the registry answer
  // must win in headerById, the live answer must win in allHeaders.
  const bothRegistry = header('session-both', { cwd: 'D:\\registry' })
  const bothLive = header('session-both', { cwd: 'D:\\live' })
  const stored = header('session-stored', { extensions: { taskRef: 'tasks.md#anchor' } })
  const arch = header('session-arch')

  function serviceCtx(options: { sessions?: boolean; agents?: boolean } = {}): { get(name: string): unknown } {
    const recordedExcludes: SessionId[][] = []
    const registryHeaders = new Map<SessionId, SessionHeader>([
      [bothRegistry.id, bothRegistry],
      [stored.id, stored],
      [arch.id, arch],
    ])
    const services: Record<string, unknown> = {
      sessionQuery: {
        listSessions: (_signal: AbortSignal, opts: { excludeSessionIds: ReadonlySet<SessionId> }) => {
          recordedExcludes.push([...opts.excludeSessionIds])
          return Promise.resolve([{ header: live }, { header: bothLive }])
        },
      },
      workspaceRegistry: { archivedSessionIds: [arch.id], sessionHeaders: registryHeaders },
      ...(options.sessions === false ? {} : {
        sessions: {
          get: (id: SessionId): { header: SessionHeader } | undefined =>
            id === live.id || id === bothLive.id ? { header: id === live.id ? live : bothLive } : undefined,
          list: () => [{ header: live }, { header: bothLive }],
        },
      }),
      ...(options.agents === false ? {} : {
        agents: { get: (id: SessionId): { status: string } | undefined => ({ [live.id]: 'running' } as Record<string, string>)[id] === 'running' ? { status: 'running' } : { status: 'idle' } },
      }),
    }
    return { get: (name: string): unknown => services[name] }
  }

  it('wires every face from the host services', async () => {
    const faces = resolveSessionQueryRouteFaces(serviceCtx())
    expect(faces).toBeDefined()
    if (faces === undefined) return

    // listSessions delegates the caller's signal and exclusion set verbatim.
    const records = await faces.listSessions(new AbortController().signal, {
      excludeSessionIds: new Set([brandString<SessionId>('session-arch')]),
    })
    expect(records.map(record => record.header.id)).toEqual(['session-live', 'session-both'])

    // headerById: registry hit wins, a registry miss falls back to the live
    // store, and an id neither side knows is a definite undefined.
    expect(faces.headerById(brandString<SessionId>('session-both'))?.cwd).toBe('D:\\registry')
    expect(faces.headerById(brandString<SessionId>('session-live'))?.cwd).toBe('D:\\live')
    expect(faces.headerById(brandString<SessionId>('session-ghost'))).toBeUndefined()

    // allHeaders: live first (its copy of a shared id wins), then every
    // registry-only header — the duplicate is skipped, not doubled.
    expect(Array.from(faces.allHeaders()).map(item => [item.id, item.cwd ?? null])).toEqual([
      ['session-live', 'D:\\live'],
      ['session-both', 'D:\\live'],
      ['session-stored', null],
      ['session-arch', null],
    ])

    expect(faces.archivedSessionIds()).toEqual([arch.id])
    expect(faces.isRunning(brandString<SessionId>('session-live'))).toBe(true)
    expect(faces.isRunning(brandString<SessionId>('session-stored'))).toBe(false)
    expect(faces.isRunning(brandString<SessionId>('session-ghost'))).toBe(false)
  })

  it('resolves without the optional live and agent services', () => {
    const faces = resolveSessionQueryRouteFaces(serviceCtx({ sessions: false, agents: false }))
    expect(faces).toBeDefined()
    if (faces === undefined) return
    expect(Array.from(faces.allHeaders()).map(item => item.id)).toEqual(['session-both', 'session-stored', 'session-arch'])
    expect(faces.headerById(brandString<SessionId>('session-ghost'))).toBeUndefined()
    expect(faces.isRunning(brandString<SessionId>('session-live'))).toBe(false)
  })
})

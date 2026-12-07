/**
 * `session/create` origin instrumentation: the two origin headers on the
 * wire, the intent ledger's three transport timestamps (queued → sent →
 * receipt), and fail-open when the ledger itself is broken. The ledger lives
 * in `@deepseek-ai/dsh-client-store` (the shared platform row both the
 * feature layer and this transport import) while the wire behavior under
 * test is this package's, so this file stays beside the RPC caller. The
 * ledger is module state, so this file owns one ordered story: attributed
 * success, transport failures, then the injected ledger fault.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWebConnectionRpc } from '../src/client/rpc.ts'
import {
  createIntentLedger,
  enqueueCreateIntent,
  latestCreateIntent,
  type CreateIntentOutcome,
  type CreateIntentRecord,
} from '@deepseek-ai/dsh-client-store'

// Injected ledger fault for the fail-open case below: rpc.ts contains a
// throwing beginCreateSend and still sends both origin headers.
const ledgerFault = vi.hoisted(() => ({ enabled: false }))

vi.mock('@deepseek-ai/dsh-client-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-client-store')>()
  return {
    ...actual,
    beginCreateSend() {
      if (ledgerFault.enabled) throw new Error('injected create-intent ledger fault')
      return actual.beginCreateSend()
    },
  }
})

afterEach(() => {
  ledgerFault.enabled = false
  vi.restoreAllMocks()
})

/** One request the stub transport recorded. */
interface SentRequest {
  readonly input: string | URL
  readonly init: RequestInit
}

/** The complete stamps a finished record must carry, or a test failure. */
interface TransportStamps {
  readonly source: string
  readonly outcome: CreateIntentOutcome
  readonly queuedAt: number
  readonly sentAt: number
  readonly receiptAt: number
}

/** Narrow one record to its three timestamps, failing when any is missing. */
function requireStamps(record: CreateIntentRecord | undefined): TransportStamps {
  if (record === undefined || record.sentAt === undefined || record.receiptAt === undefined) {
    throw new Error(`intent-queue test: incomplete record ${JSON.stringify(record)}`)
  }
  return {
    source: record.source,
    outcome: record.outcome,
    queuedAt: record.queuedAt,
    sentAt: record.sentAt,
    receiptAt: record.receiptAt,
  }
}

/** The single recorded request, or a test failure. */
function onlyRequest(sent: readonly SentRequest[]): SentRequest {
  const [first] = sent
  if (first === undefined || sent.length !== 1) {
    throw new Error(`intent-queue test: expected one request, saw ${String(sent.length)}`)
  }
  return first
}

/** The plain header record the RPC caller built for one request. */
function sentHeaders(request: SentRequest): Record<string, string> {
  const headers = request.init.headers
  if (headers === undefined || headers instanceof Headers || Array.isArray(headers)) {
    throw new Error('intent-queue test: expected a plain header record')
  }
  return headers
}

/** A transport echoing one successful `session/create` envelope, recording what it received. */
function echoTransport(sent: SentRequest[]): (input: string | URL, init: RequestInit) => Promise<Response> {
  return async (input, init) => {
    sent.push({ input, init })
    const request = JSON.parse(String(init.body)) as { rpcId: string }
    return Response.json({
      type: 'server-response',
      rpcId: request.rpcId,
      result: { ok: true, value: { sessionId: 'created' } },
    })
  }
}

describe('session/create origin instrumentation', () => {
  it('sends both origin headers and stamps queued, sent, and receipt on the ledger', async () => {
    const sent: SentRequest[] = []
    const rpc = createWebConnectionRpc(echoTransport(sent))
    enqueueCreateIntent('ui-workspace/createNamed')
    expect(await rpc.call('/api', 'session/create', { args: {} })).toEqual({
      ok: true, value: { sessionId: 'created' },
    })
    const headers = sentHeaders(onlyRequest(sent))
    expect(headers['trigger-source']).toBe('ui-workspace/createNamed')
    const stamps = requireStamps(latestCreateIntent())
    expect(stamps.source).toBe('ui-workspace/createNamed')
    expect(stamps.outcome).toBe('ok')
    expect(stamps.queuedAt).toBeLessThanOrEqual(stamps.sentAt)
    expect(stamps.sentAt).toBeLessThanOrEqual(stamps.receiptAt)
    // The header carries the queued instant the ledger read back.
    expect(headers['intent-timestamp']).toBe(new Date(stamps.queuedAt).toISOString())
    // 判据3 readout: one real record with all three transport timestamps.
    console.log('create-intent readout:', JSON.stringify(latestCreateIntent()))
  })

  it('records a non-2xx response as an error receipt while the caller sees only the transport error', async () => {
    const warn = vi.spyOn(console, 'warn')
    const rpc = createWebConnectionRpc(async () => new Response('boom', { status: 500 }))
    await expect(rpc.call('/api', 'session/create', { args: {} })).rejects.toThrow('HTTP 500')
    const stamps = requireStamps(latestCreateIntent())
    expect(stamps).toMatchObject({ source: 'unknown', outcome: 'error' })
    expect(stamps.queuedAt).toBeLessThanOrEqual(stamps.sentAt)
    expect(stamps.sentAt).toBeLessThanOrEqual(stamps.receiptAt)
    // The ledger was healthy: instrumentation added no warning of its own, so
    // the caller's rejection carries the transport failure and nothing else.
    expect(warn).not.toHaveBeenCalled()
  })

  it('records a thrown transport as an error receipt', async () => {
    const rpc = createWebConnectionRpc(async () => { throw new Error('network down') })
    await expect(rpc.call('/api', 'session/create', { args: {} })).rejects.toThrow('network down')
    const stamps = requireStamps(latestCreateIntent())
    expect(stamps).toMatchObject({ source: 'unknown', outcome: 'error' })
    expect(stamps.queuedAt).toBeLessThanOrEqual(stamps.sentAt)
    expect(stamps.sentAt).toBeLessThanOrEqual(stamps.receiptAt)
  })

  it('still creates with both origin headers when the ledger itself fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    ledgerFault.enabled = true
    try {
      const sent: SentRequest[] = []
      const rpc = createWebConnectionRpc(echoTransport(sent))
      expect(await rpc.call('/api', 'session/create', { args: {} })).toEqual({
        ok: true, value: { sessionId: 'created' },
      })
      const headers = sentHeaders(onlyRequest(sent))
      expect(headers['trigger-source']).toBe('unknown')
      expect(headers['intent-timestamp']).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
      expect(warn).toHaveBeenCalledWith(
        '[connection] create intent ledger unavailable; sending an unknown origin:',
        expect.any(Error),
      )
    } finally {
      ledgerFault.enabled = false
      warn.mockRestore()
    }
  })

  it('keeps non-create endpoints origin-free and untouched', async () => {
    const sent: SentRequest[] = []
    const rpc = createWebConnectionRpc(echoTransport(sent))
    const retained = createIntentLedger().length
    expect(await rpc.call('/api', 'session/list', { args: {} })).toEqual({
      ok: true, value: { sessionId: 'created' },
    })
    const headers = sentHeaders(onlyRequest(sent))
    expect(headers).not.toHaveProperty('trigger-source')
    expect(headers).not.toHaveProperty('intent-timestamp')
    // The ledger only covers `session/create`: this call retained no record.
    expect(createIntentLedger()).toHaveLength(retained)
  })
})

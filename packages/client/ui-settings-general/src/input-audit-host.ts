/**
 * Host input-audit batch route (input-action-audit-1230): registers
 * `POST /api/input-audit/batch` on Connection's authenticated exact-fetch
 * fence (the same fence the restart dispatch rides) and appends the batch's
 * action-level events to `<dsh home>/input-audit/<YYYY-MM-DD>.jsonl`, so the
 * browser-side pre-send actions the five evidence faces never see become a
 * queryable log.
 *
 * Privacy (input-action-audit-1230-plan §隐私边界): the route REBUILDS every
 * event from a closed field whitelist — kind, timestamp, key class, booleans,
 * and whitelisted element descriptors only. Anything else in the body
 * (`text`, `value`, labels, ...) never reaches the disk, so a forged client
 * cannot smuggle content through this endpoint either.
 *
 * Availability (rule/dsh-availability-gate.md 四问): the handler is JSON
 * parse + validation + one enqueue on a single serial async append queue —
 * no synchronous fs, no directory read on the hot path. The 7-day retention
 * sweep rides that same queue once per day rollover (bounded, one directory).
 * A write failure answers 500 with one stderr line and never throws; the
 * client drops the batch (fail-open — audit loss degrades to the pre-audit
 * blind spot, never to a host fault).
 *
 * The batch path literal MUST equal `INPUT_AUDIT_BATCH_PATH` in
 * `@deepseek-ai/dsh-client-ui-primitives/src/input-audit.ts` — the packages
 * stay decoupled, so the literal is cross-referenced here and each side's
 * spec pins its own value.
 */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: pulls the ctx.connection merge (exact Fetch-route registry).
import type {} from '@deepseek-ai/dsh-client-connection'
import { appendFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

/** Batch endpoint; mirrors `INPUT_AUDIT_BATCH_PATH` in dsh-client-ui-primitives. */
export const INPUT_AUDIT_BATCH_PATH = '/api/input-audit/batch'

/** Single-day file ceiling; the client's plan states this bound (四件之成本). */
export const INPUT_AUDIT_DAY_FILE_CAP_BYTES = 20 * 1024 * 1024

/** Day files older than this many days are unlinked on the day rollover. */
export const INPUT_AUDIT_RETENTION_DAYS = 7

/** Events per batch the client may ship (its flush threshold is far below). */
const MAX_BATCH_EVENTS = 200

/** Closed event-kind set; anything else in the body is dropped. */
const AUDIT_KINDS = new Set(['click', 'keydown', 'composition', 'focus', 'page', 'send-attempt'])

/** Closed key-class set (the printable character never rides this field). */
const AUDIT_KEY_CLASSES = new Set([
  'enter', 'escape', 'tab', 'arrows', 'modifier', 'other-named', 'printable',
])

const AUDIT_PHASES = new Set(['start', 'update', 'end'])
const AUDIT_PAGE_STATES = new Set(['hidden', 'visible', 'unload'])
const AUDIT_SUBMIT_SOURCES = new Set(['card', 'parked'])

/** Longest string seat any field may carry (bounds one line's size). */
const MAX_STRING_CHARS = 128

/** Rebuild one descriptor from the whitelist; unknown fields never copy through. */
function sanitizeDescriptor(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const source = raw as Record<string, unknown>
  const tag = source.tag
  if (typeof tag !== 'string' || tag.length === 0 || tag.length > MAX_STRING_CHARS) return undefined
  const descriptor: Record<string, unknown> = { tag }
  const role = source.role
  if (typeof role === 'string' && role.length <= MAX_STRING_CHARS) descriptor.role = role
  const testid = source.testid
  if (typeof testid === 'string' && testid.length <= MAX_STRING_CHARS) descriptor.testid = testid
  const type = source.type
  if (typeof type === 'string' && type.length <= MAX_STRING_CHARS) descriptor.type = type
  const nth = source.nth
  if (typeof nth === 'number' && Number.isInteger(nth) && nth >= 0) descriptor.nth = nth
  return descriptor
}

/**
 * Rebuild one event from the closed whitelist. An unknown kind or a missing
 * timestamp rejects the event; every other seat copies only when its type and
 * enum match — content-shaped fields have no seat here by construction.
 * @param raw - one raw event from the request body.
 * @returns the sanitized event, or `undefined` when the event is not admissible.
 */
function sanitizeEvent(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const source = raw as Record<string, unknown>
  const kind = source.kind
  if (typeof kind !== 'string' || !AUDIT_KINDS.has(kind)) return undefined
  const ts = source.ts
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return undefined
  const event: Record<string, unknown> = { ts, kind }
  if (typeof source.prevented === 'boolean') event.prevented = source.prevented
  if (typeof source.button === 'number' && Number.isFinite(source.button)) event.button = source.button
  const keyClass = source.keyClass
  if (typeof keyClass === 'string' && AUDIT_KEY_CLASSES.has(keyClass)) event.keyClass = keyClass
  if (typeof source.isComposing === 'boolean') event.isComposing = source.isComposing
  const phase = source.phase
  if (typeof phase === 'string' && AUDIT_PHASES.has(phase)) event.phase = phase
  const state = source.state
  if (typeof state === 'string' && AUDIT_PAGE_STATES.has(state)) event.state = state
  const submitSource = source.source
  if (typeof submitSource === 'string' && AUDIT_SUBMIT_SOURCES.has(submitSource)) event.source = submitSource
  const sessionId = source.sessionId
  if (typeof sessionId === 'string' && sessionId.length <= MAX_STRING_CHARS) event.sessionId = sessionId
  for (const seat of ['target', 'active', 'from', 'to'] as const) {
    const descriptor = sanitizeDescriptor(source[seat])
    if (descriptor !== undefined) event[seat] = descriptor
  }
  return event
}

/** Injectable seams (tests point the directory at a temp dir and freeze the day). */
export interface InputAuditInternals {
  /** Directory day files land in; defaults to `<dsh home>/input-audit`. */
  readonly dir?: () => string
  /** Calendar day stamp for the file name (`YYYY-MM-DD`); defaults to local time. */
  readonly day?: () => string
}

/** Local calendar day as `YYYY-MM-DD` (the file-name and sweep key). */
function localDay(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** The day `days` before `day`, as a comparable `YYYY-MM-DD` stamp. */
function dayBefore(day: string, days: number): string {
  const parsed = Date.parse(`${day}T00:00:00Z`)
  const shifted = new Date(parsed - days * 86_400_000)
  return shifted.toISOString().slice(0, 10)
}

/** One stderr line — the route's only failure voice (响亮，不静默). */
function report(message: string): void {
  process.stderr.write(`ui-settings-general: input-audit ${message}\n`)
}

/**
 * Register `POST /api/input-audit/batch`. Append work is serialized on one
 * promise chain; the day rollover sweeps expired files through the same chain.
 * @param ctx - host context carrying the connection service.
 * @param internals - directory/day seams for tests.
 */
export function registerInputAudit(ctx: Context, internals: InputAuditInternals = {}): void {
  const dir = internals.dir ?? (() => join(resolveDshHome(), 'input-audit'))
  const day = internals.day ?? localDay
  let queue: Promise<void> = Promise.resolve()
  let trackedDay = ''
  let trackedSize = 0
  let droppedAtCap = 0
  let sweptDay = ''

  /** Serialize one append/sweep unit; the chain never rejects. */
  const enqueue = (work: () => Promise<void>): Promise<void> => {
    queue = queue.then(work, () => undefined)
    return queue
  }

  /** Delete day files strictly older than the retention window (bounded, one directory). */
  const sweep = async (directory: string, today: string): Promise<void> => {
    if (sweptDay === today) return
    sweptDay = today
    try {
      const cutoff = dayBefore(today, INPUT_AUDIT_RETENTION_DAYS)
      for (const name of await readdir(directory)) {
        if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name)) continue
        if (name.slice(0, 10) >= cutoff) continue
        await unlink(join(directory, name))
      }
    } catch (error) {
      report(`retention sweep failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Append one validated batch; resolves to an error message, or `undefined` on success. */
  const appendBatch = async (events: readonly Record<string, unknown>[]): Promise<string | undefined> => {
    try {
      const stamp = day()
      const directory = dir()
      await mkdir(directory, { recursive: true })
      const file = join(directory, `${stamp}.jsonl`)
      if (trackedDay !== stamp) {
        trackedDay = stamp
        trackedSize = await stat(file).then(info => info.size, () => 0)
        droppedAtCap = 0
        await sweep(directory, stamp)
      }
      if (trackedSize >= INPUT_AUDIT_DAY_FILE_CAP_BYTES) {
        droppedAtCap += 1
        if (droppedAtCap === 1) {
          const marker = `${JSON.stringify({ kind: 'drop', ts: Date.now() })}\n`
          await appendFile(file, marker, 'utf8')
          trackedSize += Buffer.byteLength(marker)
        }
        return undefined
      }
      const line = `${events.map(event => JSON.stringify(event)).join('\n')}\n`
      await appendFile(file, line, 'utf8')
      trackedSize += Buffer.byteLength(line)
      return undefined
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  ctx.connection.fetch.register({
    path: INPUT_AUDIT_BATCH_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let payload: unknown
      try {
        payload = await request.json()
      } catch {
        return Response.json({ error: 'invalid json body' }, { status: 400 })
      }
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return Response.json({ error: 'body must be an object' }, { status: 400 })
      }
      const rawEvents = (payload as Record<string, unknown>).events
      if (!Array.isArray(rawEvents)) {
        return Response.json({ error: 'events must be an array' }, { status: 400 })
      }
      if (rawEvents.length > MAX_BATCH_EVENTS) {
        return Response.json({ error: 'batch too large' }, { status: 400 })
      }
      const events = rawEvents
        .map(sanitizeEvent)
        .filter((event): event is Record<string, unknown> => event !== undefined)
      if (events.length === 0) return Response.json({ ok: true, accepted: 0 })
      let failure: string | undefined
      await enqueue(async () => { failure = await appendBatch(events) })
      if (failure !== undefined) {
        report(`append failed: ${failure}`)
        return Response.json({ error: 'append failed' }, { status: 500 })
      }
      return Response.json({ ok: true, accepted: events.length })
    },
  })
}

/**
 * Attention tier (ABCD) — the session-side single source for the attention
 * temperature stamp (abcd-attention-landing-1206 分期1 数据面; design
 * session-row-redesign-1202 §十一 拍板 #1/#9; storage ruling ask `abcd-storage2`
 * 「ABCD 存储：会话侧 单源」, 2026-12-06 date 实读).
 *
 * Before this unit the stamp had no home: the design kept it in documents and
 * the row filter had nothing to read. Now every Session carries at most one
 * whole-value `plugin:api-session-controller/attention-tier` record in its own
 * log, folded by the `attentionTier` projection below and served on the same
 * `session/list` channel every other row fact rides
 * (`SessionSummary.projectionValues['attentionTier']`).
 *
 * Module contract (load-bearing; the closeout readings check these):
 *
 *  · **Whole-value rule** (session-projection RFC, freeze-side 同构): every
 *    record this face appends carries the COMPLETE tier (`{tier}`), never a
 *    delta. The fold is last-write-wins; a malformed or newer-shaped record
 *    is skipped by `safeParse` (a throw here would fail every later read of
 *    that Session).
 *  · **Fail-open reads** (availability first): no record / an unreadable
 *    projection / a summary that never carried the key all answer the
 *    default — `C` — exactly like the pre-stamp world. A row must never
 *    crash or blank because its tier is unknown.
 *  · **One default, one place**: {@link DEFAULT_ATTENTION_TIER} is THE
 *    default — the projection's `wire.view` resolves it (so summaries that
 *    hold the cell always ship a concrete tier) AND the client fold falls
 *    back to it when the key is absent (a cold row whose checkpoint never
 *    materialized the key). Consumers only display.
 *  · **视图层只读不写** (裁定①): the browser never writes the log itself —
 *    it POSTs {@link ATTENTION_TIER_PATH} and this unit is the ONLY writer.
 *    There is no second ledger: not in the view store, not in
 *    `task-fsm-state.json`, not in localStorage.
 *  · **Writes** go through the live Session's own public `append` (the
 *    cross-copy seam freeze-side/class-projection use — never the
 *    brand-checking `appendPluginRecord` helper, which this repository's
 *    `verify-plugin-record-callers` gate also fences to
 *    `packages/experimental/`) when the Session is in the store, else the
 *    cold path: `sessionPersistence.open(id, 'write')` → read → append →
 *    `flush()` → **manual `sessionProjectionCache.coldSnapshot(...)`** (an
 *    absent checkpoint key never cues the controller's cold repair, so
 *    without that write-back a pre-existing Session stays `C` forever after
 *    a stamp — class-projection backfill lesson). Every write path dedupes
 *    first: an unchanged tier is a `changed: false` success with zero
 *    appends (idempotent re-POST).
 *  · **Route** rides the `connection/request` waterfall (alert-inbox 同座):
 *    the connection plugin runs admission BEFORE that listener, so an
 *    unauthenticated request never reaches it — no second unfenced door.
 *
 * @module session-controller/attention-tier
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import {
  pluginRecordOf,
  SessionSeq,
  type SessionEvent,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
// Pulls the `sessionWriteLane` Context augmentation (单写者门面, session-write-serialize-1209).
import type { SessionWriteLaneService } from '@deepseek-ai/dsh-session-persistence'
import { z } from 'zod'
import { ATTENTION_TIER_PATH, type AttentionTier } from './types.ts'

/** The record type this fold reads; whole-value, one per change. */
export const ATTENTION_TIER_RECORD = 'plugin:api-session-controller/attention-tier'

/** The one default: an absent/unreadable tier reads as `C` (fail-open). */
export const DEFAULT_ATTENTION_TIER: AttentionTier = 'C'

// ⛔ Deliberately NO `PluginRecordMap` augmentation here: `plugin-record-catalog`
// fences those declarations to packages experimental by the naming policy, and this
// release package writes through the Host's public `append` (`ignorable: true`), which
// needs no typed write surface — the record stays out of SessionEventMap and of the
// released persistence schemas either way (abcd-1206 记录 + legacy-red-six-1227 件5).

/** One record payload; malformed or foreign data never enters a state. */
const attentionRecordSchema = z.object({ tier: z.enum(['A', 'B', 'C', 'D']) })

/** The fold state: the stored tier, or `null` before the first record. */
const attentionStateSchema = z.enum(['A', 'B', 'C', 'D']).nullable()

/** Resolved current tier of one fold state (the single default, one place). */
function resolvedTier(state: AttentionTier | null): AttentionTier {
  return state ?? DEFAULT_ATTENTION_TIER
}

/** The write verdict a route translates to a status code. */
export type AttentionTierWriteResult =
  | { readonly ok: true; readonly changed: boolean }
  | { readonly ok: false; readonly reason: string }

/**
 * The Host's public `append` behind one structural cast: the installed type
 * view keys `append` on `SessionEventMap` with no LogIntent opts slot for a
 * plugin record (keyed by `PluginRecordMap`), while the Host runtime accepts
 * `{ ignorable: true }` and stamps the marker the fold reads back. The method
 * dispatches on the instance's own prototype — the cross-copy seam the
 * brand-checking `appendPluginRecord` helper is not (class-projection
 * sessionclass-retry-1126 同款).
 */
interface CrossCopyAppendable {
  append(
    type: string,
    data: unknown,
    opts?: { readonly ignorable: true },
  ): { readonly ignorable?: true } | undefined
}

/** One error's message for a route line (alert-inbox 同款截断). */
function errorDetail(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return text.slice(0, 300)
}

/**
 * The `attentionTier` unit: own records replace the tier dim, everything else
 * is a same-reference no-op. The wire resolves the default here so a summary
 * that holds the cell always ships a concrete tier (single-source default).
 * @returns a fresh definition (registration owns it).
 */
export function attentionTierProjection(): Omit<ProjectionDefinition<'attentionTier', AttentionTier | null>, 'wire'> & {
  wire: NonNullable<ProjectionDefinition<'attentionTier', AttentionTier | null>['wire']>
} {
  return {
    key: 'attentionTier',
    stateVersion: 1,
    stateSchema: attentionStateSchema,
    init: () => null,
    apply: (state, event) => {
      const record = pluginRecordOf(event)
      if (record?.type !== ATTENTION_TIER_RECORD) return state
      // A malformed or newer record is skipped; throwing here would fail
      // every later read of this Session (freeze-side 同款 stance).
      const parsed = attentionRecordSchema.safeParse(record.data)
      return parsed.success ? parsed.data.tier : state
    },
    wire: { viewSchema: z.enum(['A', 'B', 'C', 'D']), view: resolvedTier },
  }
}

/**
 * The cold log's current tier: scan backward for the newest valid own record
 * (a malformed newest record keeps scanning older ones — the fold's stance).
 * @param events - the cold log's committed events.
 * @returns the stored tier, or `null` when no own record answers.
 */
function tierFromEvents(events: readonly SessionEvent[]): AttentionTier | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined) continue
    const record = pluginRecordOf(event)
    if (record?.type !== ATTENTION_TIER_RECORD) continue
    const parsed = attentionRecordSchema.safeParse(record.data)
    if (parsed.success) return parsed.data.tier
  }
  return null
}

/**
 * The envelope a cold append commits; mirrors the writer's own committed
 * shape (a plugin record's type is keyed by `PluginRecordMap`, not
 * `SessionEventMap`, so it crosses the event type through the same
 * unknown-assertion freeze-side uses).
 * @param tier - the whole-value tier being recorded.
 * @param seq - the next durable sequence number.
 * @returns the committed-shape event candidate.
 */
function attentionEnvelope(tier: AttentionTier, seq: number): SessionEvent {
  return {
    type: ATTENTION_TIER_RECORD,
    seq: SessionSeq(seq),
    time: Date.now(),
    data: { tier },
    ignorable: true,
  } as unknown as SessionEvent
}

/** The write face this unit exposes to its route (and to unit tests). */
export interface AttentionTierFace {
  /**
   * Stamp one Session's tier (whole-value, deduped).
   * @param sessionId - any stored or live Session id.
   * @param tier - the target tier; `C` on a session with no record is a no-op.
   * @returns `changed` when the log actually moved.
   */
  set(sessionId: SessionId, tier: AttentionTier): Promise<AttentionTierWriteResult>
}

/**
 * Register the `attentionTier` projection and build the write face. Await
 * BEFORE any read or route mounts (the handle is the live state read).
 * @param ctx - Host context carrying the Session capability assembly.
 * @returns the registered unit's write face.
 */
export async function createAttentionTier(ctx: Context): Promise<AttentionTierFace> {
  const handle: ProjectionHandle<AttentionTier | null> = await ctx.sessionProjections.register(
    attentionTierProjection(),
  )

  const set = async (sessionId: SessionId, tier: AttentionTier): Promise<AttentionTierWriteResult> => {
    // 单写+串行写 (session-write-serialize-1209): both channels ride the Host
    // write lane — FIFO per id, and a busy attach-window claim switches this
    // stamp to the live path instead of tripping the raw storage error.
    const lane: SessionWriteLaneService | undefined = ctx.get('sessionWriteLane')
    if (lane === undefined) {
      // No lane = no serialized surface — loud, never an unserialized open.
      return { ok: false, reason: 'no session write surface (sessionWriteLane absent)' }
    }
    return lane.withSessionWrite<AttentionTierWriteResult>(sessionId, {
      live: (live) => {
        const current = resolvedTier(handle.stateOf(live))
        if (current === tier) return { ok: true, changed: false } // 同值重写 = 幂等零写
        try {
          // Cross-copy write: the Host's own public `append`, never the
          // brand-checking `appendPluginRecord` helper (dual-copy installs).
          const event = (live as unknown as CrossCopyAppendable)
            .append(ATTENTION_TIER_RECORD, { tier }, { ignorable: true })
          if (event?.ignorable !== true) {
            return { ok: false, reason: 'host append did not stamp the ignorable marker (pre-LogIntent host copy?)' }
          }
        } catch (error) {
          return { ok: false, reason: errorDetail(error) }
        }
        return { ok: true, changed: true }
      },
      cold: async (open) => {
        // Cold path: the log is the authority — read it, dedupe, then append,
        // flush, and write the checkpoint back (an absent key never cues the
        // controller's cold repair, so the write-back is what makes the stamp
        // listable at all).
        const persistence = ctx.get('sessionPersistence')
        const cache = ctx.get('sessionProjectionCache')
        if (persistence === undefined || cache === undefined) {
          return { ok: false, reason: 'no session write surface (sessionPersistence/sessionProjectionCache absent)' }
        }
        const snapshot = await persistence.stat(sessionId)
        if (snapshot === undefined) return { ok: false, reason: 'session-not-found' }
        const handleWrite = await open()
        try {
          const { events } = await handleWrite.read()
          if (resolvedTier(tierFromEvents(events)) === tier) {
            return { ok: true, changed: false }
          }
          const last = events.at(-1)
          const tail = last === undefined ? 0 : last.seq + 1
          const envelope = attentionEnvelope(tier, tail)
          await handleWrite.append([envelope])
          // Durability before the checkpoint: the cache may lag the log, never lead it.
          await handleWrite.flush()
          cache.coldSnapshot(handleWrite.header, handleWrite.inheritedEventCount, [...events, envelope])
          return { ok: true, changed: true }
        } catch (error) {
          return { ok: false, reason: errorDetail(error) }
        } finally {
          await handleWrite.close()
        }
      },
    })
  }

  return { set }
}

/**
 * `connection/request` listener owning {@link ATTENTION_TIER_PATH}
 * (alert-inbox 同座): `POST { sessionId, tier }` applies one human stamp
 * through the unit's single writer and answers with the write verdict.
 * @param unit - the registered write face.
 * @returns the listener; unmatched paths delegate to `next()`.
 */
export function attentionTierRequest(
  unit: AttentionTierFace,
): (request: IncomingMessage, response: ServerResponse, next: () => Promise<void>) => Promise<void> {
  return async (request, response, next) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (url.pathname !== ATTENTION_TIER_PATH) {
      await next()
      return
    }
    const send = (status: number, payload: unknown): void => {
      const body = JSON.stringify(payload)
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
      })
      response.end(body)
    }
    if (request.method !== 'POST') {
      send(405, { ok: false, error: 'method-not-allowed' })
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    let raw: string | null
    try {
      for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
        size += buffer.byteLength
        if (size > 16 * 1024) {
          tooLarge = true
          break
        }
        chunks.push(buffer)
      }
      if (tooLarge) {
        send(413, { ok: false, error: 'body-too-large' })
        return
      }
      raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    } catch {
      send(400, { ok: false, code: 'E_CHARSET_INVALID', error: 'request body is not valid UTF-8 (expected UTF-8, RFC 8259).' })
      return
    }
    let sessionId: unknown
    let tier: unknown
    try {
      const parsed: unknown = JSON.parse(raw || '{}')
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        sessionId = Reflect.get(parsed, 'sessionId')
        tier = Reflect.get(parsed, 'tier')
      }
    } catch { /* fall through to the 400 below */ }
    if (typeof sessionId !== 'string' || sessionId === '' || (tier !== 'A' && tier !== 'B' && tier !== 'C' && tier !== 'D')) {
      send(400, { ok: false, error: 'bad-request' })
      return
    }
    const result = await unit.set(sessionId as SessionId, tier)
    if (!result.ok) {
      const status = result.reason === 'session-not-found' ? 404 : 500
      send(status, { ok: false, error: result.reason })
      return
    }
    send(200, { ok: true, changed: result.changed })
  }
}

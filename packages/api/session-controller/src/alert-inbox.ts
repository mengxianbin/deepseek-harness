/**
 * The alert-inbox fold (设计档 `session-revival-v2-alert-inbox-1116.md` §七): the
 * SINGLE writer of `<dsh-home>/alert-inbox.json`. The heartbeat sweep folds the
 * revive state machine's export (`session-revive-v2-state.json` — contract twin
 * of #revive-v2-probe-statemachine-1116's writer) into clustered event-family
 * entries. Clustering happens HERE, on the write side, exactly once: 同因 +
 * 同时段 → 一个事件族 (168 observed attempts fold into 1 entry); the envelope
 * badge and duty-inventory only read the published counts, never re-cluster —
 * ⛔ never a display-layer feature (§七 数据层).
 *
 * Mounted on the existing 15s heartbeat sweep (revive-health precedent): no new
 * process, no new timer, change-only writes (a tick with no flip does not
 * write). Absence of the state export is quiet — 面消失 ≠ 面变坏: until the
 * sibling task lands and the Host restarts, the plane is simply not attached
 * and the badge renders nothing. An unparseable inbox document degrades the
 * badge (`undefined`) and is NEVER clobbered from state: a corrupt file may
 * hold conclusions (结论不能删), so it waits for a human while duty reports the
 * read failure loudly (duty-inventory fail-closed on its side).
 *
 * Three channels are gone — 2026-11-18 改版裁定 C/D supersedes §七 旧三通道:
 * - 客观恢复 (auto-archive) and 超时升级 (escalated) are **retired**: an entry
 *   never disappears on its own; red clears only by a human action.
 * - 人工确认 stays: {@link acknowledgeAlert} marks read (leaves the unread
 *   column, keeps the body), {@link restoreAlert} puts it back, and
 *   {@link setAlertResolution} backfills the conclusion pointer — conclusions
 *   stay readable forever (结论不能删).
 * - **多信源、单写者 (改判 D)**: the m-note restart/death source
 *   (`restart-alert-source.json`, writer = `scripts/dsh/restart-alert-source.py`)
 *   is folded here as category entries — sources deliver, only this module
 *   reads-modifies-writes the box.
 *   The second pull source `reaper-alert-source.json` (m-note
 *   `scripts/worktree/worktree-reaper.py`) folds per LEG (reaper-alert-truth-1221
 *   分腿): `kind=fail` (三轮未过) aggregates into ONE `worktree-reaper-fail`
 *   category entry, `kind=loss` (客观清不了的树 = 常态) delivers NOTHING —
 *   quiet per the ruling `q-reaper-loss-presentation-3` (安静不亮). A badge
 *   cause is a fixed human name, never a path.
 * - **红灯推送腿 (shield-push-leg-1213 件②)**: the third pull source
 *   `shield-alert-source.json` (m-note `scripts/dsh/shield-alert-source.py`,
 *   duty tick) carries the shield's RED episodes with their first-seen age.
 *   The fold READS it every tick but DELIVERS only while `push.mode === 'full'`
 *   (fail-closed): the shadow period — `mode: "shadow"`, the default — records
 *   `records`/`pushes`/`mode` into `shield-push-shadow.json` and pushes
 *   nothing until the T2 ruling sets the threshold (阈值未裁不开全量). 接旧链:
 *   ONE more category entry on the same envelope + 通知位, never a new lamp.
 * - **修复工单信封 (期3, auto-repair-impl-1201)**: the m-note repair-signal
 *   ledger rides the SAME 15s tick as a fifth input (read through
 *   repair-signals.ts `readRepairSignals` — the ledger keeps its single
 *   reader; this module never parses it): one OPEN category entry per
 *   state-class (`build-repair-repairing` / `-queued` / `-unmanaged`,
 *   `attempts` = class count, `sessionIds` = [] so the delivery family
 *   machinery never cross-talks with repair rows). The fold then carries the
 *   ONE scoped exception to 改判 C/D: while the ledger holds no signal for a
 *   cause, that open repair entry auto-files itself (`heal='auto'`,
 *   「客观恢复自动消」, keyed to 出清转移② — a PRESENT ledger that no longer
 *   holds the signal, never an absent one: 面消失 ≠ 面变坏). A machine-cleared
 *   entry may re-arm when the fault recurs; an entry a human read
 *   (`heal='manual'`) re-arms only on a NEW signal (class `firstSeen` after
 *   the read — inbox-shield-split-1206; persistence alone never re-arms), and
 *   no other cause class gains any auto channel.
 *
 * File-name twins (keep in sync): `session-revive-v2-state.json` with the
 * sibling task's writer (设计档 §七 接口契约) and `alert-inbox.json` with m-note
 * `scripts/dsh/duty-inventory.py` `ALERT_INBOX_PATH`.
 * @module session-controller/alert-inbox
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { readRepairSignals } from './repair-signals.ts'
import type { AlertInboxReport, RepairSignalReport } from './types.ts'

/** The inbox document filename under the DSH home (twin: m-note duty-inventory.py). */
export const ALERT_INBOX_FILE = 'alert-inbox.json'

/** The revive state machine's export filename (contract twin, 设计档 §七). */
export const REVIVE_V2_STATE_FILE = 'session-revive-v2-state.json'

/** The m-note restart/death source filename (信源契约, 设计档 §七「重启/死因信源契约」). */
export const RESTART_ALERT_SOURCE_FILE = 'restart-alert-source.json'

/** The m-note worktree-reaper source filename (信源契约, reaper-retry-inbox-1207 leg ⑤). */
export const REAPER_ALERT_SOURCE_FILE = 'reaper-alert-source.json'

/** The m-note shield-red source filename (信源契约, shield-push-leg-1213 件①). */
export const SHIELD_ALERT_SOURCE_FILE = 'shield-alert-source.json'

/**
 * The fold's own shadow-accounting filename (shield-push-leg-1213 件③影子期):
 * the consumption reading the acceptance greps — `records` (shield facts read),
 * `pushes` (shield entries actually delivered; 恒 0 while the switch is not
 * `full`) and `mode` (the switch value). Written ONLY by this fold,
 * change-only; a source never touches it.
 */
export const SHIELD_PUSH_SHADOW_FILE = 'shield-push-shadow.json'

/** The shadow document's schema stamp (twin: m-note writer contract in the taskbook). */
export const SHIELD_PUSH_SHADOW_SCHEMA = 'shield-push-shadow/1'

/**
 * The shield-red category key for the whole `shield-alert-source.json` document
 * (same aggregation rule as {@link REAPER_FAIL_CAUSE}): a badge cause is a
 * static human name (zh/en), never a repo or a path.
 */
export const SHIELD_RED_CAUSE = 'shield-red'

/** Cooling window (§八 已定: 冷却 10 分钟) — twin of the state machine's cooldown policy. */
export const ALERT_COOLDOWN_MS = 10 * 60 * 1000

// ALERT_ESCALATE_AFTER_MS (超时升级) retired with 改判 C — an unread entry never
// flips on its own; the red is cleared by 已读 only.
// ALERT_FAMILY_WINDOW_MS (同时段聚类) retired with 改判 B — the cluster key is
// the 分类 (one open entry per cause), not a time window.

/** The probe-alarm event cause (§五: 探针持续红 → 清单「可能探针自己坏了」). */
export const PROBE_RED_CAUSE = 'probe-red-alarm'

/**
 * The worktree-reaper failure cause (reaper-retry-inbox-1207 leg ⑤ +
 * reaper-alert-truth-1221 分腿): ONE fixed category key for the `fail` LEG of
 * the `reaper-alert-source.json` document — the per-tree facts of that leg
 * aggregate into a single row, because a badge cause must be a static human
 * name (zh/en), never a path. The `loss` leg (客观清不了的树) never reaches
 * this cause (裁定 = `q-reaper-loss-presentation-3` 安静不亮).
 */
export const REAPER_FAIL_CAUSE = 'worktree-reaper-fail'

/**
 * The repair-envelope causes (信封词表 build/repair 类, 期3): one open entry
 * per ledger STATE-CLASS — the cause string carries the read-time state, so
 * the shield row and the envelope entry for one signal always name the same
 * state (a demoted queued signal files under `-unmanaged` on both surfaces).
 */
export const REPAIR_CAUSES = {
  repairing: 'build-repair-repairing',
  queued: 'build-repair-queued',
  unmanaged: 'build-repair-unmanaged',
} as const

/** The repair cause set — the only causes this fold may ever auto-file. */
const REPAIR_CAUSE_SET: ReadonlySet<string> = new Set(Object.values(REPAIR_CAUSES))

/** 结论回填 (§七 行动面回路): the investigation's conclusion pointer, written by the action face. */
export interface AlertInboxResolution {
  /** Epoch ms the conclusion was backfilled. */
  readonly at: number
  /** Pointer to the conclusion document / board row (已处理 → 指向结论档/看板行). */
  readonly ref: string
  /** Optional free note beside the pointer. */
  readonly note?: string
}

/** One clustered event family (§七 条目字段: 起止时刻 / 影响对象 / 处置与消耗 / 自愈方式 / 追查会话 id). */
export interface AlertInboxEntry {
  readonly id: string
  /** The cluster key (同因): failure form, stop reason, or {@link PROBE_RED_CAUSE}. */
  readonly cause: string
  /** First observed attempt of the family (起). */
  readonly startedAt: number
  /** Last observed attempt; freezes at archive (止). */
  readonly lastAt: number
  /** Archive stamp; null while open (止时刻). */
  readonly endedAt: number | null
  /** First delivery into the inbox — escalation counts from here; null while internal (未投递). */
  readonly deliveredAt: number | null
  /** 影响对象: every session that fed this family. */
  readonly sessionIds: readonly string[]
  /** 处置与消耗: failure observations folded into this family (复活几次的聚类计数). */
  readonly attempts: number
  /**
   * 最近 24h 内的发生时刻 (缺口① Q7乙, alert-inbox-readside-1231): 复活失败族逐次
   * 折叠时登记、按 fold 时刻剪枝（>24h 即弃 —— 视图窗永不作存储限，剪的只是这份
   * 窗口索引，条目本体与累计 attempts 不动）——发布面据此算窗口计数 `count24h`。
   * 源事实/修复类族恒 `[]`（其 `attempts` 本就是窗口读数 count24h/rle24 刷新）。
   */
  readonly recentAts: readonly number[]
  /** 处置与消耗: summed failure tokens. */
  readonly tokens: number
  /** 自愈方式: `auto` (网络恢复) / `relay` (接力) / `manual` (人工介入); null while unresolved. */
  readonly heal: string | null
  /** 关联追查会话 id — the action face links it when an investigation starts. */
  readonly investigationSessionId: string | null
  /** Unread = 未处理 (the badge count; duty 对账基准). */
  readonly unread: boolean
  /** Archived = in the mailbox archive. Never a physical delete (结论不能删). */
  readonly archived: boolean
  /** 超时升级 flag — **retired (改判 C)**: kept in the shape for document
   *  compatibility, always false; red clears only through 已读. */
  readonly escalated: boolean
  /** 结论回填; null until the action face backfills. */
  readonly resolution: AlertInboxResolution | null
}

/** Per-session ingest watermark (bounded to sessions present in the current state export). */
export interface SeenFact {
  /** The highest `lastFailureAt` this fold has already turned into an attempt event. */
  readonly failureAt: number
  /** Whether the probe alarm was already observed high (a rise = one event). */
  readonly probeRed: boolean
}

/** The alert-inbox document shape (writer = this module; reader = duty-inventory). */
export interface AlertInboxDocument {
  /** Epoch ms of the last content change (change-only stamp; 0 until the first flip). */
  readonly at: number
  readonly seen: Readonly<Record<string, SeenFact>>
  readonly entries: readonly AlertInboxEntry[]
}

/** The sibling task's state-export session record (设计档 §七 契约形状; fields typed `unknown` — the fold judges what it can read). */
export interface ReviveV2SessionState {
  readonly probe?: unknown
  readonly probeRedSince?: unknown
  readonly probeRedAlarmed?: unknown
  readonly zeroCostStrikes?: unknown
  readonly relayDepth?: unknown
  readonly progressRetry?: unknown
  readonly stopped?: unknown
  readonly lastFailureAt?: unknown
  readonly lastFailureForm?: unknown
  readonly lastFailureTokens?: unknown
  readonly episodeSpentTokens?: unknown
  readonly relaySessionId?: unknown
  readonly lastSuccessAt?: unknown
}

/** The sibling task's state-export document (`{ at, sessions: { <id>: record } }`). */
export interface ReviveV2StateDocument {
  readonly at?: unknown
  readonly sessions?: unknown
}

/** One fact object inside the restart-alert-source document (信源契约, 设计档 §七). */
export interface RestartAlertSourceFact {
  readonly lastAt?: unknown
  readonly count24h?: unknown
  readonly rle24?: unknown
}

/** The m-note source document (`{ at, schema, facts: { <cause>: fact } }`, pull 型). */
export interface RestartAlertSourceDocument {
  readonly at?: unknown
  readonly schema?: unknown
  readonly facts?: unknown
}

/** One fact object inside the reaper-alert-source document (per normalized tree path, 信源契约). */
export interface ReaperAlertSourceFact {
  readonly path?: unknown
  readonly phase?: unknown
  /**
   * Leg tag (reaper-alert-truth-1221 加法式升级): `"fail"` = 三轮重试腿,
   * `"loss"` = 盲区告警腿. Legacy facts without it read tolerantly as
   * `phase === 'loss' ? 'loss' : 'fail'`.
   */
  readonly kind?: unknown
  readonly reason?: unknown
  readonly attempts?: unknown
  /** Epoch ms of the last failed round (same convention as the restart source). */
  readonly lastAt?: unknown
}

/** The m-note reaper source document (`{ at, schema, facts: { <tree>: fact } }`, pull 型). */
export interface ReaperAlertSourceDocument {
  readonly at?: unknown
  readonly schema?: unknown
  readonly facts?: unknown
}

/** One fact object inside the shield-alert-source document (episode 首见龄期, 信源契约). */
export interface ShieldAlertSourceFact {
  /** Epoch ms of the episode's FIRST sighting — stable per episode, never "now". */
  readonly lastAt?: unknown
  /** The collector's first-sighting stamp (string form; `firstSeen ≠ mtime`). */
  readonly firstSeen?: unknown
  /** Minutes since first sighting — the 来迟了 reading (no threshold, no judgement). */
  readonly ageMin?: unknown
  readonly kind?: unknown
  readonly target?: unknown
  readonly entries?: unknown
}

/** The m-note shield source document (`{ at, schema, push, facts }`, pull 型). */
export interface ShieldAlertSourceDocument {
  readonly at?: unknown
  readonly schema?: unknown
  /** The push switch (`mode: "shadow" | "full"`, `thresholdMin` = N/A until T2). */
  readonly push?: unknown
  readonly facts?: unknown
}

/** The fold's shadow-accounting document (`{ at, schema, records, pushes, mode }`). */
export interface ShieldPushShadowDocument {
  readonly at?: number
  readonly schema?: string
  readonly records?: number
  readonly pushes?: number
  readonly mode?: string
}

/** One fold's outcome: the next document plus whether its content flipped. */
export interface AlertInboxFoldResult {
  readonly doc: AlertInboxDocument
  /** The `seen` + `entries` payload differs from the base (`at`-excluded canonical compare). */
  readonly changed: boolean
}

/** One attempt observation derived from a state-export flip. */
interface AttemptEvent {
  readonly sessionId: string
  readonly at: number
  readonly cause: string
  readonly tokens: number
}

const EMPTY_DOC: AlertInboxDocument = { at: 0, seen: {}, entries: [] }

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function stringOr(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function slug(cause: string): string {
  return cause.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'event'
}

function readSessions(state: ReviveV2StateDocument): Record<string, unknown> {
  const sessions = state.sessions
  if (typeof sessions !== 'object' || sessions === null || Array.isArray(sessions)) return {}
  return sessions as Record<string, unknown>
}

/** Shape guard for one state-export session record (the fold reads what it can). */
function isSessionState(raw: unknown): raw is ReviveV2SessionState {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
}

function asSession(raw: unknown): ReviveV2SessionState | undefined {
  return isSessionState(raw) ? raw : undefined
}

/** Canonical entry spelling — the change-only compare is order-independent of the writer's key order. */
function canonicalEntry(entry: AlertInboxEntry): AlertInboxEntry {
  return {
    id: entry.id,
    cause: entry.cause,
    startedAt: entry.startedAt,
    lastAt: entry.lastAt,
    endedAt: entry.endedAt,
    deliveredAt: entry.deliveredAt,
    sessionIds: entry.sessionIds,
    attempts: entry.attempts,
    recentAts: entry.recentAts,
    tokens: entry.tokens,
    heal: entry.heal,
    investigationSessionId: entry.investigationSessionId,
    unread: entry.unread,
    archived: entry.archived,
    escalated: entry.escalated,
    resolution: entry.resolution,
  }
}

function canonicalPayload(doc: Pick<AlertInboxDocument, 'seen' | 'entries'>): string {
  return JSON.stringify({ seen: sortedFacts(doc.seen), entries: doc.entries.map(canonicalEntry) })
}

function normalizeResolution(raw: unknown): AlertInboxResolution | null | undefined {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const { at, ref, note } = raw as { at?: unknown; ref?: unknown; note?: unknown }
  // The conclusion pointer is the one field a fold must never guess at: a
  // document whose `ref` is not a string is not ours to rewrite (结论不能删).
  if (typeof ref !== 'string') return undefined
  return {
    at: numberOr(at, 0),
    ref,
    ...(typeof note === 'string' ? { note } : {}),
  }
}

function normalizeEntry(raw: unknown): AlertInboxEntry | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const entry = raw as Record<string, unknown>
  if (typeof entry.id !== 'string' || entry.id === '') return undefined
  // Redness/ownership bits must be exactly as written — a fold may neither
  // invent a red nor fake a green from a mistyped flag.
  if (typeof entry.unread !== 'boolean' || typeof entry.archived !== 'boolean' || typeof entry.escalated !== 'boolean') return undefined
  if (!Array.isArray(entry.sessionIds)) return undefined
  const resolution = normalizeResolution(entry.resolution)
  if (resolution === undefined) return undefined
  if (entry.investigationSessionId !== undefined && entry.investigationSessionId !== null && typeof entry.investigationSessionId !== 'string') return undefined
  const startedAt = numberOr(entry.startedAt, 0)
  return {
    id: entry.id,
    cause: typeof entry.cause === 'string' ? entry.cause : 'unknown',
    startedAt,
    lastAt: numberOr(entry.lastAt, startedAt),
    endedAt: typeof entry.endedAt === 'number' ? entry.endedAt : null,
    deliveredAt: typeof entry.deliveredAt === 'number' ? entry.deliveredAt : null,
    sessionIds: entry.sessionIds.filter((id): id is string => typeof id === 'string'),
    attempts: numberOr(entry.attempts, 0),
    // 容错读 (缺口① Q7乙): 旧文档无此字段 → []（窗口计数读 0，不编造历史）；
    // 非数组/非有限数元素一律滤掉，窗口索引坏了绝不连累条目本体（结论不能删）。
    recentAts: Array.isArray(entry.recentAts)
      ? entry.recentAts.filter((at): at is number => typeof at === 'number' && Number.isFinite(at))
      : [],
    tokens: numberOr(entry.tokens, 0),
    heal: typeof entry.heal === 'string' ? entry.heal : null,
    investigationSessionId: typeof entry.investigationSessionId === 'string' ? entry.investigationSessionId : null,
    unread: entry.unread,
    archived: entry.archived,
    escalated: entry.escalated,
    resolution,
  }
}

/**
 * Parse an on-disk document into the canonical shape.
 * @returns the document, or `undefined` when the payload is not a document
 *   this writer owns (caller must then degrade quietly and never clobber it).
 */
function normalizeDocument(payload: unknown): AlertInboxDocument | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
  const { at, seen, entries } = payload as { at?: unknown; seen?: unknown; entries?: unknown }
  if (!Array.isArray(entries)) return undefined
  const normalizedSeen: Record<string, SeenFact> = {}
  if (seen !== undefined) {
    if (typeof seen !== 'object' || seen === null || Array.isArray(seen)) return undefined
    for (const [sessionId, fact] of Object.entries(seen)) {
      if (typeof fact !== 'object' || fact === null || Array.isArray(fact)) return undefined
      const { failureAt, probeRed } = fact as { failureAt?: unknown; probeRed?: unknown }
      normalizedSeen[sessionId] = {
        failureAt: numberOr(failureAt, 0),
        probeRed: probeRed === true,
      }
    }
  }
  const normalizedEntries: AlertInboxEntry[] = []
  for (const raw of entries) {
    const entry = normalizeEntry(raw)
    // One unreadable entry means the whole document may hold a conclusion we
    // would destroy by rewriting — refuse, degrade the badge, let duty shout.
    if (entry === undefined) return undefined
    normalizedEntries.push(entry)
  }
  return {
    at: numberOr(at, 0),
    seen: normalizedSeen,
    entries: normalizedEntries,
  }
}

function uniqueId(entries: readonly AlertInboxEntry[], at: number, cause: string): string {
  const base = `fam-${at}-${slug(cause)}`
  let id = base
  let suffix = 2
  while (entries.some(entry => entry.id === id)) {
    id = `${base}-${suffix}`
    suffix += 1
  }
  return id
}

function makeEntry(
  entries: readonly AlertInboxEntry[],
  fields: {
    cause: string
    at: number
    sessionId: string
    attempts: number
    recentAts: readonly number[]
    tokens: number
  },
): AlertInboxEntry {
  return {
    id: uniqueId(entries, fields.at, fields.cause),
    cause: fields.cause,
    startedAt: fields.at,
    lastAt: fields.at,
    endedAt: null,
    deliveredAt: null,
    sessionIds: [fields.sessionId],
    attempts: fields.attempts,
    recentAts: fields.recentAts,
    tokens: fields.tokens,
    heal: null,
    investigationSessionId: null,
    unread: false,
    archived: false,
    escalated: false,
    resolution: null,
  }
}

function deliver(entry: AlertInboxEntry, now: number): AlertInboxEntry {
  if (entry.deliveredAt !== null) return entry
  return { ...entry, deliveredAt: now, unread: true }
}

/**
 * Cluster one attempt event: **分类 (改判 B)** — one OPEN entry per cause; a
 * new cause starts its own family. The old 同时段 window is retired: sorting IS
 * the heat signal (`lastAt` refresh floats the class to the top) and the counts
 * live in `attempts`.
 */
function applyAttempt(entries: readonly AlertInboxEntry[], event: AttemptEvent, now: number): AlertInboxEntry[] {
  let target: AlertInboxEntry | undefined
  for (const entry of entries) {
    if (entry.archived || entry.cause !== event.cause) continue
    if (target === undefined || entry.lastAt > target.lastAt) target = entry
  }
  if (target === undefined) {
    return [...entries, makeEntry(entries, {
      cause: event.cause,
      at: event.at,
      sessionId: event.sessionId,
      attempts: 1,
      recentAts: [event.at],
      tokens: event.tokens,
    })]
  }
  return entries.map(entry => entry === target
    ? {
      ...entry,
      startedAt: Math.min(entry.startedAt, event.at),
      lastAt: Math.max(entry.lastAt, event.at),
      attempts: entry.attempts + 1,
      // 缺口① Q7乙: 窗口发生时刻登记 + 按 fold 时刻剪枝 —— 只剪这份索引，
      // 条目本体/累计 attempts 不动（视图窗永不作存储限）。
      recentAts: [...entry.recentAts, event.at].filter(at => at >= now - REPORT_WINDOW_MS),
      tokens: entry.tokens + event.tokens,
      sessionIds: entry.sessionIds.includes(event.sessionId)
        ? entry.sessionIds
        : [...entry.sessionIds, event.sessionId],
    }
    : entry)
}

/**
 * Deliver the family that carries this stopped session (§七: `stopped` 非空 =
 * 清单条目触发源). Prefers the open family whose cause matches the stop's
 * cause, then the most recent open family carrying the session; a stop with no
 * open family at all (skew: the export forgot the failure record) starts one
 * with zero observed attempts rather than swallowing the stop.
 */
function deliverFamily(
  entries: readonly AlertInboxEntry[],
  sessionId: string,
  cause: string,
  now: number,
): readonly AlertInboxEntry[] {
  const containing = entries.filter(entry => !entry.archived && entry.sessionIds.includes(sessionId))
  const target = containing.find(entry => entry.cause === cause)
    ?? containing.reduce<AlertInboxEntry | undefined>(
      (best, entry) => best === undefined || entry.lastAt > best.lastAt ? entry : best,
      undefined,
    )
  if (target !== undefined) return entries.map(entry => (entry === target ? deliver(entry, now) : entry))
  // Skew fallback: a stop whose failure record no open family carries (the
  // export forgot it) starts one rather than swallowing the stop. But an
  // ACKED/finished family for this session is NOT a reason to be red again —
  // a persistent `stopped` must not resurrect a filed entry every tick; only a
  // fresh family (fed by a fresh failure) may re-deliver.
  if (entries.some(entry => entry.sessionIds.includes(sessionId))) return entries
  const created = makeEntry(entries, { cause, at: now, sessionId, attempts: 0, recentAts: [], tokens: 0 })
  return [...entries, deliver(created, now)]
}

/**
 * 客观恢复 verdict — **retired (改判 C)**: entries never auto-archive. Kept out
 * of the fold on purpose; a future reader must not resurrect the channel.
 */

/**
 * Pull-型信源 fact ingestion (改判 D, 设计档 §七「重启/死因信源契约」): one OPEN
 * category entry per fact key. Re-occurrence refreshes `lastAt` (浮顶) and
 * replaces the window count. **新发生自动复亮 (inbox-shield-split-1206)**: a
 * fact occurrence (`lastAt`) landing AFTER the human's read (`endedAt`) is a
 * NEW event — the entry re-arms (`unread=true`) on its own, matching the
 * revive 会话类's new-event semantics; an occurrence at/before the read only
 * refreshes the body, so a class a human already read stays read while the
 * same event merely persists (no harassment). The red still clears through
 * 已读 and the human 恢复 channel is untouched.
 */
function deliverSourceFact(
  entries: readonly AlertInboxEntry[],
  cause: string,
  lastAt: number,
  count: number,
  now: number,
): readonly AlertInboxEntry[] {
  const existing = entries.find(entry => entry.cause === cause && entry.sessionIds.length === 0)
  if (existing !== undefined) {
    // 已读之后又有新发生 → 复亮；已读之前的同一发生持续 → 保持已读。
    const rearm = lastAt > (existing.endedAt ?? 0)
    return entries.map(entry => (entry === existing
      ? {
        ...entry,
        startedAt: Math.min(entry.startedAt, lastAt),
        lastAt: Math.max(entry.lastAt, lastAt),
        // 类内计数 = 本窗读数（count24h / rle24），刷新而非累加 —— 逐次证据留各源日志。
        attempts: count,
        ...(rearm
          ? { unread: true, archived: false, endedAt: null, heal: null }
          : {}),
      }
      : entry))
  }
  const created: AlertInboxEntry = {
    id: uniqueId(entries, lastAt, cause),
    cause,
    startedAt: lastAt,
    lastAt,
    endedAt: null,
    deliveredAt: now,
    sessionIds: [],
    attempts: count,
    recentAts: [],
    tokens: 0,
    heal: null,
    investigationSessionId: null,
    unread: true,
    archived: false,
    escalated: false,
    resolution: null,
  }
  return [...entries, created]
}

/** Parse the source document into `[cause, { lastAt, count }]` facts (tolerant reader). */
function readSourceFacts(source: RestartAlertSourceDocument): Array<[string, { lastAt: number; count: number }]> {
  const raw = source.facts
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return []
  const out: Array<[string, { lastAt: number; count: number }]> = []
  for (const cause of Object.keys(raw).sort()) {
    const fact = (raw as Record<string, unknown>)[cause]
    if (typeof fact !== 'object' || fact === null || Array.isArray(fact)) continue
    const candidate = fact as RestartAlertSourceFact
    const lastAt = numberOr(candidate.lastAt, 0)
    if (lastAt <= 0) continue
    const count = numberOr(candidate.rle24, numberOr(candidate.count24h, 0))
    out.push([cause, { lastAt, count }])
  }
  return out
}

/** One aggregated reaper-source row per LEG (reaper-alert-truth-1221 分腿). */
export interface ReaperLegRow {
  readonly lastAt: number
  readonly count: number
  readonly kind: 'fail' | 'loss'
}

/**
 * `existsSync` 结果的短 TTL 缓存（栈B alert-inbox 降载, archive-verdict-hotspot-1226）。
 *
 * 为什么不按 `reaper-alert-source.json` 的 mtime 失效：树被删时该 source 文档并不会
 * 立刻更新（读时兜底存在的意义正是覆盖 writer 侧 prune 之前的窗口），按 source mtime
 * 缓存会让 `existsSync` 结果永不失效、把兜底废掉。所以按 **path** 缓存、按短 TTL 过期：
 * 命中期内复用，过期重 stat。
 *
 * 语义影响：「已删树 fact 不计数」的检测延迟 ≤ {@link EXISTS_SYNC_TTL_MS}（30s）——
 * reaper writer 侧本身是小时级节奏，30s 的读时延迟可忽略。
 */
const EXISTS_SYNC_TTL_MS = 30_000

/**
 * path → 上次探测（`at` = `Date.now()`，`exists` = 那次的 `existsSync` 读数）。
 * 模块内单例：本模块是 `alert-inbox.json` 的单写者，缓存随进程存活、不跨进程共享；
 * key 数 = 信源里出现过的 fact path（现场约 32 条），条目只增不删，规模有界于信源。
 */
const existsSyncCache = new Map<string, { at: number; exists: boolean }>()

/**
 * 带 TTL 的 `existsSync`：{@link EXISTS_SYNC_TTL_MS} 内复用上次读数（不重复 stat），
 * 过期或首见则真 stat 并回写。时钟取 `Date.now()`——不动 {@link readReaperFacts}
 * 的签名与返回值（对外输入输出形态逐字不变）；语义影响（检测延迟 ≤30s）见
 * {@link EXISTS_SYNC_TTL_MS} 的注释。
 * @param path - 要探测的树路径（信源 fact 的 `path` 字段）。
 * @returns 该 path 是否在场（缓存读数与直读 `existsSync` 同义）。
 */
function existsCached(path: string): boolean {
  const now = Date.now()
  const hit = existsSyncCache.get(path)
  if (hit !== undefined && now - hit.at < EXISTS_SYNC_TTL_MS) return hit.exists
  const exists = existsSync(path)
  existsSyncCache.set(path, { at: now, exists })
  return exists
}

/**
 * Aggregate the reaper source's PER-TREE facts into ONE row PER LEG
 * (reaper-retry-inbox-1207 leg ⑤ + reaper-alert-truth-1221 分腿, tolerant
 * reader): `count` = usable facts of that leg, `lastAt` = the newest of those.
 * Leg resolution = `kind ?? (phase === 'loss' ? 'loss' : 'fail')` — legacy
 * loss facts (written before `kind` existed) read as `loss`, everything else
 * as `fail`, so an explicit `kind` always wins and an unknown value falls back
 * to the visible (`fail`) side. A fact without a positive `lastAt` is ignored;
 * a fact whose `path` directory no longer exists is NOT counted (已删树 fact
 * 不计数 — the read-time兜底 of the writer-side prune回收, covering the window
 * between two reaper runs); a fact without a `path` field counts (tolerant —
 * 判不了不瞎猜). A document with no usable fact yields `[]`.
 * @returns 0–2 aggregated rows (one per leg present).
 */
export function readReaperFacts(source: ReaperAlertSourceDocument): Array<ReaperLegRow> {
  const raw = source.facts
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return []
  const counts = { fail: 0, loss: 0 }
  const newest = { fail: 0, loss: 0 }
  for (const tree of Object.keys(raw)) {
    const fact = (raw as Record<string, unknown>)[tree]
    if (typeof fact !== 'object' || fact === null || Array.isArray(fact)) continue
    const at = numberOr((fact as ReaperAlertSourceFact).lastAt, 0)
    if (at <= 0) continue
    const path = stringOr((fact as ReaperAlertSourceFact).path)
    if (path !== undefined && !existsCached(path)) continue
    const phase = stringOr((fact as ReaperAlertSourceFact).phase)
    const rawKind = stringOr((fact as ReaperAlertSourceFact).kind)
    const leg: 'fail' | 'loss' =
      rawKind === 'loss' || (rawKind === undefined && phase === 'loss') ? 'loss' : 'fail'
    counts[leg] += 1
    newest[leg] = Math.max(newest[leg], at)
  }
  const rows: ReaperLegRow[] = []
  if (counts.fail > 0) rows.push({ lastAt: newest.fail, count: counts.fail, kind: 'fail' })
  if (counts.loss > 0) rows.push({ lastAt: newest.loss, count: counts.loss, kind: 'loss' })
  return rows
}

/**
 * Parse the shield source document into the fold's reading (tolerant reader):
 * `records` = facts present, `lastAt` = the NEWEST episode first-sighting
 * (epoch ms), `mode` = the push switch. A missing/unknown `mode` reads as
 * `shadow`, so the delivery gate below fails CLOSED — 影子期零投递, and no
 * malformed document can ever push (阈值未裁不开全量).
 */
export function readShieldFacts(source: ShieldAlertSourceDocument): {
  records: number
  lastAt: number
  mode: string
} {
  const raw = source.facts
  let records = 0
  let lastAt = 0
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    for (const key of Object.keys(raw)) {
      const fact = (raw as Record<string, unknown>)[key]
      if (typeof fact !== 'object' || fact === null || Array.isArray(fact)) continue
      records += 1
      lastAt = Math.max(lastAt, numberOr((fact as ShieldAlertSourceFact).lastAt, 0))
    }
  }
  const push = source.push
  const mode = typeof push === 'object' && push !== null && !Array.isArray(push)
    ? (stringOr((push as { mode?: unknown }).mode) ?? 'shadow')
    : 'shadow'
  return { records, lastAt, mode }
}

/** One repair state-class fact derived from the shield fold's per-signal rows. */
interface RepairCauseFact {
  readonly cause: string
  /** Signals in this read-time state (类内计数 = 本窗读数). */
  readonly count: number
  /** Newest `lastSeen` across the class (0 when no row carries a parseable one). */
  readonly lastAt: number
  /**
   * Newest `firstSeen` across the class (0 when no row carries a parseable
   * one) — the new-signal mark: `> entry.endedAt` (the human's read time)
   * means this signal appeared AFTER the read → auto-复亮 (inbox-shield-split-1206).
   */
  readonly firstSeen: number
}

/**
 * Group the shield fold's rows into state-class facts (期3): the cause key is
 * the READ-time state — the demotion already happened in the repair fold, so
 * the envelope and the shield row for one signal always name the same state.
 * A row without a parseable `lastSeen` contributes its count with `lastAt` 0
 * (the writer stamps it; 0 only ever means unparseable). Same for `firstSeen`.
 */
function readRepairCauses(report: RepairSignalReport): RepairCauseFact[] {
  const byCause = new Map<string, RepairCauseFact>()
  for (const row of report.entries) {
    const cause = REPAIR_CAUSES[row.state]
    const lastAt = row.lastSeen ?? 0
    const firstSeen = row.firstSeen ?? 0
    const existing = byCause.get(cause)
    byCause.set(cause, existing === undefined
      ? { cause, count: 1, lastAt, firstSeen }
      : {
        cause,
        count: existing.count + 1,
        lastAt: Math.max(existing.lastAt, lastAt),
        firstSeen: Math.max(existing.firstSeen, firstSeen),
      })
  }
  return [...byCause.values()].sort((left, right) => left.cause.localeCompare(right.cause))
}

/** Refresh an existing entry's body in place (stable bytes while nothing flips). */
function refreshRepairBody(entry: AlertInboxEntry, fact: RepairCauseFact, now: number): AlertInboxEntry {
  return {
    ...entry,
    startedAt: Math.min(entry.startedAt, fact.lastAt > 0 ? fact.lastAt : now),
    lastAt: Math.max(entry.lastAt, fact.lastAt),
    // 类内计数 = 本窗读数, refresh not accumulate (same rule as source facts).
    attempts: fact.count,
  }
}

/** Create the state-class's first entry — born delivered + unread (like source facts). */
function makeRepairEntry(entries: readonly AlertInboxEntry[], fact: RepairCauseFact, now: number): AlertInboxEntry {
  const at = fact.lastAt > 0 ? fact.lastAt : now
  return {
    id: uniqueId(entries, at, fact.cause),
    cause: fact.cause,
    startedAt: at,
    lastAt: at,
    endedAt: null,
    deliveredAt: now,
    // Empty on purpose: a repair envelope entry is a condition row, not a
    // session family — the delivery machinery must never cross into it.
    sessionIds: [],
    attempts: fact.count,
    recentAts: [],
    tokens: 0,
    heal: null,
    investigationSessionId: null,
    unread: true,
    archived: false,
    escalated: false,
    resolution: null,
  }
}

/** One live class opens or refreshes its single entry (one entry per cause, ever). */
function upsertRepairCause(
  entries: readonly AlertInboxEntry[],
  fact: RepairCauseFact,
  now: number,
): readonly AlertInboxEntry[] {
  const sameCause = entries.filter(entry => entry.cause === fact.cause)
  const open = sameCause.filter(entry => !entry.archived)
    .sort((left, right) => right.lastAt - left.lastAt)[0]
  if (open !== undefined) {
    return entries.map(entry => (entry === open ? refreshRepairBody(entry, fact, now) : entry))
  }
  const closed = [...sameCause].sort((left, right) => right.lastAt - left.lastAt)[0]
  if (closed !== undefined) {
    // The scoped exception's other direction (改判 C/D 例外, 期3): an entry the
    // MACHINE filed (`heal='auto'`) re-arms when the fault recurs — unchanged.
    if (closed.heal === 'auto') {
      return entries.map(entry => (entry === closed
        ? { ...refreshRepairBody(entry, fact, now), unread: true, archived: false, endedAt: null, heal: null }
        : entry))
    }
    // 新信号自动复亮 (inbox-shield-split-1206): an entry a HUMAN read
    // (`heal='manual'`) re-arms IFF the class's newest `firstSeen` lands after
    // the read (`endedAt`) — a NEW signal appeared after 已读. A signal that
    // existed before the read and merely persists (`firstSeen <= endedAt`)
    // only refreshes the body — stays filed, no harassment. `firstSeen` 0
    // (unparseable) never revives (conservative: never fake newness).
    if (fact.firstSeen > (closed.endedAt ?? 0)) {
      return entries.map(entry => (entry === closed
        ? { ...refreshRepairBody(entry, fact, now), unread: true, archived: false, endedAt: null, heal: null }
        : entry))
    }
    return entries.map(entry => (entry === closed ? refreshRepairBody(entry, fact, now) : entry))
  }
  return [...entries, makeRepairEntry(entries, fact, now)]
}

/**
 * Fold the repair-signal report into envelope entries (期3): every live
 * state-class carries ONE open category entry (触发), its count and last-hit
 * refresh in place (携带), and a state-class the ledger PRESENTLY no longer
 * holds auto-files its open entry (出清 / 客观恢复自动消 — the scoped 改判 C/D
 * exception in the module head, keyed to 出清转移②). Input `undefined` (ledger
 * not wired) skips entirely: absence is 面消失, never a clear.
 */
function deliverRepairSignals(
  entries: readonly AlertInboxEntry[],
  report: RepairSignalReport | undefined,
  now: number,
): readonly AlertInboxEntry[] {
  if (report === undefined) return entries
  const facts = readRepairCauses(report)
  const live = new Set(facts.map(fact => fact.cause))
  // ① 出清: file the open entries whose signal is gone — once (archived
  //    entries are skipped, so the next tick is byte-stable).
  let next: readonly AlertInboxEntry[] = entries.map(entry => (entry.archived || !REPAIR_CAUSE_SET.has(entry.cause) || live.has(entry.cause)
    ? entry
    : { ...entry, unread: false, archived: true, endedAt: now, heal: 'auto' as const }))
  // ② 触发/携带: each live class opens or refreshes its entry.
  for (const fact of facts) next = upsertRepairCause(next, fact, now)
  return next
}

/**
 * Pure fold of one state export against the current document.
 * @param state - the parsed `session-revive-v2-state.json`, or `undefined` when
 *   absent/unreadable (quiet — ingest skips).
 * @param base - the parsed `alert-inbox.json`, or `undefined` when absent.
 * @param now - fold clock (injectable for tests).
 * @param source - the parsed `restart-alert-source.json` (pull 型信源, 改判 D),
 *   or `undefined` when absent — quiet, never broken.
 * @param repairSignals - the shield fold's repair-signal report (期3 第五输入,
 *   read from `<dsh-home>/repair-signal-ledger.json` by repair-signals.ts), or
 *   `undefined` when the ledger is not wired — then the envelope skips the
 *   repair plane entirely (absence = 面消失, never a clear).
 * @param reaperSource - the parsed `reaper-alert-source.json` (m-note
 *   worktree-reaper; reaper-retry-inbox-1207 leg ⑤ + reaper-alert-truth-1221
 *   分腿), or `undefined` when absent — quiet, never broken; its `fail` leg
 *   delivers ONE aggregated {@link REAPER_FAIL_CAUSE} category entry while its
 *   `loss` leg delivers nothing (裁定 = `q-reaper-loss-presentation-3` 安静不亮).
 * @returns the next document, or `undefined` when no input exists (the
 *   plane is not attached — quiet, never broken).
 */
export function foldAlertInbox(
  state: ReviveV2StateDocument | undefined,
  base: AlertInboxDocument | undefined,
  now: number,
  source?: RestartAlertSourceDocument,
  repairSignals?: RepairSignalReport,
  reaperSource?: ReaperAlertSourceDocument,
  shieldSource?: ShieldAlertSourceDocument,
): AlertInboxFoldResult | undefined {
  if (
    state === undefined
    && base === undefined
    && source === undefined
    && repairSignals === undefined
    && reaperSource === undefined
    && shieldSource === undefined
  ) return undefined
  let entries: readonly AlertInboxEntry[] = base?.entries ?? []
  let seen: Record<string, SeenFact> = { ...(base?.seen ?? {}) }

  if (state !== undefined) {
    const sessions = readSessions(state)
    // --- ingest: state flips into attempt events; the watermark is rebuilt
    // from the CURRENT export only (bounded file; a graduated session drops
    // out and would re-ingest its stamp once — accepted, count-only drift).
    const nextSeen: Record<string, SeenFact> = {}
    const events: AttemptEvent[] = []
    for (const sessionId of Object.keys(sessions).sort()) {
      const session = asSession(sessions[sessionId])
      if (session === undefined) continue
      const previous = seen[sessionId] ?? { failureAt: 0, probeRed: false }
      const failureAt = numberOr(session.lastFailureAt, 0)
      const cause = stringOr(session.lastFailureForm) ?? stringOr(session.stopped) ?? 'unknown'
      if (failureAt > previous.failureAt) {
        // 入族口径修订（2026-12-31 裁定 D + 甲'，m-note 板行 #revive-fail-drift；
        // 设计档 session-revival-v2-alert-inbox-1116.md §三「告警入族口径修订」）：
        // `spend-progress` = 花钱且有进展 = 复活已生效——非停摆的进度死亡只走分诊
        // （冷却 + 补试），不产生信箱事件；仅会话停摆（stopped 非空 = 补试耗尽
        // progress-retry-failed，§三 第 4 行「停在原地 + 清单」）才作为失败入族，
        // 留原族。其余形态照旧入族；seen 水位照常推进（count-only drift 既有口径）。
        const stopped = stringOr(session.stopped)
        if (cause !== 'spend-progress' || stopped !== undefined) {
          events.push({ sessionId, at: failureAt, cause, tokens: numberOr(session.lastFailureTokens, 0) })
        }
      }
      const probeRed = session.probeRedAlarmed === true
      if (probeRed && !previous.probeRed) {
        events.push({
          sessionId,
          at: numberOr(session.probeRedSince, 0) || failureAt || now,
          cause: PROBE_RED_CAUSE,
          tokens: 0,
        })
      }
      nextSeen[sessionId] = { failureAt: Math.max(failureAt, previous.failureAt), probeRed }
    }
    for (const event of events) entries = applyAttempt(entries, event, now)

    // --- delivery (投递门槛 = 影响了任务的告警才进): stopped sessions deliver
    // their family; probe-alarm families are born delivered with the rise.
    for (const sessionId of Object.keys(sessions)) {
      const session = asSession(sessions[sessionId])
      if (session === undefined) continue
      const stopped = stringOr(session.stopped)
      if (stopped === undefined) continue
      const cause = stringOr(session.lastFailureForm) ?? stopped
      entries = deliverFamily(entries, sessionId, cause, now)
    }
    entries = entries.map((entry) => {
      if (entry.archived || entry.cause !== PROBE_RED_CAUSE || entry.deliveredAt !== null) return entry
      const alarming = entry.sessionIds.some(
        id => asSession(sessions[id])?.probeRedAlarmed === true,
      )
      return alarming ? deliver(entry, now) : entry
    })

    // 客观恢复 auto-archive **retired (改判 C)**: a completed turn is context
    // for the reader, never a deletion — the entry stays until 已读.
    seen = nextSeen
  }

  // --- 信源接入 (改判 D, 信源契约): restart/death facts deliver category entries.
  if (source !== undefined) {
    for (const [cause, fact] of readSourceFacts(source)) {
      entries = deliverSourceFact(entries, cause, fact.lastAt, fact.count, now)
    }
  }

  // --- 第二信源 (reaper-retry-inbox-1207 leg ⑤): the m-note worktree-reaper's
  // per-tree facts aggregate to ONE row PER LEG and ride the SAME deliverSourceFact
  // path (one open entry per cause; the re-arm rule stays in its own ticket).
  // 分腿呈现 (reaper-alert-truth-1221, 裁定 = q-reaper-loss-presentation-3
  // 「安静不亮」): kind=loss (客观清不了的树 = 常态) delivers NOTHING — only the
  // 三轮真失败 leg (kind=fail) can produce `worktree-reaper-fail`, so the badge
  // label「三轮未过」stays truthful.
  if (reaperSource !== undefined) {
    for (const leg of readReaperFacts(reaperSource)) {
      if (leg.kind === 'loss') continue
      entries = deliverSourceFact(entries, REAPER_FAIL_CAUSE, leg.lastAt, leg.count, now)
    }
  }

  // --- 第三信源 (shield-push-leg-1213 件②): the m-note shield-red source —
  // the facts are READ every tick, but delivery is gated on the push switch:
  // `mode === 'full'` only (fail-closed — missing/unknown mode reads shadow).
  // 影子期 therefore delivers NOTHING: the shadow state file carries the
  // `records`/`pushes` reading and the push count stays 0 until the T2 ruling
  // flips the switch (阈值未裁不开全量; 接旧链 — one more category entry on the
  // SAME envelope/通知位, never a new lamp).
  if (shieldSource !== undefined) {
    const shield = readShieldFacts(shieldSource)
    if (shield.mode === 'full' && shield.records > 0) {
      entries = deliverSourceFact(entries, SHIELD_RED_CAUSE, shield.lastAt, shield.records, now)
    }
  }

  // --- 修复工单信封 (期3): ledger-backed state-class entries with the scoped
  // 客观恢复自动消 (module head). A PRESENT ledger without the signal clears;
  // an absent one never does.
  entries = deliverRepairSignals(entries, repairSignals, now)

  // 超时升级 **retired (改判 C)**: no entry ever flips on its own for mere
  // age — the red clears through 已读 and the human 恢复 channel is untouched.
  // New-event auto-复亮 (inbox-shield-split-1206) is the one automatic way
  // back in: a NEW revive attempt, a NEW source-fact occurrence after the
  // read, or a NEW repair signal (`firstSeen` after the read).

  const changed = canonicalPayload({ seen, entries }) !== canonicalPayload(base ?? EMPTY_DOC)
  const doc: AlertInboxDocument = {
    at: changed ? now : (base?.at ?? 0),
    seen: sortedFacts(seen),
    entries,
  }
  return { doc, changed }
}

/** Canonical key order for the persisted watermark (stable file bytes → change-only stays quiet). */
function sortedFacts(source: Readonly<Record<string, SeenFact>>): Record<string, SeenFact> {
  const out: Record<string, SeenFact> = {}
  for (const key of Object.keys(source).sort()) {
    const fact = source[key]
    if (fact !== undefined) out[key] = fact
  }
  return out
}

/** 双栏视图窗 (改判 A): the right column is a 24h VIEW, never a storage bound. */
const REPORT_WINDOW_MS = 24 * 60 * 60 * 1000

function reportOf(doc: AlertInboxDocument, now: number): AlertInboxReport {
  const open = doc.entries.filter(entry => entry.unread && !entry.archived)
  const cutoff = now - REPORT_WINDOW_MS
  // 两栏并集（未读全量 ∪ 24h 内全部含已读）按 lastAt 逆序 —— 排序即热度 (改判 B)。
  const entries = doc.entries
    .filter(entry => (entry.unread && !entry.archived) || entry.lastAt >= cutoff)
    .sort((left, right) => right.lastAt - left.lastAt)
    .map(entry => ({
      id: entry.id,
      cause: entry.cause,
      lastAt: entry.lastAt,
      count: entry.attempts,
      // 缺口① Q7乙 (alert-inbox-readside-1231, 2026-12-31 裁定): 「最近24h」tab
      // 行内口径 —— 复活失败族 = 窗口内发生次数（recentAts 按 fold 时刻剪枝后计数）；
      // 源事实/修复类族（sessionIds 空）= attempts 本就是窗口读数（count24h/rle24
      // 刷新）。未读 tab 无窗口语义，仍显 `count`（族累计）。
      count24h: entry.sessionIds.length === 0
        ? entry.attempts
        : entry.recentAts.filter(at => at >= cutoff).length,
      unread: entry.unread,
      archived: entry.archived,
      // readside-1231 缺口② 丙裁定 (2026-12-31): publish the delivery stamp the
      // document already holds — the Recent list filters `deliveredAt !== null`
      // (未投递不进列表); read side only, writer shape untouched.
      deliveredAt: entry.deliveredAt,
      // 改判 G (2026-11-30): the row accordion's detail payload — publish the
      // facts the document already holds; the writer shape stays untouched.
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      attempts: entry.attempts,
      tokens: entry.tokens,
      sessionCount: entry.sessionIds.length,
      heal: entry.heal,
      escalated: entry.escalated,
      resolution: entry.resolution,
    }))
  return {
    at: doc.at,
    unread: open.length,
    escalated: open.filter(entry => entry.escalated).length,
    total: doc.entries.length,
    entries,
  }
}

/** Shape guard for the sibling task's state export (absence/malformed reads quiet). */
function isReviveStateDoc(value: unknown): value is ReviveV2StateDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Shape guard for the restart/death source document (pull 型信源, same quiet discipline). */
function isRestartSourceDoc(value: unknown): value is RestartAlertSourceDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Shape guard for the worktree-reaper source document (pull 型信源, same quiet discipline). */
function isReaperSourceDoc(value: unknown): value is ReaperAlertSourceDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Shape guard for the shield-red source document (pull 型信源, same quiet discipline). */
function isShieldSourceDoc(value: unknown): value is ShieldAlertSourceDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Shape guard for the fold's own shadow document (change-only reader). */
function isShieldPushShadowDoc(value: unknown): value is ShieldPushShadowDocument {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * One sweep tick: read the input documents (state export, restart source,
 * reaper source, repair ledger), fold, write `alert-inbox.json` only on a
 * content flip (temp + rename, revive-health writer style), publish the counts.
 * @param now - fold clock (injectable for tests).
 * @returns the badge/duty counts, or `undefined` when the plane is not
 *   attached (neither document exists) or the inbox document is unreadable
 *   (degrade quietly — never clobber a possibly conclusion-bearing file).
 */
export function syncAlertInbox(now = Date.now()): AlertInboxReport | undefined {
  const inboxPath = dshHomePath(ALERT_INBOX_FILE)
  let raw: string | undefined
  try {
    raw = readFileSync(inboxPath, 'utf8')
  } catch (error) {
    // Absence = quiet (the plane may simply not be written yet); any other
    // read error = we cannot judge the document, so we must not overwrite it.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
  }
  let base: AlertInboxDocument | undefined
  if (raw !== undefined) {
    try {
      base = normalizeDocument(JSON.parse(raw))
    } catch {
      return undefined
    }
    if (base === undefined) return undefined
  }
  // The state export is the fold's INPUT: absent or malformed reads as quiet
  // absence (面消失 ≠ 面变坏), the revive-health absence discipline.
  let state: ReviveV2StateDocument | undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(dshHomePath(REVIVE_V2_STATE_FILE), 'utf8'))
    if (isReviveStateDoc(parsed)) state = parsed
  } catch {
    state = undefined
  }
  // 信源 (改判 D): pull 型事实文档 —— absent/malformed reads as quiet absence
  // (面消失 ≠ 面变坏), the same discipline as the revive state export.
  let source: RestartAlertSourceDocument | undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(dshHomePath(RESTART_ALERT_SOURCE_FILE), 'utf8'))
    if (isRestartSourceDoc(parsed)) source = parsed
  } catch {
    source = undefined
  }
  // 第二信源 (reaper-retry-inbox-1207 leg ⑤): `<dsh-home>/reaper-alert-source.json`
  // — absent or malformed reads as quiet absence, the same discipline as the
  // restart source (面消失 ≠ 面变坏), never a throw.
  let reaperSource: ReaperAlertSourceDocument | undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(dshHomePath(REAPER_ALERT_SOURCE_FILE), 'utf8'))
    if (isReaperSourceDoc(parsed)) reaperSource = parsed
  } catch {
    reaperSource = undefined
  }
  // 第三信源 (shield-push-leg-1213 件②): `<dsh-home>/shield-alert-source.json`
  // — absent or malformed reads as quiet absence, the same discipline as the
  // restart/reaper sources (面消失 ≠ 面变坏), never a throw. The document's
  // `push.mode` is the 全量开关 (default `shadow`); this fold only ever reads it.
  let shieldSource: ShieldAlertSourceDocument | undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(dshHomePath(SHIELD_ALERT_SOURCE_FILE), 'utf8'))
    if (isShieldSourceDoc(parsed)) shieldSource = parsed
  } catch {
    shieldSource = undefined
  }
  // 修复工单信面 (期3): the SAME tick's repair-signal fold — the ledger keeps
  // its single reader (repair-signals.ts) and its quiet detach; an unwired
  // ledger skips the repair plane (面消失 ≠ 面变坏, never an auto-clear).
  const repairSignals = readRepairSignals(now)

  const result = foldAlertInbox(state, base, now, source, repairSignals, reaperSource, shieldSource)
  if (result === undefined) return undefined
  if (result.changed) {
    try {
      const temp = `${inboxPath}.tmp`
      writeFileSync(temp, `${JSON.stringify(result.doc)}\n`, 'utf8')
      renameSync(temp, inboxPath)
    } catch {
      // A failed write leaves duty reading the previous document (loudly
      // consistent with it); the badge keeps the fold's truth for this tick.
    }
  }
  // 影子期状态 (shield-push-leg-1213 件③): this fold's OWN consumption
  // reading — `records` = shield facts read, `pushes` = shield entries actually
  // delivered (恒 0 while the switch is not `full`), `mode` = the switch value.
  // Change-only on the payload (`at` excluded, inbox canonical-compare style),
  // so a live red episode does not rewrite it every tick; absent source = no
  // file at all (面消失 ≠ 面变坏), and a source never writes this document.
  if (shieldSource !== undefined) {
    const shield = readShieldFacts(shieldSource)
    const pushes = result.doc.entries.filter(
      entry => entry.cause === SHIELD_RED_CAUSE && entry.deliveredAt !== null,
    ).length
    writeShieldShadow(dshHomePath(SHIELD_PUSH_SHADOW_FILE), shield, pushes, now)
  }
  return reportOf(result.doc, now)
}

/**
 * Write `<dsh-home>/shield-push-shadow.json` (the fold's shadow reading),
 * temp + rename, ONLY when the payload flipped — an unchanged shadow costs no
 * write. A failed write is quiet: the reading is evidence for the acceptance,
 * never a duty breaker.
 */
function writeShieldShadow(
  path: string,
  reading: { records: number; lastAt: number; mode: string },
  pushes: number,
  now: number,
): void {
  let previous: ShieldPushShadowDocument | undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (isShieldPushShadowDoc(parsed)) previous = parsed
  } catch {
    previous = undefined
  }
  if (
    previous !== undefined
    && previous.schema === SHIELD_PUSH_SHADOW_SCHEMA
    && previous.records === reading.records
    && previous.pushes === pushes
    && previous.mode === reading.mode
  ) return
  try {
    const temp = `${path}.tmp`
    const doc: ShieldPushShadowDocument = {
      at: now,
      schema: SHIELD_PUSH_SHADOW_SCHEMA,
      records: reading.records,
      pushes,
      mode: reading.mode,
    }
    writeFileSync(temp, `${JSON.stringify(doc)}\n`, 'utf8')
    renameSync(temp, path)
  } catch {
    // quiet — evidence only, never a duty breaker
  }
}

/**
 * Shared write-side patch: read → apply → atomically rewrite ONLY on a content
 * flip; `false` when the document cannot be trusted or the entry is unknown.
 */
function patchEntry(
  entryId: string,
  inboxPath: string,
  apply: (entry: AlertInboxEntry, now: number) => AlertInboxEntry | undefined,
  now: number,
): boolean {
  let base: AlertInboxDocument
  try {
    const parsed: unknown = JSON.parse(readFileSync(inboxPath, 'utf8'))
    const normalized = normalizeDocument(parsed)
    if (normalized === undefined) return false
    base = normalized
  } catch {
    return false
  }
  // Existence is a pure id predicate over the base: checked up front so the
  // rewrite callback stays side-effect free (an unknown id writes nothing).
  if (!base.entries.some(entry => entry.id === entryId)) return false
  const entries = base.entries.map((entry) => {
    if (entry.id !== entryId) return entry
    return apply(entry, now) ?? entry
  })
  const next: AlertInboxDocument = { at: now, seen: base.seen, entries }
  // Already in the target state (idempotent re-ack) — no content flip, no write.
  if (canonicalPayload(next) === canonicalPayload(base)) return true
  try {
    const temp = `${inboxPath}.tmp`
    writeFileSync(temp, `${JSON.stringify(next)}\n`, 'utf8')
    renameSync(temp, inboxPath)
    return true
  } catch {
    return false
  }
}

/**
 * 人工确认 channel (§七: 标已读 → 转信箱归档，不物理删): the entry leaves the
 * badge count but stays readable in the archive with `heal = manual`.
 * @param entryId - family id (`fam-…`).
 * @param inboxPath - document location (injectable for tests); defaults to the DSH-home single source.
 * @param now - clock (injectable for tests).
 * @returns whether the entry was found and archived.
 */
export function acknowledgeAlert(
  entryId: string,
  inboxPath = dshHomePath(ALERT_INBOX_FILE),
  now = Date.now(),
): boolean {
  return patchEntry(entryId, inboxPath, (entry, at) => {
    // Already filed and read — idempotent no-op (never re-opens an archive).
    if (entry.archived && !entry.unread) return undefined
    return { ...entry, unread: false, archived: true, endedAt: at, heal: 'manual' }
  }, now)
}

/**
 * 人工【恢复】channel (改判 A/C): the entry returns to the unread column with
 * its body intact (结论不能删 — a backfilled `resolution` rides along). The
 * ONLY **human** way back into the red after 已读 (fold paths re-arm only on
 * NEW events — revive attempt / source-fact occurrence / repair signal after
 * the read, inbox-shield-split-1206 — never on mere persistence).
 * @param entryId - family id (`fam-…`).
 * @param inboxPath - document location (injectable for tests); defaults to the DSH-home single source.
 * @param now - clock (injectable for tests).
 * @returns whether the entry was found and restored (idempotent when already open).
 */
export function restoreAlert(
  entryId: string,
  inboxPath = dshHomePath(ALERT_INBOX_FILE),
  now = Date.now(),
): boolean {
  return patchEntry(entryId, inboxPath, (entry) => {
    if (!entry.archived && entry.unread) return undefined
    return { ...entry, unread: true, archived: false, endedAt: null, heal: null }
  }, now)
}

/**
 * 结论回填 (§七 行动面回路): the investigation writes its conclusion pointer,
 * the entry files itself out of the badge with the conclusion attached — the
 * conclusion lives in the archived entry forever (结论不能删).
 * @param entryId - family id (`fam-…`).
 * @param resolution - `{ at, ref, note? }`; `ref` points at the conclusion doc / board row.
 * @param inboxPath - document location (injectable for tests); defaults to the DSH-home single source.
 * @param now - clock (injectable for tests).
 * @returns whether the entry was found and backfilled.
 */
export function setAlertResolution(
  entryId: string,
  resolution: AlertInboxResolution,
  inboxPath = dshHomePath(ALERT_INBOX_FILE),
  now = Date.now(),
): boolean {
  if (typeof resolution.ref !== 'string' || resolution.ref === '') return false
  return patchEntry(entryId, inboxPath, entry => ({
    ...entry,
    resolution: { ...resolution, at: numberOr(resolution.at, now) },
    unread: false,
    archived: true,
    endedAt: now,
    heal: 'manual',
  }), now)
}

/**
 * Link an investigation session to an entry (§七 关联追查会话 id) so the next
 * reader sees which 追查会话 owns the conclusion.
 * @param entryId - family id (`fam-…`).
 * @param sessionId - the investigation session identity.
 * @param inboxPath - document location (injectable for tests); defaults to the DSH-home single source.
 * @param now - clock (injectable for tests).
 * @returns whether the entry was found and linked.
 */
export function linkInvestigationSession(
  entryId: string,
  sessionId: string,
  inboxPath = dshHomePath(ALERT_INBOX_FILE),
  now = Date.now(),
): boolean {
  if (sessionId === '') return false
  return patchEntry(entryId, inboxPath, entry => ({
    ...entry,
    investigationSessionId: sessionId,
  }), now)
}

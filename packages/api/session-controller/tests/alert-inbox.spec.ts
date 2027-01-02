/**
 * The alert-inbox write side (设计档 `session-revival-v2-alert-inbox-1116.md`
 * §七, alert-inbox-signal-face-1116): the fold clusters state-export flips
 * into event families ONCE (机检2: 168 attempts → 1 entry), folds the pull-型
 * restart/death source (改判 D), retires the AGE auto channels (改判 C: no
 * entry ever flips on its own for mere age) while new events auto-复亮
 * (inbox-shield-split-1206: revive attempt / source-fact occurrence / repair
 * signal landing after the read re-arm the entry; persistence alone never
 * does), and keeps the published counts equal to the file's
 * `unread && !archived` predicate (机检1 对账基准 — the
 * badge and duty read the same document). The action-face writers prove归档
 * ≠ 物理删 (机检3) and the `resolution` read/write loop (机检4).
 *
 * `rmSync` here is temp-directory cleanup for the injected `$DSH_HOME`
 * (the revive-health.spec fixture pattern), not an inbox delete path —
 * the inbox itself has zero deletion calls (机检3 greps the sources).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PROBE_RED_CAUSE,
  REAPER_FAIL_CAUSE,
  SHIELD_PUSH_SHADOW_FILE,
  SHIELD_PUSH_SHADOW_SCHEMA,
  SHIELD_RED_CAUSE,
  acknowledgeAlert,
  foldAlertInbox,
  linkInvestigationSession,
  readReaperFacts,
  restoreAlert,
  setAlertResolution,
  syncAlertInbox,
  type AlertInboxDocument,
  type ReviveV2StateDocument,
} from '../src/alert-inbox.ts'
import type { RepairSignalReport, RepairSignalWireEntry } from '../src/types.ts'

const stateOf = (sessions: Record<string, unknown>): ReviveV2StateDocument => ({ at: 1, sessions })

/** A stopped-session export: the §七 trigger source that delivers a family. */
function stoppedState(lastFailureAt: number, stopped = 'zero-cost-3strike'): ReviveV2StateDocument {
  return stateOf({
    'sess-1': {
      lastFailureAt,
      lastFailureForm: 'zero-token',
      lastFailureTokens: 100,
      stopped,
      lastSuccessAt: 0,
    },
  })
}

let home: string | undefined

function inboxPathOf(): string {
  return join(home ?? '', 'alert-inbox.json')
}

/** The persisted document as the writer leaves it (JSON round-trip read view). */
type InboxFile = { at: number; seen: Record<string, unknown>; entries: Record<string, unknown>[] }

function readInbox(): InboxFile {
  return JSON.parse(readFileSync(inboxPathOf(), 'utf8')) as InboxFile
}

afterEach(() => {
  vi.unstubAllEnvs()
  if (home !== undefined) rmSync(home, { recursive: true, force: true })
  home = undefined
})

describe('foldAlertInbox (写侧聚类 + 三通道, 设计档 §七)', () => {
  it('机检2: 168 条 attempt fixture → 1 条事件族 (写侧折出, 非展示层)', () => {
    const step = 5 * 60 * 1000
    let now = 1_700_000_000_000
    let base: AlertInboxDocument | undefined
    for (let i = 1; i <= 167; i += 1) {
      now += step
      const state = stateOf({
        'sess-1': { lastFailureAt: now, lastFailureForm: 'zero-token', lastFailureTokens: 100, stopped: null, lastSuccessAt: 0 },
      })
      const result = foldAlertInbox(state, base, now)
      expect(result).toBeDefined()
      base = result?.doc
    }
    // The 168th attempt carries the stop — §七 `stopped` 非空 = 清单条目触发源.
    now += step
    const final = foldAlertInbox(stoppedState(now), base, now)
    expect(final?.doc.entries).toHaveLength(1)
    const entry = final?.doc.entries[0]
    expect(entry?.attempts).toBe(168)
    expect(entry?.tokens).toBe(16_800)
    expect(entry?.cause).toBe('zero-token')
    expect(entry?.sessionIds).toEqual(['sess-1'])
    expect(entry?.unread).toBe(true)
    expect(entry?.escalated).toBe(false)
    expect(entry?.deliveredAt).toBe(now)
  })

  it('投递门槛: 没有 stopped 的失败只在内部聚类, 不进信箱 (瞬时无影响留日志)', () => {
    const step = 5 * 60 * 1000
    let now = 1_700_000_000_000
    let base: AlertInboxDocument | undefined
    for (let i = 1; i <= 3; i += 1) {
      now += step
      base = foldAlertInbox(
        stateOf({ 'sess-1': { lastFailureAt: now, lastFailureForm: 'zero-token', stopped: null, lastSuccessAt: 0 } }),
        base,
        now,
      )?.doc
    }
    expect(base?.entries).toHaveLength(1)
    expect(base?.entries[0]?.attempts).toBe(3)
    expect(base?.entries[0]?.unread).toBe(false)
    expect(base?.entries[0]?.deliveredAt).toBeNull()
  })

  it('改判 B 分类聚类: 同因跨时段合成一类（不再按时间窗开新族）; 异因各自一类', () => {
    const start = 1_700_000_000_000
    let base = foldAlertInbox(
      stateOf({ 'sess-1': { lastFailureAt: start, lastFailureForm: 'zero-token', stopped: null, lastSuccessAt: 0 } }),
      undefined,
      start,
    )?.doc
    // Same cause 7h later (> 旧 6h 窗) — 分类键下仍是同一类 (改判 B).
    base = foldAlertInbox(
      stateOf({ 'sess-1': { lastFailureAt: start + 7 * 60 * 60 * 1000, lastFailureForm: 'zero-token', stopped: null, lastSuccessAt: 0 } }),
      base,
      start + 7 * 60 * 60 * 1000,
    )?.doc
    // A different cause → its own class, even concurrently.
    base = foldAlertInbox(
      stateOf({
        'sess-1': { lastFailureAt: start + 7 * 60 * 60 * 1000, lastFailureForm: 'zero-token', stopped: null, lastSuccessAt: 0 },
        'sess-2': { lastFailureAt: start + 7 * 60 * 60 * 1000 + 60_000, lastFailureForm: 'spend-progress', stopped: 'progress-retry-failed', lastSuccessAt: 0 },
      }),
      base,
      start + 7 * 60 * 60 * 1000 + 60_000,
    )?.doc
    expect(base?.entries).toHaveLength(2)
    expect(base?.entries.map(entry => entry.cause).sort()).toEqual(['spend-progress', 'zero-token'])
    // 类内计数随再犯刷新、lastAt 浮顶 (改判 B: 排序即热度).
    const family = base?.entries.find(entry => entry.cause === 'zero-token')
    expect(family?.attempts).toBe(2)
    expect(family?.lastAt).toBe(start + 7 * 60 * 60 * 1000)
  })

  it('入族口径修订（裁定 D + 甲案，#revive-fail-drift）: 非停摆 spend-progress 不入族, 停摆才入族恰计一次', () => {
    const start = 1_700_000_000_000
    // ① 进度死亡但会话未停摆 → 不产生信箱事件（复活已生效, 只走分诊补试）。
    let base = foldAlertInbox(
      stateOf({ 'sess-1': { lastFailureAt: start, lastFailureForm: 'spend-progress', stopped: null, lastSuccessAt: 0 } }),
      undefined,
      start,
    )?.doc
    expect(base?.entries).toHaveLength(0)
    // ② 同会话再次进度死亡且已停摆（progress-retry-failed, §三「停在原地 + 清单」）
    //    → 入族恰一次（水位推进只计停摆事件）。
    base = foldAlertInbox(
      stateOf({ 'sess-1': { lastFailureAt: start + 60_000, lastFailureForm: 'spend-progress', stopped: 'progress-retry-failed', lastSuccessAt: 0 } }),
      base,
      start + 60_000,
    )?.doc
    expect(base?.entries).toHaveLength(1)
    expect(base?.entries[0]?.cause).toBe('spend-progress')
    expect(base?.entries[0]?.attempts).toBe(1)
    expect(base?.entries[0]?.tokens).toBe(0)
    // ③ 其余形态不受修订影响: zero-token 非停摆照常入族（既有聚类口径）。
    base = foldAlertInbox(
      stateOf({ 'sess-2': { lastFailureAt: start + 120_000, lastFailureForm: 'zero-token', stopped: null, lastSuccessAt: 0 } }),
      base,
      start + 120_000,
    )?.doc
    expect(base?.entries).toHaveLength(2)
    expect(base?.entries.map(entry => entry.cause).sort()).toEqual(['spend-progress', 'zero-token'])
  })

  it('改判 C: 会话复活完成 turn 不再自动归档——红由人工已读才消（条目体永在）', () => {
    const start = 1_700_000_000_000
    const delivered = foldAlertInbox(stoppedState(start), undefined, start)?.doc
    expect(delivered?.entries[0]?.unread).toBe(true)
    const recovered = foldAlertInbox(
      stateOf({ 'sess-1': { lastFailureAt: start, lastFailureForm: 'zero-token', stopped: null, lastSuccessAt: start + 5_000 } }),
      delivered,
      start + 6_000,
    )?.doc
    expect(recovered?.entries).toHaveLength(1)
    const entry = recovered?.entries[0]
    expect(entry?.archived).toBe(false)
    expect(entry?.unread).toBe(true)
    expect(entry?.heal).toBeNull()
    expect(entry?.endedAt).toBeNull()
  })

  it('改判 C: 接力完成同样不自动归档——heal 只由人工通道写', () => {
    const start = 1_700_000_000_000
    const delivered = foldAlertInbox(stoppedState(start), undefined, start)?.doc
    const recovered = foldAlertInbox(
      stateOf({
        'sess-1': { lastFailureAt: start, lastFailureForm: 'zero-token', stopped: 'zero-cost-3strike', lastSuccessAt: 0, relaySessionId: 'relay-9' },
        'relay-9': { lastSuccessAt: start + 5_000, stopped: null },
      }),
      delivered,
      start + 6_000,
    )?.doc
    expect(recovered?.entries[0]?.archived).toBe(false)
    expect(recovered?.entries[0]?.heal).toBeNull()
  })

  it('改判 C: 超时不再升级——escalated 恒 false、条目不消失（红只归已读/恢复）', () => {
    const start = 1_700_000_000_000
    const delivered = foldAlertInbox(stoppedState(start), undefined, start)?.doc
    const late = foldAlertInbox(undefined, delivered, start + 3 * 60 * 60 * 1000)?.doc
    expect(late?.entries).toHaveLength(1)
    expect(late?.entries[0]?.unread).toBe(true)
    expect(late?.entries[0]?.escalated).toBe(false)
    const later = foldAlertInbox(undefined, late, start + 30 * 60 * 60 * 1000)?.doc
    expect(later?.entries[0]?.escalated).toBe(false)
    expect(later?.entries[0]?.archived).toBe(false)
  })

  it('探针持续红: probeRedAlarmed 置位一次 → 探针族出生即投递', () => {
    const start = 1_700_000_000_000
    const result = foldAlertInbox(
      stateOf({ 'sess-1': { probe: 'red', probeRedSince: start, probeRedAlarmed: true, stopped: null, lastFailureAt: 0, lastSuccessAt: 0 } }),
      undefined,
      start,
    )?.doc
    expect(result?.entries).toHaveLength(1)
    expect(result?.entries[0]?.cause).toBe(PROBE_RED_CAUSE)
    expect(result?.entries[0]?.unread).toBe(true)
    // Re-alarmed ticks do not stack events (the watermark eats the rise).
    const again = foldAlertInbox(
      stateOf({ 'sess-1': { probe: 'red', probeRedSince: start, probeRedAlarmed: true, stopped: null, lastFailureAt: 0, lastSuccessAt: 0 } }),
      result,
      start + 60_000,
    )?.doc
    expect(again?.entries).toHaveLength(1)
    expect(again?.entries[0]?.attempts).toBe(1)
  })

  it('双输入缺席 → undefined (安静, 永不判坏)', () => {
    expect(foldAlertInbox(undefined, undefined, 1)).toBeUndefined()
  })
})

describe('syncAlertInbox (读写 + change-only + 对账基准)', () => {
  it('机检1 数据层: report.unread = 文件内 unread&&!archived 计数 (徽标数同源)', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-'))
    vi.stubEnv('DSH_HOME', home)
    const start = 1_700_000_000_000
    writeFileSync(join(home, 'session-revive-v2-state.json'), JSON.stringify(stoppedState(start)), 'utf8')
    const report = syncAlertInbox(start)
    expect(report).toBeDefined()
    const doc = readInbox()
    const unread = doc.entries.filter(entry => entry.unread === true && entry.archived !== true).length
    expect(report?.unread).toBe(unread)
    expect(report?.unread).toBe(1)
    expect(report?.escalated).toBe(0)
    expect(report?.total).toBe(1)
  })

  it('安静缺席: 两文件皆无 → undefined 且不落盘; 仅状态在场 → 白0 报告', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-'))
    vi.stubEnv('DSH_HOME', home)
    expect(syncAlertInbox(1)).toBeUndefined()
    expect(existsSync(inboxPathOf())).toBe(false)
    writeFileSync(join(home, 'session-revive-v2-state.json'), JSON.stringify({ at: 1, sessions: {} }), 'utf8')
    expect(syncAlertInbox(2)).toEqual({ at: 0, unread: 0, escalated: 0, total: 0, entries: [] })
    // Nothing flipped — change-only writes nothing.
    expect(existsSync(inboxPathOf())).toBe(false)
  })

  it('change-only: 状态不翻转 → 第二次 sync 零重写 (文件逐字节不动)', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-'))
    vi.stubEnv('DSH_HOME', home)
    writeFileSync(join(home, 'session-revive-v2-state.json'), JSON.stringify(stoppedState(1_700_000_000_000)), 'utf8')
    syncAlertInbox(1_700_000_000_000)
    const raw = readFileSync(inboxPathOf(), 'utf8')
    syncAlertInbox(1_700_000_600_000)
    expect(readFileSync(inboxPathOf(), 'utf8')).toBe(raw)
  })

  it('清单读失败: 损坏文档 → undefined 且零覆盖 (结论不能删, clobber guard)', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-'))
    vi.stubEnv('DSH_HOME', home)
    writeFileSync(inboxPathOf(), 'not-json{{', 'utf8')
    writeFileSync(join(home, 'session-revive-v2-state.json'), JSON.stringify(stoppedState(1_700_000_000_000)), 'utf8')
    expect(syncAlertInbox(1_700_000_000_000)).toBeUndefined()
    expect(readFileSync(inboxPathOf(), 'utf8')).toBe('not-json{{')
  })

  it('状态缺席但清单在场: 徽标仍报数 (人工通道不依赖状态导出)', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-'))
    vi.stubEnv('DSH_HOME', home)
    const start = 1_700_000_000_000
    writeFileSync(join(home, 'session-revive-v2-state.json'), JSON.stringify(stoppedState(start)), 'utf8')
    syncAlertInbox(start)
    rmSync(join(home, 'session-revive-v2-state.json'))
    expect(syncAlertInbox(start + 60_000)?.unread).toBe(1)
  })

  it('改判 G 读侧: report.entries 发布详情字段 (起止/次数/tokens/会话数/heal/escalated/resolution)', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-'))
    vi.stubEnv('DSH_HOME', home)
    const start = 1_700_000_000_000
    writeFileSync(join(home, 'session-revive-v2-state.json'), JSON.stringify(stoppedState(start)), 'utf8')
    const report = syncAlertInbox(start)
    const view = report?.entries[0]
    expect(view).toBeDefined()
    // 起止: first attempt stamp; the open family's止 is null (freezes at archive).
    expect(view?.startedAt).toBe(start)
    expect(view?.endedAt).toBeNull()
    // 处置与消耗: the same facts the document holds — read side only, writer untouched.
    expect(view?.attempts).toBe(1)
    expect(view?.tokens).toBe(100)
    expect(view?.sessionCount).toBe(1)
    // 自愈 / 升级 / 结论回填: null-or-default while unresolved.
    expect(view?.heal).toBeNull()
    expect(view?.escalated).toBe(false)
    expect(view?.resolution).toBeNull()
    // 投递戳 (readside-1231 缺口② 丙裁定): 发布面带上文档已持有的 deliveredAt —
    // Recent 列表靠它过滤「未投递不进列表」; 读侧扩字段, 写者形状不动.
    expect(view?.deliveredAt).toBe(start)
    // The six-field baseline stays intact (改判 A/B shapes ride along).
    expect(view?.id).toBeDefined()
    expect(view?.cause).toBe('zero-token')
    expect(view?.count).toBe(1)
    expect(view?.unread).toBe(true)
    expect(view?.archived).toBe(false)
    expect(typeof view?.lastAt).toBe('number')
  })

  it('readside② 丙 读侧: 未投递族 report.entries 发布 deliveredAt=null (Recent 过滤依据, 分支A内部族)', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-'))
    vi.stubEnv('DSH_HOME', home)
    const start = 1_700_000_000_000
    // 没有 stopped 的失败 = 只聚类不投递 (投递门槛设计, 分支 A) — 发布面必须
    // 如实带 null, Recent 才滤得掉 (缺了字段 = 过滤静默放行 = 缺口②回潮).
    writeFileSync(
      join(home, 'session-revive-v2-state.json'),
      JSON.stringify(stateOf({ 'sess-1': { lastFailureAt: start, lastFailureForm: 'zero-token', lastFailureTokens: 100, stopped: null, lastSuccessAt: 0 } })),
      'utf8',
    )
    const report = syncAlertInbox(start)
    expect(report?.entries).toHaveLength(1)
    expect(report?.entries[0]?.deliveredAt).toBeNull()
    expect(report?.entries[0]?.unread).toBe(false)
    expect(report?.unread).toBe(0) // 未投递不亮红信封 (徽标计数同源照旧)
  })

  it('readside① Q7乙 写侧+读侧: 复活族 recentAts 登记+按 fold 时刻剪枝 → count24h = 窗口内次数; 源事实族 = attempts', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-q7b-'))
    vi.stubEnv('DSH_HOME', home)
    const start = 1_700_000_000_000
    // 第一次失败: 族出生, 窗口索引 = [start] → count24h = 1, 与族累计同值.
    writeFileSync(join(home, 'session-revive-v2-state.json'), JSON.stringify(stoppedState(start)), 'utf8')
    const first = syncAlertInbox(start)?.entries[0]
    expect(first?.count).toBe(1)
    expect(first?.count24h).toBe(1)
    // 25h 后第二次失败: attempts 累计 2; 第一次已出窗 (fold 按 now 剪枝) → count24h = 1 不是 2.
    const later = start + 25 * 3_600_000
    writeFileSync(join(home, 'session-revive-v2-state.json'), JSON.stringify(stoppedState(later)), 'utf8')
    const second = syncAlertInbox(later)?.entries[0]
    expect(second?.count).toBe(2)
    expect(second?.count24h).toBe(1)
    // 窗内再失败一次 → 窗口内恰 2 次 (族累计照旧涨到 3 —— 两个口径各走各的).
    const third = later + 60 * 60 * 1000
    writeFileSync(join(home, 'session-revive-v2-state.json'), JSON.stringify(stoppedState(third)), 'utf8')
    const recent = syncAlertInbox(third)?.entries[0]
    expect(recent?.count).toBe(3)
    expect(recent?.count24h).toBe(2)
    // 源事实族 (sessionIds 空): attempts 本就是窗口读数 (rle24 刷新) → count24h = attempts.
    writeFileSync(join(home, 'restart-alert-source.json'), JSON.stringify({
      at: third, schema: 'restart-alert-source/1',
      facts: { 'restart-no-reason': { lastAt: third, count24h: 5, rle24: 3 } },
    }), 'utf8')
    const report = syncAlertInbox(third)
    const source = report?.entries.find(entry => entry.cause === 'restart-no-reason')
    expect(source?.count).toBe(3)
    expect(source?.count24h).toBe(3)
  })
})

describe('三通道写侧 API (人工确认 + 结论回填, §七 行动面回路)', () => {
  /** Materialize a delivered entry and return its family id. */
  function deliveredId(): string {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-'))
    vi.stubEnv('DSH_HOME', home)
    const start = 1_700_000_000_000
    writeFileSync(join(home, 'session-revive-v2-state.json'), JSON.stringify(stoppedState(start)), 'utf8')
    syncAlertInbox(start)
    const id = readInbox().entries[0]?.id
    expect(typeof id).toBe('string')
    return id as string
  }

  it('机检3: acknowledge → 转归档不物理删, 条目仍可读, 且幂等零重写', () => {
    const id = deliveredId()
    const before = readFileSync(inboxPathOf(), 'utf8')
    expect(acknowledgeAlert(id)).toBe(true)
    const doc = readInbox()
    expect(doc.entries).toHaveLength(1)
    expect(doc.entries[0]).toMatchObject({ id, unread: false, archived: true, heal: 'manual' })
    // The entry leaves the badge count but stays in the archive (history kept).
    expect(syncAlertInbox(1_700_000_060_000)?.unread).toBe(0)
    expect(syncAlertInbox(1_700_000_060_000)?.total).toBe(1)
    // Idempotent re-ack: true, and no content flip → no rewrite.
    const afterFirst = readFileSync(inboxPathOf(), 'utf8')
    expect(acknowledgeAlert(id, inboxPathOf(), 1_700_000_120_000)).toBe(true)
    expect(readFileSync(inboxPathOf(), 'utf8')).toBe(afterFirst)
    expect(before).not.toBe(afterFirst)
    // A persistent `stopped` in the state export must NOT resurrect the filing.
    expect(syncAlertInbox(1_700_000_180_000)?.unread).toBe(0)
  })

  it('机检4: resolution 读写测例 — 写入可读、后续 fold 不丢、追查会话拿到结构化字段', () => {
    const id = deliveredId()
    expect(setAlertResolution(id, {
      at: 1_700_000_050_000,
      ref: 'content/tech/ai/dsh/revive-incident-1117.md',
      note: '根因 = provider 5xx 连跳',
    })).toBe(true)
    const doc = readInbox()
    expect(doc.entries[0]).toMatchObject({
      id,
      unread: false,
      archived: true,
      heal: 'manual',
      resolution: {
        at: 1_700_000_050_000,
        ref: 'content/tech/ai/dsh/revive-incident-1117.md',
        note: '根因 = provider 5xx 连跳',
      },
    })
    // The next fold (state export still stopped) must not clobber the backfill.
    syncAlertInbox(1_700_000_060_000)
    expect(readInbox().entries[0]?.resolution).toMatchObject({ ref: 'content/tech/ai/dsh/revive-incident-1117.md' })
    // …and an empty ref is refused rather than filed as a fake conclusion.
    expect(setAlertResolution(id, { at: 1, ref: '' })).toBe(false)
    expect(readInbox().entries[0]?.resolution).toMatchObject({ ref: 'content/tech/ai/dsh/revive-incident-1117.md' })
  })

  it('关联追查会话 id: link 写入可读; 未知 id / 未知文档 → false 零写', () => {
    const id = deliveredId()
    expect(linkInvestigationSession(id, 'inv-session-7')).toBe(true)
    expect(readInbox().entries[0]?.investigationSessionId).toBe('inv-session-7')
    expect(linkInvestigationSession('fam-nope', 'inv-session-8')).toBe(false)
    expect(acknowledgeAlert('fam-nope')).toBe(false)
    // Untrusted document (corrupt) → the writers refuse instead of clobbering.
    writeFileSync(inboxPathOf(), 'corrupt', 'utf8')
    expect(acknowledgeAlert(id)).toBe(false)
    expect(readFileSync(inboxPathOf(), 'utf8')).toBe('corrupt')
  })
})

describe('信源接入 (改判 D, restart-alert-source) + 人工两动作 (改判 C)', () => {
  const fact = (lastAt: number, extra: Record<string, unknown> = {}) => ({
    at: lastAt, schema: 'restart-alert-source/1',
    facts: { 'restart-no-reason': { lastAt, count24h: 5, rle24: 3, ...extra } },
  })

  it('信源事实 → 分类条目出生即未读（sessionIds 空、计数 = rle24）', () => {
    const at = 1_700_000_000_000
    const doc = foldAlertInbox(undefined, undefined, at, fact(at))?.doc
    const entry = doc?.entries[0]
    expect(doc?.entries).toHaveLength(1)
    expect(entry?.cause).toBe('restart-no-reason')
    expect(entry?.unread).toBe(true)
    expect(entry?.archived).toBe(false)
    expect(entry?.sessionIds).toEqual([])
    expect(entry?.attempts).toBe(3) // rle24 优先于 count24h（信源契约）
    expect(entry?.lastAt).toBe(at)
  })

  it('新发生自动复亮: 已读之后 fact 再现（lastAt > endedAt）→ unread 翻回（inbox-shield-split-1206）', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-src-'))
    vi.stubEnv('DSH_HOME', home)
    const at = 1_700_000_000_000
    let doc = foldAlertInbox(undefined, undefined, at, fact(at))?.doc
    writeFileSync(inboxPathOf(), `${JSON.stringify(doc)}
`, 'utf8')
    const id = doc?.entries[0]?.id as string
    expect(acknowledgeAlert(id, inboxPathOf(), at + 1)).toBe(true)
    doc = JSON.parse(readFileSync(inboxPathOf(), 'utf8')) as AlertInboxDocument
    expect(doc.entries[0]?.unread).toBe(false)

    // 新发生：lastAt 落在已读时刻（at+1）之后 → 自动复亮，浮顶与计数照常刷新.
    const later = at + 60 * 60 * 1000
    doc = foldAlertInbox(undefined, doc, later, fact(later, { rle24: 7 }))?.doc
    expect(doc?.entries).toHaveLength(1)
    expect(doc?.entries[0]?.lastAt).toBe(later)
    expect(doc?.entries[0]?.attempts).toBe(7)
    expect(doc?.entries[0]?.unread).toBe(true)
    expect(doc?.entries[0]?.archived).toBe(false)
    expect(doc?.entries[0]?.endedAt).toBeNull()
    expect(doc?.entries[0]?.heal).toBeNull()
  })

  it('同一发生持续不骚扰: fact 的 lastAt ≤ 已读时刻 → 保持已读，人工恢复仍可用', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-src-'))
    vi.stubEnv('DSH_HOME', home)
    const at = 1_700_000_000_000
    let doc = foldAlertInbox(undefined, undefined, at, fact(at))?.doc
    writeFileSync(inboxPathOf(), `${JSON.stringify(doc)}
`, 'utf8')
    const id = doc?.entries[0]?.id as string
    // 人读后同一发生仍在（lastAt=at ≤ 已读时刻）：只刷 body，红不回翻.
    const readAt = at + 60 * 60 * 1000
    expect(acknowledgeAlert(id, inboxPathOf(), readAt)).toBe(true)
    doc = JSON.parse(readFileSync(inboxPathOf(), 'utf8')) as AlertInboxDocument
    doc = foldAlertInbox(undefined, doc, readAt + 60_000, fact(at, { rle24: 7 }))?.doc
    expect(doc?.entries).toHaveLength(1)
    expect(doc?.entries[0]?.unread).toBe(false)
    expect(doc?.entries[0]?.archived).toBe(true)
    expect(doc?.entries[0]?.attempts).toBe(7) // body 照刷（计数 = 本窗读数）

    // 恢复 = 人工通道：翻回未读、退出归档位、条目体（含结论）原样.
    expect(restoreAlert(id, inboxPathOf(), readAt + 120_000)).toBe(true)
    const restored = JSON.parse(readFileSync(inboxPathOf(), 'utf8')) as AlertInboxDocument
    expect(restored.entries[0]).toMatchObject({ id, unread: true, archived: false, endedAt: null })
  })

  it('信源缺席 = 安静（fold 只靠 base 也成立），事实只进不删', () => {
    const at = 1_700_000_000_000
    const withFact = foldAlertInbox(undefined, undefined, at, fact(at))?.doc
    const after = foldAlertInbox(undefined, withFact, at + 3_600_000)?.doc // source undefined
    expect(after?.entries).toHaveLength(1)
    expect(after?.entries[0]?.lastAt).toBe(at)
  })

  it('report.entries = 两栏并集（未读全量 ∪ 24h 内含已读），lastAt 逆序', () => {
    home = mkdtempSync(join(tmpdir(), 'inbox-view-'))
    vi.stubEnv('DSH_HOME', home)
    {
      const now = 1_700_000_000_000
      writeFileSync(join(home, 'restart-alert-source.json'), JSON.stringify({
        at: now, schema: 'restart-alert-source/1',
        facts: {
          'restart-storm': { lastAt: now - 60_000, count24h: 6 },
          'host-death-unknown': { lastAt: now - 25 * 60 * 60 * 1000, count24h: 1 }, // 滑出 24h 窗
        },
      }), 'utf8')
      const report = syncAlertInbox(now)
      expect(report?.unread).toBe(2)
      const causes = report?.entries.map(entry => entry.cause) ?? []
      // 左栏 = 未读全量，不受 24h 窗约束（25h 前的未读照样在）.
      expect(causes).toContain('restart-storm')
      expect(causes).toContain('host-death-unknown')
      const stamps = report?.entries.map(entry => entry.lastAt) ?? []
      expect([...stamps].sort((a, b) => b - a)).toEqual(stamps)
      // 已读但仍在 24h 内 → 退出未读栏、留在右栏（误点不丢）.
      const storm = report?.entries.find(entry => entry.cause === 'restart-storm')
      acknowledgeAlert(storm?.id as string, inboxPathOf(), now)
      const after = syncAlertInbox(now)
      expect(after?.unread).toBe(1)
      expect((after?.entries ?? []).map(entry => entry.cause)).toContain('restart-storm')
      // 已读且滑出 24h → 两栏皆无（视图窗不截存储，数据层仍可找回）.
      const old = report?.entries.find(entry => entry.cause === 'host-death-unknown')
      acknowledgeAlert(old?.id as string, inboxPathOf(), now)
      const slid = syncAlertInbox(now)
      expect(slid?.unread).toBe(0)
      expect((slid?.entries ?? []).map(entry => entry.cause)).not.toContain('host-death-unknown')
    }
  })
})

// --- 修复工单信封 (期3, auto-repair-impl-1201): the repair-signal ledger
// rides the fold as its fifth input — 触发 (signal → open entry), 携带
// (count/last-hit refresh, change-only), 出清 (a PRESENT ledger without the
// signal → auto-file, 客观恢复自动消 — the scoped 改判 C/D exception).
describe('修复工单信封 (期3): ledger-backed entries + 客观恢复自动消', () => {
  const NOW = 1_700_000_000_000

  /** A repair report over the given rows (counters derived, like the real fold). */
  const repairReport = (rows: readonly RepairSignalWireEntry[]): RepairSignalReport => ({
    repairing: rows.filter(row => row.state === 'repairing').length,
    queued: rows.filter(row => row.state === 'queued').length,
    unmanaged: rows.filter(row => row.state === 'unmanaged').length,
    oldestMin: 0,
    entries: rows,
  })

  const repairingRow: RepairSignalWireEntry = {
    source: 'linked-build:dsh-web:env/abc123',
    state: 'repairing',
    alarm: 'env is not recognized',
    sessionId: 'session-repair-1',
    lastSeen: NOW - 60_000,
  }

  it('触发: a live signal opens ONE delivered unread category entry (attempts = 类内计数)', () => {
    const result = foldAlertInbox(undefined, undefined, NOW, undefined, repairReport([
      repairingRow,
      { ...repairingRow, source: 'linked-build:deepseek-harness:code/def456' },
    ]))
    expect(result).toBeDefined()
    expect(result?.changed).toBe(true)
    expect(result?.doc.entries).toHaveLength(1)
    const entry = result?.doc.entries[0]
    expect(entry?.cause).toBe('build-repair-repairing')
    expect(entry?.unread).toBe(true)
    expect(entry?.archived).toBe(false)
    expect(entry?.deliveredAt).toBe(NOW)
    expect(entry?.attempts).toBe(2)
    // Empty on purpose: a condition row, never a session family (no cross-talk
    // with deliverFamily's session lookup).
    expect(entry?.sessionIds).toEqual([])
    expect(entry?.lastAt).toBe(NOW - 60_000)
  })

  it('携带: re-observation refreshes lastAt/attempts in place; an identical tick writes nothing (change-only)', () => {
    const first = foldAlertInbox(undefined, undefined, NOW, undefined, repairReport([repairingRow]))?.doc
    const again = foldAlertInbox(undefined, first, NOW + 15_000, undefined, repairReport([repairingRow]))
    expect(again?.changed).toBe(false)
    const newer = foldAlertInbox(undefined, first, NOW + 30_000, undefined, repairReport([
      { ...repairingRow, lastSeen: NOW - 30_000 },
    ]))
    expect(newer?.changed).toBe(true)
    expect(newer?.doc.entries[0]?.lastAt).toBe(NOW - 30_000)
    expect(newer?.doc.entries[0]?.attempts).toBe(1)
  })

  it('出清: a PRESENT ledger without the signal auto-files the entry (客观恢复自动消, heal=auto)', () => {
    const open = foldAlertInbox(undefined, undefined, NOW, undefined, repairReport([repairingRow]))?.doc
    expect(open?.entries[0]?.archived).toBe(false)
    const cleared = foldAlertInbox(undefined, open, NOW + 60_000, undefined, repairReport([]))
    expect(cleared?.changed).toBe(true)
    const filed = cleared?.doc.entries[0]
    expect(filed?.archived).toBe(true)
    expect(filed?.unread).toBe(false) // leaves the badge count
    expect(filed?.heal).toBe('auto')
    expect(filed?.endedAt).toBe(NOW + 60_000)
    expect(filed?.cause).toBe('build-repair-repairing')
    // Idempotent: the next tick over the same still-empty ledger writes nothing.
    const stable = foldAlertInbox(undefined, cleared?.doc, NOW + 75_000, undefined, repairReport([]))
    expect(stable?.changed).toBe(false)
  })

  it('面消失 ≠ 面变坏: an absent ledger (fifth input undefined) never clears an open entry', () => {
    const open = foldAlertInbox(undefined, undefined, NOW, undefined, repairReport([repairingRow]))?.doc
    const missing = foldAlertInbox(undefined, open, NOW + 60_000)
    expect(missing?.changed).toBe(false)
    expect(missing?.doc.entries[0]?.archived).toBe(false)
    expect(missing?.doc.entries[0]?.unread).toBe(true)
  })

  it('复发再红: a machine-filed entry re-arms when the signal returns (the exception\'s other direction)', () => {
    const open = foldAlertInbox(undefined, undefined, NOW, undefined, repairReport([repairingRow]))?.doc
    const cleared = foldAlertInbox(undefined, open, NOW + 60_000, undefined, repairReport([]))?.doc
    expect(cleared?.entries[0]?.heal).toBe('auto')
    const back = foldAlertInbox(undefined, cleared, NOW + 120_000, undefined, repairReport([repairingRow]))
    const entry = back?.doc.entries[0]
    expect(entry?.archived).toBe(false)
    expect(entry?.unread).toBe(true)
    expect(entry?.heal).toBeNull()
    expect(entry?.endedAt).toBeNull()
    expect(entry?.resolution).toBeNull()
  })

  it('同一信号持续不骚扰: heal=manual 条目在 firstSeen ≤ 已读时刻时保持已读（改判 D 例外·反例面）', () => {
    const open = foldAlertInbox(undefined, undefined, NOW, undefined, repairReport([repairingRow]))?.doc
    expect(open).toBeDefined()
    // The exact shape acknowledgeAlert leaves behind (human read → filed manual).
    const read: AlertInboxDocument = {
      at: open?.at ?? 0,
      seen: open?.seen ?? {},
      entries: (open?.entries ?? []).map(entry => ({
        ...entry,
        unread: false,
        archived: true,
        endedAt: NOW + 1_000,
        heal: 'manual',
      })),
    }
    // 同一信号：firstSeen（NOW-60_000）在已读时刻（NOW+1_000）之前 → 只刷 body.
    const withSignal = foldAlertInbox(undefined, read, NOW + 60_000, undefined, repairReport([
      { ...repairingRow, firstSeen: NOW - 60_000, lastSeen: NOW },
    ]))
    const entry = withSignal?.doc.entries[0]
    expect(entry?.archived).toBe(true)
    expect(entry?.unread).toBe(false)
    expect(entry?.heal).toBe('manual') // 持续不复亮——骚扰面反例
    expect(entry?.attempts).toBe(1) // …but the body still refreshes
  })

  it('新信号自动复亮: firstSeen > 已读时刻 → heal=manual 条目翻回未读（inbox-shield-split-1206）', () => {
    const open = foldAlertInbox(undefined, undefined, NOW, undefined, repairReport([repairingRow]))?.doc
    const read: AlertInboxDocument = {
      at: open?.at ?? 0,
      seen: open?.seen ?? {},
      entries: (open?.entries ?? []).map(entry => ({
        ...entry,
        unread: false,
        archived: true,
        endedAt: NOW + 1_000,
        heal: 'manual',
      })),
    }
    // 新信号：firstSeen（NOW+30_000）晚于已读时刻（NOW+1_000）→ 自动复亮.
    const withNew = foldAlertInbox(undefined, read, NOW + 60_000, undefined, repairReport([
      { ...repairingRow, firstSeen: NOW + 30_000, lastSeen: NOW + 30_000 },
    ]))
    const entry = withNew?.doc.entries[0]
    expect(withNew?.changed).toBe(true)
    expect(entry?.unread).toBe(true)
    expect(entry?.archived).toBe(false)
    expect(entry?.endedAt).toBeNull()
    expect(entry?.heal).toBeNull()
    expect(entry?.lastAt).toBe(NOW + 30_000)
  })

  it('态随账走: the cause follows the READ-time state — a demoted row files under unmanaged', () => {
    const queued = foldAlertInbox(undefined, undefined, NOW, undefined, repairReport([
      { source: 'linked-build:dsh-web:code/def456', state: 'queued', lastSeen: NOW - 60_000 },
    ]))
    expect(queued?.doc.entries[0]?.cause).toBe('build-repair-queued')
    // Next read demotes it (30-min timeout): queued files out, unmanaged files in.
    const demoted = foldAlertInbox(undefined, queued?.doc, NOW + 60_000, undefined, repairReport([
      { source: 'linked-build:dsh-web:code/def456', state: 'unmanaged', lastSeen: NOW },
    ]))
    const marks = demoted?.doc.entries.map(entry => `${entry.cause}:${entry.archived}:${entry.unread}`) ?? []
    expect(marks).toContain('build-repair-queued:true:false')
    expect(marks).toContain('build-repair-unmanaged:false:true')
  })

  it('同步腿: the sweep reads the SAME ledger and delivers the envelope (single writer: this fold only)', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-'))
    vi.stubEnv('DSH_HOME', home)
    writeFileSync(join(home, 'repair-signal-ledger.json'), JSON.stringify({
      version: 1,
      signals: [{
        id: 's1',
        source: 'linked-build:dsh-web:env/abc123',
        state: 'repairing',
        firstSeen: new Date(NOW - 60_000).toISOString(),
        lastSeen: new Date(NOW).toISOString(),
        alarm: 'env is not recognized',
      }],
    }), 'utf8')
    const report = syncAlertInbox(NOW)
    expect(report?.unread).toBe(1)
    expect(readInbox().entries[0]?.cause).toBe('build-repair-repairing')
    expect(readInbox().entries[0]?.unread).toBe(true)
    // 出清: m-note removed the signal from the SAME ledger — the next tick
    // auto-files the envelope entry (the box's only writer is this fold).
    writeFileSync(join(home, 'repair-signal-ledger.json'), JSON.stringify({ version: 1, signals: [] }), 'utf8')
    const after = syncAlertInbox(NOW + 60_000)
    expect(after?.unread).toBe(0)
    expect(readInbox().entries[0]?.archived).toBe(true)
    expect(readInbox().entries[0]?.heal).toBe('auto')
  })
})

// --- reaper 三轮失败信源 (reaper-retry-inbox-1207 leg ⑤): the m-note
// worktree-reaper writes `reaper-alert-source.json` only after 3 failed retry
// rounds; the fold reads it as one more pull input and delivers ONE aggregated
// `worktree-reaper-fail` category entry (per-tree facts collapse — a badge
// cause must be a static human name, never a path).
describe('reaper 信源接线 (reaper-retry-inbox-1207): reaper-alert-source → 单条聚合类目', () => {
  const NOW = 1_700_000_000_000

  /** The m-note writer's document shape over the given per-tree facts. */
  const reaperDoc = (facts: Record<string, { lastAt: number; attempts?: number }>) => ({
    at: NOW,
    schema: 'reaper-alert-source/1',
    facts,
  })

  it('信源缺席 → 不产 worktree-reaper-fail 条目（安静，永不判坏）', () => {
    const withState = foldAlertInbox(
      stateOf({ 'sess-1': { lastFailureAt: NOW, lastFailureForm: 'zero-token', stopped: null, lastSuccessAt: 0 } }),
      undefined,
      NOW,
    )
    expect(withState?.doc.entries).toHaveLength(1)
    expect(withState?.doc.entries.some(entry => entry.cause === REAPER_FAIL_CAUSE)).toBe(false)
    // 六个输入全缺席 → 仍然安静 undefined（新输入不破坏既有静默契约）.
    expect(foldAlertInbox(undefined, undefined, NOW, undefined, undefined, undefined)).toBeUndefined()
  })

  it('三棵树的事实 → 恰好 1 条聚合条目 (attempts=3, lastAt=最大, sessionIds 空, 出生即未读)', () => {
    const source = reaperDoc({
      'd:\\tech\\m-note\\.wt\\some-wt': { lastAt: NOW - 3_000, attempts: 3 },
      'd:\\tech\\m-note\\.wt\\other-wt': { lastAt: NOW - 2_000, attempts: 3 },
      'd:\\tech\\m-note\\.wt\\third-wt': { lastAt: NOW - 1_000, attempts: 3 },
    })
    const result = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, source)
    expect(result?.changed).toBe(true)
    expect(result?.doc.entries).toHaveLength(1)
    const entry = result?.doc.entries[0]
    expect(entry?.cause).toBe(REAPER_FAIL_CAUSE)
    expect(entry?.attempts).toBe(3)
    expect(entry?.lastAt).toBe(NOW - 1_000)
    expect(entry?.sessionIds).toEqual([])
    expect(entry?.unread).toBe(true)
    expect(entry?.archived).toBe(false)
  })

  it('第二跳同源 + 更晚 now 不重复——一个 cause 永远只有一条 open 条目', () => {
    const source = reaperDoc({
      'd:\\tech\\m-note\\.wt\\a': { lastAt: NOW - 1_000, attempts: 3 },
      'd:\\tech\\m-note\\.wt\\b': { lastAt: NOW - 500, attempts: 3 },
      'd:\\tech\\m-note\\.wt\\c': { lastAt: NOW, attempts: 3 },
    })
    const first = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, source)
    expect(first?.doc.entries).toHaveLength(1)
    const second = foldAlertInbox(undefined, first?.doc, NOW + 60_000, undefined, undefined, source)
    expect(second?.doc.entries).toHaveLength(1)
    expect(second?.doc.entries[0]?.cause).toBe(REAPER_FAIL_CAUSE)
    expect(second?.doc.entries[0]?.attempts).toBe(3)
    expect(second?.doc.entries[0]?.lastAt).toBe(NOW)
    expect(second?.doc.entries[0]?.unread).toBe(true)
    // 同源同读数 → 零内容翻转 (change-only 不重写).
    expect(second?.changed).toBe(false)
  })

  it('容忍读: lastAt <= 0 的事实被忽略；全部无效 → 零条目', () => {
    const source = reaperDoc({
      'd:\\tech\\m-note\\.wt\\good': { lastAt: NOW },
      'd:\\tech\\m-note\\.wt\\also-good': { lastAt: NOW - 1_000 },
      'd:\\tech\\m-note\\.wt\\zero': { lastAt: 0 },
      'd:\\tech\\m-note\\.wt\\negative': { lastAt: -1 },
    })
    const result = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, source)
    expect(result?.doc.entries).toHaveLength(1)
    expect(result?.doc.entries[0]?.attempts).toBe(2) // 只数 lastAt > 0 的两条
    expect(result?.doc.entries[0]?.lastAt).toBe(NOW)
    const allInvalid = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, reaperDoc({
      'd:\\tech\\m-note\\.wt\\zero': { lastAt: 0 },
      'd:\\tech\\m-note\\.wt\\negative': { lastAt: -1 },
    }))
    expect(allInvalid?.doc.entries).toHaveLength(0)
    expect(allInvalid?.changed).toBe(false)
  })

  it('同步腿: the sweep reads <dsh-home>/reaper-alert-source.json and folds it (single writer)', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-reaper-'))
    vi.stubEnv('DSH_HOME', home)
    writeFileSync(join(home, 'reaper-alert-source.json'), JSON.stringify({
      at: NOW,
      schema: 'reaper-alert-source/1',
      facts: {
        // path 指真实在场目录（reaper-alert-truth-1221 已删树过滤后，假 path 会被
        // 判为已删不计数）——只改夹具数据，断言语义零改。
        'd:\\tech\\m-note\\.wt\\some-wt': {
          path: home, phase: 'scan', reason: 'TimeoutExpired: git status',
          attempts: 3, lastAt: NOW - 60_000,
        },
        'd:\\tech\\m-note\\.wt\\other-wt': {
          path: tmpdir(), phase: 'commit', reason: 'TimeoutExpired: git commit',
          attempts: 3, lastAt: NOW,
        },
      },
    }), 'utf8')
    const report = syncAlertInbox(NOW)
    expect(report?.unread).toBe(1)
    const doc = readInbox()
    expect(doc.entries).toHaveLength(1)
    expect(doc.entries[0]).toMatchObject({
      cause: 'worktree-reaper-fail',
      attempts: 2,
      lastAt: NOW,
      unread: true,
      archived: false,
    })
    expect(doc.entries[0]?.sessionIds).toEqual([])
    // 损坏的第二信源 → 安静缺席：绝不 throw，既有条目原样保留.
    writeFileSync(join(home, 'reaper-alert-source.json'), 'not-json{{', 'utf8')
    expect(syncAlertInbox(NOW + 60_000)).toBeDefined()
    expect(readInbox().entries[0]?.cause).toBe('worktree-reaper-fail')
  })
})

// --- 分腿呈现 + 已删树兜底 (reaper-alert-truth-1221; 裁定 = q-reaper-loss-presentation-3
// 「安静不亮」): kind=loss (客观常态) 安静、kind=fail (三轮真失败) 照报、path 目录
// 已消失的 fact 不计数 (写侧 prune 回收的读时兜底) ---
describe('reaper 分腿 (reaper-alert-truth-1221): loss 安静 / fail 照报 / 已删树不计数', () => {
  const NOW = 1_700_000_000_000

  it('loss-only 信源（kind=loss，客观常态）→ 不产 worktree-reaper-fail、零条目（安静不亮）', () => {
    const source = {
      at: NOW,
      schema: 'reaper-alert-source/1',
      facts: {
        'd:\\tech\\m-note\\.wt\\loss-a': {
          path: process.cwd(), phase: 'loss', reason: 'session-archived-loss:dirty',
          attempts: 1, lastAt: NOW - 2_000, kind: 'loss',
        },
        'd:\\tech\\m-note\\.wt\\loss-b': {
          path: process.cwd(), phase: 'loss',
          reason: 'session-archived-loss:ungraduated:progress.md',
          attempts: 1, lastAt: NOW, kind: 'loss',
        },
      },
    }
    const result = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, source)
    const entries = result?.doc.entries ?? []
    expect(entries.some(entry => entry.cause === REAPER_FAIL_CAUSE)).toBe(false)
    expect(entries).toHaveLength(0)
    expect(result?.changed).toBe(false)
  })

  it('legacy loss 事实（无 kind、phase=loss）同样安静——tolerant 推断升级即生效', () => {
    const source = {
      at: NOW,
      schema: 'reaper-alert-source/1',
      facts: {
        'd:\\tech\\m-note\\.wt\\legacy-loss': {
          path: process.cwd(), phase: 'loss', reason: 'session-archived-loss:dirty',
          attempts: 1, lastAt: NOW,
        },
      },
    }
    const result = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, source)
    expect(result?.doc.entries ?? []).toHaveLength(0)
  })

  it('fail 信源（三轮腿形状 kind=fail）→ 仍产 worktree-reaper-fail（count/lastAt 如实）+ 文案三轮语义', () => {
    const source = {
      at: NOW,
      schema: 'reaper-alert-source/1',
      facts: {
        'd:\\tech\\m-note\\.wt\\fail-a': {
          path: process.cwd(), phase: 'execute', reason: 'TimeoutExpired: git status',
          attempts: 3, lastAt: NOW - 500, kind: 'fail',
        },
        'd:\\tech\\m-note\\.wt\\fail-b': {
          path: process.cwd(), phase: 'validate', reason: 'TimeoutExpired: git commit',
          attempts: 3, lastAt: NOW, kind: 'fail',
        },
      },
    }
    const result = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, source)
    const entry = result?.doc.entries.find(e => e.cause === REAPER_FAIL_CAUSE)
    expect(entry).toBeDefined()
    expect(entry?.attempts).toBe(2)
    expect(entry?.lastAt).toBe(NOW)
    expect(entry?.sessionIds).toEqual([])
    expect(entry?.unread).toBe(true)
    // 文案三轮语义：locales 既有 zh/en 键原样在场（与机检③「既有键零删改」同一读数面）
    const localesSrc = readFileSync(
      fileURLToPath(new URL('../../../client/ui-workspace/src/client/locales.ts', import.meta.url)),
      'utf8',
    )
    expect(localesSrc).toContain("'alertInbox.cause.worktree-reaper-fail': 'worktree 收割失败·三轮未过'")
    expect(localesSrc).toContain("'alertInbox.cause.worktree-reaper-fail': 'Worktree reaper failed · three rounds'")
  })

  it('已删树 fact（path 目录已消失）→ 不计数；全删 → 零条目（写侧回收的读时兜底）', () => {
    const gone = join(tmpdir(), `reaper-alert-truth-gone-${NOW}`)
    expect(existsSync(gone)).toBe(false)
    const source = {
      at: NOW,
      schema: 'reaper-alert-source/1',
      facts: {
        'd:\\tech\\m-note\\.wt\\gone': {
          path: gone, phase: 'execute', reason: 'TimeoutExpired: git status',
          attempts: 3, lastAt: NOW, kind: 'fail',
        },
        'd:\\tech\\m-note\\.wt\\still-here': {
          path: process.cwd(), phase: 'execute', reason: 'TimeoutExpired: git status',
          attempts: 3, lastAt: NOW - 1_000, kind: 'fail',
        },
      },
    }
    const result = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, source)
    const entry = result?.doc.entries.find(e => e.cause === REAPER_FAIL_CAUSE)
    expect(entry?.attempts).toBe(1) // 只数在场的那棵
    expect(entry?.lastAt).toBe(NOW - 1_000)
    const allGone = {
      at: NOW,
      schema: 'reaper-alert-source/1',
      facts: {
        'd:\\tech\\m-note\\.wt\\gone-2': {
          path: gone, phase: 'execute', reason: 'TimeoutExpired: git status',
          attempts: 3, lastAt: NOW, kind: 'fail',
        },
      },
    }
    const none = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, allGone)
    expect(none?.doc.entries ?? []).toHaveLength(0)
  })
})

describe('红灯推送腿信源接线 (shield-push-leg-1213): shield-alert-source → 影子期门控', () => {
  const NOW = 1_700_000_000_000
  const FIRST_SEEN_AT = NOW - 510 * 60_000

  /** The m-note writer's document shape over the given episode facts. */
  const shieldDoc = (
    facts: Record<string, Record<string, unknown>>,
    mode: string | undefined = 'shadow',
  ) => ({
    at: NOW,
    schema: 'shield-alert-source/1',
    ...(mode === undefined ? {} : { push: { mode, thresholdMin: null } }),
    facts,
  })

  /** One red episode fact (first-seen age, 母单简报 §五). */
  const episodeFact = (lastAt = FIRST_SEEN_AT, ageMin = 510) => ({
    firstSeen: '2026-12-13 13:40:00',
    lastAt,
    ageMin,
    kind: 'main-dirty',
    target: 'm-note',
    entries: 1,
  })

  const redFact = { 'main-dirty-episode:m-note': episodeFact() }

  it('影子期（mode=shadow）读到事实但零投递——推送计数恒 0', () => {
    const result = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, undefined,
      shieldDoc(redFact))
    expect(result).toBeDefined()
    expect(result?.doc.entries).toHaveLength(0)
    expect(result?.changed).toBe(false)
  })

  it('信源缺席 → 不产 shield-red 条目；七输入全缺席仍 undefined（静默契约不破）', () => {
    const withState = foldAlertInbox(
      stateOf({ 'sess-1': { lastFailureAt: NOW, lastFailureForm: 'zero-token', stopped: null, lastSuccessAt: 0 } }),
      undefined,
      NOW,
    )
    expect(withState?.doc.entries).toHaveLength(1)
    expect(withState?.doc.entries.some(entry => entry.cause === SHIELD_RED_CAUSE)).toBe(false)
    expect(foldAlertInbox(undefined, undefined, NOW, undefined, undefined, undefined, undefined))
      .toBeUndefined()
  })

  it('mode=full → 恰 1 条 shield-red 聚合条目（attempts=records、lastAt=最新首见、出生即未读）', () => {
    const source = shieldDoc({
      'main-dirty-episode:m-note': episodeFact(FIRST_SEEN_AT, 510),
      'tmp-episode:m-note': episodeFact(NOW - 60_000, 60),
    }, 'full')
    const result = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, undefined, source)
    expect(result?.doc.entries).toHaveLength(1)
    const entry = result?.doc.entries[0]
    expect(entry?.cause).toBe(SHIELD_RED_CAUSE)
    expect(entry?.attempts).toBe(2)
    expect(entry?.lastAt).toBe(NOW - 60_000)
    expect(entry?.sessionIds).toEqual([])
    expect(entry?.unread).toBe(true)
    expect(entry?.archived).toBe(false)
  })

  it('fail-closed: 缺 push / 坏 mode / facts 空 → 一律零投递', () => {
    // 缺 push 键（不是 mode=undefined：helper 的默认参数会把它填回 'shadow'）
    const noPush = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, undefined,
      { at: NOW, schema: 'shield-alert-source/1', facts: redFact })
    expect(noPush?.doc.entries).toHaveLength(0)
    const badMode = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, undefined,
      shieldDoc(redFact, 'yes-please'))
    expect(badMode?.doc.entries).toHaveLength(0)
    const emptyFacts = foldAlertInbox(undefined, undefined, NOW, undefined, undefined, undefined,
      shieldDoc({}, 'full'))
    expect(emptyFacts?.doc.entries).toHaveLength(0)
  })

  it('同步腿·影子期: 读源 → shield-push-shadow.json 落 records/pushes/mode（双端读数），箱不动', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-shield-'))
    vi.stubEnv('DSH_HOME', home)
    writeFileSync(join(home, 'shield-alert-source.json'),
      JSON.stringify(shieldDoc(redFact)), 'utf8')
    const report = syncAlertInbox(NOW)
    expect(report?.unread).toBe(0)
    const shadow = JSON.parse(readFileSync(join(home, SHIELD_PUSH_SHADOW_FILE), 'utf8')) as {
      schema: string
      records: number
      pushes: number
      mode: string
    }
    expect(shadow).toMatchObject({
      schema: SHIELD_PUSH_SHADOW_SCHEMA,
      records: 1,
      pushes: 0,
      mode: 'shadow',
    })
    // 影子期零投递 → 箱从未被创建（changed=false），也就没有 shield-red 条目.
    expect(existsSync(inboxPathOf())).toBe(false)
    // 同读数复跑 → change-only：shadow 的 at 不被时钟刷写.
    syncAlertInbox(NOW + 60_000)
    const again = JSON.parse(readFileSync(join(home, SHIELD_PUSH_SHADOW_FILE), 'utf8')) as { at: number }
    expect(again.at).toBe(NOW)
    // 损坏的信源 → 安静缺席：不 throw、箱仍不建（推送恒 0）；面消失 ≠ 面变坏，
    // 无其他输入时整条 fold 安静 undefined.
    writeFileSync(join(home, 'shield-alert-source.json'), 'not-json{{', 'utf8')
    expect(syncAlertInbox(NOW + 120_000)).toBeUndefined()
    expect(existsSync(inboxPathOf())).toBe(false)
  })

  it('同步腿·全量（夹具，仅证开关有效）: mode=full → 条目投递且 shadow pushes=1', () => {
    home = mkdtempSync(join(tmpdir(), 'alert-inbox-shield-full-'))
    vi.stubEnv('DSH_HOME', home)
    writeFileSync(join(home, 'shield-alert-source.json'),
      JSON.stringify(shieldDoc(redFact, 'full')), 'utf8')
    const report = syncAlertInbox(NOW)
    expect(report?.unread).toBe(1)
    const doc = readInbox()
    expect(doc.entries.some(entry => entry.cause === SHIELD_RED_CAUSE)).toBe(true)
    const shadow = JSON.parse(readFileSync(join(home, SHIELD_PUSH_SHADOW_FILE), 'utf8')) as {
      records: number
      pushes: number
      mode: string
    }
    expect(shadow).toMatchObject({ records: 1, pushes: 1, mode: 'full' })
  })
})

// --- existsSync 短 TTL 缓存 (栈B alert-inbox 降载, archive-verdict-hotspot-1226)：
// 命中期内复用读数（不重复 stat），过期重 stat —— 「已删树 fact 不计数」的读时兜底
// 检测延迟 ≤ EXISTS_SYNC_TTL_MS（30s），兜底语义不回归 ---
describe('reaper existsSync TTL 缓存 (栈B 降载): TTL 内结果稳定 / 过期后重新探测', () => {
  const NOW = 1_700_000_000_000

  afterEach(() => {
    vi.useRealTimers()
  })

  it('TTL 内同 path 结果稳定（缓存命中，不重复 stat）；TTL 过期后重新探测 → 已删树不再计数', () => {
    // 只 fake Date：existsCached 的时钟就是 Date.now()，其余计时器保持真实。
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const dir = mkdtempSync(join(tmpdir(), 'alert-inbox-exists-ttl-'))
    const source = {
      at: NOW,
      schema: 'reaper-alert-source/1',
      facts: {
        'd:\\tech\\m-note\\.wt\\ttl-tree': {
          path: dir, phase: 'execute', reason: 'TimeoutExpired: git status',
          attempts: 3, lastAt: NOW, kind: 'fail',
        },
      },
    }
    // ① 在场 → 计数（首见真 stat，写入缓存）。
    expect(readReaperFacts(source)).toEqual([{ lastAt: NOW, count: 1, kind: 'fail' }])
    // 树被删但仍在 TTL 内 → 命中缓存，读数稳定（≤30s 检测延迟的行为面；
    // 若实现成「每次直读 existsSync」，此处会立刻变 [] 而判红）。
    rmSync(dir, { recursive: true, force: true })
    expect(readReaperFacts(source)).toEqual([{ lastAt: NOW, count: 1, kind: 'fail' }])
    // ② TTL 过期 → 重新 stat → 已删树不计数（读时兜底语义不回归，兜底没被缓存废掉）。
    vi.setSystemTime(NOW + 30_000)
    expect(readReaperFacts(source)).toEqual([])
  })
})

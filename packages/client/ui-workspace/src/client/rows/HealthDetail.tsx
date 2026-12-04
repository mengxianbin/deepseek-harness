/**
 * The 安康位 detail body — FIVE sections in ONE surface (批2
 * duty-shield-b2-1103, ruling `shield-entry-ruling` A案 淡绿常驻可点:
 * 一个入口多段内容): 会话对账 (the three-invariant difference detail) above
 * 值守清单 (the duty ledger's rows) above 自动路由 (the controller's meter-
 * poll verdict, 2026-11-04 ruling) above 复活机制 (the selflearn revival
 * mechanism's five-fact verdict, 拍板⑭⑮) above 修复信号 (the m-note
 * repair-signal mirror line, 三态账 + 盾挂 segment 4 — read-only counts, and
 * since 期3 (auto-repair-impl-1202) one rendered row per ledger signal with
 * 无人管 rows lit 「需人工」, never an alarm). Shared verbatim by the header
 * shield popover and the queue alarm row, so both entrances expand the same
 * segments (step3 §3.3/§5.2 duty extension).
 *
 * 三态纪律 (清单档 §6.3, 警报经济学 archive-seal-light 2026-11-02): healthy
 * items are HIDDEN behind the summary counts (健康隐藏 — nothing to act on),
 * 有意停用 renders grey with its tag and never lights, failed renders red
 * with the collector's per-item reasons (逐项明细). The autoRoute,
 * reviveHealth and repairSignals planes are optional (absent = plugin not
 * wired → quiet line, never broken); a failing poll renders red WITH its raw
 * error and streak age, a red revive bundle with its raw fact tokens — the
 * detail is the on-demand investigation surface, so even a transient miss
 * shows here even though it never sets any ambient alarm. The repairSignals
 * mirror reddens its own line when 无人管 > 0 — and since 期3 each 无人管
 * ROW lights red with its 「需人工」tag — and NOTHING else: it is
 * display-only and feeds no broken verdict anywhere.
 */
import type { SessionHealthState } from '@deepseek-ai/dsh-client-ui-session/client'
import type { WorkspaceBrowserProps } from '../contract/slots.ts'
import { formatAgeSec } from '../format-age.ts'
import type { WorkspaceKey } from '../locales.ts'
import css from './HealthDetail.module.css'

type DetailTranslate = WorkspaceBrowserProps['t']
type HealthReport = SessionHealthState['report']

/** One broken invariant as the detail names it (derived from the wire report). */
type HealthInvariant = NonNullable<HealthReport>['issues'][number]['invariant']

/** The invariant labels this surface's language table carries. */
const INVARIANT_KEYS = {
  'total-partition': 'health.invariant.totalPartition',
  unclassified: 'health.invariant.unclassified',
  unreadable: 'health.invariant.unreadable',
} as const satisfies Record<HealthInvariant, WorkspaceKey>

/** The repair-signal state labels this surface's language table carries (盾逐行三态, 期3). */
const REPAIR_STATE_KEYS = {
  repairing: 'health.repairSignals.state.repairing',
  queued: 'health.repairSignals.state.queued',
  unmanaged: 'health.repairSignals.state.unmanaged',
} as const satisfies Record<'repairing' | 'queued' | 'unmanaged', WorkspaceKey>

/**
 * Render the five-section detail over one wire report.
 * @param report - the sweep's audit (duty, autoRoute, reviveHealth and repairSignals folds); `undefined` until first frame lands.
 * @param t - the workspace namespace translator.
 * @returns the sessions + duty + autoRoute + revive + repairSignals sections as one fragment.
 */
export function HealthDetail({ report, t }: { report: HealthReport; t: DetailTranslate }) {
  const duty = report?.duty
  const autoRoute = report?.autoRoute
  const revive = report?.reviveHealth
  const repairSignals = report?.repairSignals
  const failed = duty?.items.filter(item => item.status === 'failed') ?? []
  const disabled = duty?.items.filter(item => item.status === 'disabled') ?? []
  return (
    <>
      <section className={css.section} data-health-section="sessions">
        <div className={css.sectionTitle}>{t('health.section.sessions')}</div>
        {report === undefined
          ? <div className={css.quiet}>{t('health.detail.awaiting')}</div>
          : report.issues.length === 0
            ? <div className={css.quiet}>{t('health.detail.balanced')}</div>
            : report.issues.map(issue => (
              <div key={issue.invariant} className={css.issue} data-health-invariant={issue.invariant}>
                <span className={css.issueLabel}>{t(INVARIANT_KEYS[issue.invariant])}</span>
                <span className={css.issueSessions}>
                  {issue.sessionIds.length === 0 ? '—' : issue.sessionIds.join(', ')}
                </span>
              </div>
            ))}
      </section>
      <section className={css.section} data-health-section="duty">
        <div className={css.sectionTitle}>{t('health.section.duty')}</div>
        {duty === undefined
          ? <div className={css.quiet}>{t('health.duty.unwired')}</div>
          : (
            <>
              <div className={css.dutySummary} data-duty-summary="">
                {t('health.duty.summary', {
                  total: duty.counts.total,
                  healthy: duty.counts.healthy,
                  disabled: duty.counts.disabled,
                  failed: duty.counts.failed,
                })}
              </div>
              {!duty.fresh && (
                <div className={css.dutyUntrusted} data-duty-untrusted="">
                  {t('health.duty.untrusted', { s: formatAgeSec(duty.ageSec ?? 0) })}
                </div>
              )}
              {/* 睡眠豁免（duty-sleep-gap-1126）：原始年龄超线但睡眠窗已扣减、
                  实际 fresh —— 灰标只提示「名义龄 + 已豁免」，不亮红。
                  与上方红支互斥（sleepExempt ⇒ fresh）。 */}
              {duty.sleepExempt === true && (
                <div className={css.dutySleepExempt} data-duty-sleep-exempt="">
                  {t('health.duty.sleepExempt', {
                    s: formatAgeSec(duty.ageSec ?? 0),
                    sleep: formatAgeSec(duty.sleepOverlapSec ?? 0),
                  })}
                </div>
              )}
              {/* failed = 红 + 逐项明细 (collector reasons, untranslated by policy). */}
              {failed.map(item => (
                <div key={item.id} className={css.dutyFailed} data-duty-item="failed">
                  <span className={css.dutyItemName}>{item.id}</span>
                  {item.cadenceLabel !== undefined && (
                    <span className={css.dutyItemCadence}>{item.cadenceLabel}</span>
                  )}
                  <span className={css.dutyItemReasons}>
                    {item.reasons.length === 0 ? '—' : item.reasons.join('；')}
                  </span>
                </div>
              ))}
              {/* 有意停用 = 灰不亮: rendered for completeness, never a lamp. */}
              {disabled.map(item => (
                <div key={item.id} className={css.dutyDisabled} data-duty-item="disabled">
                  <span className={css.dutyItemName}>{item.id}</span>
                  {item.cadenceLabel !== undefined && (
                    <span className={css.dutyItemCadence}>{item.cadenceLabel}</span>
                  )}
                  <span className={css.dutyItemTag}>{t('health.duty.disabledTag')}</span>
                </div>
              ))}
              {/* healthy items stay HIDDEN behind the summary counts (健康隐藏). */}
            </>
          )}
      </section>
      {/* 2026-11-04 ruling: the controller's meter-poll verdict. Optional
          plane — absent reads "not wired" (quiet, never broken); a miss
          renders red with its raw error and streak age, sustained or not,
          because THIS surface is the on-demand investigation, not an alarm. */}
      <section className={css.section} data-health-section="autoRoute">
        <div className={css.sectionTitle}>{t('health.section.autoRoute')}</div>
        {autoRoute === undefined
          ? <div className={css.quiet}>{t('health.autoRoute.unwired')}</div>
          : autoRoute.ok
            ? <div className={css.quiet}>{t('health.autoRoute.ok')}</div>
            : (
              <div className={css.dutyFailed} data-auto-route="failing">
                <span className={css.dutyItemName}>
                  {t('health.autoRoute.failing', { s: formatAgeSec(autoRoute.failingForSec ?? 0) })}
                </span>
                {autoRoute.sustained && (
                  <span className={css.dutyItemTag}>{t('health.autoRoute.sustainedTag')}</span>
                )}
                {/* Controller error text, untranslated by policy (collector language, like duty reasons). */}
                <span className={css.dutyItemReasons}>{autoRoute.error ?? '—'}</span>
              </div>
            )}
      </section>
      {/* 拍板⑭⑮: the selflearn revival mechanism's five-fact verdict. The
          writer stamps ONLY on a fact flip (change-only), so presence/parse
          is the whole freshness story — absent reads 「未接线」 (quiet, never
          broken); a red bundle lists its raw fact tokens (mode / status /
          breaker / halted / active), untranslated like duty reasons. */}
      <section className={css.section} data-health-section="reviveHealth">
        <div className={css.sectionTitle}>{t('health.section.revive')}</div>
        {revive === undefined
          ? <div className={css.quiet}>{t('health.revive.unwired')}</div>
          : revive.ok
            ? <div className={css.quiet}>{t('health.revive.ok')}</div>
            : (
              <div className={css.dutyFailed} data-revive-health="failing">
                <span className={css.dutyItemName}>{t('health.revive.failing')}</span>
                <span className={css.dutyItemReasons}>{revive.failed.join(', ') || '—'}</span>
              </div>
            )}
      </section>
      {/* 三态账 + 盾挂 (segment 4): the m-note repair-signal ledger as a
          READ-ONLY mirror line — the sweep folds its three counters beside
          duty/autoRoute/reviveHealth on the SAME tick (no new timer), and
          this section only displays them. It never feeds the shield's broken
          verdict nor the queue-alert row: a mirror can count, never alarm.
          Absent = the writer has not published the ledger → quiet 「未接线」,
          never broken (optional plane, like autoRoute/reviveHealth). */}
      <section className={css.section} data-health-section="repairSignals">
        <div className={css.sectionTitle}>{t('health.repairSignals.title')}</div>
        {repairSignals === undefined
          ? <div className={css.quiet}>{t('health.repairSignals.unwired')}</div>
          : (
            <>
              <div
                className={repairSignals.unmanaged > 0 ? css.dutyUntrusted : css.dutySummary}
                data-repair-signals={repairSignals.unmanaged > 0 ? 'unmanaged' : 'ok'}
              >
                {t('health.repairSignals.line', {
                  repairing: repairSignals.repairing,
                  queued: repairSignals.queued,
                  unmanaged: repairSignals.unmanaged,
                  oldest: repairSignals.oldestMin,
                })}
              </div>
              {/* 盾逐行三态 (期3, auto-repair-impl-1201): one row per ledger
                  signal — state label localized, source/alarm/sessionId raw
                  (collector language, untranslated by policy like duty
                  reasons), age from the wire's lastSeen. 无人管 rows reuse
                  the single red notice class + 「需人工」tag; this section is
                  still display-only and feeds no broken verdict. */}
              {repairSignals.entries.map((entry, index) => (
                <div
                  key={`${entry.source}-${index}`}
                  className={entry.state === 'unmanaged' ? css.dutyUntrusted : css.dutySummary}
                  data-repair-signal={entry.state}
                >
                  <span className={css.dutyItemName}>{t(REPAIR_STATE_KEYS[entry.state])}</span>
                  {entry.state === 'unmanaged' && (
                    <span className={css.dutyItemTag}>{t('health.repairSignals.needsHuman')}</span>
                  )}
                  <span className={css.dutyItemReasons}>{entry.source}</span>
                  {entry.alarm !== undefined && (
                    <span className={css.dutyItemReasons}>{entry.alarm}</span>
                  )}
                  {entry.sessionId !== undefined && (
                    <span className={css.dutyItemCadence}>{entry.sessionId}</span>
                  )}
                  {entry.lastSeen !== undefined && (
                    <span className={css.dutyItemCadence}>
                      {formatAgeSec((Date.now() - entry.lastSeen) / 1000)}
                    </span>
                  )}
                </div>
              ))}
            </>
          )}
      </section>
    </>
  )
}

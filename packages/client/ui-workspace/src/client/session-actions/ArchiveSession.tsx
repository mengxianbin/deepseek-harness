/**
 * The archive action: a `sidebar.workspaces.session.menu.item` row and a
 * `sidebar.workspaces.session.row.action` button over one injected behavior,
 * plus the `shell.overlay` dialog that confirms stopping a Session's running
 * work before archiving it — and, since FORK archive-seal-gate-ui-1028, the
 * seal confirmation an unsealed Session raises: its status line in human
 * wording, the 30-day auto-delete countdown copy, and the optional
 * force-archive reason field (empty submits; the server normalizes it).
 * Since archive-seal-criteria-1205 the confirmation also renders the rule
 * tool's expected/actual table whenever the seal-check payload carries one
 * (falling back to the single status line when it does not) and the reason
 * field grows with its content instead of clipping at one line.
 * The same entries restore an archived row; the notice a successful archive
 * raises and the diagnostics for Host rejections live in the injected
 * callbacks, not here.
 *
 * The archive managed档 row button retired with session-row-redesign-1202
 * §七 face②: the档位 is being收编 into the freeze tiers, so the row keeps
 * the archive verb alone (§九④ 托管字形 ⚙ 已收编 into dsh-web's tri-state
 * button).
 */
import { useEffect, useRef, useState } from 'react'
import type { SessionActivity, SessionActivityItem } from '@deepseek-ai/dsh-api-workspace-controller/client'
// Type-only: the family keys each provider merges; a key this program did not compile takes the generic line.
import type {} from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-jobs/view'
import type {} from '@deepseek-ai/dsh-schedule/client'
import type {} from '@deepseek-ai/dsh-subagent/client'
import {
  Button, IconArchiveOutlineRegular, IconUnarchiveOutlineRegular,
  Modal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ArchiveSessionInjected, SessionArchiveConfirmInjected, SessionArchiveConfirmProps, SessionArchiveConfirmRequest,
  SessionRowActionProps,
} from '../contract/slots.ts'
import { isStaleSeal, type FourTupleDim, type SealCriterion, type SealReadings, type SessionSealInfo } from './seal.ts'
import css from '../rows/Rows.module.css'
import browserCss from '../rows/WorkspaceBrowser.module.css'

/**
 * Hover button (order 100): archive, or restore an archived row. Absent while the Session's access
 * snapshot excludes that toggle.
 * @param props - owner share, the access Hook, and the archive share.
 * @returns the button, or nothing when the caller may not toggle this Session's archival.
 */
export function ArchiveSessionRowButton({
  sessionId, useArchived, useSessionAccess, archiveSession, unarchiveSession, t,
}: SessionRowActionProps<ArchiveSessionInjected>) {
  const archived = useArchived(set => set.has(sessionId))
  const allowed = useSessionAccess(sessionId, archived ? 'workspace/unarchiveSession' : 'workspace/archiveSession')
  if (!allowed) return null
  return (
    <Tooltip label={t(archived ? 'actions.unarchive' : 'actions.archive')} side="bottom" align="end" delayMs={500} portal>
      <button
        type="button"
        className={css.iconButton}
        aria-label={t(archived ? 'menu.unarchiveSession' : 'menu.archiveSession')}
        onClick={() => { (archived ? unarchiveSession : archiveSession)(sessionId) }}
      >
        {archived ? <IconUnarchiveOutlineRegular size={14} /> : <IconArchiveOutlineRegular size={14} />}
      </button>
    </Tooltip>
  )
}

/**
 * The `shell.overlay` entry: nothing while no confirmation is pending,
 * otherwise one dialog per request (keyed by the Session). Confirming asks
 * the Host to stop the listed work and archive; cancelling leaves the
 * Session running and visible. FORK archive-seal-gate-ui-1028: a request the
 * seal gate raised carries its verdict, and the dialog renders the seal
 * confirmation copy (status line, 30-day countdown, optional reason).
 * @param props - the request hook, its settlement, the stop-and-archive hop, and the locale seat.
 * @returns the open dialog, or null.
 */
export function SessionArchiveConfirmDialog({
  useArchiveRequest, settleSessionArchive, stopAndArchiveSession, t,
}: SessionArchiveConfirmProps) {
  const request = useArchiveRequest(pending => pending)
  if (request === null) return null
  return (
    <ArchiveConfirmForm
      key={request.sessionId}
      request={request}
      stopAndArchiveSession={stopAndArchiveSession}
      onSettle={settleSessionArchive}
      t={t}
    />
  )
}

/** One request's dialog: in-flight and error state die with it. */
function ArchiveConfirmForm({ request, stopAndArchiveSession, onSettle, t }: {
  request: SessionArchiveConfirmRequest
  stopAndArchiveSession: SessionArchiveConfirmInjected['stopAndArchiveSession']
  onSettle: () => void
  t: SessionArchiveConfirmProps['t']
}) {
  const [archiving, setArchiving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const reasonRef = useRef<HTMLTextAreaElement | null>(null)
  // FORK archive-seal-gate-ui-1028: a red seal verdict runs the seal copy and
  // the optional reason field; a stale verdict (raised through the refusal
  // path) keeps the plain stop-and-archive copy and adds only its status line.
  const seal = request.seal
  const criteria = seal?.criteria
  const forced = seal !== undefined && !isStaleSeal(seal)
  // archive-dialog-detail-1230: the red confirmation leads with one plain
  // headline and the four-dim list; the legacy status line only speaks when
  // neither of them is explaining the row (timeout rows keep it).
  const showHeadline = forced && seal?.verdict === 'UNSEALED'
  const showDims = forced && seal?.readings !== undefined
  // The reason field grows to its content (archive-seal-criteria-1205): the
  // force reason outgrew one line long before it outgrew the dialog, and a
  // clipped field hides exactly the text the operator is reviewing.
  useEffect(() => { growReasonField(reasonRef.current) }, [reason])
  const close = () => {
    if (archiving) return
    onSettle()
  }
  const confirm = () => {
    setArchiving(true)
    setError(null)
    const hop = seal === undefined
      ? stopAndArchiveSession(request.sessionId)
      : stopAndArchiveSession(
        request.sessionId,
        forced && reason.trim() !== '' ? { seal, reason: reason.trim() } : { seal },
      )
    hop.then(() => {
      setArchiving(false)
      onSettle()
    }).catch((failure: unknown) => {
      setArchiving(false)
      setError(failure instanceof Error ? failure.message : String(failure))
    })
  }
  // The criteria table outgrew the window long before it outgrew the card
  // (2026-12-06 receipt): the content column owns the scroll, so the header and
  // the footer's actions stay reachable while the table runs past the screen.
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      className={browserCss.sealDialog ?? ''}
      contentClassName={browserCss.sealBody ?? ''}
      title={forced ? t('archive.seal.title') : t('archive.confirm.title')}
      description={forced
        ? t('archive.seal.desc', { title: request.displayTitle })
        : t('archive.confirm.desc', { title: request.displayTitle })}
      footer={(
        <>
          <Button variant="outline" disabled={archiving} onClick={close}>{t('cancel')}</Button>
          <Button
            variant="outline"
            className={browserCss.deleteAction}
            disabled={archiving}
            onClick={confirm}
          >
            {forced ? t('archive.seal.action') : t('archive.confirm.action')}
          </Button>
        </>
      )}
    >
      {showHeadline && (
        <div className={browserCss.sealHeadline}>{t('archive.seal.headline')}</div>
      )}
      {showDims && seal?.readings !== undefined && (
        <SealFourDimList readings={seal.readings} t={t} />
      )}
      {seal !== undefined && criteria === undefined && !showDims && (
        <div className={browserCss.sealStatus}>{sealStatusLine(seal, t)}</div>
      )}
      {seal !== undefined && criteria !== undefined && (
        <SealCriteriaPanel seal={seal} criteria={criteria} t={t} />
      )}
      {forced && (
        <textarea
          ref={reasonRef}
          className={`${browserCss.renameInput} ${browserCss.sealReason} ${browserCss.sealReasonBox}`}
          value={reason}
          aria-label={t('archive.seal.reason')}
          placeholder={t('archive.seal.reason')}
          disabled={archiving}
          onChange={(e) => { setReason(e.target.value); setError(null) }}
        />
      )}
      {request.activity.length > 0 && (
        <ul className={browserCss.archiveActivity} aria-label={t('archive.confirm.activity')}>
          {request.activity.map((entry, index) => (
            <li key={`${entry.kind}-${String(index)}`} title={activityTitle(entry, t)}>{activityLine(entry, t)}</li>
          ))}
        </ul>
      )}
      {archiving && (
        <div className={browserCss.deleteStatus} role="status">
          {forced ? t('archive.seal.pending') : t('archive.confirm.pending')}
        </div>
      )}
      {error !== null && <div className={browserCss.renameError} role="alert">{error}</div>}
    </Modal>
  )
}

/** The four-tuple dimensions, in the host's fold order (the `readings` keys). */
const FOUR_DIMS: readonly FourTupleDim[] = ['contract', 'e8', 'pushed', 'debt']

/**
 * The four-dim list (archive-dialog-detail-1230): one line per dimension —
 * glyph, name, state word, and the one-line human reason a failing dim
 * carries — the 「主干一句 + 清单列出原因，每原因换行」 the operator asked for.
 * A passing dim stops at the state word; the machine `note` rides the row's
 * hover title as the audit trail. Headline/name/why copy lives in the locale
 * dictionaries (verify-client-ui-i18n); `source`/`note` render verbatim.
 * @param readings - the host's four-tuple readings for this row.
 * @param t - the locale seat.
 * @returns the list shown under the headline, or nothing without readings.
 */
function SealFourDimList({ readings, t }: {
  readings: SealReadings
  t: SessionArchiveConfirmProps['t']
}) {
  return (
    <ul className={browserCss.sealDims} aria-label={t('archive.seal.dimsLabel')}>
      {FOUR_DIMS.map((dim) => {
        const reading = readings[dim]
        const mark = reading.state === 'pass' ? '✓' : reading.state === 'fail' ? '✕' : '⚠'
        const stateWord = reading.state === 'pass'
          ? t('archive.seal.criteria.pass')
          : reading.state === 'fail'
            ? t('archive.seal.dims.fail')
            : t('archive.seal.criteria.unreadable')
        const why = reading.state === 'fail'
          ? t(`archive.seal.why.${dim}`)
          : reading.state === 'unreadable'
            ? t('archive.seal.why.unreadable')
            : undefined
        const stateClass = reading.state === 'fail'
          ? browserCss.sealCriterionFail
          : reading.state === 'unreadable'
            ? browserCss.sealCriterionUnreadable
            : browserCss.sealCriterionPass
        return (
          <li key={dim} className={`${browserCss.sealDimRow} ${stateClass}`} title={reading.note}>
            <span className={browserCss.sealMark} aria-hidden="true">{mark}</span>
            <span className={browserCss.sealCriterionName}>{t(`archive.seal.dim.${dim}`)}</span>
            <span className={browserCss.sealStateTag}>{stateWord}</span>
            {why !== undefined && <span className={browserCss.sealDimWhy}>{why}</span>}
          </li>
        )
      })}
    </ul>
  )
}

/**
 * The seal status line's human wording (FORK archive-seal-gate-ui-1028): each
 * known detail speaks for itself, an UNKNOWN verdict names the indeterminable
 * state, and an UNSEALED verdict the dictionary has no detail line for falls
 * back to the plain group wording.
 * @param seal - the verdict behind the confirmation.
 * @param t - the locale seat.
 * @returns the line shown above the confirm body.
 */
function sealStatusLine(seal: SessionSealInfo, t: SessionArchiveConfirmProps['t']): string {
  // A ceiling timeout names itself first (archive-timeout-confirm-1224): the
  // UNKNOWN group is shared with a bare unjudgeable verdict, and the operator
  // must see WHICH of the two stopped the archive — 「确认框 给出 超时提示」.
  if (seal.detail === 'gate-timeout') return t('archive.seal.status.gate-timeout')
  if (seal.verdict === 'UNKNOWN') return t('archive.seal.status.unknown')
  switch (seal.detail) {
    case 'sentinel-pending': return t('archive.seal.status.sentinel-pending')
    case 'save-tail-no-sentinel': return t('archive.seal.status.save-tail-no-sentinel')
    case 'save-trace-no-sentinel': return t('archive.seal.status.save-trace-no-sentinel')
    case 'sentinel-stale': return t('archive.seal.status.sentinel-stale', { n: seal.followUpCount ?? 0 })
    case 'no-endorsement': return t('archive.seal.status.no-endorsement')
    default: return t('archive.seal.status.unsealed')
  }
}

/**
 * Keep the reason field exactly as tall as its content (auto-grow): measure
 * with the height released, then pin the scroll height, so typed text is never
 * clipped by a fixed-height field. A field that has not been laid out yet
 * (jsdom, `display: none`) reports 0 and is left alone.
 * @param field - the reason textarea, or null before it mounts.
 */
function growReasonField(field: HTMLTextAreaElement | null): void {
  if (field === null || field.scrollHeight === 0) return
  field.style.height = 'auto'
  field.style.height = `${field.scrollHeight}px`
}

/** The state glyph each criterion row marks itself with (no words, no copy). */
function stateGlyph(state: SealCriterion['state']): string {
  if (state === 'pass') return '✓'
  if (state === 'fail') return '✕'
  return state === 'unreadable' ? '?' : '—'
}

/** The state tag's localized wording. */
function stateLabel(state: SealCriterion['state'], t: SessionArchiveConfirmProps['t']): string {
  if (state === 'pass') return t('archive.seal.criteria.pass')
  if (state === 'fail') return t('archive.seal.criteria.fail')
  return state === 'unreadable'
    ? t('archive.seal.criteria.unreadable')
    : t('archive.seal.criteria.na')
}

/**
 * Whether a dimension blocks the archive and therefore shows its readings
 * without asking: a failure and an unreadable (fail-closed) reading both
 * interrupt the archive, a pass and a not-applicable one do not.
 * @param state - the dimension's outcome.
 * @returns true for the two blocking states.
 */
function blocksArchive(state: SealCriterion['state']): boolean {
  return state === 'fail' || state === 'unreadable'
}

/** The total program's session-level questions, in the order the panel lists them. */
const SESSION_QUESTIONS = ['s1', 's2', 's3', 's4']

/** One line's six questions, in the order the panel lists them (never skipped). */
const LINE_QUESTIONS = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6']

/** One line's readings, keyed by the line the reader anchored them to. */
type SealLineGroup = { lineRef: string; items: readonly SealCriterion[] }

/** How many items of a state the tally line counts. */
function tallyOf(items: readonly SealCriterion[]): {
  total: number
  passed: number
  failed: number
  unreadable: number
} {
  const passed = items.filter(item => item.state === 'pass').length
  const failed = items.filter(item => item.state === 'fail').length
  const unreadable = items.filter(item => item.state === 'unreadable').length
  return { total: items.length, passed, failed, unreadable }
}

/**
 * One block's tally, counting the questions the payload never reported as
 * unreadable slots: the header then says "6 items / 1 unreadable" for five
 * readings, which is exactly the gap an operator is counting for.
 * @param items - the block's readings.
 * @param missing - how many of the block's fixed questions arrived as nothing.
 * @returns the tally the header prints.
 */
function blockTally(
  items: readonly SealCriterion[],
  missing: number,
): {
  total: number
  passed: number
  failed: number
  unreadable: number
} {
  const base = tallyOf(items)
  return { ...base, total: base.total + missing, unreadable: base.unreadable + missing }
}

/**
 * Rank one reading for its block's fixed order: a question of the program keeps
 * its place, anything else (a token the client does not know, or no `question`
 * at all) keeps the payload's order after them — sorted last, never dropped, so
 * an unexpected extra row is visible instead of vanishing.
 * @param criterion - one reading.
 * @param order - the fixed question order for this block.
 * @returns the sort rank.
 */
function questionRank(criterion: SealCriterion, order: readonly string[]): number {
  if (criterion.question === undefined) return order.length
  const index = order.indexOf(criterion.question)
  return index === -1 ? order.length : index
}

/**
 * Split a structured table (one that carries `layer`) into its two-level
 * program: the session-constant block, and one group per anchored line in
 * payload order. Rows without a line anchor read as the block's own line.
 * @param criteria - the parsed table.
 * @returns the session rows and the line groups.
 */
function splitByLayer(criteria: readonly SealCriterion[]): {
  session: readonly SealCriterion[]
  lines: readonly SealLineGroup[]
} {
  const session: SealCriterion[] = []
  const buckets = new Map<string, SealCriterion[]>()
  for (const criterion of criteria) {
    const lineAnchored = criterion.layer === 'line'
      || (criterion.layer === undefined && criterion.lineRef !== undefined)
    if (!lineAnchored) {
      session.push(criterion)
      continue
    }
    const key = criterion.lineRef ?? ''
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [criterion])
    else bucket.push(criterion)
  }
  return { session, lines: [...buckets].map(([lineRef, items]) => ({ lineRef, items })) }
}

/**
 * Sort one block into the fixed question order and name the questions the
 * payload did not report. A missing question renders as its own row rather
 * than disappearing — an omitted question is precisely the "under-counted"
 * reading the operator cannot spot otherwise.
 * @param items - the block's readings.
 * @param order - the fixed question order for this block.
 * @returns the ordered readings and the question tokens with no reading.
 */
function orderBlock(
  items: readonly SealCriterion[],
  order: readonly string[],
): { ordered: readonly SealCriterion[]; missing: readonly string[] } {
  const ordered = [...items].sort((left, right) => questionRank(left, order) - questionRank(right, order))
  const present = new Set(ordered.map(item => item.question))
  return { ordered, missing: order.filter(token => !present.has(token)) }
}

/**
 * One line's verdict, recomputed from its readings the same way the server's
 * binary AND does: any failure fails, else any fail-closed unreadable reads as
 * unreadable, else it passes (or is not applicable).
 * @param items - the line's readings.
 * @returns the state the line header marks.
 */
function lineVerdict(items: readonly SealCriterion[]): SealCriterion['state'] {
  if (items.some(item => item.state === 'fail')) return 'fail'
  if (items.some(item => item.state === 'unreadable')) return 'unreadable'
  return items.some(item => item.state === 'pass') ? 'pass' : 'na'
}

/**
 * The seal confirmation's criteria block (archive-seal-criteria-1205): the
 * machine verdict line (the server's `verdict · detail` token plus the tally)
 * over the rule tool's readings. A table that carries `layer` is the two-level
 * program of archive-handoff-gate-brief-1205 §⑦ and renders grouped — session
 * constants as one block, one block per anchored line with its six questions —
 * so the operator can count the dimensions and spot an over- or under-count; a
 * table without `layer` (the seal tool's own five-dim shape) keeps the flat
 * single-level list. Every reading's wording arrives with the payload — this
 * renders slots, never copy of its own.
 * @param seal - the verdict behind the confirmation (carries the token).
 * @param criteria - the server's dimension table.
 * @param t - the locale seat.
 * @returns the block shown above the dialog body.
 */
function SealCriteriaPanel({ seal, criteria, t }: {
  seal: SessionSealInfo
  criteria: readonly SealCriterion[]
  t: SessionArchiveConfirmProps['t']
}) {
  const tally = tallyOf(criteria)
  const na = tally.total - tally.passed - tally.failed - tally.unreadable
  const grouped = criteria.some(criterion => criterion.layer !== undefined)
  const { session, lines } = grouped ? splitByLayer(criteria) : { session: criteria, lines: [] }
  return (
    <div className={browserCss.sealCriteria}>
      <div className={browserCss.sealVerdict}>
        <span className={browserCss.sealVerdictChip}>
          {seal.detail === undefined ? seal.verdict : `${seal.verdict} · ${seal.detail}`}
        </span>
        <span className={browserCss.sealTally}>
          {t('archive.seal.criteria.tally', tally)}
          {na > 0 ? ` · ${t('archive.seal.criteria.tallyNa', { na })}` : ''}
        </span>
      </div>
      <div className={browserCss.sealPanel} role="group" aria-label={t('archive.seal.criteria.panelLabel')}>
        {!grouped && criteria.map((criterion, index) => (
          <SealCriterionRow key={`${criterion.id}-${String(index)}`} criterion={criterion} t={t} />
        ))}
        {grouped && session.length > 0 && (
          <SealSessionBlock items={session} t={t} />
        )}
        {grouped && lines.map((group, index) => (
          <SealLineBlock
            key={`${group.lineRef}-${String(index)}`}
            lineRef={group.lineRef}
            items={group.items}
            t={t}
          />
        ))}
      </div>
    </div>
  )
}

/**
 * The session-constant block (S1–S4, judged for task and non-task sessions
 * alike): one labeled section whose rows fold one by one.
 * @param items - the session-level readings.
 * @param t - the locale seat.
 * @returns the block's section.
 */
function SealSessionBlock({ items, t }: {
  items: readonly SealCriterion[]
  t: SessionArchiveConfirmProps['t']
}) {
  const label = t('archive.seal.criteria.sessionGroup')
  const { ordered, missing } = orderBlock(items, SESSION_QUESTIONS)
  return (
    <div className={browserCss.sealSection}>
      <div className={browserCss.sealSectionHead}>
        <span className={browserCss.sealSectionLabel}>{label}</span>
        <span className={browserCss.sealGroupTally}>
          {t('archive.seal.criteria.groupTally', blockTally(ordered, missing.length))}
        </span>
      </div>
      <div role="group" aria-label={label}>
        {ordered.map((criterion, index) => (
          <SealCriterionRow key={`${criterion.id}-${String(index)}`} criterion={criterion} t={t} />
        ))}
        {missing.map(token => <SealMissingRow key={token} question={token} t={t} />)}
      </div>
    </div>
  )
}

/**
 * One anchored line: the line header (taskRef + the line's verdict + the
 * block's tally) folds the whole line, and inside it each of the six questions
 * folds on its own — the two-level folding the B 版 keeps. The line opens by
 * default whenever it carries a blocking reading or a question the payload
 * never reported (an absent question is a reading the operator must see).
 * @param lineRef - the taskRef the reader anchored the line to.
 * @param items - the line's readings.
 * @param t - the locale seat.
 * @returns the line's section.
 */
function SealLineBlock({ lineRef, items, t }: {
  lineRef: string
  items: readonly SealCriterion[]
  t: SessionArchiveConfirmProps['t']
}) {
  const { ordered, missing } = orderBlock(items, LINE_QUESTIONS)
  const blocking = ordered.some(criterion => blocksArchive(criterion.state)) || missing.length > 0
  const [open, setOpen] = useState(false)
  const expanded = blocking || open
  const state = lineVerdict(ordered)
  const stateClass = state === 'fail'
    ? browserCss.sealCriterionFail
    : state === 'unreadable'
      ? browserCss.sealCriterionUnreadable
      : state === 'na' ? browserCss.sealCriterionNa : browserCss.sealCriterionPass
  return (
    <div className={`${browserCss.sealSection} ${browserCss.sealLine} ${expanded ? browserCss.sealLineOpen : ''}`}>
      <button
        type="button"
        className={browserCss.sealLineHead}
        aria-expanded={expanded}
        onClick={() => { setOpen(value => !value) }}
      >
        <span className={browserCss.sealMark} aria-hidden="true">{stateGlyph(state)}</span>
        <span className={browserCss.sealLineRef}>{lineRef === '' ? '—' : lineRef}</span>
        <span className={`${browserCss.sealStateTag} ${stateClass}`}>{stateLabel(state, t)}</span>
        <span className={browserCss.sealGroupTally}>
          {t('archive.seal.criteria.groupTally', blockTally(ordered, missing.length))}
        </span>
        <span className={browserCss.sealFold}>
          {expanded ? `${t('archive.seal.criteria.collapse')} ▴` : `${t('archive.seal.criteria.expand')} ▾`}
        </span>
      </button>
      {expanded && (
        <div role="group" aria-label={lineRef === '' ? undefined : lineRef}>
          {ordered.map((criterion, index) => (
            <SealCriterionRow key={`${criterion.question ?? criterion.id}-${String(index)}`} criterion={criterion} t={t} />
          ))}
          {missing.map(token => <SealMissingRow key={token} question={token} t={t} />)}
        </div>
      )}
    </div>
  )
}

/**
 * A question of the program the payload did not report: shown as its own
 * unreadable row instead of being skipped, because a silently omitted question
 * is exactly what an "under-counted" table would look like.
 * @param question - the question token with no reading.
 * @param t - the locale seat.
 * @returns the placeholder row.
 */
function SealMissingRow({ question, t }: {
  question: string
  t: SessionArchiveConfirmProps['t']
}) {
  return (
    <div className={`${browserCss.sealCriterion} ${browserCss.sealCriterionUnreadable} ${browserCss.sealCriterionOpen}`}>
      <div className={browserCss.sealCriterionHead}>
        <span className={browserCss.sealMark} aria-hidden="true">{stateGlyph('unreadable')}</span>
        <span className={browserCss.sealCriterionName}>{t('archive.seal.criteria.missingQuestion')}</span>
        <span className={browserCss.sealQuestionToken}>{question}</span>
        <span className={browserCss.sealStateTag}>{stateLabel('unreadable', t)}</span>
      </div>
    </div>
  )
}

/**
 * One dimension of the table: a blocking state (fail, or the fail-closed
 * unreadable) is open by default — it is what stops the archive — while a
 * passing or not-applicable state collapses to its one line and opens on a row
 * click: the B 版 layout the preview pins.
 * @param criterion - one row of the server's table.
 * @param t - the locale seat.
 * @returns the dimension row.
 */
function SealCriterionRow({ criterion, t }: {
  criterion: SealCriterion
  t: SessionArchiveConfirmProps['t']
}) {
  const blocking = blocksArchive(criterion.state)
  const [open, setOpen] = useState(false)
  const expanded = blocking || open
  const stateClass = criterion.state === 'fail'
    ? browserCss.sealCriterionFail
    : criterion.state === 'unreadable'
      ? browserCss.sealCriterionUnreadable
      : criterion.state === 'na' ? browserCss.sealCriterionNa : browserCss.sealCriterionPass
  const head = (
    <>
      <span className={browserCss.sealMark} aria-hidden="true">{stateGlyph(criterion.state)}</span>
      <span className={browserCss.sealCriterionName}>{criterion.name}</span>
      <span className={browserCss.sealStateTag}>{stateLabel(criterion.state, t)}</span>
      {!blocking && (
        <span className={browserCss.sealFold}>
          {expanded
            ? `${t('archive.seal.criteria.collapse')} ▴`
            : `${t('archive.seal.criteria.expected')}/${t('archive.seal.criteria.actual')} · ${t('archive.seal.criteria.expand')} ▾`}
        </span>
      )}
    </>
  )
  return (
    <div className={`${browserCss.sealCriterion} ${stateClass} ${expanded ? browserCss.sealCriterionOpen : ''}`}>
      {blocking ? (
        <div className={browserCss.sealCriterionHead}>{head}</div>
      ) : (
        <button
          type="button"
          className={browserCss.sealCriterionHead}
          aria-expanded={expanded}
          onClick={() => { setOpen(value => !value) }}
        >
          {head}
        </button>
      )}
      {expanded && (
        <>
          {criterion.sources !== undefined && (
            <div className={browserCss.sealSources}>
              <span className={browserCss.sealK}>{t('archive.seal.criteria.sources')}</span>
              <span className={browserCss.sealChipRow}>
                {criterion.sources.length === 0
                  ? <span className={`${browserCss.sealChip} ${browserCss.sealChipWarn}`}>{t('archive.seal.criteria.noSources')}</span>
                  : criterion.sources.map(source => (
                    <span key={source} className={browserCss.sealChip}>{source}</span>
                  ))}
              </span>
            </div>
          )}
          <div className={browserCss.sealKv}>
            <span className={browserCss.sealK}>{t('archive.seal.criteria.expected')}</span>
            <span className={browserCss.sealV}>{criterion.expected}</span>
          </div>
          <div className={browserCss.sealKv}>
            <span className={browserCss.sealK}>{t('archive.seal.criteria.actual')}</span>
            <span className={`${browserCss.sealV} ${blocking ? browserCss.sealVNow : ''}`}>{criterion.actual}</span>
          </div>
        </>
      )}
    </div>
  )
}

/**
 * Display cap for one activity item's name. A job's label is its full command
 * line — frequently multi-line shell source — which, printed verbatim, let a
 * 60-line script fill the dialog past the window (2026-10-09 立项 UX 缺陷).
 * The cap keeps each item to about one dialog line; the unclipped text stays
 * reachable on the row's hover title.
 */
const ACTIVITY_NAME_LIMIT = 96

/**
 * One item's display name: whitespace collapsed to a single line and clipped
 * at {@link ACTIVITY_NAME_LIMIT}. A label that collapses to nothing falls back
 * to the item id, the family's own identity.
 * @param item - the reported activity item.
 * @returns the name shown in the dialog line.
 */
function activityName(item: SessionActivityItem): string {
  const flat = (item.label ?? item.id).replace(/\s+/g, ' ').trim()
  if (flat === '') return item.id
  return flat.length > ACTIVITY_NAME_LIMIT ? `${flat.slice(0, ACTIVITY_NAME_LIMIT - 1)}…` : flat
}

/**
 * The unclipped names of one family's items, whitespace-collapsed so a hover
 * title stays one readable line, or nothing for a family without items (the
 * title attribute is then omitted rather than rendered empty).
 * @param entry - the reported family.
 * @param t - the locale seat.
 * @returns the full text for the row's `title`, or undefined.
 */
function activityTitle(entry: SessionActivity, t: SessionArchiveConfirmProps['t']): string | undefined {
  const items = entry.items ?? []
  if (items.length === 0) return undefined
  return items
    .map(item => ((item.label ?? item.id).replace(/\s+/g, ' ').trim() || item.id))
    .join(t('archive.confirm.listSeparator'))
}

/**
 * One family's line: its count and the items' labels (ids when a family
 * carries no label). A family this dictionary does not know — a provider
 * merged into the kind map — falls through to the generic line.
 */
function activityLine(entry: SessionActivity, t: SessionArchiveConfirmProps['t']): string {
  const items = entry.items ?? []
  const n = items.length
  const names = items.map(activityName).join(t('archive.confirm.listSeparator'))
  const plural = n === 1 ? 'one' : 'other'
  switch (entry.kind) {
    case 'turn': return t('archive.confirm.turn')
    case 'subagent': return t(`archive.confirm.subagents.${plural}`, { n, names })
    case 'job': return t(`archive.confirm.jobs.${plural}`, { n, names })
    case 'schedule': return t(`archive.confirm.schedules.${plural}`, { n, names })
    default: return t(`archive.confirm.other.${plural}`, { kind: entry.kind, n })
  }
}

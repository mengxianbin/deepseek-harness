/**
 * The archive action: a `sidebar.workspaces.session.menu.item` row and a
 * `sidebar.workspaces.session.row.action` button over one injected behavior,
 * plus the `shell.overlay` dialog that confirms stopping a Session's running
 * work before archiving it — and, since FORK archive-seal-gate-ui-1028, the
 * seal confirmation an unsealed Session raises: its status line in human
 * wording, the 30-day auto-delete countdown copy, and the optional
 * force-archive reason field (empty submits; the server normalizes it).
 * The same entries restore an archived row; the notice a successful archive
 * raises and the diagnostics for Host rejections live in the injected
 * callbacks, not here.
 *
 * archive-managed-rowbtn-1129 adds the managed档 toggle beside them: the
 * row-seated twin of the settings archive card's override button, registered
 * order 90 (left of the archive button's 100) because the card was an entry
 * the ruling found nobody could locate.
 */
import { useEffect, useState } from 'react'
import type { SessionActivity, SessionActivityItem } from '@deepseek-ai/dsh-api-workspace-controller/client'
// Type-only: the family keys each provider merges; a key this program did not compile takes the generic line.
import type {} from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-jobs/view'
import type {} from '@deepseek-ai/dsh-schedule/client'
import type {} from '@deepseek-ai/dsh-subagent/client'
import {
  Button, IconArchiveOutlineRegular, IconUnarchiveOutlineRegular, Modal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ArchiveManagedInjected, ArchiveSessionInjected, SessionArchiveConfirmInjected, SessionArchiveConfirmProps, SessionArchiveConfirmRequest,
  SessionRowActionProps,
} from '../contract/slots.ts'
import { requestManagedState, setManagedState, type ManagedState } from './managed.ts'
import { isStaleSeal, type SessionSealInfo } from './seal.ts'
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
 * The managed档 face a row button renders: the answer has not landed yet,
 * it landed (the effective mode plus where it came from), or the service
 * could not be read — the last one is fail-closed, never a guessed default.
 */
type ManagedFace =
  | { status: 'pending' }
  | { status: 'ready'; state: ManagedState }
  | { status: 'unreadable' }

/**
 * Hover button (order 90): the archive managed档 toggle, seated immediately
 * LEFT of the archive button (order 100) — the placement ruling of
 * archive-managed-rowbtn-1129, which moved it here out of the settings
 * archive card because the card was an entry nobody could find.
 *
 * The wording and the flip are the settings card's own (single source of the
 * semantics, see `managed.ts`): the label is the effective档 — `托管` /
 * `非托管` — with the `（默认）` suffix while the session-type default is what
 * is in force, one click writes the opposite override, and an answer the
 * service cannot produce leaves the button greyed on `托管档不可读` instead of
 * presenting a default as a fact. An archived row drops the toggle with the
 * archive verb's own access seat gating it: the档 only governs live sessions.
 * @param props - owner share, the access Hook, and the locale seat.
 * @returns the toggle, or nothing for an archived or refused Session.
 */
export function ArchiveManagedRowButton({
  sessionId, useArchived, useSessionAccess, t,
}: SessionRowActionProps<ArchiveManagedInjected>) {
  const archived = useArchived(set => set.has(sessionId))
  const allowed = useSessionAccess(sessionId, 'workspace/archiveSession')
  const [face, setFace] = useState<ManagedFace>({ status: 'pending' })
  const [writeFailed, setWriteFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!allowed || archived) return
    let cancelled = false
    setFace({ status: 'pending' })
    requestManagedState(sessionId).then((answer) => {
      if (cancelled) return
      setFace(answer === null ? { status: 'unreadable' } : { status: 'ready', state: answer })
    }).catch(() => {
      // Unreachable by contract (the read never rejects) but settled either
      // way: a reject lands on the fail-closed face, never a guessed default.
      if (!cancelled) setFace({ status: 'unreadable' })
    })
    return () => { cancelled = true }
  }, [sessionId, allowed, archived])
  if (archived || !allowed) return null
  // `state` is the settled answer only: the pending and unreadable faces both
  // read as null, which is what keeps a guess out of the label.
  const state: ManagedState | null = face.status === 'ready' ? face.state : null
  const modeWord = (value: ManagedState): string => t(value.mode === 'managed' ? 'actions.managed.on' : 'actions.managed.off')
  const label = state !== null
    ? `${modeWord(state)}${state.source === 'default' ? t('actions.managed.default') : ''}`
    : t(face.status === 'pending' ? 'actions.managed.loading' : 'actions.managed.unknown')
  const hint = writeFailed
    ? t('actions.managed.writeFailed')
    : state !== null
      ? t('actions.managed.flip', { mode: modeWord(state) })
      : label
  const unavailable = state === null || busy
  const flip = (): void => {
    if (state === null || busy) return
    const next: ManagedState['mode'] = state.mode === 'managed' ? 'non-managed' : 'managed'
    setBusy(true)
    setManagedState(sessionId, next).then((answer) => {
      setBusy(false)
      // A refused write keeps the label that is still true (the override did
      // not move) and raises the failure on the hint; only a settled write
      // refreshes the face.
      if (answer === null) setWriteFailed(true)
      else {
        setFace({ status: 'ready', state: answer })
        setWriteFailed(false)
      }
    }).catch(() => {
      // Unreachable by contract (the call never rejects) but settled either
      // way: a reject must not strand the row busy or silent.
      setBusy(false)
      setWriteFailed(true)
    })
  }
  return (
    <Tooltip label={hint} side="bottom" align="end" delayMs={500} portal>
      <button
        type="button"
        className={css.managedAction}
        data-unavailable={unavailable || undefined}
        aria-disabled={unavailable || undefined}
        onClick={flip}
      >
        {label}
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
  // FORK archive-seal-gate-ui-1028: a red seal verdict runs the seal copy and
  // the optional reason field; a stale verdict (raised through the refusal
  // path) keeps the plain stop-and-archive copy and adds only its status line.
  const seal = request.seal
  const forced = seal !== undefined && !isStaleSeal(seal)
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
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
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
      {seal !== undefined && <div className={browserCss.sealStatus}>{sealStatusLine(seal, t)}</div>}
      {forced && (
        <input
          className={`${browserCss.renameInput} ${browserCss.sealReason}`}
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

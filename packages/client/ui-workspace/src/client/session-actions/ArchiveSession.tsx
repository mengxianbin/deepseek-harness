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
 * archive-managed-rowbtn-1129 adds the managed档 control beside them: the
 * row-seated twin of the plugin's override leg — a 24px icon whose 归档托管
 * menu picks the档 (Plan B, preview-locked), registered order 90 (left of
 * the archive button's 100) because the card was an entry the ruling found
 * nobody could locate. Since archive-managed-rowbtn-iconmenu-1130 (the
 * l1-read-resilience ruling) the face is also resilient: it seeds from the
 * per-Session memory, keeps that known value through a failed read, retries
 * on a backoff until the service answers again, revalidates an aging face
 * when the menu opens, and spends the unreadable face only on a service
 * failure with nothing ever remembered.
 */
import { useEffect, useRef, useState } from 'react'
import type { SessionActivity, SessionActivityItem } from '@deepseek-ai/dsh-api-workspace-controller/client'
// Type-only: the family keys each provider merges; a key this program did not compile takes the generic line.
import type {} from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-jobs/view'
import type {} from '@deepseek-ai/dsh-schedule/client'
import type {} from '@deepseek-ai/dsh-subagent/client'
import {
  Button, IconArchiveCheckOutlineRegular, IconArchiveOffOutlineRegular, IconArchiveOutlineRegular,
  IconLoadingOutlineRegular, IconRefreshOutlineRegular, IconUnarchiveOutlineRegular,
  IconWarningTriangleOutlineRegular, Menu, Modal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ArchiveManagedInjected, ArchiveSessionInjected, SessionArchiveConfirmInjected, SessionArchiveConfirmProps, SessionArchiveConfirmRequest,
  SessionRowActionProps,
} from '../contract/slots.ts'
import {
  MANAGED_REFRESH_MIN_AGE_MS, managedRetryDelay, peekManagedState,
  requestManagedState, setManagedState, typeDefaultMode,
  type ManagedMode, type ManagedState, type ManagedWriteMode,
} from './managed.ts'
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
 * it landed (the effective mode plus where it came from — from memory on a
 * remount, l1), or nothing was EVER read and the service failed — the last
 * one is fail-closed, never a guessed default. A failure over a remembered
 * answer does not reach this union: the known `ready` face simply stays
 * (未知不吞已知), which is what keeps the unreadable face to the one case it
 * is for.
 */
type ManagedFace =
  | { status: 'pending' }
  | { status: 'ready'; state: ManagedState }
  | { status: 'unreadable' }

/**
 * Hover button (order 90): the archive managed档 control, seated immediately
 * LEFT of the archive button (order 100) — the placement ruling of
 * archive-managed-rowbtn-1129, which moved it here out of the settings
 * archive card because the card was an entry nobody could find.
 *
 * Plan B (icon + dropdown, preview-locked): the resting row carries a 24px
 * glyph only — archive-check while 托管, archive-off while 非托管, a loading
 * arc while the answer is in flight, a warning triangle when the service
 * cannot be read — and every word it would have said lives in the hover
 * tooltip (which carries the 归档托管 prefix the bare glyph cannot) and in
 * the menu a click opens: title 归档托管, both modes current-first with a
 * checkmark on the one in force, a separator, then 恢复会话类型默认 writing
 * `mode: 'default'`, and a footer naming the session-type default and what
 * each档 means. Fail-closed survives the reshaping: a pending or unreadable
 * face greys the glyph, opens no menu, and writes nothing — never a guessed
 * default. An archived row drops the control with the archive verb's own
 * access seat gating it: the档 only governs live sessions.
 * @param props - owner share, the access Hook, and the locale seat.
 * @returns the icon button with its menu, or nothing for an archived or refused Session.
 */
export function ArchiveManagedRowButton({
  sessionId, useArchived, useSessionAccess, t,
}: SessionRowActionProps<ArchiveManagedInjected>) {
  const archived = useArchived(set => set.has(sessionId))
  const allowed = useSessionAccess(sessionId, 'workspace/archiveSession')
  // Seed from memory (l1): a row that once got an answer paints it at once —
  // a loading arc over a known value would be the failure erasing it.
  const [face, setFace] = useState<ManagedFace>(() => {
    const known = peekManagedState(sessionId)
    return known === null ? { status: 'pending' } : { status: 'ready', state: known }
  })
  const [writeFailed, setWriteFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  // When this row last asked the service: it gates the menu-open revalidation
  // and starts at zero per Session, so a cache-seeded face still asks on the
  // first open.
  const lastAttemptAt = useRef(0)
  useEffect(() => {
    if (!allowed || archived) return
    let cancelled = false
    let attempt = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    // Re-seed on a session/permission change: memory first, a pending arc
    // only where there is nothing to paint (未知不吞已知 — a known face is
    // never replaced by a loading one, let alone a failure).
    const known = peekManagedState(sessionId)
    setFace(known === null ? { status: 'pending' } : { status: 'ready', state: known })
    // A re-read closes any open menu first: the list may not outlive the
    // answer that feeds its checkmark and its footer.
    setOpen(false)
    lastAttemptAt.current = 0
    const read = async (): Promise<void> => {
      const answer = await requestManagedState(sessionId)
      lastAttemptAt.current = Date.now()
      if (cancelled) return
      if (answer !== null) {
        setFace({ status: 'ready', state: answer })
        return // The service answers: the row stops asking.
      }
      // A definite failure keeps what the row already knows and asks again
      // on the backoff — only a failure with nothing ever remembered lands
      // on the unreadable face (l1). The retry is what heals it without an
      // F5 once the service comes back.
      const still = peekManagedState(sessionId)
      setFace(still === null ? { status: 'unreadable' } : { status: 'ready', state: still })
      attempt += 1
      timer = setTimeout(() => { void read() }, managedRetryDelay(attempt))
    }
    void read()
    return () => { cancelled = true; if (timer !== undefined) clearTimeout(timer) }
  }, [sessionId, allowed, archived])
  /**
   * The menu-open revalidation (l1): a face inside the freshness window
   * reads nothing — the shipped contract — an aging one asks once more, and
   * a refusal keeps the known face exactly where it was (never a flip to
   * unreadable, never a silent guess).
   */
  const revalidate = (): void => {
    if (Date.now() - lastAttemptAt.current < MANAGED_REFRESH_MIN_AGE_MS) return
    lastAttemptAt.current = Date.now()
    void requestManagedState(sessionId).then((answer) => {
      if (answer !== null) setFace({ status: 'ready', state: answer })
    })
  }
  if (archived || !allowed) return null
  // `state` is the settled answer only: the pending and unreadable faces both
  // read as null, which is what keeps a guess out of the menu.
  const state: ManagedState | null = face.status === 'ready' ? face.state : null
  const modeWord = (mode: ManagedMode): string => t(mode === 'managed' ? 'actions.managed.on' : 'actions.managed.off')
  // The button's accessible name: the effective档 — with the `（默认）` suffix
  // while the session-type default is what is in force — prefixed by the
  // function, so the glyph names its own feature without a word on the row.
  // It never becomes the failure text: the glyph keeps the truth, the hover
  // tooltip reports the refusal.
  const name = state !== null
    ? t('actions.managed.hint', {
      mode: `${modeWord(state.mode)}${state.source === 'default' ? t('actions.managed.default') : ''}`,
    })
    : t(face.status === 'pending' ? 'actions.managed.loading' : 'actions.managed.unknown')
  const hint = writeFailed ? t('actions.managed.writeFailed') : name
  const unavailable = state === null || busy
  // Fail-closed gate for the whole menu: an answer that has not landed (or
  // could not) opens nothing and writes nothing.
  const menuOpen = open && state !== null && !busy
  /** Write one chosen leg; a refused write keeps the last true glyph and moves to the hint. */
  const apply = (mode: ManagedWriteMode): void => {
    if (state === null || busy) return
    setBusy(true)
    setManagedState(sessionId, mode).then((answer) => {
      setBusy(false)
      // A refused write keeps the glyph that is still true (the override did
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
  // What a reset would return to (`managed.ts`'s derivation, display-only);
  // also the `（默认）` marker on the menu item that IS the type default.
  const typeDefault = state !== null ? typeDefaultMode(state) : undefined
  const managedItem: MenuEntry = {
    id: 'managed',
    label: `${modeWord('managed')}${typeDefault === 'managed' ? t('actions.managed.default') : ''}`,
    icon: <IconArchiveCheckOutlineRegular />,
  }
  const nonManagedItem: MenuEntry = {
    id: 'non-managed',
    label: `${modeWord('non-managed')}${typeDefault === 'non-managed' ? t('actions.managed.default') : ''}`,
    icon: <IconArchiveOffOutlineRegular />,
  }
  // Current档 first — the preview's reading order puts the checkmarked row
  // on top, whatever mode is in force.
  const items: MenuEntry[] = [
    { type: 'label', id: 'managed-title', text: t('actions.managed.menuTitle') },
    ...(state !== null && state.mode === 'non-managed'
      ? [nonManagedItem, managedItem]
      : [managedItem, nonManagedItem]),
    { type: 'separator', id: 'managed-separator' },
    { id: 'default', label: t('actions.managed.menuRestore'), icon: <IconRefreshOutlineRegular /> },
  ]
  // The footer answers "what would reset give me" (dropped, never guessed,
  // when the row carried no session type) and "what does each档 mean".
  const footer: MenuEntry[] = []
  if (state !== null && typeDefault !== undefined && state.sessionType !== undefined) {
    footer.push({
      type: 'label',
      id: 'managed-default',
      text: t('actions.managed.menuDefault', { mode: modeWord(typeDefault), type: state.sessionType }),
    })
  }
  footer.push({
    type: 'label',
    id: 'managed-semantics',
    text: t('actions.managed.menuSemantics', { on: modeWord('managed'), off: modeWord('non-managed') }),
  })
  return (
    <Menu
      open={menuOpen}
      onClose={() => { setOpen(false) }}
      items={items}
      selectedIds={state !== null ? [state.mode] : []}
      onSelect={(id) => {
        // Menu rows do not close themselves — the owner does it (the
        // ViewOptionsMenu pattern), before the write it may fire.
        setOpen(false)
        if (id === 'managed' || id === 'non-managed' || id === 'default') apply(id)
      }}
      footer={footer}
      align="end"
      dense
      portal
      anchor={(
        <Tooltip label={hint} side="bottom" align="end" delayMs={500} portal>
          <button
            type="button"
            className={css.iconButton}
            aria-label={name}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-unavailable={unavailable || undefined}
            aria-disabled={unavailable || undefined}
            // The strip pins on this attribute while the list is portaled
            // away (Rows.module.css): pointer and focus both leave the row,
            // and a hidden anchor would collapse the menu's positioning.
            data-managed-menu-open={menuOpen || undefined}
            onClick={() => {
              if (unavailable) return
              // Opening (not closing) an aging face revalidates once (l1);
              // a fresh one reads nothing, as the shipped contract has it.
              if (!open) revalidate()
              setOpen(v => !v)
            }}
          >
            {face.status === 'pending' && <IconLoadingOutlineRegular size={14} />}
            {face.status === 'unreadable' && <IconWarningTriangleOutlineRegular size={14} />}
            {state !== null && (state.mode === 'managed'
              ? <IconArchiveCheckOutlineRegular size={14} />
              : <IconArchiveOffOutlineRegular size={14} />)}
          </button>
        </Tooltip>
      )}
    />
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

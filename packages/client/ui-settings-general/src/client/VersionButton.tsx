/**
 * Version button (prod-version-mgmt-1211 P1): the one control that replaced
 * the trigger row's version tag and restart button. Its face carries the
 * host/client dual lamps — five states, one shared color map (五态同构同色),
 * one lamp per axis so a client-only gap never lights the host lamp. Hover
 * summarizes the effective version (E案 生效版本 — the two legs forked inline)
 * plus the live start seat and any lit next step, and carries the code number
 * only when the panel's Code row prints it; a click opens the version panel:
 * the effective-version grid (Version, plus Code only on a difference) over
 * host/client rows, the restart/refresh actions, and the activation
 * details (新构建 / 配置文件). The restart capability only gates the panel's
 * 重启 seat — the button itself always shows, because the version and the
 * lamps must stay glanceable without a configured restart command.
 */
import { useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import {
  Button, IconCloseOutlineRegular, Modal, Tooltip, useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  RESTART_PATH,
  formatVersionLabel,
  type RestartSignalAxisView,
  type RestartSignalView,
} from '../restart.ts'
import { restartDispatchReason } from './restart-reason.ts'
import css from './VersionButton.module.css'

/** Copy seat plus the page's restart capability and display seats as plain data (no sources). */
export type VersionButtonProps = PropsLocale<'settings'> & {
  /** Whether the Host configured a restart command (gates the panel's 重启 seat only). */
  configured: boolean
  /** Sessions currently running, named in the confirmation copy. */
  runningSessions: number
  /** Expanded sidebar column — the collapsed rail renders the compact face. */
  wide: boolean
  /** Latest restart-signal judgment; `undefined` before the first delivery renders hollow lamps (honest absence). */
  signal?: RestartSignalView | undefined
  /** Host process start instant (the retired trigger-row stamp's seat); absent hides the seat. */
  startedAt?: string | undefined
  /** Host effective version label, already formatted (E案 生效版本); absent hides the
   * host leg — the page leg then stands alone, both absent fall back to `version.absent`. */
  effectiveVersion?: string | undefined
}

/** Pad a clock component to two digits for time stamps. */
function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * A running build's age as at most two localized levels — days+hours,
 * hours+minutes, minutes+seconds, seconds alone — assembled from the
 * elapsed-unit copy seats (build-timer-tooltip-1101).
 * @param t - localized copy seat of the `settings` namespace.
 * @param elapsedMs - non-negative milliseconds since the build started.
 * @returns the localized elapsed phrase, e.g. `37 分钟` / `1 h 5 min`.
 */
export function restartBuildElapsed(t: PropsLocale<'settings'>['t'], elapsedMs: number): string {
  const totalMinutes = Math.floor(elapsedMs / 60_000)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  const seconds = Math.floor((elapsedMs % 60_000) / 1000)
  const unit = (kind: 'sec' | 'min' | 'hour' | 'day', n: number): string =>
    t(`restart.signal.building.elapsed.${kind}`, { n })
  if (totalMinutes >= 24 * 60) {
    const days = Math.floor(hours / 24)
    const restHours = hours % 24
    return restHours === 0 ? unit('day', days) : `${unit('day', days)} ${unit('hour', restHours)}`
  }
  if (hours > 0) {
    return minutes === 0 ? unit('hour', hours) : `${unit('hour', hours)} ${unit('min', minutes)}`
  }
  if (totalMinutes > 0) {
    return seconds === 0 ? unit('min', totalMinutes) : `${unit('min', totalMinutes)} ${unit('sec', seconds)}`
  }
  return unit('sec', Math.max(seconds, 1))
}

/**
 * The BUILDING line: the plain `Building…` copy while no readable start
 * time rode the axis, otherwise `Building · HH:mm · <elapsed>` from it —
 * local clock, age clamped at zero so clock skew never prints a negative
 * (build-timer-tooltip-1101).
 */
function buildingCopy(t: PropsLocale<'settings'>['t'], axis: RestartSignalAxisView, now: number): string {
  if (axis.startedAt === undefined) return t('restart.signal.building')
  const started = Date.parse(axis.startedAt)
  if (!Number.isFinite(started)) return t('restart.signal.building')
  const start = new Date(started)
  const time = `${pad2(start.getHours())}:${pad2(start.getMinutes())}`
  const elapsed = restartBuildElapsed(t, Math.max(now - started, 0))
  return t('restart.signal.building.since', { time, elapsed })
}

/**
 * The NEED_BUILD line: reason-first (the old `INIT` is the `init` reason,
 * an unreadable stamp gather is `unavailable`), then the named-tree line
 * refined by the data-confirmed machine build state (linked-lamp-twostate-
 * 1111), else the plain gap line. Every unconfirmed linked shape falls back
 * to the plain linked line, so a degraded wire can never render a guessed
 * state (不撒谎).
 */
function needBuildCopy(t: PropsLocale<'settings'>['t'], axis: RestartSignalAxisView): string {
  const reasons = axis.reasons ?? []
  if (reasons.includes('init')) return t('restart.signal.init')
  if (reasons.includes('unavailable')) return t('restart.signal.needBuild.unavailable')
  if (axis.linkedRepo !== undefined) {
    if (axis.linkedBuild === 'building') return t('restart.signal.needBuild.linked.building', { repo: axis.linkedRepo })
    if (axis.linkedBuild === 'failed' && axis.linkedBuildFailures !== undefined) {
      return t('restart.signal.needBuild.linked.failed', { repo: axis.linkedRepo, n: axis.linkedBuildFailures })
    }
    return t('restart.signal.needBuild.linked', { repo: axis.linkedRepo })
  }
  return t('restart.signal.needBuild')
}

/**
 * The one next-step line for one axis of the five-state judgment; `OK`
 * renders the shared ready line (the panel always shows both rows).
 * @param t - localized copy seat of the `settings` namespace.
 * @param axisName - which axis is speaking: `NEED_ACTIVATE` copies differ
 *   (host = restart, client = refresh) because the activation action differs.
 * @param axis - the axis judgment.
 * @param now - current epoch milliseconds for the BUILDING elapsed age.
 * @returns the single next-step line the hover, panel, and confirm dialog carry.
 */
export function axisSignalCopy(
  t: PropsLocale<'settings'>['t'],
  axisName: 'host' | 'client',
  axis: RestartSignalAxisView,
  now: number = Date.now(),
): string {
  switch (axis.state) {
    case 'OK': return t('version.state.ok')
    case 'BUILDING': return buildingCopy(t, axis, now)
    case 'BUILD_FAILED': return t('restart.signal.buildFailed')
    case 'NEED_BUILD': return needBuildCopy(t, axis)
    case 'NEED_ACTIVATE':
      return axisName === 'host' ? t('restart.signal.needActivate.host') : t('restart.signal.needActivate.client')
  }
}

/**
 * The host axis's next-step line — the hover summary and the confirm
 * dialog's first sentence lead with it (a client-only gap never motivates
 * a restart; its action is the panel's refresh).
 * @param t - localized copy seat of the `settings` namespace.
 * @param signal - latest judgment.
 * @param now - current epoch milliseconds for the BUILDING elapsed age.
 * @returns the host line.
 */
export function restartSignalCopy(t: PropsLocale<'settings'>['t'], signal: RestartSignalView, now: number = Date.now()): string {
  return axisSignalCopy(t, 'host', signal.host, now)
}

/** The activation-detail chips for one axis (待激活明细): `新构建` / `配置文件`, wire order (config first). */
function activationChips(t: PropsLocale<'settings'>['t'], axis: RestartSignalAxisView): readonly string[] {
  return (axis.reasons ?? []).flatMap((reason) => {
    if (reason === 'built') return [t('version.detail.built')]
    if (reason === 'config') return [t('version.detail.config')]
    return []
  })
}

/** The host row's running seat (the retired ServerStartedAt sentence), or
 * `undefined` when no readable instant is published. */
function startedSeat(t: PropsLocale<'settings'>['t'], startedAt: string | undefined): string | undefined {
  if (startedAt === undefined) return undefined
  const started = Date.parse(startedAt)
  if (!Number.isFinite(started)) return undefined
  const date = new Date(started)
  const full = `${String(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    + ` ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  return t('serverStart.detail', { full, elapsed: restartBuildElapsed(t, Math.max(Date.now() - started, 0)) })
}

/**
 * The effective-version legs as the lines they print (E案 生效版本 — the number
 * the user reads to judge「什么功能可验、什么不可验」): both legs agreeing print
 * the label ALONE (双绿零冗余 — the vetoed double version number), a fork prints
 * `host …` / `page …` on separate lines, one published leg prints alone under
 * its own prefix, and no leg at all falls back to the absent copy. An empty
 * string is an unreadable leg, not a value: it hides like a missing one
 * (fail-soft — 缺哪腿藏哪腿，全缺不撒谎).
 * @param t - localized copy seat of the `settings` namespace.
 * @param host - the Host's effective label (wire seat), already formatted.
 * @param page - this page's baked effective label, already formatted.
 * @returns one line per published leg, or the single absent line.
 */
export function effectiveVersionLines(
  t: PropsLocale<'settings'>['t'],
  host: string | undefined,
  page: string | undefined,
): string[] {
  const hostLeg = host === '' ? undefined : host
  const pageLeg = page === '' ? undefined : page
  if (hostLeg !== undefined && pageLeg !== undefined) {
    return hostLeg === pageLeg
      ? [hostLeg]
      : [`${t('version.effective.host')} ${hostLeg}`, `${t('version.effective.page')} ${pageLeg}`]
  }
  if (hostLeg !== undefined) return [`${t('version.effective.host')} ${hostLeg}`]
  if (pageLeg !== undefined) return [`${t('version.effective.page')} ${pageLeg}`]
  return [t('version.absent')]
}

/** One panel row: lamp + axis name + state copy + optional action + optional seats. */
function PanelRow(props: {
  t: PropsLocale<'settings'>['t']
  axisName: 'host' | 'client'
  axis: RestartSignalAxisView | undefined
  action: 'restart' | 'refresh' | undefined
  onAction: () => void
  seat?: string | undefined
}) {
  const { t, axisName, axis, action, onAction, seat } = props
  const chips = axis === undefined || axis.state !== 'NEED_ACTIVATE' ? [] : activationChips(t, axis)
  return (
    <div className={css.row} data-axis={axisName}>
      <div className={css.rowHead}>
        <span className={css.lamp} data-lamp-state={axis?.state ?? 'absent'} aria-hidden="true" />
        <span className={css.rowName}>{t(axisName === 'host' ? 'version.row.host' : 'version.row.client')}</span>
        {axis !== undefined && <span className={css.rowState}>{axisSignalCopy(t, axisName, axis)}</span>}
        {action !== undefined && (
          <Button variant="outline" className={css.rowAction} onClick={onAction}>
            {t(action === 'restart' ? 'version.action.restart' : 'version.action.refresh')}
          </Button>
        )}
      </div>
      {seat !== undefined && <div className={css.rowSeat}>{seat}</div>}
      {chips.length > 0 && (
        <div className={css.chips}>
          {chips.map(chip => <span key={chip} className={css.chip}>{chip}</span>)}
        </div>
      )}
    </div>
  )
}

/**
 * The version button: dual-lamp face, version-summary hover, and the
 * version panel (portal + outside-dismiss, PickerPopover pattern). The face
 * always renders — hollow lamps while no judgment has arrived — and the
 * restart confirm dialog keeps the old dispatch chain (POST /api/restart,
 * 409 = busy, audit reason on the body).
 * @param props - localized copy, capability, and the display seats as plain data.
 * @returns the face plus its panel, notice line, and confirm dialog.
 */
export function VersionButton({ t, configured, runningSessions, wide, signal, startedAt, effectiveVersion }: VersionButtonProps) {
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [result, setResult] = useState<'idle' | 'accepted' | 'failed' | 'busy'>('idle')
  const anchorRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const anchorName = `--dsh-version-button-${useId().replaceAll(':', '')}`
  useDismissOnOutsidePointer(anchorRef, open, setOpen, panelRef)

  const host = signal?.host
  const client = signal?.client
  // E案 生效版本: the two effective legs — the Host's wire seat and this page's
  // baked seat (`DSH_CLIENT_VERSION_LABEL`, inlined by client-build-environment
  // exactly like the baked commit restart-signal-flow reads). Each leg is
  // optional and hides on its own (fail-soft).
  const effectiveLines = effectiveVersionLines(t, effectiveVersion, process.env.DSH_CLIENT_VERSION_LABEL)
  const codeLabel = signal?.version === undefined ? undefined : formatVersionLabel(signal.version)
  // The Code row carries the code number ONLY where the Version row does not
  // already print it — behind a leg prefix counts as printed (the vetoed
  // double version number) — while an all-absent Version row still gets the
  // only number left (Code 必渲染).
  const effectiveShown = effectiveLines.join('\n')
  const codeRow = codeLabel !== undefined && !effectiveShown.includes(codeLabel) ? codeLabel : undefined
  // The hover resolves at show time (ServerStartedAt precedent): the running
  // age is current however long the page sat over the button.
  const hover = (): string => {
    const lines: string[] = [effectiveLines.join(' · ')]
    const seat = startedSeat(t, startedAt)
    if (seat !== undefined) lines.push(seat)
    if (host !== undefined && host.state !== 'OK') lines.push(axisSignalCopy(t, 'host', host))
    if (client !== undefined && client.state !== 'OK') lines.push(axisSignalCopy(t, 'client', client))
    // The code number rides the hover only when the Code row would print it.
    if (codeRow !== undefined) lines.push(`${t('version.code.label')} ${codeRow}`)
    return lines.join(' · ')
  }
  const openConfirm = (): void => {
    setResult('idle')
    setConfirming(true)
  }
  const closeConfirm = (): void => { setConfirming(false) }
  const dispatch = (): void => {
    setConfirming(false)
    fetch(RESTART_PATH, {
      method: 'POST',
      // Machine-readable motive for the audit line: lit HOST lamp → signal-<state|reason>,
      // dark → manual (restart-attribution-inbox-1118 批1 L3; server reads it unchanged).
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: restartDispatchReason(signal) }),
    })
      .then((response) => {
        // 409 = in-flight claim refusal (D): another dispatch owns the slot —
        // report it honestly as "busy" instead of a fake success or a false failure.
        if (response.status === 409) { setResult('busy'); return }
        setResult(response.ok ? 'accepted' : 'failed')
      })
      .catch(() => { setResult('failed') })
  }
  const sessionsLine = runningSessions === 0
    ? t('restart.confirm.description.zero')
    : t('restart.confirm.description.some', { n: runningSessions })
  // The lit host line leads the confirm copy (二级层同样显示重启原因).
  const hostLine = host !== undefined && host.state !== 'OK' ? axisSignalCopy(t, 'host', host) : ''
  const description = hostLine === '' ? sessionsLine : `${hostLine} ${sessionsLine}`

  return (
    <>
      <Tooltip label={hover} delayMs={500} side={wide ? 'top' : 'right'}>
        <button
          ref={anchorRef}
          type="button"
          style={{ anchorName }}
          className={clsx(css.face, wide ? css.faceWide : css.faceRail)}
          aria-label={t('version.button')}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => { setOpen(previous => !previous) }}
        >
          <span className={css.lamps} aria-hidden="true">
            <span className={css.lamp} data-lamp-state={host?.state ?? 'absent'} />
            <span className={css.lamp} data-lamp-state={client?.state ?? 'absent'} />
          </span>
        </button>
      </Tooltip>
      {result !== 'idle' && (
        <span className={css.notice} role={result === 'failed' ? 'alert' : 'status'}>
          {result === 'accepted' ? t('restart.accepted') : result === 'busy' ? t('restart.busy') : t('restart.failed')}
        </span>
      )}
      {open && createPortal(
        <div
          ref={panelRef}
          className={css.panel}
          style={{ positionAnchor: anchorName }}
          role="dialog"
          aria-label={t('version.panel.title')}
          onClick={(event) => { event.stopPropagation() }}
        >
          <div className={css.panelHead}>
            <span className={css.panelTitle}>{t('version.panel.title')}</span>
            <button type="button" className={css.panelClose} onClick={() => { setOpen(false) }} aria-label={t('close')}>
              <IconCloseOutlineRegular size={14} />
            </button>
          </div>
          {/* The version area (E案 生效版本): a two-column grid — label left,
              value left, `pre` so a host/page fork prints on its own two
              lines. The Code row appears only where its number differs from
              the effective rows above it. */}
          <div className={css.vgrid}>
            <span className={css.lbl}>{t('version.effective.label')}</span>
            <span className={css.val} data-version-row="effective">{effectiveLines.join('\n')}</span>
            {codeRow !== undefined && (
              <>
                <span className={css.lbl}>{t('version.code.label')}</span>
                <span className={css.val} data-version-row="code">{codeRow}</span>
              </>
            )}
          </div>
          <PanelRow
            t={t} axisName="host" axis={host}
            action={configured ? 'restart' : undefined} onAction={openConfirm}
            seat={startedSeat(t, startedAt)}
          />
          <PanelRow
            t={t} axisName="client" axis={client}
            action="refresh" onAction={() => { window.location.reload() }}
          />
        </div>,
        document.body,
      )}
      <Modal
        open={confirming}
        title={t('restart.confirm.title')}
        description={description}
        closeLabel={t('restart.confirm.cancel')}
        onClose={closeConfirm}
        footer={(
          <>
            <Button variant="outline" onClick={closeConfirm}>{t('restart.confirm.cancel')}</Button>
            <Button variant="primary" data-modal-autofocus onClick={dispatch}>{t('restart.confirm.confirm')}</Button>
          </>
        )}
      />
    </>
  )
}

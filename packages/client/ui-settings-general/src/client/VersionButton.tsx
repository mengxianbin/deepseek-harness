/**
 * Version button (prod-version-mgmt-1211 P1): the one control that replaced
 * the trigger row's version tag and restart button. Its face carries the
 * host/client dual lamps — five states, one shared color map (五态同构同色),
 * one lamp per axis so a client-only gap never lights the host lamp. Hover
 * summarizes the three version numbers inline (三号直显 — host / page / build)
 * plus the live start seat and any lit next step, and carries the code number
 * only when the panel's Code row prints it; a click opens the version panel:
 * the version grid (Host, Page, Build — each row hiding on its own absent
 * leg — plus Code only on a difference) over host/client rows, the
 * restart/refresh actions, and the activation details (新构建 / 配置文件). The
 * restart capability only gates the panel's 重启 seat — the button itself
 * always shows, because the version and the lamps must stay glanceable
 * without a configured restart command.
 */
import { Fragment, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import {
  Button, IconCloseOutlineRegular, Modal, Tooltip, useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  RESTART_PATH,
  formatVersionLabel,
  type RestartConfigLoad,
  type RestartSignalAxisView,
  type RestartSignalView,
} from '../restart.ts'
import { restartDispatchReason } from './restart-reason.ts'
import css from './VersionButton.module.css'
import { VersionPipeline } from './VersionPipeline.tsx'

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
   * Host row — the page and build rows stand on their own, all three absent
   * fall back to `version.absent` on the hover (the panel then prints only
   * the Code row, when it has a number). The build leg rides `signal.buildVersion`. */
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
  // P2 分流 (拒建 vs 失职): either explanation leads — it names WHY no build
  // happened and what to do about it (commit / run a build), which beats the
  // generic gap lines underneath. Both ride only the own-tree branches, so
  // the linked lines below can never be shadowed by them.
  if (reasons.includes('refused')) return t('restart.signal.needBuild.refused')
  if (reasons.includes('missed')) return t('restart.signal.needBuild.missed')
  if (reasons.includes('init')) return t('restart.signal.init')
  if (reasons.includes('unavailable')) return t('restart.signal.needBuild.unavailable')
  if (axis.linkedRepo !== undefined) {
    if (axis.linkedBuild === 'building') return t('restart.signal.needBuild.linked.building', { repo: axis.linkedRepo })
    // deferred (autobuild-linked-leg-daily-1224 丙案): the gate QUEUED the build
    // for the nightly window — 「已排队等夜窗」, never the failure copy (the
    // plain line's 「持续未灭=构建失败待修」 tail was a lie in the S3-defer case).
    if (axis.linkedBuild === 'deferred') return t('restart.signal.needBuild.linked.deferred', { repo: axis.linkedRepo })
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
    case 'NEED_ACTIVATE': {
      if (axisName === 'client') return t('restart.signal.needActivate.client')
      // P3: a broken config file 压住 the restart suggestion until it is
      // fixed — restarting onto it is the documented death path.
      if (axis.reasons?.includes('config-invalid')) return t('restart.signal.needActivate.configInvalid')
      // P2 刷新粗分: a hot `ui-*`-only change finishes with a page refresh.
      if (axis.reasons?.includes('config') && axis.configAction === 'refresh') return t('restart.signal.needActivate.refresh')
      return t('restart.signal.needActivate.host')
    }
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

/** The activation-detail chips for one axis (待激活明细): `新构建` / `配置文件` / `配置无效`, wire order (config first). */
function activationChips(t: PropsLocale<'settings'>['t'], axis: RestartSignalAxisView): readonly string[] {
  return (axis.reasons ?? []).flatMap((reason) => {
    if (reason === 'built') return [t('version.detail.built')]
    if (reason === 'config') return [t('version.detail.config')]
    if (reason === 'config-invalid') return [t('version.detail.configInvalid')]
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

/** One instant as a local `YYYY-MM-DD HH:MM:SS` stamp (receipt rows). */
function clockStamp(epochMs: number): string {
  const date = new Date(epochMs)
  return `${String(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    + ` ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/** This page's load instant (epoch ms): navigation start when available —
 * the P3-4 client load stamp, DISPLAY ONLY (同 commit 双脏错配的可见事实 a
 * human reads; never a judgment input — the row's 反例 版本比对走时间不走哈希
 * forbids time ever judging). Falls back to first-render time without
 * `performance.timeOrigin` (a partial test env). */
const PAGE_LOADED_AT = typeof performance !== 'undefined' && Number.isFinite(performance.timeOrigin)
  ? performance.timeOrigin
  : Date.now()

/** The host row's configuration-load receipt (P3 配置加载结果上 wire), or
 * `undefined` when the seat is absent (an INIT collect or an old collector). */
function configLoadSeat(t: PropsLocale<'settings'>['t'], load: RestartConfigLoad | undefined): string | undefined {
  if (load === undefined) return undefined
  switch (load.status) {
    case 'applied':
      return load.at === undefined
        ? t('config.load.applied')
        : t('config.load.applied.at', { time: clockStamp(Date.parse(load.at)) })
    case 'pending-restart': return t('config.load.pendingRestart')
    case 'pending-refresh': return t('config.load.pendingRefresh')
    case 'failed': {
      // The seat's spec is 文件:原因 — without a file there is nothing honest
      // to print (only an old/hand-written state gets here), so hide it.
      if (load.file === undefined) return undefined
      const segments = load.file.split(/[\\/]/u)
      return t('config.load.failed', { file: segments[segments.length - 1] ?? load.file, reason: load.reason })
    }
  }
}

/** The client row's load-stamp receipt (P3-4): this page's load instant
 * against the served build's manifest time — display only, the fact behind
 * the known same-commit blindspot. Absent without a readable `builtAt`
 * (a manifest predating the field hides the row — 不撒谎). */
function pageLoadedSeat(t: PropsLocale<'settings'>['t'], builtAt: string | undefined): string | undefined {
  if (builtAt === undefined) return undefined
  const built = Date.parse(builtAt)
  if (!Number.isFinite(built)) return undefined
  const page = clockStamp(PAGE_LOADED_AT)
  const build = clockStamp(built)
  return PAGE_LOADED_AT < built
    ? t('version.pageLoaded.beforeBuild', { page, build })
    : t('version.pageLoaded.afterBuild', { page, build })
}

/** One displayed version row: the localized label and the number it prints. */
export type VersionRow = {
  /** Which machine source this row speaks for (the `data-version-row` seat). */
  readonly key: 'host' | 'page' | 'build'
  /** Localized label printed in the grid's left column. */
  readonly label: string
  /** The formatted number; never empty (an empty leg counts as unreadable). */
  readonly value: string
}

/**
 * The three version numbers as the rows they print (三号直显,
 * prod-version-mgmt-1211 分期4 — the user's改判「都显示出来」): the Host's
 * effective label (what this host process loaded), this page's baked label
 * (`DSH_CLIENT_VERSION_LABEL`, what this bundle shipped), and the build label
 * (what the newest build on disk produced), in that order. Each leg is a
 * separate machine source, so each hides on its own: an absent or empty leg
 * drops its row entirely instead of merging, splitting, or prefixing a
 * survivor (fail-soft — 缺哪腿藏哪腿，全缺不撒谎). No leg at all answers an
 * empty list, and the hover alone then prints `version.absent`.
 * @param t - localized copy seat of the `settings` namespace.
 * @param host - the Host's effective label (wire seat), already formatted.
 * @param page - this page's baked effective label, already formatted.
 * @param build - the newest on-disk build's label (wire seat), already formatted.
 * @returns one row per published leg, in Host, Page, Build order.
 */
export function versionRows(
  t: PropsLocale<'settings'>['t'],
  host: string | undefined,
  page: string | undefined,
  build: string | undefined,
): VersionRow[] {
  const rows: VersionRow[] = []
  const seat = (key: VersionRow['key'], label: string, value: string | undefined): void => {
    if (value === undefined || value === '') return
    rows.push({ key, label, value })
  }
  seat('host', t('version.effective.host'), host)
  seat('page', t('version.effective.page'), page)
  seat('build', t('version.build.label'), build)
  return rows
}

/** One panel row: lamp + axis name + state copy + optional action + optional seats. */
function PanelRow(props: {
  t: PropsLocale<'settings'>['t']
  axisName: 'host' | 'client'
  axis: RestartSignalAxisView | undefined
  action: 'restart' | 'refresh' | undefined
  onAction: () => void
  seat?: string | undefined
  /** Second seat line under the row (P3 receipts: config load / page load). */
  receipt?: string | undefined
}) {
  const { t, axisName, axis, action, onAction, seat, receipt } = props
  const chips = axis === undefined || axis.state !== 'NEED_ACTIVATE' ? [] : activationChips(t, axis)
  return (
    <div className={css.row} data-axis={axisName}>
      <div className={css.rowHead}>
        <span className={css.lamp} data-lamp-state={axis?.state ?? 'absent'} data-linked-build={axis?.linkedBuild} aria-hidden="true" />
        <span className={css.rowName}>{t(axisName === 'host' ? 'version.row.host' : 'version.row.client')}</span>
        {axis !== undefined && <span className={css.rowState}>{axisSignalCopy(t, axisName, axis)}</span>}
        {action !== undefined && (
          <Button variant="outline" className={css.rowAction} onClick={onAction}>
            {t(action === 'restart' ? 'version.action.restart' : 'version.action.refresh')}
          </Button>
        )}
      </div>
      {seat !== undefined && <div className={css.rowSeat}>{seat}</div>}
      {receipt !== undefined && <div className={css.rowSeat}>{receipt}</div>}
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
  // 三号直显 (分期4): the three machine sources, each its own row — the Host's
  // wire seat (`effectiveVersion`, what this process loaded), this page's
  // baked seat (`DSH_CLIENT_VERSION_LABEL`, what this bundle shipped), and the
  // build wire seat (`signal.buildVersion`, what the newest build on disk
  // produced). Each leg is optional and hides on its own (fail-soft).
  const rows = versionRows(t, effectiveVersion, process.env.DSH_CLIENT_VERSION_LABEL, signal?.buildVersion)
  const codeLabel = signal?.version === undefined ? undefined : formatVersionLabel(signal.version)
  // The Code row carries the code number ONLY where the three rows do not
  // already print it — behind a row value counts as printed (the vetoed
  // double version number) — while an all-hidden version area still gets the
  // only number left (Code 必渲染).
  const shownNumbers = rows.map(row => row.value).join('\n')
  const codeRow = codeLabel !== undefined && !shownNumbers.includes(codeLabel) ? codeLabel : undefined
  // The hover resolves at show time (ServerStartedAt precedent): the running
  // age is current however long the page sat over the button.
  const hover = (): string => {
    // Lead: every displayed number inline in row order (`host … · page … ·
    // build …`), an absent leg skipped; nothing at all → the absent copy.
    const summary = rows.length === 0
      ? t('version.absent')
      : rows.map(row => `${row.label} ${row.value}`).join(' · ')
    const lines: string[] = [summary]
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
            {/* Optional linked-tier seat (linked-lamp-red-reopen-1219): the axis's
                confirmed linked-tree build state rides a SECOND attribute so a
                `linkedBuild: 'failed'` NEED_BUILD lamp can repaint red (the tier
                the 12-12 repeal dropped without a 判据源, restored by the
                2026-12-19 user ruling). `undefined` writes NO attribute — an
                absent seat keeps today's cyan exactly, so a degraded wire can
                only ever be a non-red (缺省不写, never a false red). Per-axis:
                the client axis carries no linked reading, so its lamp never gets
                the seat. */}
            <span className={css.lamp} data-lamp-state={host?.state ?? 'absent'} data-linked-build={host?.linkedBuild} />
            <span className={css.lamp} data-lamp-state={client?.state ?? 'absent'} data-linked-build={client?.linkedBuild} />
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
          {/* The pipeline (version-lamp-selfconsistency-1224, 乙案): both axes'
              judgment operands as nodes + comparison edges + condition chips,
              the collapsed five-state diagram, the ABSENT block, the
              display-seat note (判据③) and the reading guide. Renders nothing
              when the judgment carries no `pipeline` seat (fail-soft, zero
              DOM), so a pre-pipeline wire keeps every row assertion intact. */}
          <VersionPipeline
            t={t}
            signal={signal}
            hostLine={host !== undefined ? axisSignalCopy(t, 'host', host) : ''}
            clientLine={client !== undefined ? axisSignalCopy(t, 'client', client) : ''}
            startedAt={startedAt}
          />
          {/* The version area (三号直显, 分期4): a two-column grid — label left,
              value left — one row per published machine source (Host, Page,
              Build), each row hiding entirely when its leg is absent, and the
              Code row appearing only where its number differs from the rows
              above it. */}
          <div className={css.vgrid}>
            {rows.map(row => (
              <Fragment key={row.key}>
                <span className={css.lbl}>{row.label}</span>
                <span className={css.val} data-version-row={row.key}>{row.value}</span>
              </Fragment>
            ))}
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
            receipt={configLoadSeat(t, signal?.configLoad)}
          />
          <PanelRow
            t={t} axisName="client" axis={client}
            action="refresh" onAction={() => { window.location.reload() }}
            receipt={pageLoadedSeat(t, signal?.release?.builtAt)}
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

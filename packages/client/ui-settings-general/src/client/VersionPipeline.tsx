/**
 * Version pipeline (version-lamp-selfconsistency-1224 · 乙案定稿, reworked
 * by panel-v2-1227): the THREE axes' judgment operands laid out as a
 * readable panel — a conclusion head row (lamp-colored status word, the
 * summary instants, and the sole action position as guidance text with zero
 * buttons), the HOST/CLIENT code axes (现源 → ① → 基线 → ② → runtime /
 * release), the independent CONFIG axis (现读 ↔ 生效戳 ① plus the two
 * activation lanes whose items are the moved parts, owner-tagged), thin
 * dashed constant-gray comparison edges (lines only carry connection), the
 * C-chips, and the five-state row (five slim state boxes in one flat
 * horizontal line, current state lit, each box carrying its own condition
 * C-numbers lit one by one, 明暗双态 in the lamp's own tokens).
 *
 * Everything here is DISPLAY: the seat rides the wire post-judge
 * (`signal.pipeline`, collected from the same inputs the judgment consumed)
 * and never feeds a judgment — the seat note says so in copy (判据③). An
 * absent seat renders NOTHING at all (fail-soft, zero DOM), so a pre-pipeline
 * judgment keeps every existing panel assertion untouched.
 *
 * Moved out of the panel by panel-v2-1227 (their copy lives in the ticket's
 * details document): the unavailable-repos explanation block, the four-step
 * reading guide, and the row-number notes.
 *
 * The state words shown in the state row are the machine vocabulary itself
 * (the same strings as `data-lamp-state`); all copy comes through `t`.
 */
import clsx from 'clsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  RestartPipelineConfigLane,
  RestartPipelineNode,
  RestartSignalState,
  RestartSignalView,
} from '../restart.ts'
import css from './VersionPipeline.module.css'

/** The namespace-bound translate seat this component renders through. */
type Translate = PropsLocale<'settings'>['t']

/** A copy key of the settings namespace (or its shared common vocabulary). */
type CopyKey = Parameters<Translate>[0]

/** Props: the wire seat plus the two axis lines the panel rows already print
 * (passed in so this module never imports VersionButton — no import cycle),
 * and the host start instant behind the head row's summary. */
export type VersionPipelineProps = PropsLocale<'settings'> & {
  /** Latest merged view; `undefined`, or a judgment without the pipeline
   * seat, renders nothing (fail-soft, zero DOM). */
  signal?: RestartSignalView | undefined
  /** The host axis's next-step line — the same copy the panel's host row prints. */
  hostLine: string
  /** The client axis's next-step line — the same copy the panel's client row prints. */
  clientLine: string
  /** Host process start instant (ISO 8601) behind the head summary; absent hides the leg. */
  startedAt?: string | undefined
}

/** How a comparison edge reads: green = agrees, yellow = differs, off = the
 * two sides cannot be compared right now (or the browser gate is shut). */
type EdgeLit = 'green' | 'yellow' | 'off'

/** Node ids the panel renders (browser-half ids exist on the client axis,
 * config-axis ids on the config axis). */
type NodeId = 'current' | 'baseline' | 'runtime' | 'baked' | 'release' | 'cfgNow' | 'effective'

/** The five states in row order (the machine vocabulary, verbatim;
 * 相邻叙事 = 要构建 → 在建 → 失败 → 待激活 → 正常, 回执 preview-verdict-2/3). */
const FIVE_STATES = ['NEED_BUILD', 'BUILDING', 'BUILD_FAILED', 'NEED_ACTIVATE', 'OK'] as const

/** Condition chips of the HOST axis in C-number order — the code-layer
 * operands only; the config comparison rides the config axis's own chips
 * (panel-v2-1227 拆轴). Fourth field = the state this condition leads to
 * (the row prints each chip under its own state box). */
const HOST_CHIPS = [
  ['C1', 'building', 'version.pipeline.cond.building', 'BUILDING'],
  ['C2', 'fresh-missing', 'version.pipeline.cond.fresh-missing', 'NEED_BUILD'],
  ['C3', 'build-failed', 'version.pipeline.cond.build-failed', 'BUILD_FAILED'],
  ['C4', 'stamps-unavailable', 'version.pipeline.cond.stamps-unavailable', 'NEED_BUILD'],
  ['C5', 'source-moved', 'version.pipeline.cond.source-moved', 'NEED_BUILD'],
  ['C6', 'runtime-moved', 'version.pipeline.cond.runtime-moved', 'NEED_ACTIVATE'],
  ['C7', 'agree', 'version.pipeline.cond.agree', 'OK'],
] as const

/** Condition chips of the CLIENT axis: the server's seven plus the browser
 * half's own `baked-mismatch` (C7) — the one condition the wire never carries. */
const CLIENT_CHIPS = [
  ['C1', 'building', 'version.pipeline.cond.building', 'BUILDING'],
  ['C2', 'fresh-missing', 'version.pipeline.cond.fresh-missing', 'NEED_BUILD'],
  ['C3', 'build-failed', 'version.pipeline.cond.build-failed', 'BUILD_FAILED'],
  ['C4', 'baseline-missing', 'version.pipeline.cond.baseline-missing', 'NEED_BUILD'],
  ['C5', 'stamps-unavailable', 'version.pipeline.cond.stamps-unavailable', 'NEED_BUILD'],
  ['C6', 'source-moved', 'version.pipeline.cond.source-moved', 'NEED_BUILD'],
  ['C7', 'baked-mismatch', 'version.pipeline.cond.baked-mismatch', 'NEED_ACTIVATE'],
  ['C8', 'agree', 'version.pipeline.cond.agree', 'OK'],
] as const

/** One chip: `[C-number, condition id, copy key, target state]`. */
type ChipSpec = readonly [string, string, CopyKey, RestartSignalState]

/** One instant as a local `YYMMDD.HHMMSS` stamp — the node hash line's
 * freshness signal (display only; an unreadable time simply drops the stamp). */
function nodeStamp(iso: string | undefined): string | undefined {
  if (iso === undefined) return undefined
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return undefined
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(date.getFullYear()).slice(2)}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `.${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** One pipeline node card: title, freeze phrase, `hash8 · stamp` line, the
 *构成 hint, and an optional receipt line under a dashed rule. A node the
 * wire did not fill prints `—` (不撒谎, never a guess). */
function PipelineNode(props: {
  t: Translate
  id: NodeId
  titleKey: CopyKey
  frozenKey: CopyKey
  hintKey: CopyKey
  node: RestartPipelineNode | undefined
  extra?: string | undefined
}) {
  const { t, id, titleKey, frozenKey, hintKey, node, extra } = props
  const hash = node === undefined ? '—' : node.hash.slice(0, 8)
  const stamp = nodeStamp(node?.at)
  const line = stamp === undefined ? hash : `${hash} · ${stamp}`
  return (
    <div className={css.node} data-node={id}>
      <div className={css.nodeTitle}>{t(titleKey)}</div>
      <div className={css.nodeFrozen}>{t(frozenKey)}</div>
      <div className={css.nodeHash}>{line}</div>
      <div className={css.nodeSub}>{t(hintKey)}</div>
      {extra !== undefined && <div className={css.nodeExtra}>{extra}</div>}
    </div>
  )
}

/** One comparison edge: `比较N <agree|differs>` riding a thin dashed
 * constant-gray connector (线只担连接关系), over the pair it joins, who
 * compares, and the state the difference would flip (the preview's label). */
function PipelineEdge(props: {
  t: Translate
  edge: '1' | '2'
  compare: string
  lit: EdgeLit
  whoKey: CopyKey
  targetKey: string
}) {
  const { t, edge, compare, lit, whoKey, targetKey } = props
  const result = lit === 'off'
    ? '—'
    : lit === 'yellow' ? t('version.pipeline.edge.moved') : t('version.pipeline.edge.agree')
  return (
    <div className={css.edge} data-edge={edge} data-lit={lit}>
      <span className={css.edgeMid}>
        <span className={css.eLine} aria-hidden="true" />
        <span className={css.edgeRes}>{t('version.pipeline.edge.compare')}{compare} {result}</span>
        <span className={css.eLine} aria-hidden="true" />
      </span>
      <span className={css.edgeWho}>{t(whoKey)}</span>
      <span className={css.edgeTo}>{t('version.pipeline.edge.to', { state: targetKey })}</span>
    </div>
  )
}

/** One config activation lane: title + status word, the owner-tagged moved
 * items, and the生效方式 line. `pending` wears the warn border (panel-v2-1227). */
function ConfigLane(props: {
  t: Translate
  name: 'hot' | 'restart'
  titleKey: CopyKey
  outKey: CopyKey
  lane: RestartPipelineConfigLane
}) {
  const { t, name, titleKey, outKey, lane } = props
  const statusKey: CopyKey = lane.status === 'pending'
    ? (name === 'hot' ? 'version.pipeline.lane.pendingHot' : 'version.pipeline.lane.pendingCold')
    : 'version.pipeline.lane.applied'
  const fileName = (path: string): string => path.split(/[\\/]/u).pop() ?? path
  return (
    <div className={clsx(css.lane, lane.status === 'pending' && css.lanePend)} data-lane={name} data-status={lane.status}>
      <div className={css.laneTitle}>
        <span>{t(titleKey)}</span>
        <span className={css.laneSt}>{t(statusKey)}</span>
      </div>
      {lane.items.map(item => (
        <div className={css.laneItem} key={`${item.path}#${item.section ?? ''}`}>
          {item.section === undefined ? fileName(item.path) : `${fileName(item.path)} ${item.section}`}
          {' · '}
          <b>{t(item.owner === 'client' ? 'version.pipeline.owner.client' : 'version.pipeline.owner.host')}</b>
        </div>
      ))}
      <div className={css.laneOut}>{t(outKey)}</div>
    </div>
  )
}

/** The five-state row: five slim state boxes in ONE flat horizontal line
 * (相邻叙事 left → right), current state lit bright with a glow, the rest
 * sunken dark — no hub, no radial arrows (2026-12-29 用户裁定: 「every tick」
 * 中枢与斜线零信息量、占位大, 撤). Under each box the conditions that lead
 * to THAT state, each C-number lit in step with its own value — so a lit
 * subset reads as a lit subset (亮没亮, 一眼可辨). State colors = the lamp's
 * own tokens (词表 referenced, never redefined). */
function StateRow(props: {
  state: RestartSignalState
  chips: readonly ChipSpec[]
  litOf: (condition: string) => boolean
}) {
  const { state, chips, litOf } = props
  return (
    <div className={css.stateRow} data-state-row="">
      {FIVE_STATES.map((name) => {
        const lit = name === state
        return (
          <div
            key={name}
            className={css.stateCell}
            data-state={name}
            data-lit={lit ? 'true' : 'false'}
          >
            <span className={clsx(css.stateBox, lit && css.stateBoxLit)}>{name}</span>
            <span className={css.stateConds}>
              {chips.filter(([, , , target]) => target === name).map(([id, condition]) => (
                <i
                  key={id}
                  className={css.sCond}
                  data-state-cond={id}
                  data-lit={litOf(condition) ? 'true' : 'false'}
                >
                  {id}
                </i>
              ))}
            </span>
          </div>
        )
      })}
    </div>
  )
}

/** The collapsed five-state section: the flat state row, every condition's
 * legend row lit in step with its chip (图例同步亮暗), and the re-judge note.
 * The chips themselves live at block level, once. */
function StateDiagram(props: {
  t: Translate
  state: RestartSignalState
  chips: readonly ChipSpec[]
  litOf: (condition: string) => boolean
}) {
  const { t, state, chips, litOf } = props
  return (
    <details className={css.states}>
      <summary className={css.statesSummary}>{t('version.pipeline.states')}</summary>
      <div className={css.statesBody}>
        <StateRow state={state} chips={chips} litOf={litOf} />
        <div className={css.legend}>
          {chips.map(([id, condition, key]) => {
            const lit = litOf(condition)
            return (
              <div
                key={id}
                className={clsx(css.legendRow, lit && css.legendRowOn)}
                data-legend-condition={id}
                data-lit={lit ? 'true' : 'false'}
              >
                <span className={css.legendKey}>{id}</span>
                <span className={css.legendText}>{t(key)}</span>
              </div>
            )
          })}
        </div>
        <p className={css.rejudge}>{t('version.pipeline.rejudge')}</p>
      </div>
    </details>
  )
}

/**
 * Render the head row, all three pipelines, the display-seat note — or
 * nothing at all when the judgment carries no seat.
 * @param props - the wire seat, the localized copy, the two axis lines, and
 *   the host start instant behind the summary.
 * @returns the pipeline section, or `null` (fail-soft, zero DOM).
 */
export function VersionPipeline({ t, signal, hostLine, clientLine, startedAt }: VersionPipelineProps) {
  const pipeline = signal?.pipeline
  if (signal === undefined || pipeline === undefined) return null
  // The browser half: the page's baked identity against the served release.
  // The merged view only flips to NEED_ACTIVATE['built'] when the server side
  // was OK, so that flip IS the baked mismatch, and any other client state
  // means the server gate (仅当本轴①=OK) is shut — the edge reads `off`.
  const bakedMismatch = signal.client.state === 'NEED_ACTIVATE'
    && (signal.client.reasons ?? []).includes('built')
  const browserHalf = signal.client.state === 'OK' || signal.client.state === 'NEED_ACTIVATE'
  const pageCommit = process.env.DSH_CLIENT_COMMIT_HASH
  // The condition interfaces are fixed-key while chips look up by id, so view
  // them as records (the seat validator already proved the exact vocabulary).
  const hostConditions = pipeline.host.conditions as unknown as Readonly<Record<string, boolean>>
  const clientConditions = pipeline.client.conditions as unknown as Readonly<Record<string, boolean>>
  const configConditions = pipeline.config.conditions as unknown as Readonly<Record<string, boolean>>
  const hostLit = (condition: string): boolean => hostConditions[condition] === true
  const clientLit = (condition: string): boolean =>
    condition === 'baked-mismatch' ? bakedMismatch : clientConditions[condition] === true
  const hostNodes = pipeline.host.nodes
  const clientNodes = pipeline.client.nodes
  const configNodes = pipeline.config.nodes
  const release = signal.release
  const hostEdge1: EdgeLit = hostConditions['stamps-unavailable'] === true
    ? 'off' : hostConditions['source-moved'] === true ? 'yellow' : 'green'
  const clientEdge1: EdgeLit = clientConditions['stamps-unavailable'] === true
    ? 'off' : clientConditions['source-moved'] === true ? 'yellow' : 'green'
  // Head row (panel-v2-1227 · 三轴合成结论): status word in the lamp's own
  // color, the summary instants, and the sole action position as guidance
  // text (动作词单源 = configLoad 回执 × 热判定; zero buttons — the real
  // restart entry stays the settings page's version button with confirm).
  const configLoad = signal.configLoad
  const failedFile = configLoad?.file === undefined
    ? undefined
    : (configLoad.file.split(/[\\/]/u).pop() ?? configLoad.file)
  const cfgWord = configLoad === undefined ? undefined
    : configLoad.status === 'failed'
      ? (failedFile === undefined
        ? undefined
        : t('config.load.failed', { file: failedFile, reason: configLoad.reason }))
      : configLoad.status === 'pending-restart' ? t('config.load.pendingRestart')
        : configLoad.status === 'pending-refresh' ? t('config.load.pendingRefresh')
          : t('config.load.applied')
  const cfgStatus = configLoad?.status
  const hostBad = signal.host.state !== 'OK'
  const clientBad = signal.client.state !== 'OK'
  const headWord = cfgWord !== undefined && cfgStatus !== 'applied'
    ? (hostBad ? `${cfgWord} · ${hostLine}` : cfgWord)
    : hostBad ? hostLine
      : clientBad ? clientLine
        : t('version.pipeline.head.ok')
  const headState: RestartSignalState = cfgStatus === 'failed' ? 'BUILD_FAILED'
    : cfgStatus === 'pending-restart' || cfgStatus === 'pending-refresh' ? 'NEED_ACTIVATE'
      : hostBad ? signal.host.state
        : clientBad ? signal.client.state
          : 'OK'
  const sumLegs: string[] = []
  const cfgAt = nodeStamp(configLoad?.at)
  if (cfgAt !== undefined) sumLegs.push(t('version.pipeline.sum.config', { time: cfgAt }))
  if (signal.effectiveVersion !== undefined) sumLegs.push(t('version.pipeline.sum.host', { v: signal.effectiveVersion }))
  if (signal.buildVersion !== undefined) sumLegs.push(t('version.pipeline.sum.build', { v: signal.buildVersion }))
  const startStamp = nodeStamp(startedAt)
  if (startStamp !== undefined) sumLegs.push(t('version.pipeline.sum.start', { time: startStamp }))
  const actText = cfgStatus === 'failed' ? t('version.pipeline.act.failed')
    : cfgStatus === 'pending-refresh' ? t('version.pipeline.act.refresh')
      : cfgStatus === 'pending-restart' ? t('version.pipeline.act.restart')
        : ''
  const cfgMoved = configConditions['moved'] === true
  const cfgLoadFailed = configConditions['load-failed'] === true
  const cfgEdge: EdgeLit = cfgMoved ? 'yellow' : 'green'
  const cfgLampState: RestartSignalState = cfgLoadFailed ? 'BUILD_FAILED'
    : cfgMoved || cfgStatus === 'pending-restart' || cfgStatus === 'pending-refresh' ? 'NEED_ACTIVATE'
      : 'OK'
  const cfgAxisWord = cfgWord !== undefined && cfgStatus !== 'applied' ? cfgWord
    : cfgMoved ? t('version.pipeline.lane.pendingCold')
      : t('version.pipeline.head.ok')
  return (
    <div className={css.section} data-pipeline="">
      {/* 头行 = 三轴合成结论 + 唯一动作位（指引文字，零按钮）。 */}
      <div className={css.headrow} data-head="">
        <div className={css.headState}>
          <i className={clsx(css.dot, css.headDot)} data-lamp-state={headState} aria-hidden="true" />
          <span className={css.headWord}>{headWord}</span>
        </div>
        {sumLegs.length > 0 && <div className={css.headSum}>{sumLegs.join(' · ')}</div>}
        <span className={css.actText} data-act="">{actText}</span>
      </div>

      <div className={css.title}>{t('version.pipeline.title')}</div>

      {/* HOST axis (code layer): 现源 → ① → 基线 → ② → runtime. */}
      <div className={css.axis} data-pipeline-axis="host">
        <div className={css.axisHead}>
          <span className={css.axisName}>
            {t('version.pipeline.host')}
            <em className={css.axisSub}>{t('version.pipeline.host.sub')}</em>
          </span>
          <span className={css.lampSum}>
            <i className={css.dot} data-lamp-state={signal.host.state} aria-hidden="true" />
            {hostLine}
          </span>
        </div>
        <div className={css.flow}>
          <PipelineNode
            t={t} id="current"
            titleKey="version.pipeline.node.current"
            frozenKey="version.pipeline.frozen.current"
            hintKey="version.pipeline.hint.current"
            node={hostNodes.current}
          />
          <PipelineEdge
            t={t} edge="1" compare="①" lit={hostEdge1}
            whoKey="version.pipeline.edge.who.source"
            targetKey="NEED_BUILD(source)"
          />
          <PipelineNode
            t={t} id="baseline"
            titleKey="version.pipeline.node.baseline"
            frozenKey="version.pipeline.frozen.baseline"
            hintKey="version.pipeline.hint.baseline"
            node={hostNodes.baseline}
          />
          <PipelineEdge
            t={t} edge="2" compare="②"
            lit={hostConditions['runtime-moved'] === true ? 'yellow' : 'green'}
            whoKey="version.pipeline.edge.who.runtime"
            targetKey="NEED_ACTIVATE(built)"
          />
          <PipelineNode
            t={t} id="runtime"
            titleKey="version.pipeline.node.runtime"
            frozenKey="version.pipeline.frozen.runtime"
            hintKey="version.pipeline.hint.runtime"
            node={hostNodes.runtime}
          />
        </div>
        <div className={css.chips}>
          {HOST_CHIPS.map(([id, condition]) => {
            const lit = hostLit(condition)
            return (
              <span key={id} className={css.chip} data-condition={id} data-lit={lit ? 'true' : 'false'}>
                {id}
              </span>
            )
          })}
        </div>
        <StateDiagram t={t} state={signal.host.state} chips={HOST_CHIPS} litOf={hostLit} />
      </div>

      {/* CLIENT axis (code layer): 现源 → ① → 基线 → [gate] → 烤入 → ② → release. */}
      <div className={css.axis} data-pipeline-axis="client">
        <div className={css.axisHead}>
          <span className={css.axisName}>
            {t('version.pipeline.client')}
            <em className={css.axisSub}>{t('version.pipeline.client.sub')}</em>
          </span>
          <span className={css.lampSum}>
            <i className={css.dot} data-lamp-state={signal.client.state} aria-hidden="true" />
            {clientLine}
          </span>
        </div>
        <div className={css.flow}>
          <PipelineNode
            t={t} id="current"
            titleKey="version.pipeline.node.current"
            frozenKey="version.pipeline.frozen.current"
            hintKey="version.pipeline.hint.current"
            node={clientNodes.current}
          />
          <PipelineEdge
            t={t} edge="1" compare="①" lit={clientEdge1}
            whoKey="version.pipeline.edge.who.source"
            targetKey="NEED_BUILD(source)"
          />
          <PipelineNode
            t={t} id="baseline"
            titleKey="version.pipeline.node.baseline"
            frozenKey="version.pipeline.frozen.baseline"
            hintKey="version.pipeline.hint.baseline"
            node={clientNodes.baseline}
          />
          <span className={css.gate} data-gate={browserHalf ? 'on' : 'off'}>
            {t('version.pipeline.gate')}
          </span>
          <PipelineNode
            t={t} id="baked"
            titleKey="version.pipeline.node.baked"
            frozenKey="version.pipeline.frozen.bake"
            hintKey="version.pipeline.hint.baked"
            node={pageCommit === undefined ? undefined : { hash: pageCommit }}
          />
          <PipelineEdge
            t={t} edge="2" compare="②"
            lit={!browserHalf ? 'off' : bakedMismatch ? 'yellow' : 'green'}
            whoKey="version.pipeline.edge.who.bake"
            targetKey="NEED_ACTIVATE(built)"
          />
          <PipelineNode
            t={t} id="release"
            titleKey="version.pipeline.node.release"
            frozenKey="version.pipeline.frozen.baseline"
            hintKey="version.pipeline.hint.release"
            node={release === undefined
              ? undefined
              : { hash: release.commit, ...(release.builtAt === undefined ? {} : { at: release.builtAt }) }}
          />
        </div>
        <div className={css.chips}>
          {CLIENT_CHIPS.map(([id, condition]) => {
            const lit = clientLit(condition)
            return (
              <span key={id} className={css.chip} data-condition={id} data-lit={lit ? 'true' : 'false'}>
                {id}
              </span>
            )
          })}
        </div>
        <StateDiagram t={t} state={signal.client.state} chips={CLIENT_CHIPS} litOf={clientLit} />
      </div>

      {/* CONFIG axis (panel-v2-1227 · 独立轴): 配置生效链 — 现读 ↔ 生效戳 ①
          plus the two activation lanes (按生效方式分双泳道, owner-tagged). */}
      <div className={css.axis} data-pipeline-axis="config">
        <div className={css.axisHead}>
          <span className={css.axisName}>
            {t('version.pipeline.config')}
            <em className={css.axisSub}>{t('version.pipeline.config.sub')}</em>
          </span>
          <span className={css.lampSum}>
            <i className={css.dot} data-lamp-state={cfgLampState} aria-hidden="true" />
            {cfgAxisWord}
          </span>
        </div>
        <div className={css.flow}>
          <PipelineNode
            t={t} id="cfgNow"
            titleKey="version.pipeline.node.cfgNow"
            frozenKey="version.pipeline.frozen.current"
            hintKey="version.pipeline.hint.cfgNow"
            node={configNodes.current}
          />
          <PipelineEdge
            t={t} edge="1" compare="①" lit={cfgEdge}
            whoKey="version.pipeline.edge.who.config"
            targetKey="NEED_ACTIVATE(config)"
          />
          <PipelineNode
            t={t} id="effective"
            titleKey="version.pipeline.node.effective"
            frozenKey="version.pipeline.frozen.applied"
            hintKey="version.pipeline.hint.effective"
            node={configNodes.effective}
            extra={cfgWord}
          />
        </div>
        <div className={css.lanes}>
          <ConfigLane
            t={t} name="hot"
            titleKey="version.pipeline.lane.hot"
            outKey="version.pipeline.lane.outHot"
            lane={pipeline.config.lanes.hot}
          />
          <ConfigLane
            t={t} name="restart"
            titleKey="version.pipeline.lane.restart"
            outKey="version.pipeline.lane.outCold"
            lane={pipeline.config.lanes.restart}
          />
        </div>
        <div className={css.chips}>
          <span className={css.chip} data-condition="config-moved" data-lit={cfgMoved ? 'true' : 'false'}>
            config-moved
          </span>
          <span className={css.chip} data-condition="load-failed" data-lit={cfgLoadFailed ? 'true' : 'false'}>
            load-failed
          </span>
        </div>
      </div>

      {/* 判据③: the numbers are display seats — said in copy, on the panel. */}
      <div className={css.seatNote} data-seat-note="">{t('version.pipeline.seatNote')}</div>
    </div>
  )
}

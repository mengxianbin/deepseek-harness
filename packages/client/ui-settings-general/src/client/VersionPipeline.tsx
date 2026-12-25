/**
 * Version pipeline (version-lamp-selfconsistency-1224 · 乙案定稿): the two
 * axes' judgment operands laid out as a readable pipeline inside the version
 * panel — node cards (`hash · freeze instant`), comparison edges (green =
 * agrees, yellow = differs, off = not applicable), the client axis's
 * browser-half gate, the C1-C8 condition chips that light one by one, the
 * collapsed five-state diagram (current state lit, legend rows mirroring
 * their chips), the ABSENT block, and the four-step reading guide.
 *
 * Everything here is DISPLAY: the seat rides the wire post-judge
 * (`signal.pipeline`, collected from the same inputs the judgment consumed)
 * and never feeds a judgment — the seat note says so in copy (判据③). An
 * absent seat renders NOTHING at all (fail-soft, zero DOM), so a pre-pipeline
 * judgment keeps every existing panel assertion untouched.
 *
 * The state words shown in the diagram are the machine vocabulary itself
 * (the same strings as `data-lamp-state`); all copy comes through `t`.
 */
import clsx from 'clsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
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
 * (passed in so this module never imports VersionButton — no import cycle). */
export type VersionPipelineProps = PropsLocale<'settings'> & {
  /** Latest merged view; `undefined`, or a judgment without the pipeline
   * seat, renders nothing (fail-soft, zero DOM). */
  signal?: RestartSignalView | undefined
  /** The host axis's next-step line — the same copy the panel's host row prints. */
  hostLine: string
  /** The client axis's next-step line — the same copy the panel's client row prints. */
  clientLine: string
}

/** How a comparison edge reads: green = agrees, yellow = differs, off = the
 * two sides cannot be compared right now (or the browser gate is shut). */
type EdgeLit = 'green' | 'yellow' | 'off'

/** Node ids the panel renders (browser-half ids exist on the client axis only). */
type NodeId = 'current' | 'baseline' | 'runtime' | 'config' | 'baked' | 'release'

/** The five states in diagram order (the machine vocabulary, verbatim). */
const FIVE_STATES = ['BUILDING', 'BUILD_FAILED', 'NEED_BUILD', 'NEED_ACTIVATE', 'OK'] as const

/** Condition chips of the HOST axis in C-number order — C4..C7 are the host
 * operands (the client axis numbers its own four through C6, see below). */
const HOST_CHIPS = [
  ['C1', 'building', 'version.pipeline.cond.building'],
  ['C2', 'fresh-missing', 'version.pipeline.cond.fresh-missing'],
  ['C3', 'build-failed', 'version.pipeline.cond.build-failed'],
  ['C4', 'stamps-unavailable', 'version.pipeline.cond.stamps-unavailable'],
  ['C5', 'source-moved', 'version.pipeline.cond.source-moved'],
  ['C6', 'config-moved', 'version.pipeline.cond.config-moved'],
  ['C7', 'runtime-moved', 'version.pipeline.cond.runtime-moved'],
  ['C8', 'agree', 'version.pipeline.cond.agree'],
] as const

/** Condition chips of the CLIENT axis: the server's seven plus the browser
 * half's own `baked-mismatch` (C7) — the one condition the wire never carries. */
const CLIENT_CHIPS = [
  ['C1', 'building', 'version.pipeline.cond.building'],
  ['C2', 'fresh-missing', 'version.pipeline.cond.fresh-missing'],
  ['C3', 'build-failed', 'version.pipeline.cond.build-failed'],
  ['C4', 'baseline-missing', 'version.pipeline.cond.baseline-missing'],
  ['C5', 'stamps-unavailable', 'version.pipeline.cond.stamps-unavailable'],
  ['C6', 'source-moved', 'version.pipeline.cond.source-moved'],
  ['C7', 'baked-mismatch', 'version.pipeline.cond.baked-mismatch'],
  ['C8', 'agree', 'version.pipeline.cond.agree'],
] as const

/** One chip: `[C-number, condition id, copy key]`. */
type ChipSpec = readonly [string, string, CopyKey]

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

/** One pipeline node card: title, freeze phrase, `hash8 · stamp` line, and
 * the构成 hint. A node the wire did not fill prints `—` (不撒谎, never a guess). */
function PipelineNode(props: {
  t: Translate
  id: NodeId
  titleKey: CopyKey
  frozenKey: CopyKey
  hintKey: CopyKey
  node: RestartPipelineNode | undefined
}) {
  const { t, id, titleKey, frozenKey, hintKey, node } = props
  const hash = node === undefined ? '—' : node.hash.slice(0, 8)
  const stamp = nodeStamp(node?.at)
  const line = stamp === undefined ? hash : `${hash} · ${stamp}`
  return (
    <div className={css.node} data-node={id}>
      <div className={css.nodeTitle}>{t(titleKey)}</div>
      <div className={css.nodeFrozen}>{t(frozenKey)}</div>
      <div className={css.nodeHash}>{line}</div>
      <div className={css.nodeSub}>{t(hintKey)}</div>
    </div>
  )
}

/** One comparison edge: `比较N <agree|differs>` over the pair it joins, who
 * compares, and the state the difference would flip (the preview's label). */
function PipelineEdge(props: {
  t: Translate
  edge: '1' | '2' | '3'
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
      <span className={css.edgeRes}>{t('version.pipeline.edge.compare')}{compare} {result}</span>
      <span className={css.edgeLine}>── ↔ ──</span>
      <span className={css.edgeWho}>{t(whoKey)}</span>
      <span className={css.edgeTo}>{t('version.pipeline.edge.to', { state: targetKey })}</span>
    </div>
  )
}

/** The collapsed five-state diagram: the current state box lit, every
 * condition's legend row lit in step with its chip (图例同步亮暗), and the
 * re-judge note. The chips themselves live at block level, once. */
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
        <div className={css.stateBoxes}>
          {FIVE_STATES.map(name => (
            <span
              key={name}
              className={css.stateBox}
              data-state={name}
              data-lit={name === state ? 'true' : 'false'}
            >
              {name}
            </span>
          ))}
        </div>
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
 * Render both pipelines, the ABSENT explanation, the display-seat note, and
 * the reading guide — or nothing at all when the judgment carries no seat.
 * @param props - the wire seat, the localized copy, and the two axis lines.
 * @returns the pipeline section, or `null` (fail-soft, zero DOM).
 */
export function VersionPipeline({ t, signal, hostLine, clientLine }: VersionPipelineProps) {
  const pipeline = signal?.pipeline
  if (signal === undefined || pipeline === undefined) return null
  // The browser half: the page's baked identity against the served release.
  // The merged view only flips to NEED_ACTIVATE['built'] when the server side
  // was OK, so that flip IS the baked mismatch, and any other client state
  // means the server gate (仅当①=OK) is shut — the edge reads `off`.
  const bakedMismatch = signal.client.state === 'NEED_ACTIVATE'
    && (signal.client.reasons ?? []).includes('built')
  const browserHalf = signal.client.state === 'OK' || signal.client.state === 'NEED_ACTIVATE'
  const pageCommit = process.env.DSH_CLIENT_COMMIT_HASH
  // The condition interfaces are fixed-key while chips look up by id, so view
  // them as records (the seat validator already proved the exact vocabulary).
  const hostConditions = pipeline.host.conditions as unknown as Readonly<Record<string, boolean>>
  const clientConditions = pipeline.client.conditions as unknown as Readonly<Record<string, boolean>>
  const hostLit = (condition: string): boolean => hostConditions[condition] === true
  const clientLit = (condition: string): boolean =>
    condition === 'baked-mismatch' ? bakedMismatch : clientConditions[condition] === true
  const hostNodes = pipeline.host.nodes
  const clientNodes = pipeline.client.nodes
  const release = signal.release
  const absent = pipeline.client.absent
  const hostEdge1: EdgeLit = hostConditions['stamps-unavailable'] === true
    ? 'off' : hostConditions['source-moved'] === true ? 'yellow' : 'green'
  const clientEdge1: EdgeLit = clientConditions['stamps-unavailable'] === true
    ? 'off' : clientConditions['source-moved'] === true ? 'yellow' : 'green'
  return (
    <div className={css.section} data-pipeline="">
      <div className={css.title}>{t('version.pipeline.title')}</div>

      {/* HOST pipeline: 现源 → ① → 基线 → ② → runtime → ③ → config. */}
      <div className={css.axis} data-pipeline-axis="host">
        <div className={css.axisHead}>
          <span className={css.axisName}>{t('version.pipeline.host')}</span>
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
          <PipelineEdge
            t={t} edge="3" compare="③"
            lit={hostConditions['config-moved'] === true ? 'yellow' : 'green'}
            whoKey="version.pipeline.edge.who.config"
            targetKey="NEED_ACTIVATE(config)"
          />
          <PipelineNode
            t={t} id="config"
            titleKey="version.pipeline.node.config"
            frozenKey="version.pipeline.frozen.current"
            hintKey="version.pipeline.hint.config"
            node={hostNodes.config}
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

      {/* CLIENT pipeline: 现源 → ① → 基线 → [gate] → 烤入 → ② → release. */}
      <div className={css.axis} data-pipeline-axis="client">
        <div className={css.axisHead}>
          <span className={css.axisName}>{t('version.pipeline.client')}</span>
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
        {absent !== undefined && absent.length > 0 && (
          <div className={css.absent} data-absent="">
            <div className={css.absentTitle}>
              {t('version.pipeline.absent.title', { repos: absent.join(', ') })}
            </div>
            <ul className={css.absentList}>
              <li>{t('version.pipeline.absent.impact1')}</li>
              <li>{t('version.pipeline.absent.impact2')}</li>
              <li>{t('version.pipeline.absent.impact3')}</li>
            </ul>
          </div>
        )}
        <StateDiagram t={t} state={signal.client.state} chips={CLIENT_CHIPS} litOf={clientLit} />
      </div>

      {/* 判据③: the numbers are display seats — said in copy, on the panel. */}
      <div className={css.seatNote} data-seat-note="">{t('version.pipeline.seatNote')}</div>
      <div className={css.read}>
        <div className={css.readTitle}>{t('version.pipeline.read.title')}</div>
        <ol className={css.readList}>
          <li>{t('version.pipeline.read.1')}</li>
          <li>{t('version.pipeline.read.2')}</li>
          <li>{t('version.pipeline.read.3')}</li>
          <li>{t('version.pipeline.read.4')}</li>
        </ol>
      </div>
    </div>
  )
}

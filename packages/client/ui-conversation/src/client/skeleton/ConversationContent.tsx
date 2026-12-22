import { useCallback, useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import {
  setSessionAttentionTier,
  type AttentionTier,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { IconChevronDownOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConversationContentProps, ConversationViewsProps, InputZone } from '../contract/slots.ts'
import { HeroShell, WorkspaceChip, workspaceLabel } from './EmptyHero.tsx'
import { ContextMeter } from './ContextMeter.tsx'
import css from './ConversationRoot.module.css'

function ConversationSessionView({ renderSlot }: ConversationViewsProps) {
  return renderSlot('conversation.session', {})
}

function NoConversationWidthControls() {
  return null
}

/**
 * Render the shared Conversation body and its occurrence-selected local Components.
 * @param props - Factory input, standard Session sources, and Conversation seats.
 * @returns the Conversation view, Composer, and optional width controls.
 */
export function ConversationContent(props: ConversationContentProps) {
  const {
    sessionId, phase, hero, useSession, useSessions, useSessionStatus,
    useWorkspaces, useInput, useComposerBlock, renderSlot, renderSlotChain,
    moveDraft, t, useFactorySlot, useProjection,
  } = props
  const session = useSession(snapshot => snapshot)
  const Views = useFactorySlot('views', ConversationSessionView)
  const WidthControls = useFactorySlot('widthControls', NoConversationWidthControls)
  const [body, setBody] = useState<HTMLDivElement | null>(null)
  const pendingInteraction = useSessionStatus(snapshot =>
    sessionId === undefined ? undefined : snapshot.get(sessionId)?.pendingInteraction)
  const inputState = useInput(s => s)
  const cwd = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.cwd)
  const workspaces = useWorkspaces(s => s)
  // A plugin this package cannot import (ui-model-selection) says this session cannot
  // send; its reason is already localized by whoever raised it.
  const composerBlock = useComposerBlock(block => block)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [pendingWorkspaceId, setPendingWorkspaceId] = useState<WorkspaceId | undefined>()
  const pickerAnchor = useRef<HTMLButtonElement>(null)

  // 新建面板【C ▾】分组按钮 (abcd-attention-landing-1206 分期5, 1202 §十一#9;
  // 下拉箭头 = 工作区 chip 同款 chevron —— 用户 2026-12-09 实机反馈裁定弃 ⬇️
  // emoji、改普通下拉按钮, abcd-tier-ui-1209 迭代):
  // the create-time attention tier. 无记忆 — every fresh 新建 attempt starts at
  // C, so the state resets on a Session switch (the `activity` reset-on-switch
  // pattern), EXCEPT the cold leg undefined → id: that is the same attempt's
  // blank Session landing, which keeps the pick so it can stamp it then.
  // 选档只作用本次新建 (stamped onto this Session's log projection through the
  // Host's single writer), 不阻断发送 — no pick means no write at all, and the
  // fail-open default reads C.
  const [heroTier, setHeroTier] = useState<AttentionTier>('C')
  const [heroTierMenuOpen, setHeroTierMenuOpen] = useState(false)
  // A pick made before the attempt's Session exists (true cold start) flushes
  // here the moment the id lands; picks with an id already stamp inline.
  const [pendingTierStamp, setPendingTierStamp] = useState<AttentionTier | undefined>(undefined)
  const previousHeroSessionRef = useRef(sessionId)
  useEffect(() => {
    const previous = previousHeroSessionRef.current
    previousHeroSessionRef.current = sessionId
    if (previous === sessionId) return
    if (previous === undefined && sessionId !== undefined) return
    setHeroTier('C')
    setPendingTierStamp(undefined)
    setHeroTierMenuOpen(false)
  }, [sessionId])
  useEffect(() => {
    if (pendingTierStamp === undefined || sessionId === undefined) return
    // Audit face (attention-tier-audit-1210): this cold-leg flush is exactly
    // the write that arrives "by itself" seconds after create — label it so
    // the access line can name it apart from an inline pick.
    void setSessionAttentionTier(sessionId, pendingTierStamp, { source: 'ui-conversation/hero-tier-pending' })
    setPendingTierStamp(undefined)
  }, [pendingTierStamp, sessionId])
  const pickHeroTier = (tier: AttentionTier): void => {
    setHeroTier(tier)
    setHeroTierMenuOpen(false)
    if (sessionId !== undefined) void setSessionAttentionTier(sessionId, tier, { source: 'ui-conversation/hero-tier-pick' })
    else setPendingTierStamp(tier)
  }

  // The toolbar activity (`conversation.input.activity` expansion) lives at
  // the seat layer with the dock row it hides: the row is no longer inside
  // InputBar, so the bar reports expansion up through its owner props
  // (onActiveChange) and the row reads it here. Reset on Session switch, as
  // the state did when it lived inside the bar.
  const [activity, setActivity] = useState(false)
  useEffect(() => { setActivity(false) }, [sessionId])
  // A takeover landing while the toolbar is expanded would strand that state
  // on a bar the chain has hidden: release it the moment a pending
  // interaction arrives, the same spirit as the activity seat's
  // release-on-unmount contract.
  const hadPendingInteraction = useRef(pendingInteraction !== undefined)
  useEffect(() => {
    const pending = pendingInteraction !== undefined
    if (pending && !hadPendingInteraction.current) setActivity(false)
    hadPendingInteraction.current = pending
  }, [pendingInteraction])

  // Publishes the two live measurements floating View chrome reads off the
  // scroll body: the seat's height as --dsh-composer-height, so controls clear
  // the composer as it grows, and the scrollport's own height as
  // --dsh-conversation-viewport-height, so a control can sit in the band the
  // seat leaves visible. The scrollport's width goes on the body as
  // --dsh-conversation-viewport-width, where the end reserve's lengths derive
  // from it for the scrollport and the width handles alike; the width counts
  // the scrollport's padding, so the inset it sizes does not change it.
  // Callback ref, not an effect; stable identity prevents observer churn
  // while the first blank session fills the resident body outlet.
  const seatObserver = useRef<ResizeObserver | null>(null)
  const seatResizeRef = useCallback((seat: HTMLDivElement | null): void => {
    seatObserver.current?.disconnect()
    seatObserver.current = null
    const scroller = seat?.parentElement ?? null
    if (seat === null || scroller === null) return
    const content = scroller.closest<HTMLElement>('[data-conversation-content]')
    /* v8 ignore next -- the scroll body renders only inside the Conversation body. */
    if (content === null) return
    let width: number | undefined
    seatObserver.current = new ResizeObserver(() => {
      scroller.style.setProperty('--dsh-composer-height', `${seat.offsetHeight}px`)
      scroller.style.setProperty(
        '--dsh-conversation-viewport-height',
        `${scroller.clientHeight}px`,
      )
      // The body is an ancestor of the whole transcript: write its property only when the width changes,
      // not on every report of the composer's height.
      if (scroller.clientWidth === width) return
      width = scroller.clientWidth
      content.style.setProperty('--dsh-conversation-viewport-width', `${width}px`)
    })
    seatObserver.current.observe(seat)
    // The scrollport's border box: its end inset changes only the content box, and no published length depends on that.
    seatObserver.current.observe(scroller, { box: 'border-box' })
  }, [])

  const sessionWorkspace = sessionId === undefined
    ? undefined
    : workspaces.items.find(workspace => workspace.sessionIds.includes(sessionId))
  const pendingWorkspace = workspaces.items.find(
    workspace => workspace.workspaceId === pendingWorkspaceId,
  )

  // Clear the pending pick once the session lands in it, or when the picked
  // workspace disappears from a ready list (deleted from the sidebar).
  useEffect(() => {
    if (pendingWorkspaceId === undefined) return
    if (sessionWorkspace?.workspaceId === pendingWorkspaceId
      || (workspaces.phase === 'ready' && pendingWorkspace === undefined)) {
      setPendingWorkspaceId(undefined)
    }
  }, [pendingWorkspaceId, sessionWorkspace?.workspaceId, workspaces.phase, pendingWorkspace])

  const zone: InputZone | undefined =
    session === undefined || inputState === undefined ? undefined : { session, input: inputState }

  // The chip is a selector; label resolution walks the flow top-down:
  //   1. a just-picked workspace (pending) → its title;
  //   2. cold start, no session yet → placeholder ("Choose workspace");
  //   3. the blank session's workspace is in the list → its title;
  //   4. list still loading → cwd folder name bridges so the title does not
  //      flash on refresh (empty cwd → placeholder);
  //   5. list ready but no owning workspace (deleted from the sidebar) →
  //      placeholder, never the deleted folder's name via cwd.
  // A title still automatic reads in the reader's language, matching the
  // sidebar row the same Workspace has there.
  const storedChipTitle = pendingWorkspace?.title
    ?? (sessionId === undefined
      ? undefined
      : sessionWorkspace?.title
        ?? (workspaces.phase === 'ready' || cwd === undefined || cwd === ''
          ? undefined
          : workspaceLabel(cwd)))
  const chipTitle = storedChipTitle === undefined
    ? undefined
    : workspaceDisplayTitle(storedChipTitle, t('workspace.defaultName'))

  const heroWorkspaceRow = (
    <div className={css.heroWorkspaceRow}>
      <WorkspaceChip
        buttonRef={pickerAnchor}
        label={chipTitle}
        menuOpen={pickerOpen}
        onClick={() => { setPickerOpen(open => !open) }}
        t={t}
      />
      {/* 新建面板【C ▾】分组按钮 (abcd-attention-landing-1206 分期5, 1202
          §十一#9; 箭头 = 工作区 chip 同款 chevron 图标, abcd-tier-ui-1209 用户
          2026-12-09 反馈弃 ⬇️ emoji): sits right of the workspace chip, opens
          the four-tier menu (文案 = 拍板原话), 无记忆 (state resets per 新建
          attempt), 选档只作用本次新建 (stamped through the Host's single
          writer), 不阻断发送 — type="button" keeps it out of the composer's
          submit path and it never takes focus from the input. */}
      <Menu
        open={heroTierMenuOpen}
        onClose={() => { setHeroTierMenuOpen(false) }}
        items={(['A', 'B', 'C', 'D'] as const).map(tier => ({
          id: `hero-tier-${tier}`,
          label: t(`hero.tier.${tier}`),
        }))}
        selectedIds={[`hero-tier-${heroTier}`]}
        onSelect={(id) => {
          if (!id.startsWith('hero-tier-')) return
          pickHeroTier(id.slice('hero-tier-'.length) as AttentionTier)
        }}
        align="start"
        dense
        portal
        anchor={(
          <button
            type="button"
            className={css.heroTierButton}
            data-tier={heroTier}
            aria-label={t('hero.tier.button', { tier: heroTier })}
            aria-haspopup="menu"
            aria-expanded={heroTierMenuOpen}
            onClick={() => { setHeroTierMenuOpen(v => !v) }}
          >
            <span className={clsx(css.heroTierFace, css[`heroTier${heroTier}`])} aria-hidden="true">{heroTier}</span>
            <IconChevronDownOutlineRegular className={css.heroTierCaret} size={12} />
          </button>
        )}
      />
      {renderSlot('conversation.hero.workspace', {
        open: pickerOpen,
        anchorRef: pickerAnchor,
        selectedId: pendingWorkspaceId ?? sessionWorkspace?.workspaceId,
        onPick: (workspaceId) => {
          setPickerOpen(false)
          setPendingWorkspaceId(workspaceId)
          void props.onWorkspaceSelected(workspaceId, moveDraft).catch(() => {
            setPendingWorkspaceId(current => current === workspaceId ? undefined : current)
          })
        },
        onClose: () => { setPickerOpen(false) },
      })}
      {/* The options wrapper is always a direct child of the row: the
          git-graph BranchChip portals itself immediately before this marker,
          which is what keeps the branch chip beside the workspace chip. Slot
          content renders only with a Session; empty, the group collapses. */}
      <div className={css.heroOptions}>
        {sessionId === undefined ? null : renderSlot('conversation.hero.options', {})}
      </div>
      {/* Trailing group at the row's right edge: the preset seat is the
          row's last control. */}
      <div className={css.heroTrailing}>
        {renderSlot('conversation.hero.agentPreset', {})}
      </div>
    </div>
  )

  // The placeholder chip ("Choose workspace") and the Workspace-trigger input travel
  // together: no workspace picked yet (cold start, no session at all), or a
  // blank session whose workspace vanished (deleted from the sidebar). The
  // bar is ONE session-maybe slot rendered unconditionally — inert is a prop,
  // not a different tree, so the textarea DOM survives the transition.
  const inert = sessionId === undefined || (hero && chipTitle === undefined)
  // A raised block is the same inert posture with the blocker's own reason:
  // one disabled textarea, never a second tree. The no-workspace state wins
  // when both hold — picking a workspace is the earlier prerequisite.
  const blocked = !inert && composerBlock !== undefined
  const inputBar = renderSlot('conversation.composer.bar', {
    variant: hero ? 'hero' : 'composer',
    activity,
    onActiveChange: setActivity,
    occurrence: props.variant,
    ...(inert
      ? {
        disabled: true,
        placeholder: t('placeholder.workspace'),
        workspacePickerOpen: pickerOpen,
        onRequestWorkspace: () => { setPickerOpen(true) },
      }
      : blocked
        // `blocked`, not `disabled`: the bar refuses input either way, but a
        // block keeps the model seat live because choosing a model is how the
        // user clears it.
        ? { blocked: composerBlock, placeholder: composerBlock.reason }
        : hero ? { placeholder: t('placeholder.hero') } : {}),
  })

  const composerBar = (
    <div className={clsx(css.composerStack, hero && css.composerHero)}>
      {hero && <HeroShell t={t} renderSlot={renderSlot} headline={props.headline} />}
      {hero && heroWorkspaceRow}
      {zone !== undefined && renderSlot('conversation.input.dock', zone)}
      {inputBar}
    </div>
  )

  const composer = renderSlotChain(
    'conversation.composer',
    { sessionId, session, pendingInteraction },
    { fallback: composerBar, fallbackOnly: sessionId === undefined, overlay: true },
  )

  // The dock row (statistics pills + context meter + trailing seat) is a
  // SIBLING of the chain output, not a descendant of the resident bar: an
  // elected takeover (the ask card) hides the fallback with display:none, and
  // the row has to outlive it — one row serves the input and ask states alike
  // (ask-dock-row-1122). The guards mirror the bar's old composer-variant
  // seat: the two slot halves render exactly when the resident bar would have
  // rendered them, and the meter still folds away while a toolbar activity is
  // expanded.
  const dockRow = (
    <div className={clsx(css.dock, hero && css.dockHero)} data-composer-dock>
      {hero || inputState === undefined || sessionId === undefined
        ? null
        : renderSlot('conversation.composer.dock', {})}
      {activity ? null : <ContextMeter useProjection={useProjection} t={t} />}
      {/* Trailing seat: same guard as the dock itself, so a trailing
          indicator renders exactly while the row it trails does. */}
      {hero || inputState === undefined || sessionId === undefined
        ? null
        : renderSlot('conversation.composer.dock.trailing', {})}
    </div>
  )

  // Sticky wraps the whole chain output (fallback + elected overlay), not
  // only `.composerStack`: overlay:true renders those as siblings, and sticky
  // on the fallback alone would leave a business-owned takeover at the content
  // end off-screen when the user is not pinned to the floor. The dock row
  // rides the seat for the same reason: it sticks with whichever panel won.
  const composerSeat = (
    <div ref={seatResizeRef} className={css.composerSeat} data-composer-seat="" data-conversation-region="composer">
      {composer}
      {dockRow}
    </div>
  )

  return (
    <div
      ref={setBody}
      className={clsx(css.body, props.variant === 'embedded' && css.embeddedBody)}
      data-conversation-content=""
      data-conversation-session={sessionId}
      data-conversation-region="chat"
      data-content-phase={phase}
    >
      {/* The frame wraps the scroll body in every phase, so leaving the home keeps the composer mounted.
          Focusable scrollport: the focus.conversation target, and the
          keyboard's way to page the transcript (arrows / PageUp / PageDown
          scroll the focused scroller natively). */}
      {renderSlot('conversation.hero.frame', { hero: hero && props.variant !== 'embedded' }, {
        children: (
          <div className={css.scrollBody} data-conversation-scroll="" tabIndex={0}>
            {sessionId === undefined ? null : <Views />}
            {composerSeat}
          </div>
        ),
      })}
      <WidthControls container={body} phase={phase} />
    </div>
  )
}

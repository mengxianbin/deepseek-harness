// @vitest-environment jsdom
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createContext, useContext, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { setSessionAttentionTier } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'

// abcd-1206 分期5: the hero tier's write face is the Host's single writer —
// mock it at the package boundary so the stamp call itself is observable and
// no real fetch leaves the page.
vi.mock('@deepseek-ai/dsh-api-session-controller/client', async importOriginal => ({
  ...(await importOriginal<typeof import('@deepseek-ai/dsh-api-session-controller/client')>()),
  setSessionAttentionTier: vi.fn(async () => true),
}))
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  allowAllAccess, bindSnapshotSelector, makeTranslate, RemoteError, sessionSnapshot as sessionFixture,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { EMPTY_CONVERSATION_SNAPSHOT } from '../src/client/contract/snapshot.ts'
import type { ConversationSnapshot } from '../src/client/contract/snapshot.ts'
import { createConversationStore } from '../src/client/stores.ts'
import { SessionInputShell } from '../src/client/input/facade.ts'
import { en, zh } from '../src/client/locales.ts'
import { ConversationContent } from '../src/client/skeleton/ConversationContent.tsx'
import css from '../src/client/skeleton/ConversationRoot.module.css'
import { ConversationHeader } from '../src/client/skeleton/ConversationHeader.tsx'
import { ConversationMainPanel } from '../src/client/skeleton/ConversationMainPanel.tsx'
import { ConversationSession, ConversationSessionHeader } from '../src/client/skeleton/ConversationSession.tsx'
import { conversationPhase } from '../src/client/contract/snapshot.ts'
import { HeroShell } from '../src/client/skeleton/EmptyHero.tsx'
import './control-row-dom.ts'
import { InputBar } from '../src/client/skeleton/InputBar.tsx'
import type { InputBarProps } from '../src/client/skeleton/InputBar.tsx'
import type {
  ComposerBarOwnerProps, ConversationContentInputProps, ConversationContentProps,
  ConversationHeaderActionOwnerProps, ConversationHeaderLineageOwnerProps,
  ConversationSessionHeaderSlotProps, ConversationSessionSlotProps, ConversationSlotProps,
  ConversationViewActionsOwnerProps, ConversationViewsProps, InputActivityOwnerProps,
  WorkspaceSelectedHandler, WorkspaceSessionAdopter, HeroFrameOwnerProps,
} from '../src/client/contract/slots.ts'
import type { ContextPressureProjection } from '@deepseek-ai/dsh-token-meter/client'
import type { ViewTab } from '../src/client/contract/views.ts'
import { createComposerFileIntake } from '../src/client/input/file-intake.ts'

// Every session-scope fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']

const FactoryViewsTestContext = createContext<ConversationViewsProps | undefined>(undefined)

function StableConversationViews() {
  const props = useContext(FactoryViewsTestContext)
  if (props === undefined) throw new Error('Factory views test context is missing')
  return <>{props.renderSlot('conversation.session', {})}</>
}

// jsdom implements no Range geometry (Lexical's scroll-into-view measures the
// caret with one once the surface is genuinely contenteditable).
Range.prototype.getBoundingClientRect = () => ({
  top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
})


function fakeWiring() {
  const sink = vi.fn(() => Promise.resolve({ kind: 'success' as const }))
  const shell = new SessionInputShell({ actx: {} as Context, defaultSink: sink, commandAttachments: { serialize: () => Promise.resolve([]), release: () => {}, unsupportedNotice: (token: string) => `${token.trim()} attachments-unsupported` } })
  return { wiring: shell, sink, shell }
}

/** jsdom has no ResizeObserver; the root publishes its width and the composer
 * seat its height through one. Observed targets are recorded so a case can
 * fire the callback against a chosen element. */
const resizeObservers: { callback: ResizeObserverCallback; targets: Element[] }[] = []
class ResizeObserverStub {
  targets: Element[] = []
  constructor(callback: ResizeObserverCallback) {
    resizeObservers.push({ callback, targets: this.targets })
  }

  observe(target: Element): void { this.targets.push(target) }
  unobserve(): void {}
  disconnect(): void { this.targets.length = 0 }
}

/** Fires every recorded observer whose target list includes the element. */
function fireResize(el: Element, inlineSize = 0): void {
  const size = [{ inlineSize, blockSize: 0 }]
  const change: ResizeObserverEntry = {
    target: el, contentRect: new DOMRectReadOnly(0, 0, inlineSize, 0),
    borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size,
  }
  for (const entry of resizeObservers) {
    if (entry.targets.includes(el)) entry.callback([change], undefined as never)
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resizeObservers.length = 0
})
beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
})

const t: ConversationContentProps['t'] = makeTranslate(zh, commonZh)

const sid = (id: string) => id as SessionId
const wid = (id: string) => id as WorkspaceId
const SID = sid('s1')

type SessionSlotProps = ConversationSessionSlotProps

const useChat: SessionSlotProps['useChat'] = () => { throw new Error('unused') }
const useTrajectory: SessionSlotProps['useTrajectory'] = () => { throw new Error('unused') }

function workspace(id = 'w1'): WorkspaceView {
  return {
    workspaceId: wid(id), path: `/projects/${id}`, title: id, sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

const workspaceState = (items: readonly WorkspaceView[]): WorkspaceSnapshot => ({
  items, archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
})

function sessionSnapshotOf(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return { ...sessionFixture(SID), ...overrides }
}

function mount(
  snapshot: SessionSnapshot,
  workspaceRows: WorkspaceView[] = [{ ...workspace('one'), sessionIds: [SID] }],
  retargetWorkspace = vi.fn<WorkspaceSelectedHandler>(async () => {}),
  options: {
    /** Explicit undefined exercises the shell before a Session is selected. */
    sessionId?: SessionId | undefined
    /** When true, mimic overlay:true chain siblings (hidden fallback + takeover). */
    overlayTakeover?: boolean
    /** The session list summary's `blank` flag — independent of the snapshot's. */
    summaryBlank?: boolean
    /** Drop the session's summary row entirely (a session the list has not caught up with). */
    omitSummaryRow?: boolean
    /** Classify the selected child as a subagent instead of an ordinary fork. */
    summaryOrigin?: 'subagent'
    /** Insert a first-level subagent between the root and selected child. */
    nestedSubagent?: boolean
    /** A composer block another plugin raised for this session. */
    composerBlock?: { reason: string }
    /** Mutable view ledger used by registration-order regressions. */
    viewTabs?: ViewTab[]
    /** Isolate header capability checks from the composer's required layout observers. */
    headerOnly?: boolean
    /** Context-pressure projection the seat-level dock row's meter reads. */
    contextPressure?: ContextPressureProjection
    /** Render expand/close controls in the bar's activity seat (drives the seat-owned activity state). */
    activityEntry?: boolean
  } = {},
) {
  const sessionId = 'sessionId' in options ? options.sessionId : SID
  const root = sid('root')
  const parent = sid('parent')
  const rootRow = { id: root, displayTitle: 'Root', running: false, retainedBy: {}, blank: false, updatedAt: 1 }
  const parentRow = {
    id: parent, displayTitle: 'Parent', parentId: root, origin: 'subagent' as const,
    running: false, retainedBy: {}, blank: false, updatedAt: 2,
  }
  const childRow = {
    id: SID, displayTitle: 'Child', parentId: options.nestedSubagent === true ? parent : root,
    cwd: '/projects/one', running: false, retainedBy: { mainView: 1 }, blank: options.summaryBlank ?? false, updatedAt: 3,
    ...(options.summaryOrigin === undefined ? {} : { origin: options.summaryOrigin }),
  }
  const listed = options.omitSummaryRow !== true
  const sessions = createSnapshotStore<SessionListState>({
    ids: listed
      ? [root, ...options.nestedSubagent === true ? [parent] : [], SID]
      : [root],
    byId: {
      [root]: rootRow,
      ...listed && options.nestedSubagent === true && { [parent]: parentRow },
      ...listed && { [SID]: childRow },
    },
    phase: 'ready', projectionsBySession: {},
  })
  const workspaces = createSnapshotStore<WorkspaceSnapshot>(workspaceState(workspaceRows))
  const session = createSnapshotStore<SessionSnapshot>(snapshot)
  const useSession = bindSnapshotSelector(session)
  const conversation = createSnapshotStore<ConversationSnapshot>(EMPTY_CONVERSATION_SNAPSHOT)
  const useConversation = bindSnapshotSelector(conversation)
  const useSessionStatus = bindSnapshotSelector(
    createSnapshotStore<SessionStatusSnapshot>(new Map()),
  )
  const store = createConversationStore().create()
  store.actions.setDraft('ordinary draft')
  const { wiring, sink } = fakeWiring()
  wiring.setDraft(store.store.getSnapshot().draft)
  const useInput = bindSnapshotSelector(wiring.state)
  const inputActions = wiring.actions
  const stop = vi.fn()
  const open = vi.fn()
  const slotCalls: string[] = []
  const headerFactory = vi.fn<ConversationSessionHeaderSlotProps['renderFactorySlot']>(() => null)
  const lineageOwners: ConversationHeaderLineageOwnerProps[] = []
  const viewTabs = options.viewTabs ?? [
    { id: 'chat', label: 'Chat' },
    { id: 'trajectory', label: 'Trajectory' },
  ]
  const useConversationViews: SessionSlotProps['useConversationViews'] = selector => selector(viewTabs)
  /** Owner share handed to the two composer tool-row seats, per render. */
  const seatOwners: { key: string; owner: unknown }[] = []
  let pickerOwner: unknown
  const frameOwners: HeroFrameOwnerProps[] = []
  let actionsOwner: ConversationViewActionsOwnerProps | undefined
  const setPinned = vi.fn<(id: string, pinned: boolean) => void>()
  const renderSlot = ((key: string, owner: object, opts?: { only?: string; fallback?: ReactNode; children?: ReactNode }) => {
    slotCalls.push(key)
    if (key === 'conversation.input.model' || key === 'conversation.input.plan') {
      seatOwners.push({ key, owner })
    }
    if (key === 'conversation.hero.workspace') { pickerOwner = owner; return null }
    if (key === 'conversation.session.header.actions') {
      // The seat's owner share reaches the view dropdown entry (registered by
      // apply.ts); record it so a case can exercise the lazy view-actions
      // renderer without mounting the entry itself.
      seatOwners.push({ key, owner })
    }
    if (key === 'conversation.hero.frame') {
      // A hoc slot with no layers renders its content unchanged.
      frameOwners.push(owner as HeroFrameOwnerProps)
      return <div data-testid="hero-frame">{opts?.children}</div>
    }
    if (key === 'conversation.session.header.views.actions') {
      // The slot renders only when the dropdown invokes the lazy renderer;
      // its rows live in view-select.client.spec.tsx, so the mock records the
      // owner shape and renders nothing here.
      actionsOwner = owner as ConversationViewActionsOwnerProps
      return null
    }
    if (key === 'conversation.session.header.lineage') {
      lineageOwners.push(owner as ConversationHeaderLineageOwnerProps)
      return opts?.fallback ?? null
    }
    if (key === 'conversation.header') {
      return <ConversationHeader {...runtimeProps} renderSlot={renderSlot as never} />
    }
    if (key === 'conversation.session.header') {
      return (
        <ConversationSessionHeader
          hideChrome={(owner as Pick<ConversationSessionHeaderSlotProps, 'hideChrome'>).hideChrome}
          sessionId={SID}
          SessionProvider={({ children }) => children}
          useSession={useSession}
          useConversation={useConversation}
          useConversationViews={useConversationViews}
          useEntryPins={selector => selector([])}
          useEntryActions={selector => selector(false)}
          setPinned={setPinned}
          useChat={useChat}
          useTrajectory={useTrajectory}
          useSessions={props.useSessions}
          usePanelInfo={props.usePanelInfo}
          useContextMenu={contextMenuHook()} useResource={useResource}
          useSessionStatus={useSessionStatus}
          useSessionRetainInfo={() => undefined}
          useWorkspaces={props.useWorkspaces}
          {...allowAllAccess}
          useProjection={(() => undefined)}
          useInput={useInput}
          inputActions={inputActions}
          useStore={bindSnapshotSelector(store)}
          actions={store.actions}
          renderSlot={renderSlot as never}
          renderFactorySlot={headerFactory}
          open={open}
          selectView={(view) => { store.actions.setView(view) }}
          t={t}
        />
      )
    }
    if (key === 'conversation.session') {
      return (
        <ConversationSession
          sessionId={SID}
          SessionProvider={({ children }) => children}
          useSession={useSession}
          useConversation={useConversation}
          useConversationViews={useConversationViews}
          useInspectCall={selector => selector(undefined)}
          useChat={useChat}
          useTrajectory={useTrajectory}
          useSessions={props.useSessions}
          usePanelInfo={props.usePanelInfo}
          useContextMenu={contextMenuHook()} useResource={useResource}
          useSessionStatus={useSessionStatus}
          useSessionRetainInfo={() => undefined}
          useWorkspaces={props.useWorkspaces}
          {...allowAllAccess}
          useProjection={(() => undefined)}
          useInput={useInput}
          inputActions={inputActions}
          useStore={bindSnapshotSelector(store)}
          actions={store.actions}
          renderSlot={renderSlot as never}
          bindDraftPersistence={write => wiring.bindDraftPersistence(write)}
          openView={(view, focus) => { store.actions.openView(view, focus) }}
        />
      )
    }
    if (key === 'conversation.composer.bar') {
      // The real entry, mounted the way the outlet composes it: standard kit
      // (shared with the root's props below) + this entry's inject + owner.
      const bar = owner as ComposerBarOwnerProps
      return (
        <InputBar
          sessionId={SID}
          SessionProvider={({ children }) => children}
          useContextMenu={contextMenuHook()} useResource={useResource}
          useSession={useSession}
          useConversation={useConversation}
          useSessions={props.useSessions}
          usePanelInfo={props.usePanelInfo}
          useSessionStatus={useSessionStatus}
          useSessionRetainInfo={() => undefined}
          useWorkspaces={props.useWorkspaces}
          {...allowAllAccess}
          useProjection={(() => undefined)}
          useInput={useInput}
          inputActions={inputActions}
          keyboard={wiring}
          addFiles={() => null}
          useFileUploads={bindSnapshotSelector(createSnapshotStore({}))}
          retryFileUpload={undefined}
          registerFileIntake={createComposerFileIntake()}
          removeAttachment={() => {}}
          resolveDraftAttachments={() => []}
          toggleCommandMenu={vi.fn()}
          useBusyEnter={bindSnapshotSelector(createSnapshotStore<'queue' | 'steer'>('queue'))}
          retry={undefined}
          useStopShortcut={bindSnapshotSelector(createSnapshotStore<readonly string[]>([]))}
          useNotices={bindSnapshotSelector(wiring.notices)}
          useLexicon={bindSnapshotSelector(wiring.lexicon)}
          useMenuLauncher={bindSnapshotSelector(createSnapshotStore<string | null>(null))}
          stop={stop}
          t={t}
          renderSlotChain={(_key, _owner, options) => options?.fallback}
          renderSlot={((key: string, seatOwner: object) => {
            // The bar's own seats: recorded so a case can assert what share
            // each tool-row control received.
            seatOwners.push({ key, owner: seatOwner })
            if (key === 'conversation.input.activity' && options.activityEntry === true) {
              // The activity seat drives the state the dock row reads: the
              // expansion rides onActiveChange up to ConversationContent.
              const activity = seatOwner as InputActivityOwnerProps
              return (
                <>
                  <button type="button" onClick={() => { activity.onActiveChange(true) }}>expand activity</button>
                  <button type="button" onClick={() => { activity.onActiveChange(false) }}>close activity</button>
                </>
              )
            }
            return null
          }) as InputBarProps['renderSlot']}
          {...bar}
        />
      )
    }
    return <div data-testid={`view-${opts?.only ?? key}`} />
  }) as ConversationContentProps['renderSlot']
  const renderSlotChain = ((_key, _owner, opts) => (
    options.overlayTakeover === true
      ? (
        <>
          <div data-chain-overlay-fallback="conversation.composer" style={{ display: 'none' }}>
            {opts?.fallback ?? null}
          </div>
          <div data-testid="composer-takeover">TAKEOVER</div>
        </>
      )
      : (opts?.fallback ?? null)
  )) as ConversationContentProps['renderSlotChain']
  const SessionProvider: ConversationContentProps['SessionProvider'] = ({ children }) => children
  const moveDraft = vi.fn<WorkspaceSessionAdopter>()
  const renderFactorySlot = ((_name: string, input: ConversationContentInputProps, factoryOptions?: {
    slots?: Record<string, (props: never) => ReactNode>
  }) => {
    if (options.headerOnly) return null
    const common: ConversationViewsProps = {
      sessionId: SID,
      SessionProvider,
      useSession,
      useConversation,
      useChat,
      useTrajectory,
      useSessions: bindSnapshotSelector(sessions),
      usePanelInfo: selector => selector({ activePanelId: null }),
      useContextMenu: contextMenuHook(),
      useResource,
      useSessionStatus,
      useSessionRetainInfo: () => undefined,
      useWorkspaces: bindSnapshotSelector(workspaces),
      ...allowAllAccess,
      useProjection: (() => undefined),
      useComposerBlock: select => select(options.composerBlock),
      useInput,
      inputActions,
      renderSlot,
      renderSlotChain,
      renderFactorySlot,
      moveDraft,
      t,
    }
    const useFactorySlot = ((name: string, fallback: (props: never) => ReactNode) => (
      name === 'views' ? StableConversationViews : factoryOptions?.slots?.[name] ?? fallback
    )) as ConversationContentProps['useFactorySlot']
    return (
      <FactoryViewsTestContext.Provider value={common}>
        <ConversationContent {...({ ...common, ...runtimeProps, ...input, useFactorySlot })} />
      </FactoryViewsTestContext.Provider>
    )
  }) as ConversationSlotProps['renderFactorySlot']
  const runtimeProps: PropsRuntime<'main.conversation'> & Pick<ConversationSlotProps, 'SessionProvider'> = {
    usePanelInfo: selector => selector({ activePanelId: null }),
    sessionId,
    SessionProvider,
    openWorkspace: retargetWorkspace,
    useSession: sessionId === undefined ? () => undefined : useSession,
    useConversation: sessionId === undefined ? () => undefined : useConversation,
    useSessions: bindSnapshotSelector(sessions),
    useSessionStatus,
    useSessionRetainInfo: () => undefined,
    useContextMenu: contextMenuHook(),
    useResource,
    useWorkspaces: bindSnapshotSelector(workspaces),
    ...allowAllAccess,
    // The seat-level dock row's meter reads contextPressure through this kit;
    // every other key stays absent, as the default did.
    useProjection: ((key: string, selector?: (value: unknown) => unknown) =>
      (selector ?? ((value: unknown) => value))(
        key === 'contextPressure' ? options.contextPressure : undefined,
      )),
    useInput,
    inputActions,
  }
  const props: ConversationSlotProps = { ...runtimeProps, renderSlot, renderFactorySlot }
  const view = render(<ConversationMainPanel {...props} />)
  return {
    view, store, wiring, sink, retargetWorkspace, moveDraft, session, conversation, slotCalls, headerFactory, lineageOwners, seatOwners,
    open,
    pickerOwner: () => pickerOwner,
    frameOwner: () => frameOwners.at(-1),
    setPinned,
    actionsOwner: () => {
      if (actionsOwner === undefined) throw new Error('View actions not rendered')
      return actionsOwner
    },
    rerender: () => { view.rerender(<ConversationMainPanel {...props} />) },
  }
}

describe('Hero chrome', () => {
  it('renders the English headline through the hero locale seat', () => {
    const renderSlot = vi.fn(() => null)
    const view = render(<HeroShell t={makeTranslate(en, commonEn)} renderSlot={renderSlot} />)
    expect(view.getByText('What can I do for you?')).toBeTruthy()
    expect(view.queryByText('Preview')).toBeNull()
    // whale-icon-strip-1122: the headline leads with no mark — the hero must
    // not dispatch the brand-mark slot and must render zero svg icons.
    expect(renderSlot).not.toHaveBeenCalled()
    expect(view.container.querySelector('svg')).toBeNull()
  })

  it('shows an owner headline instead of the default headline and preview badge', () => {
    const view = render(<HeroShell t={makeTranslate(en, commonEn)} renderSlot={(() => null) as never} headline="Review demo #42" />)
    expect(view.getByText('Review demo #42')).toBeTruthy()
    expect(view.queryByText('Into the Unknown')).toBeNull()
    expect(view.queryByText('Preview')).toBeNull()
  })
})

describe('ConversationRoot resident composer', () => {
  it('keeps global header navigation without selecting a Session', () => {
    const b = mount(sessionSnapshotOf(), [], undefined, { sessionId: undefined })
    expect(b.view.container.querySelector('header')).not.toBeNull()
    expect(b.view.getByTestId('view-conversation.header.leading')).toBeTruthy()
    expect(b.slotCalls).not.toContain('conversation.session.header')
    expect(b.slotCalls).not.toContain('conversation.session.header.actions')
    expect(b.view.queryByTestId('view-conversation.session.header.corner')).toBeNull()
  })

  it('does not redispatch composer child slots for an unrelated Session publication', () => {
    const b = mount(sessionSnapshotOf())
    // The dock row's halves are no longer composer children: they dispatch
    // from the seat layer and re-dispatch with every ConversationContent
    // render by design (ask-dock-row-1122). What stays stable across an
    // unrelated publication is the bar's own tool-row seats.
    const childKeys = new Set([
      'conversation.input.overlay',
      'conversation.input.left',
      'conversation.input.right',
    ])
    const dispatchCount = () => b.slotCalls.filter(key => childKeys.has(key)).length
    const before = dispatchCount()

    act(() => {
      const current = b.session.getSnapshot()
      b.session.set({ ...current, hasMore: !current.hasMore })
    })

    expect(dispatchCount()).toBe(before)
  })

  it('renders the composer inert with the blocker\u2019s own reason', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, {
      composerBlock: { reason: 'select a model first' },
    })
    const box = b.view.getByRole('textbox')
    // One disabled composer with the blocker's placeholder, never a second
    // tree: the DOM survives the block being raised and cleared.
    expect(box.getAttribute('aria-disabled')).toBe('true')
    expect(box.getAttribute('data-placeholder')).toBe('select a model first')
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    expect(b.sink).not.toHaveBeenCalled()

    // The model seat stays live. Locking it too would leave the composer
    // asking for the one thing it prevents — every block this contract has is
    // cleared by choosing a model.
    const seat = (key: string) => b.seatOwners.filter(call => call.key === key).at(-1)?.owner
    expect(seat('conversation.input.model')).toEqual({ locked: false })
    expect(seat('conversation.input.plan')).toEqual({ locked: true })
  })

  it('lets the no-workspace posture win over a block', () => {
    // Picking a workspace is the earlier prerequisite; naming a model first
    // would send the user somewhere they cannot act yet.
    const b = mount(sessionSnapshotOf({ blank: true }), [], undefined, {
      summaryBlank: true,
      composerBlock: { reason: 'select a model first' },
    })
    const box = b.view.getByRole('textbox')
    expect(box.getAttribute('aria-disabled')).not.toBe('true')
    expect(box.getAttribute('contenteditable')).not.toBe('true')
    expect(box.getAttribute('aria-haspopup')).toBe('menu')
    expect(box.getAttribute('data-placeholder')).not.toBe('select a model first')
    const modelSeat = b.seatOwners.filter(call => call.key === 'conversation.input.model').at(-1)?.owner
    expect(modelSeat).toEqual({ locked: true })
  })

  it('keeps composer text in the machine, mirrors to the Conversation store, and submits through the sink', () => {
    const b = mount(sessionSnapshotOf())
    const box = b.view.getByRole('textbox')
    expect(b.wiring.snapshot.draft).toBe('ordinary draft')
    act(() => { b.wiring.setDraft('ordinary revised') })
    expect(b.store.store.getSnapshot().draft).toEqual({ text: 'ordinary revised', references: [] })
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    expect(b.sink).toHaveBeenCalledWith('ordinary revised', [], 'queue', expect.any(AbortSignal), expect.any(Function))
    // The current crumb is plain text (a drag surface on darwin), not a button.
    expect(b.view.queryByRole('button', { name: 'Child' })).toBeNull()
    expect(b.view.getByText('Child').tagName).toBe('SPAN')
    expect(b.view.queryByText('Root')).toBeNull()
  })

  it('shows hierarchy only for subagents and opens their ordinary owner', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, { summaryOrigin: 'subagent' })
    const root = b.view.getByRole('button', { name: 'Root' })
    expect(b.view.queryByRole('button', { name: 'Child' })).toBeNull()
    expect(b.view.getByText('Child').tagName).toBe('SPAN')
    fireEvent.click(root)
    expect(b.open).toHaveBeenCalledWith(sid('root'))
  })

  it('keeps intermediate subagent breadcrumbs navigable and the current crumb read-only', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, {
      summaryOrigin: 'subagent',
      nestedSubagent: true,
    })
    expect(b.view.getByRole('button', { name: 'Root' })).toBeTruthy()
    fireEvent.click(b.view.getByRole('button', { name: 'Parent' }))
    expect(b.open).toHaveBeenCalledWith(sid('parent'))
    expect(b.view.queryByRole('button', { name: 'Child' })).toBeNull()
    expect(b.view.getByText('Child').tagName).toBe('SPAN')
    expect(b.lineageOwners.slice(-2).map(owner => owner.lineageSessionId)).toEqual([
      sid('parent'),
      SID,
    ])
    expect(b.lineageOwners.at(-2)?.openTitle).toEqual(expect.any(Function))
    expect(b.lineageOwners.at(-1)?.openTitle).toBeUndefined()
  })

  it('active phase: fixed header outside the scrollport; sticky composer seat inside it', () => {
    const b = mount(sessionSnapshotOf())
    const host = b.view.container.querySelector('[data-conversation-scroll]')
    const seat = b.view.container.querySelector('[data-composer-seat]')
    const header = b.view.container.querySelector('header')
    const textarea = b.view.container.querySelector<HTMLDivElement>('[data-composer-input]')
    expect(host).not.toBeNull()
    expect(seat).not.toBeNull()
    expect(header).not.toBeNull()
    // Header is column chrome above the scrollport; the seat sticks inside it.
    expect(host?.contains(header)).toBe(false)
    expect(host?.contains(seat)).toBe(true)
    expect(seat?.contains(textarea)).toBe(true)
    expect(b.slotCalls).toContain('conversation.session.header.lineage')
    expect(b.slotCalls).toContain('conversation.header.leading')
    expect(b.slotCalls).toContain('conversation.session.header.actions')
    expect(b.slotCalls).toContain('conversation.session.header.utilities')
    expect(b.slotCalls).toContain('conversation.session.header.corner')
    // The retired tab row's trailing seat is gone with the row; the actions
    // seat instead carries the dropdown's lazy view-actions renderer.
    expect(b.slotCalls).not.toContain('conversation.session.header.views.trailing')
    const actionSeat = b.seatOwners.find(call => call.key === 'conversation.session.header.actions')?.owner
    expect((actionSeat as ConversationHeaderActionOwnerProps | undefined)?.renderViewsActions).toEqual(expect.any(Function))
    expect(b.headerFactory).toHaveBeenCalledWith('contextMenu.button', expect.objectContaining({
      target: { kind: 'sessionHeader', value: { sessionId: SID } }, label: zh['header.more'], size: 'sm',
    }))
  })

  it('sticky composer seat wraps the whole overlay chain, not only the fallback stack', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, { overlayTakeover: true })
    const seat = b.view.container.querySelector('[data-composer-seat]')
    const takeover = b.view.getByTestId('composer-takeover')
    const fallback = b.view.container.querySelector('[data-chain-overlay-fallback="conversation.composer"]')
    expect(seat?.contains(takeover)).toBe(true)
    expect(seat?.contains(fallback)).toBe(true)
  })

  it('keeps the dock row as one seat-level sibling after the chain output', () => {
    const b = mount(sessionSnapshotOf())
    const rows = b.view.container.querySelectorAll('[data-composer-dock]')
    // Exactly one row on the page — the seat-level copy, never a second one
    // inside the bar or the ask card.
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    const seat = b.view.container.querySelector('[data-composer-seat]')
    expect(seat?.contains(row)).toBe(true)
    // The resident stack (chain output) precedes the row: the row is its
    // sibling, not its child.
    const stack = row.previousElementSibling
    expect(stack).not.toBeNull()
    expect(stack?.contains(b.view.getByRole('textbox'))).toBe(true)
    // Both halves render inside the row, entries first and the trailing seat
    // after them (the order the dock contract promises).
    const entries = b.view.getByTestId('view-conversation.composer.dock')
    const trailing = b.view.getByTestId('view-conversation.composer.dock.trailing')
    expect(row.contains(entries)).toBe(true)
    expect(row.contains(trailing)).toBe(true)
    expect(entries.compareDocumentPosition(trailing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows the dock row while an elected takeover hides the fallback — one row, never two', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, { overlayTakeover: true })
    const rows = b.view.container.querySelectorAll('[data-composer-dock]')
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    const seat = b.view.container.querySelector('[data-composer-seat]')!
    const fallback = b.view.container.querySelector('[data-chain-overlay-fallback="conversation.composer"]')!
    expect(seat.contains(row)).toBe(true)
    // The row lives OUTSIDE the display:none fallback the takeover wraps —
    // this is the whole point of the lift: the ask card hides the resident
    // bar, not the row that both panels share.
    expect(fallback.contains(row)).toBe(false)
    // The row sits right after the takeover in the seat (the seat renders the
    // chain output first, the row second).
    expect(b.view.getByTestId('composer-takeover').compareDocumentPosition(row)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('places the context meter in the seat-level row and folds it away while a toolbar activity is expanded', () => {
    const b = mount(sessionSnapshotOf(), undefined, undefined, {
      contextPressure: { pressureTokens: 32_000, contextWindow: 128_000 },
      activityEntry: true,
    })
    const row = b.view.container.querySelector('[data-composer-dock]')!
    const meter = b.view.getByRole('button', { name: '上下文已用 25%' })
    expect(row.contains(meter)).toBe(true)
    const expand = b.view.getByRole('button', { name: 'expand activity' })
    // The bar's activity seat precedes the row its expansion hides.
    expect(expand.compareDocumentPosition(meter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(meter)
    expect(b.view.getByRole('dialog', { name: '上下文已用' })).toBeTruthy()
    fireEvent.click(expand)
    expect(b.view.queryByRole('button', { name: '上下文已用 25%' })).toBeNull()
    expect(b.view.queryByRole('dialog', { name: '上下文已用' })).toBeNull()
    // The editor and the send action stay put while the meter folds away.
    expect(b.view.getByRole('textbox')).toBeTruthy()
    expect(b.view.getByRole('button', { name: '发送消息' })).toBeTruthy()
    fireEvent.click(b.view.getByRole('button', { name: 'close activity' }))
    expect(b.view.getByRole('button', { name: '上下文已用 25%' })).toBeTruthy()
  })

  it('carries the hero marker on the empty dock row without rendering its halves', () => {
    const b = mount(sessionSnapshotOf(), [], undefined, { sessionId: undefined })
    const rows = b.view.container.querySelectorAll('[data-composer-dock]')
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    // The hero wrapper collapses the empty row through this marker class
    // (`.dockHero:empty`), the same rule `.hero .dock:empty` was in the bar.
    expect(row.className).toContain(css.dockHero)
    expect(row.className).toContain(css.dock)
    // No composer-variant halves before a Session exists.
    expect(b.view.container.querySelector('[data-testid="view-conversation.composer.dock"]')).toBeNull()
    expect(b.view.container.querySelector('[data-testid="view-conversation.composer.dock.trailing"]')).toBeNull()
  })

  it('hero phase: keeps sidebar controls accessible while hiding conversation chrome', () => {
    const b = mount(
      sessionSnapshotOf({ blank: true }),
      [
        { ...workspace('one'), sessionIds: [SID] },
        { ...workspace('second'), title: 'Selected Folder' },
      ],
    )
    // Hero chrome is present and the selected View slot remains absent.
    const host = b.view.container.querySelector('[data-conversation-scroll]')
    const header = b.view.container.querySelector('header')
    expect(host).not.toBeNull()
    expect(header?.getAttribute('aria-hidden')).not.toBe('true')
    expect(b.view.getByTestId('view-conversation.session.header.corner')).toBeTruthy()
    expect(b.slotCalls).not.toContain('conversation.session.header.utilities')
    expect(b.headerFactory).not.toHaveBeenCalled()
    expect(b.slotCalls).not.toContain('conversation.session.header.actions')
    // No tab row in the hero, so its trailing seat never renders either.
    expect(b.slotCalls).not.toContain('conversation.session.header.views.trailing')
    expect(b.view.getByText('What can I do for you?')).toBeTruthy()
    expect(b.view.queryByText('预览版')).toBeNull()
    expect(b.view.queryByTestId('view-chat')).toBeNull()
    // The same machine-backed textarea is live in the hero, and the
    // persistence mirror stays bound (ConversationSession mounts chrome-hidden
    // for blank sessions): hero typing reaches the Conversation store.
    const box = b.view.getByRole('textbox')
    expect(host?.contains(box)).toBe(true)
    act(() => { b.wiring.setDraft('draft in hero') })
    expect(b.store.store.getSnapshot().draft).toEqual({ text: 'draft in hero', references: [] })
    // Picker: open through the chip; a pick switches to the other
    // workspace's blank session (draft carry is apply-layer wiring).
    fireEvent.click(b.view.getByRole('button', { name: '选择工作区' }))
    const owner = b.pickerOwner() as { open: boolean; onPick(id: WorkspaceId): void }
    expect(owner.open).toBe(true)
    act(() => { owner.onPick(wid('second')) })
    expect(b.retargetWorkspace).toHaveBeenCalledWith(wid('second'), b.moveDraft)
    expect(b.view.getByText('Selected Folder')).toBeTruthy()
  })

  it('keeps a rejected first prompt engaging instead of returning to the Hero', () => {
    const failed = sessionSnapshotOf({
      blank: true,
      promptAttempted: true,
      awaitingFirstTurn: true,
      promptError: {
        op: 'send',
        error: new RemoteError('session/agent-busy', 'busy', { reason: 'busy' }),
      },
    })

    expect(conversationPhase(failed, EMPTY_CONVERSATION_SNAPSHOT)).toBe('engaging')
    const b = mount(failed, undefined, undefined, { summaryBlank: true })
    expect(b.view.container.querySelector('[data-phase]')?.getAttribute('data-phase')).toBe('active')
    expect(b.view.queryByText('What can I do for you?')).toBeNull()
  })

  it('settling phase: a summary that does not prove the session blank hides the composer while it opens', () => {
    const b = mount(sessionSnapshotOf({ blank: true, openState: 'loading' }))
    const root = b.view.container.querySelector('[data-phase]')
    expect(root?.getAttribute('data-phase')).toBe('settling')
    expect(b.view.queryByTestId('hero-headline')).toBeNull()
  })

  it('settling phase: a session the list has no row for settles conservatively', () => {
    const b = mount(
      sessionSnapshotOf({ blank: true, openState: 'loading' }),
      undefined,
      undefined,
      { omitSummaryRow: true },
    )
    const root = b.view.container.querySelector('[data-phase]')
    expect(root?.getAttribute('data-phase')).toBe('settling')
  })

  it('startup auto-selection: a summary-proven blank session opens straight into the hero', () => {
    const b = mount(
      sessionSnapshotOf({ blank: true, openState: 'loading' }),
      undefined,
      undefined,
      { summaryBlank: true },
    )
    // The summary already proves the outcome, so the settling hide would only
    // blank the column for the history round-trip.
    const root = b.view.container.querySelector('[data-phase]')
    expect(root?.getAttribute('data-phase')).toBe('hero')
    expect(b.view.getByText('What can I do for you?')).toBeTruthy()
    expect(b.view.getByRole('textbox')).toBeTruthy()
  })

  it('same textarea DOM node survives the hero → active flip into the sticky scrollport', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const frame = b.view.getByTestId('hero-frame')
    expect(b.frameOwner()).toEqual({ hero: true })
    const before = b.view.getByRole('textbox')
    act(() => { b.wiring.setDraft('kept across flip') })
    // First message landed: content exists, phase leaves blank. Composer
    // already sat in the resident scrollport during hero, so the textarea
    // node and InputHub draft both survive.
    b.session.set(sessionSnapshotOf({ blank: false }))
    b.rerender()
    const after = b.view.getByRole('textbox')
    expect(after).toBe(before)
    expect(b.wiring.snapshot.draft).toBe('kept across flip')
    expect(b.store.store.getSnapshot().draft).toEqual({ text: 'kept across flip', references: [] })
    expect(b.view.container.querySelector('[data-conversation-scroll]')?.contains(after)).toBe(true)
    expect(b.view.queryByTestId('hero-headline')).toBeNull()
    // The frame wraps the scroll body in every phase, so leaving the home does not remount it.
    expect(b.view.getByTestId('hero-frame')).toBe(frame)
    expect(frame.contains(after)).toBe(true)
    expect(b.frameOwner()).toEqual({ hero: false })
    expect(b.view.getByTestId('view-chat')).toBeTruthy()
  })

  it('wraps the scroll body in the hero frame', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const scroll = b.view.container.querySelector('[data-conversation-scroll]')
    expect(scroll?.parentElement).toBe(b.view.getByTestId('hero-frame'))
  })

  it('keeps the Chat fallback selected by id when a view is inserted before it', () => {
    const viewTabs: ViewTab[] = [
      { id: 'chat', label: 'Chat' },
      { id: 'trajectory', label: 'Trajectory' },
    ]
    const b = mount(sessionSnapshotOf(), undefined, undefined, { viewTabs })
    // A removed dynamic view leaves its persisted id behind. The visible
    // fallback is Chat and must stay Chat when another lower-order view lands.
    act(() => { b.store.actions.setView('removed-view') })
    expect(b.view.getByTestId('view-chat')).toBeTruthy()

    viewTabs.unshift({ id: 'new-view', label: 'New view' })
    b.rerender()

    expect(b.view.getByTestId('view-chat')).toBeTruthy()
    expect(b.view.queryByTestId('view-new-view')).toBeNull()
  })

  it('hands the view dropdown a lazy view-actions renderer wired to this Session', () => {
    const b = mount(sessionSnapshotOf())
    const seat = b.seatOwners.find(call => call.key === 'conversation.session.header.actions')?.owner
    const owner = seat as ConversationHeaderActionOwnerProps
    expect(owner.renderViewsActions).toEqual(expect.any(Function))
    // The dropdown invokes it with its own dismissal; the header renders the
    // slot at that moment with no folded entries — the dropdown lists every
    // View itself — and hands over this Session's pin and selection wiring.
    const dismiss = vi.fn()
    void owner.renderViewsActions?.(dismiss)
    const rows = b.actionsOwner()
    expect(rows.entries).toEqual([])
    expect(rows.onDismiss).toBe(dismiss)
    expect(rows.onPinnedChange).toBe(b.setPinned)
    expect(b.slotCalls).toContain('conversation.session.header.views.actions')
    act(() => { rows.onOpen('trajectory') })
    expect(b.store.store.getSnapshot().view).toBe('trajectory')
    // The retired tab row's trailing seat never renders again.
    expect(b.slotCalls).not.toContain('conversation.session.header.views.trailing')
  })

  it('rolls the pending workspace label back when switching fails', async () => {
    const selectWorkspace = vi.fn<WorkspaceSelectedHandler>(async () => { throw new Error('connect failed') })
    const b = mount(
      sessionSnapshotOf({ blank: true }),
      [
        { ...workspace('one'), sessionIds: [SID] },
        { ...workspace('second'), title: 'Selected Folder' },
      ],
      selectWorkspace,
    )
    fireEvent.click(b.view.getByRole('button', { name: '选择工作区' }))
    const owner = b.pickerOwner() as { onPick(id: WorkspaceId): void }
    await act(async () => { owner.onPick(wid('second')); await Promise.resolve() })
    expect(selectWorkspace).toHaveBeenCalledWith(wid('second'), b.moveDraft)
    expect(b.view.queryByText('Selected Folder')).toBeNull()
    expect(b.view.getByText('one')).toBeTruthy()
  })

  it('blank session keeps the interactive picker chip (workspace switchable until the first message)', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const chip = b.view.getByRole('button', { name: '选择工作区' })
    expect((chip as HTMLButtonElement).disabled).toBe(false)
    expect(b.slotCalls).toContain('conversation.hero.workspace')
    // The agent-preset chip sits in the same row, for the same reason: both
    // choices are only open before the first message.
    expect(b.slotCalls).toContain('conversation.hero.agentPreset')
    expect(b.slotCalls).toContain('conversation.hero.options')
  })

  it('keeps the options group a direct row child ahead of the trailing preset seat, only for a Session', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const preset = within(b.view.container).getByTestId('view-conversation.hero.agentPreset')
    const options = within(b.view.container).getByTestId('view-conversation.hero.options')
    // The options wrapper is a DIRECT child of the hero row — the git-graph
    // BranchChip portals itself right before that marker, which is what keeps
    // the branch chip beside the workspace chip — and the trailing preset
    // seat closes the row at its right edge.
    expect(options.parentElement?.nextElementSibling).toBe(preset.parentElement)
    expect(preset.parentElement?.parentElement).toBe(options.parentElement?.parentElement)
    expect(preset.nextElementSibling).toBeNull()
    expect(preset.parentElement?.nextElementSibling).toBeNull()

    const cold = mount(sessionSnapshotOf(), [], undefined, { sessionId: undefined })
    expect(cold.slotCalls).toContain('conversation.hero.agentPreset')
    expect(cold.slotCalls).not.toContain('conversation.hero.options')
  })

  it('prompt failure renders the promptError strip (ordinary failure, no transaction UI)', () => {
    const b = mount(sessionSnapshotOf({
      promptError: { op: 'send', error: { code: 'offline', message: 'Message send failed' } as never },
    }))
    expect(b.view.getByRole('alert').textContent).toContain('Message send failed (offline)')
    expect(b.view.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('publishes the column width as a px variable on the body for the shared width axis', () => {
    const b = mount(sessionSnapshotOf())
    const content = b.view.container.querySelector('[data-conversation-content]') as HTMLElement
    const readWidth = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
    act(() => { fireResize(content, 1199.75) })
    expect(content.style.getPropertyValue('--dsh-conversation-column-width')).toBe('1200px')
    expect(readWidth.mock.contexts).not.toContain(content)
    // No dragged preference: the user-width override stays absent so the
    // adaptive clamp term applies.
    expect(content.style.getPropertyValue('--dsh-chat-user-width')).toBe('')
  })

  it('drag → persist → window clamp round-trip on a width handle', () => {
    const b = mount(sessionSnapshotOf())
    const content = b.view.container.querySelector('[data-conversation-content]') as HTMLElement
    Object.defineProperty(content, 'offsetWidth', { value: 1600, configurable: true })
    act(() => { fireResize(content, 1600) })
    const handle = b.view.container.querySelector('[data-width-handle="right"]') as HTMLElement
    expect(handle).not.toBeNull()
    // jsdom lacks pointer capture: emulate per-element so hasPointerCapture
    // gates pass; the finally block restores the original descriptors so the
    // stubs cannot leak into later tests.
    const names = ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const
    const originals = names.map(name =>
      [name, Object.getOwnPropertyDescriptor(Element.prototype, name)] as const)
    const captured = new Set<Element>()
    Element.prototype.setPointerCapture = function () { captured.add(this) }
    Element.prototype.releasePointerCapture = function () { captured.delete(this) }
    Element.prototype.hasPointerCapture = function () { return captured.has(this) }
    try {
      // Base resolves from the adaptive clamp: min(1600*0.64, 880) = 880.
      // Dragging the right handle outward by 25px widens by 2×25 = 50 → 930,
      // inside both bounds (max = 1600 − 176 = 1424 keeps the handles on-column).
      fireEvent.pointerDown(handle, { pointerId: 1, clientX: 800, clientY: 300 })
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 825, clientY: 300 })
      expect(handle.style.getPropertyValue('--dsh-width-handle-pointer-y')).toBe('300px')
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 825, clientY: 300 })
      expect(handle.hasAttribute('data-dragging')).toBe(false)
      expect(content.style.getPropertyValue('--dsh-chat-user-width')).toBe('930px')
      expect(localStorage.getItem('dsh.conversation.contentWidth')).toBe('930')
      // Window shrinks: the displayed width re-clamps (900 − 176 = 724) but the
      // preference stays.
      Object.defineProperty(content, 'offsetWidth', { value: 900, configurable: true })
      act(() => { fireResize(content, 900) })
      expect(content.style.getPropertyValue('--dsh-chat-user-width')).toBe('724px')
      expect(localStorage.getItem('dsh.conversation.contentWidth')).toBe('930')
      // A press without travel (a real double-click delivers two such
      // press/release rounds) must not commit the clamped display value over
      // the stored preference.
      fireEvent.pointerDown(handle, { pointerId: 1, clientX: 800, clientY: 300 })
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 800, clientY: 300 })
      expect(localStorage.getItem('dsh.conversation.contentWidth')).toBe('930')
      expect(content.style.getPropertyValue('--dsh-chat-user-width')).toBe('724px')
      // No reset affordance on the handle: double-click leaves the preference alone.
      fireEvent.doubleClick(handle)
      expect(localStorage.getItem('dsh.conversation.contentWidth')).toBe('930')
    } finally {
      for (const [name, descriptor] of originals) {
        if (descriptor === undefined) Reflect.deleteProperty(Element.prototype, name)
        else Object.defineProperty(Element.prototype, name, descriptor)
      }
    }
  })

  it('changes the width by the pointer travel, not twice it, while the scrollport pads its end for a reserve', () => {
    const b = mount(sessionSnapshotOf())
    const content = b.view.container.querySelector('[data-conversation-content]') as HTMLElement
    const scrollport = content.querySelector('[data-conversation-scroll]') as HTMLElement
    Object.defineProperty(content, 'offsetWidth', { value: 1600, configurable: true })
    act(() => { fireResize(content, 1600) })
    const handle = b.view.container.querySelector('[data-width-handle="left"]') as HTMLElement
    const names = ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const
    const originals = names.map(name =>
      [name, Object.getOwnPropertyDescriptor(Element.prototype, name)] as const)
    const captured = new Set<Element>()
    Element.prototype.setPointerCapture = function () { captured.add(this) }
    Element.prototype.releasePointerCapture = function () { captured.delete(this) }
    Element.prototype.hasPointerCapture = function () { return captured.has(this) }
    // The end inset as the layout resolves it; jsdom computes none.
    let inset = '176px'
    const computed = globalThis.getComputedStyle
    vi.spyOn(globalThis, 'getComputedStyle').mockImplementation((element, pseudo) => element === scrollport
      ? { paddingInlineEnd: inset } as CSSStyleDeclaration
      : computed(element, pseudo))
    try {
      // The reserve holds the column's end edge: 25px outward on the start handle moves the start edge 25px → 880 + 25.
      fireEvent.pointerDown(handle, { pointerId: 1, clientX: 400, clientY: 300 })
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 375, clientY: 300 })
      expect(content.style.getPropertyValue('--dsh-chat-user-width')).toBe('905px')
      // Without the inset the column is centered and both edges move: 905 + 2 × 10.
      inset = '0px'
      fireEvent.pointerDown(handle, { pointerId: 1, clientX: 400, clientY: 300 })
      fireEvent.pointerUp(handle, { pointerId: 1, clientX: 390, clientY: 300 })
      expect(content.style.getPropertyValue('--dsh-chat-user-width')).toBe('925px')
    } finally {
      for (const [name, descriptor] of originals) {
        if (descriptor === undefined) Reflect.deleteProperty(Element.prototype, name)
        else Object.defineProperty(Element.prototype, name, descriptor)
      }
    }
  })

  it('publishes the composer height and the scrollport height on the scrollport, and its width on the body', () => {
    const b = mount(sessionSnapshotOf())
    const body = b.view.container.querySelector('[data-conversation-content]') as HTMLElement
    const scrollport = b.view.container.querySelector('[data-conversation-scroll]') as HTMLElement
    const seat = b.view.container.querySelector('[data-composer-seat]') as HTMLElement
    Object.defineProperty(seat, 'offsetHeight', { value: 152, configurable: true })
    Object.defineProperty(scrollport, 'clientHeight', { value: 480, configurable: true })
    Object.defineProperty(scrollport, 'clientWidth', { value: 1153, configurable: true })
    fireResize(seat)
    expect(scrollport.style.getPropertyValue('--dsh-composer-height')).toBe('152px')
    expect(scrollport.style.getPropertyValue('--dsh-conversation-viewport-height')).toBe('480px')
    expect(body.style.getPropertyValue('--dsh-conversation-viewport-width')).toBe('1153px')
    expect(scrollport.style.getPropertyValue('--dsh-conversation-viewport-width')).toBe('')
    // A report at the same width, as when only the composer grows, leaves the body's property alone.
    const write = vi.spyOn(body.style, 'setProperty')
    fireResize(seat)
    expect(write).not.toHaveBeenCalled()
    Object.defineProperty(scrollport, 'clientWidth', { value: 993, configurable: true })
    fireResize(seat)
    expect(write.mock.calls).toEqual([['--dsh-conversation-viewport-width', '993px']])
  })

  it('forwards wheel scrolling from a width handle to the transcript', () => {
    const b = mount(sessionSnapshotOf())
    const scrollport = b.view.container.querySelector('[data-conversation-scroll]') as HTMLElement
    const handle = b.view.container.querySelector('[data-width-handle="right"]') as HTMLElement
    const scrollBy = vi.fn()
    Object.defineProperty(scrollport, 'clientHeight', { value: 480, configurable: true })
    Object.defineProperty(scrollport, 'scrollBy', { value: scrollBy, configurable: true })
    scrollport.style.lineHeight = '20px'

    fireEvent.wheel(handle, { deltaY: 120, deltaMode: 0 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 120 })

    fireEvent.wheel(handle, { deltaY: 3, deltaMode: 1 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 60 })
    scrollport.style.lineHeight = 'normal'
    fireEvent.wheel(handle, { deltaY: 3, deltaMode: 1 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 48 })
    fireEvent.wheel(handle, { deltaY: -1, deltaMode: 2 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: -480 })
    const calls = scrollBy.mock.calls.length
    fireEvent.wheel(handle, { deltaY: 0, deltaMode: 0 })
    fireEvent.wheel(handle, { ctrlKey: true, deltaY: 120, deltaMode: 0 })
    expect(scrollBy).toHaveBeenCalledTimes(calls)
  })

  it('does not check capture, measure, style, or schedule width-handle moves before dragging', () => {
    const b = mount(sessionSnapshotOf())
    const handle = b.view.container.querySelector('[data-width-handle="right"]') as HTMLElement
    const capture = vi.fn(() => false)
    Object.defineProperty(handle, 'hasPointerCapture', { value: capture })
    const measure = vi.spyOn(handle, 'getBoundingClientRect')
    const style = vi.spyOn(handle.style, 'setProperty')
    const schedule = vi.spyOn(globalThis, 'requestAnimationFrame')
    try {
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 800, clientY: 300 })
      fireEvent.pointerMove(handle, { pointerId: 1, clientX: 802, clientY: 302 })
      expect(capture).not.toHaveBeenCalled()
      expect(measure).not.toHaveBeenCalled()
      expect(style).not.toHaveBeenCalled()
      expect(schedule).not.toHaveBeenCalled()
    } finally {
      schedule.mockRestore()
      style.mockRestore()
      measure.mockRestore()
    }
  })

  it('starts width dragging only from the primary pointer button', () => {
    const b = mount(sessionSnapshotOf())
    const handle = b.view.container.querySelector('[data-width-handle="right"]') as HTMLElement
    const captured = new Set<number>()
    Object.defineProperties(handle, {
      setPointerCapture: { configurable: true, value: (pointerId: number) => { captured.add(pointerId) } },
      releasePointerCapture: { configurable: true, value: (pointerId: number) => { captured.delete(pointerId) } },
      hasPointerCapture: { configurable: true, value: (pointerId: number) => captured.has(pointerId) },
    })
    fireEvent.pointerDown(handle, { pointerId: 1, button: 1, clientX: 800, clientY: 300 })
    expect(handle.hasAttribute('data-dragging')).toBe(false)
    fireEvent.pointerDown(handle, { pointerId: 2, button: 0, clientX: 800, clientY: 300 })
    expect(handle.hasAttribute('data-dragging')).toBe(true)
    fireEvent.pointerCancel(handle, { pointerId: 2 })
    expect(handle.hasAttribute('data-dragging')).toBe(false)
    fireEvent.pointerMove(handle, { pointerId: 2, clientX: 825, clientY: 300 })
    expect(handle.style.getPropertyValue('--dsh-width-handle-pointer-y')).toBe('')
  })

  it('hero phase renders no width handles (no transcript to size)', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    expect(b.view.container.querySelector('[data-width-handle]')).toBeNull()
  })
})

// ── abcd-attention-landing-1206 分期5：新建面板【C ▾】默认档（箭头 = 工作区
// chip 同款 chevron，abcd-tier-ui-1209 用户 2026-12-09 反馈弃 ⬇️ emoji）──
describe('新建面板 C 档（abcd-1206 分期5）', () => {
  beforeEach(() => {
    vi.mocked(setSessionAttentionTier).mockClear()
    vi.mocked(setSessionAttentionTier).mockResolvedValue(true)
  })

  const heroAnchor = (b: ReturnType<typeof mount>) =>
    b.view.container.querySelector<HTMLButtonElement>('[data-tier]')

  it('默认态显 C（无记忆：每次打开恒 C，记住上次选择 = 打回）', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const anchor = heroAnchor(b)!
    expect(anchor).toBeTruthy()
    expect(anchor.getAttribute('data-tier')).toBe('C')
    expect(anchor.getAttribute('aria-label')).toContain('C')
    expect(anchor.textContent).toContain('C') // 面字 C ＋ chevron 箭头
    expect(anchor.type).toBe('button')
    expect(vi.mocked(setSessionAttentionTier)).not.toHaveBeenCalled()

    // 选 A 后按钮面翻 A（只作用本次新建）……
    fireEvent.click(anchor)
    fireEvent.click(b.view.getByRole('menuitem', { name: /注意力热/ }))
    expect(heroAnchor(b)?.getAttribute('data-tier')).toBe('A')
    expect(vi.mocked(setSessionAttentionTier)).toHaveBeenCalledExactlyOnceWith(SID, 'A', { source: 'ui-conversation/hero-tier-pick' })

    // ……但卸载重开的新面板仍是 C —— 无记忆（反例判据：记住上次选择 = 打回）。
    b.view.unmount()
    const fresh = mount(sessionSnapshotOf({ blank: true }))
    expect(heroAnchor(fresh)?.getAttribute('data-tier')).toBe('C')
    expect(vi.mocked(setSessionAttentionTier)).toHaveBeenCalledExactlyOnceWith(SID, 'A', { source: 'ui-conversation/hero-tier-pick' })
  })

  it('选 A 建出的会话标签 = A（写面只走会话日志单写者，视图层零写）', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    fireEvent.click(heroAnchor(b)!)
    // 四档菜单文案 = 拍板原话（A 注意力热 · 立刻要处理 …）。
    expect(b.view.getByRole('menuitem', { name: /注意力热/ })).toBeTruthy()
    expect(b.view.getByRole('menuitem', { name: /稍后要看/ })).toBeTruthy()
    expect(b.view.getByRole('menuitem', { name: /正常（默认）/ })).toBeTruthy()
    expect(b.view.getByRole('menuitem', { name: /先放放/ })).toBeTruthy()
    fireEvent.click(b.view.getByRole('menuitem', { name: /注意力热/ }))
    // 单写者：唯一一次写 = setSessionAttentionTier(SID, 'A')（裁定① 单源）。
    expect(vi.mocked(setSessionAttentionTier)).toHaveBeenCalledExactlyOnceWith(SID, 'A', { source: 'ui-conversation/hero-tier-pick' })
    expect(b.view.queryByRole('menu')).toBeNull() // 选后即关
    expect(heroAnchor(b)?.getAttribute('data-tier')).toBe('A')
  })

  it('直发（不碰按钮）标签 = C：发送不被打断、零写面（fail-open 按 C 归组）', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    expect(heroAnchor(b)?.getAttribute('data-tier')).toBe('C')
    const box = b.view.getByRole('textbox')
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    // 不阻断发送：sink 照常收到草稿。
    expect(b.sink).toHaveBeenCalledWith('ordinary draft', [], 'queue', expect.any(AbortSignal), expect.any(Function))
    // 零写面：没碰按钮就没有 stamp —— 会话标签走缺省 C（fail-open 的 C 由
    // tree.client.spec「全 C 输入」断言同链路证明：缺省投影读 C）。
    expect(vi.mocked(setSessionAttentionTier)).not.toHaveBeenCalled()
    expect(heroAnchor(b)?.getAttribute('data-tier')).toBe('C')
  })

  it('按钮不挡输入焦点（type=button、选档后输入仍可聚焦可发送）', () => {
    const b = mount(sessionSnapshotOf({ blank: true }))
    const box = b.view.getByRole('textbox')
    act(() => { box.focus() })
    expect(document.activeElement).toBe(box)

    fireEvent.click(heroAnchor(b)!)
    expect(b.view.getByRole('menu')).toBeTruthy()
    fireEvent.click(b.view.getByRole('menuitem', { name: /注意力热/ }))
    expect(b.view.queryByRole('menu')).toBeNull()

    // 选档不把焦点困在按钮/菜单里：输入照常可聚焦。
    act(() => { box.focus() })
    expect(document.activeElement).toBe(box)
    // 且发送通路完好（选档不阻断发送）。
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    expect(b.sink).toHaveBeenCalledWith('ordinary draft', [], 'queue', expect.any(AbortSignal), expect.any(Function))
  })
})

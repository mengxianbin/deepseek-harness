/** Workspace archive and directory UI capability. */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { AccessEffect, RemoteEndpoint } from '@deepseek-ai/dsh-api-remote-access/client'
import type { ClientRemote, DirectoryListing, RemoteFailure } from '@deepseek-ai/dsh-api-remotes/client'
import type {
  ISessions,
  SessionCreateError,
  SessionBinding,
  SessionReference,
  SessionTarget,
  SessionListState,
} from '@deepseek-ai/dsh-api-session-controller/client'
// Type-only: pulls the `agentPreset` Session projection value into this program.
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import { createSnapshotStore, enqueueCreateIntent, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type {
  ArchiveDriverSource, IWorkspaces, WorkspaceId, WorkspaceSnapshot, WorkspaceView,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { DraftInitializationOptions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { RowToast } from './contract/slots.ts'
import { pinOrderAccounts, pinOrderSource } from './pin-order.ts'
import { RecentSessionViews } from './recent-views.ts'
import type { WorkspaceViewStoreActions } from './stores.ts'

/**
 * FORK session-switch-warm-1111: replaced main views kept warm for instant
 * switch-back. Two covers the common A↔B comparison plus one step of depth;
 * each warm entry holds one Session scope in memory, so the cap matters.
 */
const KEEP_WARM_LIMIT = 2

interface MainSelection {
  readonly sessionId?: SessionId
  readonly subagentAddress?: SubagentAddress
  /**
   * FORK dsh-local (f5-list-states): whether the persisted Session read as
   * blank when its selection was written. Blankness never re-raises, so this
   * is durable knowledge: `false` lets a refresh restore the Session's history
   * before the `session.list` pull lands, while `true`/absent keeps blank
   * reclamation (recorded Agent preset, Workspace reuse) on the full catalog —
   * and keeps pre-fork persisted selections on the old path until rewritten.
   */
  readonly blank?: boolean
}

/** Content preparation and Agent preset for the Session a Workspace flow opens. */
export interface StartSessionOptions extends DraftInitializationOptions {
  /** Agent preset the Session runs; the Host default when omitted. */
  readonly agentPreset?: string
}

/** Workspace archive and directory operations consumed by Client UI domains. */
export interface UiWorkspace {
  /**
   * Select a Session and show its Conversation as one UI navigation action.
   * @param target - known Session identity or durable direct-parent subagent address to display.
   */
  openSession(target: SessionTarget): void
  /**
   * Connect a Workspace and open its Session unless a later navigation supersedes it.
   * @param workspaceId - target Workspace.
   * @param beforeOpen - optional synchronous preparation for the selected Session,
   * skipped after supersession; a throw aborts the open and releases the retained reference.
   * @param options - choices for the Session the connection creates or reuses.
   * @param origin - create-intent source label recorded on the Host's access
   *   line for this Session (create-origin-instr-1204); defaults to the
   *   Workspace-open path when a caller has no finer label.
   * @returns completion; a superseded request may create a Session but does not open it.
   * @throws on failure; a refused creation is also shown through the Workspace
   * notice unless a later navigation or disposal superseded the request.
   */
  openWorkspace(
    workspaceId: WorkspaceId,
    beforeOpen?: (sessionId: SessionId) => void,
    options?: Pick<StartSessionOptions, 'agentPreset'>,
    origin?: string,
  ): Promise<void>
  /**
   * Fork a Session without changing the current selection.
   * @param sessionId - source Session.
   * @param onCreated - observer before the optional child-title update.
   * @param options - optional permission to start source migration and the UI
   *   entry label (`'menu'` / `'shortcut'` / `'footer'`) recorded in the Host's
   *   fork audit ledger; omission preserves the Host default.
   * @returns the child SessionId after creation and inherited-title increment.
   */
  forkSession(
    sessionId: SessionId,
    onCreated?: (childId: SessionId) => void,
    options?: Pick<Parameters<ISessions['fork']>[0], 'allowMigration' | 'entry'>,
  ): Promise<SessionId>
  /**
   * Resolve the Session for a new conversation in a Workspace: navigation names the first reusable
   * blank member — listed in the Workspace, not archived, and listing no preset or the requested one —
   * and the Host reuses it under the requested preset or its default, creating another Session when it
   * reuses none. Concurrent calls for the same Workspace and preset share one attempt.
   * @param workspaceId - target Workspace.
   * @param options - choices for the created or reused Session.
   * @returns a Session already addressable through the Session Controller.
   */
  connectWorkspace(workspaceId: WorkspaceId, options?: Pick<StartSessionOptions, 'agentPreset'>): Promise<SessionId>
  /**
   * Open the Workspace blank `connectWorkspace` resolves, so New Session returns to that blank's
   * unsent draft. A creation the Host refuses is shown through the Workspace notice and leaves the
   * selection as it was.
   * @param workspaceId - explicit target; absent inherits the current or most recent Workspace.
   * @param options - initial content, the blank's preset, and `whenDraftExists`, which decides
   * whether existing text or attachments are kept, replaced, or followed by the prompt.
   */
  startSession(workspaceId?: WorkspaceId, options?: StartSessionOptions): void
  /**
   * Archive a Session and clear it when it is the current selection.
   * @param sessionId - Session to archive.
   * @param options - `stopActivity` asks the Host to stop the Session's running work instead of refusing.
   */
  archiveSession(sessionId: SessionId, options?: { readonly stopActivity?: boolean; readonly source?: ArchiveDriverSource }): Promise<void>
  /**
   * Unarchive a Session, restoring it to its recorded Workspace position.
   * @param sessionId - Session to unarchive.
   * @param options - `source` 件2 归因：本条解档的发起腿自报（缺省 = 本原生 UI 面）。
   */
  unarchiveSession(sessionId: SessionId, options?: { readonly source?: ArchiveDriverSource }): Promise<void>
  /**
   * Pin a Session on the Host, then lead it in its accounts' saved orders
   * (its Workspace group or Ungrouped, and the flat list). The order write
   * reads the memberships current at completion, so reorders that landed
   * while the Host call was pending keep their positions.
   * @param sessionId - Session to pin.
   */
  pinSession(sessionId: SessionId): Promise<void>
  /**
   * Unpin a Session on the Host; saved positions stay as they are.
   * @param sessionId - Session to unpin.
   */
  unpinSession(sessionId: SessionId): Promise<void>
  /**
   * Open the Host-native directory picker.
   * @returns the selected directory, or null when cancelled.
   */
  pickDirectory(): Promise<string | null>
  /**
   * List one Host directory level.
   * @param path - directory path; absent selects the Host home.
   * @param signal - cancellation for a superseded scan.
   * @returns directory entries and breadcrumb ancestry.
   */
  listDirectory(path?: string, signal?: AbortSignal): Promise<DirectoryListing>
  /**
   * Create a child directory.
   * @param path - existing parent directory.
   * @param name - child directory name.
   * @returns created absolute path.
   */
  createDirectory(path: string, name: string): Promise<string>
  /**
   * Keep `callback`'s effects installed while the current Peer may call
   * `action` on one Workspace resource, with the semantics of
   * `ctx.remoteAccess.whenAccess`: `useWorkspaceAccess` answers the same
   * question during render.
   * @param workspaceId - the Workspace resource the guarded effects depend on.
   * @param action - endpoint action the guarded effects depend on.
   * @param callback - creates one disposer or an iterable of disposers.
   * @returns idempotent disposer owned by the caller's Cordis fiber.
   */
  whenAccess(workspaceId: WorkspaceId, action: RemoteEndpoint, callback: () => AccessEffect): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Cross-Controller Workspace navigation and directory UI capability. */
    uiWorkspace: UiWorkspace
  }
}

/** Structured directory failure exposed to directory UI consumers. */
export class DirectoryBrowseError extends Error {
  override readonly name = 'DirectoryBrowseError'

  /** @param rpcError - Host directory business failure. */
  constructor(readonly rpcError: RemoteFailure) {
    super(`directory browse failed: ${rpcError.code}: ${rpcError.message}`)
  }
}

/** Implements Workspace archive and directory UI operations. */
class UiWorkspaceService extends Service implements UiWorkspace {
  /** The latest in-flight connection per Workspace; a request joins it only when both name the same preset. */
  private readonly connecting = new Map<WorkspaceId, {
    readonly agentPreset: string | undefined
    readonly attempt: Promise<SessionId>
  }>()
  private readonly lifetime = new AbortController()
  private readonly selection = createSnapshotStore<MainSelection>(
    {}, { persist: { name: 'dsh.sessions.current' } },
  )
  private mainReference: SessionReference | undefined
  /**
   * FORK session-switch-warm-1111: replaced main views kept retained so
   * switching back skips the cold reopen. Bounded LRU in switch order; the
   * `mainViewWarm` key keeps `retainedBy.mainView` exclusive to the real main.
   */
  private readonly warmReferences: SessionReference[] = []
  private readonly recentViews: RecentSessionViews
  private restorationNavigation: AbortSignal | undefined

  /**
   * @param ctx - Client root Context.
   * @param directoryPicker - the directory-picking Remote namespace.
   * @param workspaces - pure Workspace Controller.
   * @param sessions - pure Session Controller.
   * @param view - the browser's viewing-store write set (one instance shared with its registration).
   * @param notify - show one notice through the Workspace notice channel.
   * @param recentViewLimit - Host-synced count of recently viewed Sessions needing no attention kept
   * besides the main-view Session; absent until a value arrives, and followed while it changes.
   */
  constructor(
    ctx: Context,
    private readonly directoryPicker: ClientRemote['directoryPicker'],
    private readonly workspaces: IWorkspaces,
    private readonly sessions: ISessions,
    private readonly view: Pick<WorkspaceViewStoreActions, 'pinSessionOrder'>,
    private readonly notify: (toast: RowToast) => void,
    recentViewLimit: ObservableSnapshot<number | undefined>,
  ) {
    super(ctx, 'uiWorkspace')
    this.recentViews = new RecentSessionViews(sessions, workspaces, ctx.uiSession.sessionStatus, recentViewLimit)
    ctx.effect(() => {
      const stop = this.watchNavigation()
      const stopRecentViews = this.recentViews.start()
      // A fresh page has left no Session yet: warm the Host's most recent activity so its first clicks are not
      // each a cold history open (the seed runs once, on the first sync that sees a populated list).
      this.recentViews.warmStartup()
      return () => {
        stop()
        this.lifetime.abort()
        const reference = this.mainReference
        this.mainReference = undefined
        reference?.release()
        for (const warm of this.warmReferences.splice(0)) warm.release()
        stopRecentViews()
      }
    }, 'ui-workspace: Workspace navigation policy')
  }

  connectWorkspace(workspaceId: WorkspaceId, options: Pick<StartSessionOptions, 'agentPreset'> = {}): Promise<SessionId> {
    return this.connectBlank(workspaceId, options, 'ui-workspace/connectWorkspace')
  }

  /**
   * @param reuse - preset for the reused or created blank.
   * @param origin - create-intent source label stamped onto the Host's access
   *   line; create-origin-instr-1204 threads it so a created Session reads
   *   back as *which* gesture minted it.
   */
  private async connectBlank(
    workspaceId: WorkspaceId,
    reuse: Pick<StartSessionOptions, 'agentPreset'>,
    origin: string,
  ): Promise<SessionId> {
    const workspace = this.workspaces.list.getSnapshot().items
      .find(item => item.workspaceId === workspaceId)
    if (workspace === undefined) {
      throw new Error(`uiWorkspace.connectWorkspace: unknown workspace ${workspaceId}`)
    }
    const inflight = this.connecting.get(workspaceId)
    if (inflight !== undefined && inflight.agentPreset === reuse.agentPreset) return inflight.attempt

    const attempt = this.createInWorkspace(workspace, reuse, origin).finally(() => {
      if (this.connecting.get(workspaceId)?.attempt === attempt) this.connecting.delete(workspaceId)
    })
    this.connecting.set(workspaceId, { agentPreset: reuse.agentPreset, attempt })
    return attempt
  }

  /** Name the first reusable member blank; a requested preset also skips blanks listing another preset. */
  private createInWorkspace(
    workspace: WorkspaceView,
    options: Pick<StartSessionOptions, 'agentPreset'>,
    origin: string,
  ): Promise<SessionId> {
    const archived = this.workspaces.list.getSnapshot().archivedSessionIds
    const sessions = this.sessions.list.getSnapshot()
    const blank = sessions.ids.find((id) => {
      const summary = sessions.byId[id]
      const listed = summary?.projectionValues?.agentPreset
      return summary !== undefined && summary.blank && summary.cwd === workspace.path
        && workspace.sessionIds.includes(id) && !archived.includes(id)
        && (options.agentPreset === undefined || typeof listed !== 'string' || listed === options.agentPreset)
    })
    return this.createNamed({
      workspaceId: workspace.workspaceId,
      ...(blank === undefined ? {} : { sessionId: blank }),
      ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
    }, origin)
  }

  /**
   * Create through the Host. A named blank the Host declined may still read as
   * blank from stale cached list metadata, which hides it from the Session tree;
   * its projections are reloaded so the row reflects its log.
   * @param origin - create-intent source label; enqueued into the intent
   *   ledger immediately before the call so the transport can stamp it onto
   *   the request headers. Fail-open by contract: a ledger fault warns and the
   *   create still goes out, carrying an `unknown` origin instead.
   */
  private async createNamed(request: {
    readonly workspaceId: WorkspaceId
    readonly sessionId?: SessionId
    readonly agentPreset?: string
  }, origin: string): Promise<SessionId> {
    enqueueCreateIntent(origin)
    const sessionId = await this.sessions.create(request)
    // The Host has attached by now, but the row's placeholder arrives on the
    // create result (HTTP) while the Workspace membership arrives on the
    // workspace follow stream (WebSocket): two transports nothing orders at
    // the browser, so the group is seated here — same turn as the placeholder,
    // before any paint — and the authoritative upsert confirms it afterwards.
    // A failed attach throws above, so only Host-attached Sessions are seated.
    this.workspaces.seatSession(request.workspaceId, sessionId)
    const named = request.sessionId
    if (named !== undefined && named !== sessionId) {
      void this.sessions.refreshProjections(named).catch((reason: unknown) => {
        console.warn('declined blank Session projection reload failed:', reason)
      })
    }
    return sessionId
  }

  // create-origin-instr-1204: `restoreBlank` — the saved-blank reclamation
  // that minted a Host Session during startup restoration under the preset its
  // log recorded — is removed, not refactored. Under the Q3 ruling (2026-12-06)
  // a Session may only be created by an explicit send or by dispatch, so a
  // startup that "reopens" a blank by creating it is a mint with no intent
  // behind it. The saved blank itself is untouched: it stays in the Session
  // list, and an explicit gesture (New Session / clicking the row) opens it.

  openSession(target: SessionTarget): void {
    this.replaceMain(target, this.lifetime.signal, 'reveal')
  }

  openWorkspace(
    workspaceId: WorkspaceId,
    beforeOpen?: (sessionId: SessionId) => void,
    options: Pick<StartSessionOptions, 'agentPreset'> = {},
    // create-origin-instr-1204: who asked for this Workspace's Session; it
    // travels as `trigger-source` on the create request.
    origin = 'ui-workspace/openWorkspace',
  ): Promise<void> {
    return this.openWorkspaceSession(workspaceId, beforeOpen, options, origin)
  }

  private async openWorkspaceSession(
    workspaceId: WorkspaceId,
    beforeOpen: ((sessionId: SessionId) => void) | undefined,
    reuse: Pick<StartSessionOptions, 'agentPreset'>,
    origin: string,
  ): Promise<void> {
    const navigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal])
    let sessionId: SessionId
    try {
      sessionId = await this.connectBlank(workspaceId, reuse, origin)
    } catch (error: unknown) {
      // Reported here, not in connectWorkspace: callers that reach for a
      // Workspace directly stay console-only.
      if (!navigation.aborted) this.notify({ kind: 'createFailed', message: creationFailureMessage(error) })
      throw error
    }
    if (navigation.aborted) return
    this.replaceMain(sessionId, navigation, 'reveal', beforeOpen)
  }

  async forkSession(
    sessionId: SessionId,
    onCreated?: (childId: SessionId) => void,
    options?: Pick<Parameters<ISessions['fork']>[0], 'allowMigration' | 'entry'>,
  ): Promise<SessionId> {
    const childId = await this.sessions.fork({
      sessionId,
      increaseTitle: true,
      ...onCreated === undefined ? {} : { onCreated },
      ...options?.allowMigration === undefined ? {} : { allowMigration: options.allowMigration },
      ...options?.entry === undefined ? {} : { entry: options.entry },
    })
    // The Host forks a child into the source's Workspace, so the source's
    // owner is the child's group: seat it here for the same cross-transport
    // reason createNamed does. A source outside every Workspace seats nothing
    // and the child stays ungrouped, exactly as the Host reports it.
    const owner = this.workspaces.list.getSnapshot().items
      .find(item => item.sessionIds.includes(sessionId))
    if (owner !== undefined) this.workspaces.seatSession(owner.workspaceId, childId)
    return childId
  }

  startSession(workspaceId?: WorkspaceId, options?: StartSessionOptions): void {
    const { agentPreset, ...draft } = options ?? {}
    const draftOptions = options === undefined ? undefined : draft
    const initializeDraft = draftOptions !== undefined && (draftOptions.prompt !== undefined
      || (draftOptions.whenDraftExists ?? (draftOptions.clearPreviousDraft === true ? 'replace' : 'keep')) === 'replace')
    const workspace = this.workspaces.list.getSnapshot()
    const sessions = this.sessions.list.getSnapshot()
    const current = this.mainReference?.sessionId
    const currentWorkspaceId = current === undefined
      ? undefined
      : workspace.items.find(item => item.sessionIds.includes(current))?.workspaceId
    const recent = workspace.phase === 'ready' && sessions.phase === 'ready'
      ? recentWorkspace(workspace.items, sessions.byId)
      : undefined
    const target = workspaceId ?? currentWorkspaceId ?? recent
    if (target === undefined) {
      if (initializeDraft) {
        this.notify({ kind: 'createFailed', message: this.ctx.locale.bind('workspace')('draft.workspaceRequired') })
        return
      }
      this.clearMain()
      return
    }
    const opening = this.openWorkspace(target, initializeDraft ? (id) => {
      const binding = this.sessions.binding(id)
      if (binding === undefined) this.draftPreparationFailed()
      this.prepareDraft(binding, draftOptions)
    } : undefined, agentPreset === undefined ? {} : { agentPreset },
    // create-origin-instr-1204: New Session (button / shortcut / menu) names
    // itself on the access line, distinct from a hero Workspace pick.
    'ui-workspace/startSession')
    void opening.catch(
      (reason: unknown) => { console.warn('new session failed:', reason) },
    )
  }

  private prepareDraft(binding: SessionBinding, options: DraftInitializationOptions): void {
    const conversation = this.ctx.get('conversation')
    if (conversation === undefined) this.draftPreparationFailed()
    if (conversation.input.requestDraftInitialization(binding, options) === 'blocked') this.draftPreparationFailed()
  }

  private draftPreparationFailed(): never {
    const message = this.ctx.locale.bind('workspace')('draft.initializationFailed')
    this.notify({ kind: 'createFailed', message })
    throw new Error(message)
  }

  async archiveSession(
    sessionId: SessionId,
    options: { readonly stopActivity?: boolean; readonly source?: ArchiveDriverSource } = {},
  ): Promise<void> {
    // 件2 归因：原生 UI 面缺省自报 native-ui（上层可覆写）
    await this.workspaces.archiveSession(sessionId, { ...options, source: options.source ?? 'native-ui' })
    this.dropWarm(sessionId)
    if (this.mainReference?.sessionId === sessionId) this.clearMain()
  }

  async unarchiveSession(sessionId: SessionId, options?: { readonly source?: ArchiveDriverSource }): Promise<void> {
    await this.workspaces.unarchiveSession(sessionId, { source: options?.source ?? 'native-ui' })
  }

  async pinSession(sessionId: SessionId): Promise<void> {
    await this.workspaces.pinSession(sessionId)
    const { items, pinnedSessionIds, archivedSessionIds } = this.workspaces.list.getSnapshot()
    this.view.pinSessionOrder(
      sessionId,
      pinOrderAccounts(items, sessionId),
      pinOrderSource(items, this.sessions.list.getSnapshot(), { pinnedSessionIds, archivedSessionIds }),
    )
  }

  async unpinSession(sessionId: SessionId): Promise<void> {
    await this.workspaces.unpinSession(sessionId)
  }

  async pickDirectory(): Promise<string | null> {
    const result = await this.directoryPicker.pick()
    if (!result.ok) throw new Error(`directory picker failed: ${result.error.message}`)
    return result.value
  }

  async listDirectory(path?: string, signal?: AbortSignal): Promise<DirectoryListing> {
    const result = await this.directoryPicker.list(path, signal)
    if (!result.ok) throw new DirectoryBrowseError(result.error)
    return result.value
  }

  async createDirectory(path: string, name: string): Promise<string> {
    const result = await this.directoryPicker.createDirectory(path, name)
    if (!result.ok) throw new DirectoryBrowseError(result.error)
    return result.value
  }

  whenAccess(workspaceId: WorkspaceId, action: RemoteEndpoint, callback: () => AccessEffect): () => void {
    // `ctx.get` traces the service to the caller's Context, which then owns the controller.
    const access = this.ctx.get('remoteAccess')
    /* v8 ignore next -- this plugin injects remoteAccess, so the service is active while uiWorkspace is reachable. */
    if (access === undefined) throw new Error('ui-workspace: whenAccess requires the remoteAccess service')
    return access.whenResourceAccess('workspace', workspaceId, action, callback)
  }

  private watchNavigation(): () => void {
    let initial: 'waiting' | 'connecting' | 'done' = 'waiting'
    const reconcile = (): void => {
      if (this.lifetime.signal.aborted) return
      if (this.clearArchivedCurrent()) return
      if (initial !== 'waiting' || this.restorationNavigation?.aborted === true) return
      const workspace = this.workspaces.list.getSnapshot()
      const sessions = this.sessions.list.getSnapshot()
      // FORK dsh-local (f5-list-states): only the Workspace baseline gates
      // restoration now — a persisted non-blank selection opens its history
      // before the session.list pull lands (the pull still gates everything
      // that needs catalog rows; see canRestore).
      if (workspace.phase !== 'ready') return
      if (this.mainReference !== undefined) {
        initial = 'done'
        return
      }
      if (!this.canRestore(workspace, sessions)) return
      initial = 'connecting'
      void this.restoreSelection(workspace, sessions).then(
        () => { initial = 'done' },
        (reason: unknown) => {
          if (this.lifetime.signal.aborted) return
          initial = 'waiting'
          console.warn('initial Session restoration failed:', reason)
        },
      )
    }

    const disposeWorkspaces = this.workspaces.list.subscribe(reconcile)
    const disposeSessions = this.sessions.list.subscribe(reconcile)
    reconcile()
    return () => {
      this.lifetime.abort()
      disposeSessions()
      disposeWorkspaces()
    }
  }

  /**
   * FORK dsh-local (f5-list-states): whether startup restoration may commit
   * against the current snapshots. A persisted non-blank selection is
   * list-independent (direct history open); everything else keeps the
   * full-catalog prerequisites: blank reclamation reads listed metadata, a
   * selectionless start needs the list to pick a recent Workspace or reuse a
   * blank, and a saved-but-unlisted identity waits for the catalog to decide
   * between the stale-selection fallthrough and the early open.
   */
  private canRestore(workspaces: WorkspaceSnapshot, sessions: SessionListState): boolean {
    const saved = this.selection.getSnapshot()
    if (saved.subagentAddress !== undefined) return true
    if (saved.sessionId === undefined) return sessions.phase === 'ready'
    if (sessions.phase === 'ready') return true
    return sessions.byId[saved.sessionId] === undefined
      && saved.blank === false
      && !workspaces.archivedSessionIds.includes(saved.sessionId)
  }

  private async restoreSelection(workspaces: WorkspaceSnapshot, sessions: SessionListState): Promise<void> {
    const saved = this.selection.getSnapshot()
    if (saved.subagentAddress !== undefined) {
      this.replaceMain(saved.subagentAddress, this.lifetime.signal, 'preserve')
      return
    }
    // FORK dsh-local (blank-restore-lazy-a): a selectionless startup settles
    // into the empty state — restoration never pre-creates a blank Session on
    // the Host, so stateless browser contexts (ego / CDP / remote UI / private
    // windows) no longer leave ghost shells in the ledger. Manual New Session
    // (startSession → connectBlank) keeps its explicit path below.
    // create-origin-instr-1204 (Q3 ruling): the two minting legs that this
    // A-fix left open — a saved blank reclaimed by `restoreBlank`, and a stale
    // / foreign selection falling through to `connectWorkspace` — are closed
    // in the same spirit: no send intent, no Host Session. Everything this
    // function does now only OPENS Sessions that already exist.
    if (saved.sessionId === undefined) {
      this.clearMain()
      return
    }
    // FORK dsh-local (f5-list-states): the persisted non-blank selection opens
    // its history directly while the session.list pull is still in flight —
    // refresh no longer waits out the full list before returning to the
    // conversation (canRestore established the trust: blank === false, not
    // archived, and no listed row to gate on). The selectionless case left
    // above, so the persisted id is settled here.
    if (sessions.phase === 'pending'
      && sessions.byId[saved.sessionId] === undefined) {
      this.replaceMain(saved.sessionId, this.lifetime.signal, 'preserve', undefined, true)
      return
    }
    const summary = sessions.byId[saved.sessionId]
    const workspace = summary === undefined ? undefined
      : workspaces.items.find(item => item.sessionIds.includes(summary.id))
    if (summary !== undefined && (!summary.blank || workspace === undefined)) {
      this.replaceMain(summary.id, this.lifetime.signal, 'preserve')
      return
    }
    // create-origin-instr-1204 (Q3 ruling): everything below used to MINT a
    // Host Session so a selection the catalog could not open as-is still had
    // something to show — `restoreBlank` reclaimed the saved blank, and a
    // stale / foreign id fell through to `connectWorkspace`. That mint is the
    // unattributable empty session in the ledger (orphan #2, session-3880e0df):
    // never typed into, never sent, carrying no origin. Both legs are gone — a
    // selection that cannot be opened as-is settles into the same empty state
    // as a selectionless startup, and the saved blank stays in the list for an
    // explicit gesture to open. The default-Workspace bootstrap still runs when
    // the installation is empty: it creates a directory, never a Session.
    const navigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal])
    this.restorationNavigation = navigation
    if (workspaces.items.length === 0 && sessions.ids.length === 0) {
      await this.initializeDefaultWorkspace(navigation)
      if (navigation.aborted) return
    }
    // An already-aborted lease means a later navigation owns the main panel;
    // settling empty here would fight it.
    if (navigation.aborted) return
    console.warn('ui-workspace: startup selection restored no Session; refusing to mint one, settling empty', {
      sessionId: saved.sessionId,
      blank: summary?.blank,
    })
    this.clearMain()
  }

  private async initializeDefaultWorkspace(signal: AbortSignal): Promise<WorkspaceView | undefined> {
    try {
      return await this.workspaces.initializeDefault(signal)
    } catch (_error: unknown) {
      if (!signal.aborted) this.notify({ kind: 'defaultWorkspaceFailed' })
      return undefined
    }
  }

  /** @returns true when an archived current selection was cleared. */
  private clearArchivedCurrent(): boolean {
    const current = this.mainReference?.sessionId
    if (current === undefined
      || !this.workspaces.list.getSnapshot().archivedSessionIds.includes(current)) return false
    this.clearMain()
    return true
  }

  private clearMain(): void {
    const previous = this.mainReference
    this.mainReference = undefined
    this.selection.set({})
    this.recentViews.show(undefined)
    previous?.release()
    this.ctx.layout.selectPanel(null)
  }

  /**
   * Keep the replaced main view warm instead of releasing it: its scope stays
   * retained (history page and follow stream stay live), so switching back
   * re-attaches instantly instead of re-opening cold (FORK
   * session-switch-warm-1111). The prior reference carries the `mainView`
   * key that consumers read as the current-session predicate, so the transfer
   * retains the same identity under `mainViewWarm` first and only then drops
   * `mainView` — exactly one session ever reports mainView. The list is a
   * bounded LRU in switch order; a retain failure falls back to plain release
   * because warm is an optimization only.
   */
  private warmMain(prior: SessionReference | undefined, replacedBy: SessionId): void {
    this.dropWarm(replacedBy)
    if (prior === undefined) return
    if (prior.sessionId === replacedBy) {
      // Re-revealing the same Session: the fresh main reference already owns it.
      prior.release()
      return
    }
    // A blank placeholder keeps no history or follow stream worth warming —
    // the switch-back is instant anyway — so it releases plainly and never
    // lingers as a live warm handle (union with upstream's recent-view model,
    // which expects a left blank not to linger; merge对账 2026-11-28).
    if (this.sessions.list.getSnapshot().byId[prior.sessionId]?.blank === true) {
      prior.release()
      return
    }
    let warm: SessionReference
    try {
      warm = this.sessions.retain(prior.sessionId, { source: 'mainViewWarm' })
    } catch {
      prior.release()
      return
    }
    prior.release()
    this.warmReferences.push(warm)
    while (this.warmReferences.length > KEEP_WARM_LIMIT) {
      this.warmReferences.shift()?.release()
    }
  }

  /** Release the warm entry for one Session, if it holds one. */
  private dropWarm(sessionId: SessionId): void {
    const index = this.warmReferences.findIndex(reference => reference.sessionId === sessionId)
    if (index < 0) return
    this.warmReferences.splice(index, 1)[0]?.release()
  }

  private replaceMain(
    target: SessionTarget,
    signal: AbortSignal,
    panel: 'reveal' | 'preserve',
    beforeOpen?: (sessionId: SessionId) => void,
    /** FORK dsh-local (f5-list-states): vouch for a persisted id before the catalog pull delivers its row. */
    persistedSelection = false,
  ): void {
    signal.throwIfAborted()
    const reference = this.sessions.retain(target, { source: 'mainView', facets: { conversation: true }, ...(persistedSelection ? { persistedSelection: true } : {}) })
    try {
      signal.throwIfAborted()
      beforeOpen?.(reference.sessionId)
      if (signal.aborted) {
        reference.release()
        return
      }
      const subagentAddress = typeof target === 'string'
        ? this.sessions.subagentAddress(reference.sessionId)
        : target
      // FORK dsh-local (f5-list-states): persist blankness knowledge beside the
      // selection — a listed row is authoritative; the pre-list open keeps the
      // last known value only while it names the same identity (blankness
      // never re-raises, so `false` stays valid across refreshes).
      const persisted = this.selection.getSnapshot()
      const summary = typeof target === 'string'
        ? this.sessions.list.getSnapshot().byId[reference.sessionId]
        : undefined
      const blank = summary?.blank
        ?? (persisted.sessionId === reference.sessionId ? persisted.blank : undefined)
      this.selection.set({
        sessionId: reference.sessionId,
        ...(subagentAddress === undefined ? {} : { subagentAddress }),
        ...(blank === undefined ? {} : { blank }),
      })
    } catch (error: unknown) {
      reference.release()
      throw error
    }
    const prior = this.mainReference
    this.mainReference = reference
    this.warmMain(prior, reference.sessionId)
    // Both main references are held here, so the previous Session moves to the recent views without a gap.
    this.recentViews.show(reference.sessionId)
    if (panel === 'reveal') this.ctx.layout.selectPanel(null)
  }

}

/**
 * `error` as the Session Controller's creation failure, or undefined when it
 * is not one. Client plugin bundles do not share error-class identity, so the
 * name decides.
 */
function sessionCreateErrorOf(error: unknown): SessionCreateError | undefined {
  return error instanceof Error && error.name === 'SessionCreateError' ? error as SessionCreateError : undefined
}

/**
 * The words a failed Session creation is reported in: a Host refusal keeps its
 * stable code and message; any other failure keeps its own message.
 */
function creationFailureMessage(error: unknown): string {
  const refused = sessionCreateErrorOf(error)
  if (refused !== undefined) return `${refused.rpcError.code}: ${refused.rpcError.message}`
  return error instanceof Error ? error.message : String(error)
}

/** Stable tie-breaking follows Host Workspace order. */
function recentWorkspace(
  workspaces: readonly WorkspaceView[],
  sessions: SessionListState['byId'],
): WorkspaceId | undefined {
  let selected: WorkspaceId | undefined
  let selectedTime = Number.NEGATIVE_INFINITY
  for (const workspace of workspaces) {
    let latest = Number.NEGATIVE_INFINITY
    for (const sessionId of workspace.sessionIds) {
      const session = sessions[sessionId]
      if (session !== undefined) latest = Math.max(latest, session.updatedAt)
    }
    if (latest === Number.NEGATIVE_INFINITY) latest = Date.parse(workspace.createdAt)
    if (selected === undefined || latest > selectedTime) {
      selected = workspace.workspaceId
      selectedTime = latest
    }
  }
  return selected
}

export { UiWorkspaceService }

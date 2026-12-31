/** Session commands whose activation policy is explicit at each Remote method. */

import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { continuationProjectionDefinition, type ContinuationState } from './continuation.ts'

import { modelAvailable } from './catalog.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { auditLine } from '@deepseek-ai/dsh-audit-line'
import { brandString } from '@deepseek-ai/dsh-brand'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { Agent, ModelSelection as AgentModelSelection } from '@deepseek-ai/dsh-agent'
import { AttachmentError } from '@deepseek-ai/dsh-attachment'
import type {
  AttachmentAdmissionPart,
} from '@deepseek-ai/dsh-attachment'
import type { FileUploadReceiptId, StagedAttachment } from '@deepseek-ai/dsh-client-file-upload/types'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import {
  type ReasoningEffortId, createUserMessage, freezeMessage,
} from '@deepseek-ai/dsh-llm'
import type { MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import { SessionLogOffset, SessionSeq, validateSessionExtensions } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import {
  hasExtensionsMemo,
  readExtensions,
  rememberSidecarExtensions,
  SessionQueryError,
  type SessionObservation,
} from '@deepseek-ai/dsh-session-query'
import { SESSION_STATE_VERSION } from '@deepseek-ai/dsh-session-persistence'
import { SessionTitleInvalidError } from '@deepseek-ai/dsh-session-title'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import {
  ApiSessionAgentController,
  ApiSessionCwdConflict,
  ApiSessionPresetConflict,
  ApiSessionSubagentOwnership,
  apiSessionSubagentOwnershipError,
  hasApiSessionSubagentOwner,
  type ApiSessionCreated,
} from './agent.ts'
import type {
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionCreateRequest,
  SessionCreateValue,
  SessionForkRequest,
  SessionForkValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionUpdateExtensionsRequest,
  SessionUpdateExtensionsValue,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
  SessionRequestId,
} from './types.ts'
import { unsettledQuestion } from './user-question-gate.ts'

/** One fork-audit ledger row: everything needed to answer "when, from which
 * parent, through which entry, from which client" without re-reading logs.
 * `source` is `'host'` for rows this Host writes in real time; the m-note
 * side detector (`scripts/dsh/session-fork-audit.mjs`) backfills historical
 * forks as `'observed'`. */
interface ForkLedgerEntry {
  readonly forkedAt: number
  readonly parentSession: SessionId | string
  /** `'host'` for rows this Host writes; `'observed'` for detector backfill. */
  readonly source: string
  readonly entry: string
  readonly client?: string
  readonly atSeq?: number
  readonly recordedAt: number
}

/** The on-disk ledger envelope (`~/.dsh/fork-audit/fork-ledger.json`);
 * `entries` carries `| null` because arbitrary JSON on disk may hold it. */
interface ForkLedger {
  version?: number
  entries?: Record<string, ForkLedgerEntry> | null
}

/**
 * Upper bound on ledger rows. The ledger is rewritten whole on every fork, so
 * without a cap the write grows with the cumulative fork count forever — the
 * one sync-I/O edge in this audit that gets worse with time. Oldest rows are
 * evicted first once the cap is hit; 500 sits far above the live fork family
 * (9 rows over the ledger's first two months), so eviction only ever reaches
 * rows whose sessions are already gone — the m-note detector reports those as
 * `stale` (informational), never as an unknown fork.
 */
const MAX_FORK_LEDGER_ENTRIES = 500

/**
 * Serializes the read-modify-write cycle across concurrent forks: two forks
 * completing on the same tick would otherwise each read the same snapshot and
 * the slower writer would drop the faster one's row.
 */
let forkLedgerWriteChain: Promise<void> = Promise.resolve()

/**
 * Distinguish a ledger that has not been written yet from one that is damaged:
 * a missing file starts a fresh ledger silently, anything else is isolated.
 * @param error - the rejection from reading the ledger file.
 * @returns whether the file was simply absent.
 */
function isMissingLedger(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { readonly code?: unknown }).code === 'ENOENT'
}

/**
 * Bound the ledger to {@link MAX_FORK_LEDGER_ENTRIES} rows, evicting the
 * oldest by `forkedAt` first and preserving the original key order for the
 * rows that survive.
 * @param entries - the rows about to be written.
 * @returns the rows to persist, at most the cap.
 */
function capForkLedgerEntries(entries: Record<string, ForkLedgerEntry>): Record<string, ForkLedgerEntry> {
  const keys = Object.keys(entries)
  if (keys.length <= MAX_FORK_LEDGER_ENTRIES) return entries
  // Index reads are `T | undefined` under noUncheckedIndexedAccess, so the
  // rows are materialized once (defined ones only) and ranked on that — the
  // ranking and the rewrite then share the same narrowed values.
  const rows = keys.flatMap((key) => {
    const row = entries[key]
    return row === undefined ? [] : [[key, row] as const]
  })
  const survivors = new Set(
    [...rows]
      .sort((left, right) => right[1].forkedAt - left[1].forkedAt)
      .slice(0, MAX_FORK_LEDGER_ENTRIES)
      .map(([key]) => key),
  )
  const bounded: Record<string, ForkLedgerEntry> = {}
  for (const [key, row] of rows) {
    if (survivors.has(key)) bounded[key] = row
  }
  return bounded
}

/**
 * Best-effort entry label for a fork that arrived without one: the remote
 * bridge answers in-process, so its package frames still sit on the call
 * stack, while browser-driven calls (native rows or plugin RPCs) cross a
 * socket and carry no local frames beyond the gateway dispatch.
 * @returns a label when a known in-process caller is on the stack, else undefined.
 */
function inferForkEntry(): string | undefined {
  // V8 always carries stackTraceLimit on Error; widen the constructor type
  // without optionality so save/restore stays a plain number under
  // exactOptionalPropertyTypes.
  const errorConstructor = Error as unknown as { stackTraceLimit: number }
  const previousLimit = errorConstructor.stackTraceLimit
  try {
    errorConstructor.stackTraceLimit = 64
    const stack = new Error('fork-entry-probe').stack ?? ''
    return stack.includes('dsh-remote-bridge') ? 'remote' : undefined
  } catch {
    return undefined
  } finally {
    errorConstructor.stackTraceLimit = previousLimit
  }
}
type PromptContentCandidate =
  | SessionPromptRequest['content'][number]
  | Extract<SessionUpdateQueueRequest['action'], { readonly kind: 'edit' }>['content'][number]

/**
 * Whether prompt content carries non-whitespace text or an attachment.
 * @param content - submitted or edited prompt parts.
 * @returns whether any part supplies ordinary prompt content.
 */
export function hasPromptContent(content: readonly PromptContentCandidate[]): boolean {
  return content.some(part => part.type !== 'text' || part.text.trim().length > 0)
}

/**
 * Resolve the omitted-`atSeq` default to the latest completed-turn prefix,
 * including standalone events before the next turn begins.
 */
function latestCompletedPrefixBoundary(events: readonly SessionEvent[]): SessionSeq | undefined {
  const lastTurnEnd = events.findLast(event => event.type === 'turn/end')
  if (lastTurnEnd === undefined) return undefined
  let boundary = lastTurnEnd.seq
  for (const next of events.slice(boundary + 1)) {
    if (next.type === 'turn/start' || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break
    boundary = next.seq
  }
  return boundary
}

/** Implements Session business commands delegated by the Session Controller Remote service. */
export class SessionCommandController {
  /** First-insertion facts cached per exact Session; the log remains the recovery source. */
  private readonly promptReceipts = new WeakMap<Session, {
    offset: SessionLogOffset
    messages: Set<MessageId>
    requests: Set<SessionRequestId>
  }>()

  private continuation!: ProjectionHandle<ContinuationState>

  /** Register complete-history empty-prompt eligibility. @returns when command admission is ready. */
  async initialize(): Promise<void> {
    this.continuation = await this.ctx.sessionProjections.register(continuationProjectionDefinition)
  }

  /**
   * @param ctx - Host context carrying Agent, model, attachment, title, and Workspace services.
   * @param agents - sole owner of create, resume, and Agent composition.
   * @param defaultCwd - project directory used when create names neither a Workspace nor a cwd.
   */
  constructor(
    private readonly ctx: Context,
    private readonly agents: ApiSessionAgentController,
    private readonly defaultCwd: string,
  ) {}

  /**
   * Create one ordinary Session for a new conversation, reusing the named
   * blank Session while it is an unarchived member of the requested Workspace.
   * @param request - optional blank Session to reuse, location, and Agent preset.
   * @returns the created or reused Session identity and its preset when configured.
   */
  async create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    if (request.workspaceId !== undefined && request.cwd !== undefined) {
      throw new RemoteError('gateway/bad-request', 'session.create accepts workspaceId or cwd, not both', {})
    }
    let workspace: Workspace | undefined
    if (request.workspaceId !== undefined) {
      workspace = this.ctx.workspaceRegistry.get(request.workspaceId)
      if (workspace === undefined) {
        throw new RemoteError('workspace/not-found', `workspace "${request.workspaceId}" not found`, {
          workspaceId: request.workspaceId,
        })
      }
    }
    const cwd = workspace?.path ?? request.cwd ?? this.defaultCwd
    // Attachment runs inside the setup window (S2). The loop may publish the
    // Session before it runs, so the publication gate withholds the row's
    // first api-session/added frame until the attach settles: the row's
    // first visible frame already carries its group, in either loop order.
    // A failed attach is remembered, not thrown — creation publishes anyway
    // (the gate releases an Ungrouped row with it) and the contract below
    // reports it exactly as the old attach-after-create order did.
    let attachError: string | undefined
    let created: ApiSessionCreated
    try {
      created = await this.agents.createSession({
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        cwd,
        ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
        ...(request.extensions === undefined ? {} : { extensions: request.extensions }),
        ...(workspace === undefined ? {} : {
          attach: async (session) => {
            try {
              await workspace.attachSession(session.id, session.header)
            } catch (error) {
              attachError = String(error)
            }
          },
        }),
        reusable: sessionId => !this.ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)
          && (workspace === undefined || workspace.sessionIds.includes(sessionId)),
      })
    } catch (error) {
      this.rejectCreation(error)
    }
    const sessionId = created.agent.id
    if (attachError !== undefined && workspace !== undefined) {
      throw new RemoteError(
        'session/workspace-attach-failed',
        `session "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${attachError}`,
        { sessionId, workspaceId: workspace.id },
      )
    }
    return { sessionId, ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }) }
  }

  /**
   * Validate and record one Session model selection; save the default in the background.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection recorded for the Session, without waiting for default persistence.
   */
  async selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    const agent = await this.resolveAgent(request.sessionId)
    return this.agents.serializeImageAdmission(agent, async () => {
      try {
        await this.requireModel(request)
        const selected: AgentModelSelection = {
          provider: request.provider,
          model: request.model,
          ...(request.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: brandString<ReasoningEffortId>(request.reasoningEffort) }),
        }
        await this.ctx.llm.resolveCallConfig(selected)
        // The memory change rides the same request as the selection, and lands
        // first: a caller that cannot persist its effort finds nothing changed
        // rather than a session that moved without remembering why. Callers
        // that never address effort never reach this, so routing automation
        // stays structurally unable to write memory.
        if (request.effortMemory !== undefined) {
          const memory = this.ctx.get('modelEffortMemory')
          if (memory === undefined) {
            throw new RemoteError(
              'gateway/internal',
              'effort memory is unavailable: this deployment mounts no model-effort-memory entry',
              { provider: request.provider, model: request.model },
            )
          }
          try {
            if (request.effortMemory === null) await memory.forget(request.model)
            else await memory.remember(request.model, request.effortMemory)
          } catch (error) {
            throw new RemoteError(
              'gateway/internal',
              `effort memory could not be saved: ${error instanceof Error ? error.message : String(error)}`,
              { provider: request.provider, model: request.model },
            )
          }
        }
        agent.model.select(selected)
        void this.ctx.agentDefaultModel.saveSelection(selected).catch((error: unknown) => {
          this.ctx.logger.warn(
            `session-controller: model selection changed for the Session but the default was not saved: ${String(error)}`,
          )
        })
        return { selected: { ...selected } }
      } catch (error) {
        if (remoteErrorOf(error) !== undefined) throw error
        throw new RemoteError(
          'session/model-unavailable',
          error instanceof Error ? error.message : String(error),
          { provider: request.provider, model: request.model },
        )
      }
    })
  }

  /**
   * Normalize and append a user-owned Session title.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  async rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    const agent = await this.resolveAgent(request.sessionId)
    const titles = this.ctx.get('sessionTitle')
    if (titles === undefined) {
      throw new RemoteError('gateway/internal', 'renaming is unavailable: this deployment mounts no session-title service', {})
    }
    try {
      const accepted = titles.rename(agent.session, request.title)
      return { title: accepted.title, seq: accepted.eventSeq }
    } catch (error) {
      if (error instanceof SessionTitleInvalidError) {
        throw new RemoteError('session/title-invalid', error.message, { sessionId: request.sessionId })
      }
      throw new RemoteError(
        'gateway/internal',
        `failed to rename session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
  }

  /**
   * Merge extension key-values into one Session's extension area
   * (handoff-archive-unify-1223 G1; carrier reroute ext-migration-audit-1226 B).
   * The area's durable carrier is now the per-session sidecar state file
   * (`state.json`): one whole-file atomic replacement per write, no appended
   * event. The read face is dual-path — sidecar first, legacy
   * `session/extensions` event fold only for sessions written before this
   * reroute — and never both carriers for one area (先立后破, no dual write).
   * The result is seeded into the query service's read memo within this call,
   * so `session.query` answers the write without opening a log.
   *
   * Shape validation runs the header's own validator on the patch and on the
   * merged result — one source of bounds ({@link SESSION_EXTENSIONS_*}), no
   * relaxation, no second copy. Deletion is not expressible: a caller can only
   * overwrite keys.
   * @param request - Session identity and the keys to overwrite.
   * @returns the complete merged area and the write position that committed
   * it: the sidecar `rev`, which continues the transcript's event-seq line
   * (the first sidecar write takes the position an append would have claimed),
   * so the answer stays monotonic across the carrier change.
   * @throws {RemoteError} `session/not-found` for an unknown Session (through
   * the shared resolve path), `session/extensions-invalid` when the patch or
   * the merged area breaks the shape contract, and
   * `session/extensions-unavailable` when a legacy area cannot be folded —
   * merging from an incomplete view would drop keys written before a restart,
   * so the write fails closed instead of guessing.
   */
  async updateExtensions(request: SessionUpdateExtensionsRequest): Promise<SessionUpdateExtensionsValue> {
    const checkShape = (candidate: unknown): void => {
      try {
        validateSessionExtensions(candidate)
      } catch (error) {
        throw new RemoteError(
          'session/extensions-invalid',
          error instanceof Error ? error.message : String(error),
          { sessionId: request.sessionId },
        )
      }
    }
    checkShape(request.extensions)
    const agent = await this.resolveAgent(request.sessionId)
    const session = agent.session
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new RemoteError(
        'gateway/internal',
        `session persistence is unavailable; extension values for session "${request.sessionId}" cannot be written`,
        {},
      )
    }
    const state = await persistence.readState(session.id)
    let base: Readonly<Record<string, string>>
    if (state?.extensions !== undefined) {
      base = state.extensions
    } else {
      // A session written before the sidecar reroute: fold its log once so
      // the merge starts from the complete area rather than the header's
      // create-time values.
      if (!hasExtensionsMemo(session.id)) {
        await this.ctx.sessionQuery.foldExtensions([session.id], { budget: 1 })
        if (!hasExtensionsMemo(session.id)) {
          throw new RemoteError(
            'session/extensions-unavailable',
            `session "${request.sessionId}" extension area could not be folded; refusing to merge from an incomplete view`,
            { sessionId: request.sessionId },
          )
        }
      }
      base = readExtensions(session.header)
    }
    const merged: Record<string, string> = { ...base, ...request.extensions }
    checkShape(merged)
    // The sidecar appends no event, so `rev` carries the position token: the
    // first write continues the event-seq line at the position an append would
    // have claimed, and every later write adds one.
    const rev = state?.rev !== undefined ? state.rev + 1 : Number(session.seq)
    try {
      await persistence.writeState(session.id, { version: SESSION_STATE_VERSION, extensions: merged, rev })
    } catch (error) {
      throw new RemoteError(
        'gateway/internal',
        `failed to record extension values for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    rememberSidecarExtensions(session.id, merged)
    return { extensions: merged, seq: rev }
  }

  /**
   * Create a new ordinary Session from an exact event prefix. An explicit
   * `atSeq` is the inclusive cut; an omitted value selects the latest
   * completed-turn prefix. An open cut receives synthetic fork closers.
   * @param request - source Session and optional exact event boundary.
   * @returns the new Session identity.
   */
  async fork(request: SessionForkRequest): Promise<SessionForkValue> {
    let atSeq: ReturnType<typeof SessionSeq> | undefined
    try {
      atSeq = request.atSeq === undefined ? undefined : SessionSeq(request.atSeq)
    } catch {
      throw new RemoteError('gateway/bad-request', 'atSeq must be a non-negative safe integer', {})
    }
    let observed: SessionObservation
    try {
      observed = await this.ctx.sessionQuery.observeSession(request.sessionId)
    } catch (error) {
      if (error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${request.sessionId}" not found`, {
          sessionId: request.sessionId,
        })
      }
      throw new RemoteError(
        'gateway/internal',
        `fork source unavailable for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    using source = observed
    const boundary = atSeq ?? latestCompletedPrefixBoundary(source.events)
    if (boundary === undefined || source.events[boundary]?.seq !== boundary) {
      throw new RemoteError(
        'session/fork-unavailable',
        request.atSeq === undefined
          ? `session "${request.sessionId}" has no completed turn to fork from`
          : `event ${String(request.atSeq)} does not exist in session "${request.sessionId}" (last seq: ${String(source.events.at(-1)?.seq ?? 'none')})`,
        { sessionId: request.sessionId },
      )
    }
    const seed = buildForkSeed(source.events, boundary)
    const endSeq = SessionLogOffset(Math.min(boundary + 1, source.persistedEventCount ?? boundary + 1))
    let workspace: Workspace | undefined
    try {
      workspace = await this.forkWorkspace(source.header)
    } catch (error) {
      throw new RemoteError(
        'gateway/internal',
        `failed to resolve fork workspace for session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    const childId = brandString<SessionId>(`session-${randomUUID()}`)
    const composition = await this.agents.composeAgent(this.agents.presetForObservation(source))
    // Same attach-publication gate as create (S2): the child's first
    // api-session/added frame is withheld until the attach settles, so the
    // row's first visibility already carries its group; a failed attach is
    // remembered, the gate still releases the row, and the contract below
    // reports the failure after creation under the same terms.
    let attachError: string | undefined
    if (workspace !== undefined) this.agents.publicationGate.hold(childId)
    try {
      const { provider, model } = this.ctx.agentDefaultModel.currentSelection()
      await this.ctx.agents.create({
        sessionId: childId,
        seed,
        parentSource: { sessionId: request.sessionId, endSeq },
        inheritedEventCount: SessionLogOffset(boundary + 1),
        meta: {
          ...(source.header.cwd === undefined ? {} : { cwd: source.header.cwd }),
          isSeeded: true,
          ...(composition.agentPreset === undefined
            ? {}
            : { agentPreset: composition.agentPreset }),
        },
        agentOptions: { provider, model },
        setup: workspace === undefined
          ? composition.setup
          : async (agentCtx, agent) => {
            const commit = await composition.setup(agentCtx, agent)
            try {
              await workspace.attachSession(agent.id, agent.session.header)
            } catch (error) {
              attachError = String(error)
            }
            this.agents.publicationGate.attachSettled(agent.id)
            return commit
          },
      })
    } catch (error) {
      this.agents.publicationGate.release(childId)
      throw new RemoteError(
        'gateway/internal',
        `failed to fork session "${request.sessionId}": ${String(error)}`,
        {},
      )
    }
    await this.recordForkLedger(childId, source.header.id, request)
    if (attachError !== undefined && workspace !== undefined) {
      throw new RemoteError(
        'session/workspace-attach-failed',
        `session "${childId}" was forked but could not attach to workspace "${workspace.id}": ${attachError}`,
        { sessionId: childId, workspaceId: workspace.id },
      )
    }
    return { sessionId: childId }
  }

  /**
   * Append one completed fork to the fork audit ledger
   * (`$DSH_HOME|~/.dsh/fork-audit/fork-ledger.json`), the L2 half of the
   * fork-no-dead-corners audit: any fork becomes attributable (when / parent
   * session / entry / client) within one scheduling tick, and the m-note
   * detector alarms on a fork-family session the ledger does not know.
   * Fail-open by contract — an audit write never fails the fork it describes;
   * a write failure is loud on stderr instead of silent.
   * Every step runs on `node:fs/promises`, so the whole read-modify-write
   * cycle leaves the main thread (it used to block it for the duration of a
   * full-file rewrite), and the rows are bounded by
   * {@link MAX_FORK_LEDGER_ENTRIES} so that rewrite stays constant-size.
   * @param childId - the newly created fork child.
   * @param parentSession - the fork source session.
   * @param request - the caller's fork request, carrying entry/client when known.
   * @returns a promise resolving once this row is durable (or deliberately
   *   skipped); it never rejects — the failure path logs instead.
   */
  private recordForkLedger(childId: SessionId, parentSession: SessionId, request: SessionForkRequest): Promise<void> {
    // Test workers inherit the real home unless a spec sandboxes it (the
    // DSH_HOME override pattern restart-stamp specs use): never let suite
    // forks pollute the production ledger — a sandboxed run opts back in.
    if (process.env.VITEST !== undefined && process.env.DSH_HOME === undefined) return Promise.resolve()
    const operation = forkLedgerWriteChain.then(async () => {
      try {
        const ledgerPath = dshHomePath('fork-audit', 'fork-ledger.json')
        let ledger: ForkLedger = {}
        try {
          ledger = JSON.parse(await readFile(ledgerPath, 'utf8')) as ForkLedger
        } catch (error) {
          // Absent = first fork ever, rebuild silently; anything else is a
          // damaged ledger and gets isolated under its own name.
          if (!isMissingLedger(error)) {
            console.error(`fork-audit: ledger unparsable, isolating and rebuilding ${ledgerPath}: ${String(error)}`)
            await rename(ledgerPath, `${ledgerPath}.corrupt-${String(Date.now())}`)
          }
        }
        const entries: Record<string, ForkLedgerEntry> =
          typeof ledger.entries === 'object' && ledger.entries !== null ? ledger.entries : {}
        entries[childId] = {
          forkedAt: Date.now(),
          parentSession,
          source: 'host',
          entry: request.entry ?? inferForkEntry() ?? 'unknown',
          ...request.client === undefined ? {} : { client: request.client },
          ...request.atSeq === undefined ? {} : { atSeq: request.atSeq },
          recordedAt: Date.now(),
        }
        await mkdir(dirname(ledgerPath), { recursive: true })
        const tempPath = `${ledgerPath}.tmp-${String(process.pid)}`
        await writeFile(tempPath, `${JSON.stringify({ version: 1, entries: capForkLedgerEntries(entries) }, null, 1)}\n`, 'utf8')
        await rename(tempPath, ledgerPath)
      } catch (error) {
        console.error(`fork-audit: failed to record fork ledger entry for ${childId}: ${String(error)}`)
      }
    })
    // The chain never rejects (the body above swallows and logs), so chaining
    // onto it keeps later forks ordered instead of skipping them.
    forkLedgerWriteChain = operation
    return operation
  }

  /**
   * Admit one prompt after Agent and attachment validation; the Remote method
   * has already validated the content and built the durable message source.
   * @param request - Session identity, prompt content, and delivery mode.
   * @param source - caller metadata recorded on the accepted ordinary or retry user message.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  async prompt(request: SessionPromptRequest, source: MessageSource): Promise<SessionPromptValue> {
    // revive-bigtx-resume-lag-1229 拆段插桩③：受理前置（resolveAgent = 冷会话
    // resume 链）耗时——与 dsh-web 侧 nudge-prompt-timing 总读数相减 = 受理后
    // 到「领走入轮」的等待。
    const resolveStartedAt = Date.now()
    const agent = await this.resolveAgent(request.sessionId)
    auditLine(`prompt-resolve-timing ${request.sessionId} resolveAgent=${Date.now() - resolveStartedAt}ms`)
    if (this.hasPromptRequest(agent.session, request.requestId)) return { accepted: true }
    if (request.content.length === 0) {
      try {
        return await agent.runMaintenance(() => {
          const inbox = agent.inbox
          if (request.mode !== 'queue' || this.continuation.stateOf(agent.session).ending === null
            || inbox.nextTurn.length > 0 || inbox.nextStep.some(message => message.source.kind === 'user')) {
            throw new RemoteError('session/agent-busy', 'generation continuation is unavailable', { reason: 'NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT' })
          }
          agent.followup(createUserMessage({ content: [], source }))
          return Promise.resolve({ accepted: true as const })
        })
      } catch (error: unknown) {
        if (remoteErrorOf(error) !== undefined) throw error
        throw new RemoteError('session/agent-busy', 'generation continuation was not accepted', { reason: String(error) })
      }
    }
    const admission = resolvePromptFileReceipts(
      request.content,
      receiptId => this.ctx.fileUploads.resolve(agent, receiptId),
    )
    // Encoded images and image upload receipts both make an image prompt.
    const hasImage = admission.content.some(part => part.type === 'image')
    const admit = async (): Promise<SessionPromptValue> => {
      try {
        if (this.hasPromptRequest(agent.session, request.requestId)) return { accepted: true }
        if (hasImage) {
          const current = agent.model.current()
          if (current !== undefined) {
            const model = await this.ctx.llm.resolveModelInfo(current.provider, current.model)
            if (model.inputModalities !== undefined && !model.inputModalities.includes('image')) {
              throw new RemoteError(
                'session/attachment-invalid',
                `Model "${current.model}" does not support image input.`,
                { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
              )
            }
          }
        }
        const content = await this.ctx.attachments.admitPromptContent(admission.content)
        if (this.hasPromptRequest(agent.session, request.requestId)) return { accepted: true }
        const message: UserMessage = createUserMessage({ content, source })
        if (this.ctx.agents.get(agent.id) !== agent) {
          throw new RemoteError(
            'session/not-found',
            `session "${agent.id}" was disposed during prompt admission`,
            { sessionId: agent.id },
          )
        }
        using binding = this.ctx.fileUploads.bindPrompt(agent, admission.receiptIds, request.requestId)
        if (request.mode === 'steer') agent.steer(message)
        else agent.followup(message)
        binding.commit()
      } catch (error) {
        if (this.hasPromptRequest(agent.session, request.requestId)) return { accepted: true }
        if (remoteErrorOf(error) !== undefined) throw error
        if (error instanceof AttachmentError) {
          throw new RemoteError('session/attachment-invalid', error.message, { reason: error.code })
        }
        throw new RemoteError('session/agent-busy', 'prompt rejected', { reason: String(error) })
      }
      // session-send-park-visibility-1201: the fresh-admission receipt runs
      // the gate's own sync projection read before the driver's preStep can
      // park — an unsettled ask card means this message waits in the durable
      // inbox, so the sender sees `parked` instead of a bare `accepted`.
      // Per-admission, never stored; absent field = the historical receipt
      // byte for byte. The settling reply never reaches this path (`answer()`
      // steers directly), so a reply receipt can never be mislabelled.
      return unsettledQuestion(this.ctx, agent)
        ? { accepted: true, parked: 'user-question' }
        : { accepted: true }
    }
    return hasImage ? this.agents.serializeImageAdmission(agent, admit) : admit()
  }

  /** Recover first input acceptance, including claimed or removed messages, from unseen log entries. */
  private hasPromptRequest(session: Session, requestId: SessionRequestId): boolean {
    let receipts = this.promptReceipts.get(session)
    if (receipts === undefined) {
      receipts = { offset: SessionLogOffset(0), messages: new Set(), requests: new Set() }
      this.promptReceipts.set(session, receipts)
    }
    if (receipts.offset !== session.seq) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing prompt retry history read, retained for acceptance recovery.
      for (const event of session.snapshotEvents(receipts.offset)) {
        if (event.type !== 'agent/inbox/spliced' && event.type !== 'user/message') continue
        const messages = event.type === 'agent/inbox/spliced' ? event.data.inserted : [event.data]
        for (const message of messages) {
          if (receipts.messages.has(message.id)) continue
          receipts.messages.add(message.id)
          // A copied input is not a new request in the child, even if later reinserted there.
          if (event.seq < session.inheritedEventCount) continue
          const source = message.source
          if ((source.kind === 'user' || source.kind === 'retry') && 'rpcId' in source) receipts.requests.add(source.rpcId)
        }
      }
      receipts.offset = session.seq
    }
    return receipts.requests.has(requestId)
  }

  private async requireModel(selection: Pick<AgentModelSelection, 'provider' | 'model'>): Promise<void> {
    if (!await modelAvailable(this.ctx, selection)) {
      throw new RemoteError('session/model-unavailable', 'Select an available model before sending a message.',
        { provider: selection.provider, model: selection.model })
    }
  }

  /**
   * Read one durable image using the supplied reference without consulting Session history.
   * @param request - image reference and gateway permission scope; Session existence is not checked.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  async attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    try {
      const stored = await this.ctx.attachments.readImage(request.attachment)
      return {
        attachment: stored.ref,
        data: Buffer.from(stored.data).toString('base64'),
      }
    } catch (error) {
      if (error instanceof AttachmentError) {
        throw new RemoteError('session/attachment-invalid', error.message, { reason: error.code })
      }
      throw new RemoteError('gateway/internal', 'Unable to read image attachment.', {})
    }
  }

  /**
   * Mutate one pending Inbox occurrence, restoring an ordinary cold Agent when needed.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  async updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    if (request.action.kind === 'edit') {
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- Remote callers can submit untyped JSON.
      if (request.action.content.some(block => block.type !== 'text')) {
        throw new RemoteError(
          'session/attachment-invalid',
          'queue edits accept text content only',
          { reason: 'QUEUE_EDIT_NON_TEXT' },
        )
      }
      if (!hasPromptContent(request.action.content)) {
        throw new RemoteError(
          'gateway/bad-request',
          'queue edit content must include non-whitespace text',
          {},
        )
      }
    }
    let agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      const found = await this.agents.resolveAgent(request.sessionId)
      if ('error' in found) {
        if (found.error.code !== 'session/not-found') throw found.error
        throw new RemoteError('session/queue-item-not-found', 'queued item is no longer pending', { itemId: request.itemId })
      }
      agent = found.agent
    }
    if (hasApiSessionSubagentOwner(agent.session)) {
      const identity = this.ctx.sessionProjections
        .snapshot(agent.session, ['subagent'])
        .values.subagent
      if (identity?.mode !== 'continuable'
        || !agent.session.isOwnSeq(identity.seq)) {
        throw apiSessionSubagentOwnershipError(request.sessionId)
      }
    }
    const nextTurn = agent.inbox.nextTurn.find(message => message.id === request.itemId)
    const nextStep = agent.inbox.nextStep.find(message => message.id === request.itemId)
    const located = nextTurn === undefined
      ? nextStep === undefined ? undefined : { target: 'next-step' as const, message: nextStep }
      : { target: 'next-turn' as const, message: nextTurn }
    if (located === undefined) {
      throw new RemoteError('session/queue-item-not-found', 'queued item is no longer pending', { itemId: request.itemId })
    }
    const { target, message } = located
    // steer is a superset (steer-superset-1130): an idle Agent wakes through
    // agent.steer(), so only a next-step row — already in the injection
    // position of the live turn — stays rejected.
    if (request.action.kind === 'steer' && target !== 'next-turn') {
      throw new RemoteError('session/steer-unavailable', 'current turn no longer accepts steering', { itemId: request.itemId })
    }
    switch (request.action.kind) {
      case 'edit':
        agent.inbox.replace(request.itemId, freezeMessage<UserMessage>({
          ...message,
          content: [...request.action.content],
        }))
        break
      case 'remove': {
        agent.inbox.remove(request.itemId)
        const source = message.source
        if (source.kind === 'user' && 'rpcId' in source) {
          this.ctx.fileUploads.retirePrompt(agent, source.rpcId)
        }
        break
      }
      case 'steer':
        agent.inbox.remove(request.itemId)
        agent.steer(message)
        break
      /* v8 ignore next 2 -- closed-union exhaustiveness guard */
      default:
        assertNever(request.action, 'queue action')
    }
    return { accepted: true }
  }

  /**
   * Cancel one live ordinary Agent while retaining pending inbox work.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  cancel(request: SessionCancelRequest): SessionCancelValue {
    const agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      throw new RemoteError(
        'session/not-found',
        `session "${request.sessionId}" not found (not attached)`,
        { sessionId: request.sessionId },
      )
    }
    if (hasApiSessionSubagentOwner(agent.session)) {
      throw apiSessionSubagentOwnershipError(request.sessionId)
    }
    // R2: carry the requesting UI entry into the durable turn/end cause;
    // callers without a recorded entry omit it and the record stays entry-less.
    agent.cancel(
      request.entry === undefined ? { kind: 'user' } : { kind: 'user', entry: request.entry },
      { keepInbox: true },
    )
    return { accepted: true }
  }

  private async resolveAgent(sessionId: SessionId): Promise<Agent> {
    const found = await this.agents.resolveAgent(sessionId)
    if ('error' in found) throw found.error
    return found.agent
  }

  private rejectCreation(error: unknown): never {
    if (remoteErrorOf(error) !== undefined) throw error
    if (error instanceof ApiSessionPresetConflict) {
      throw new RemoteError('agent-preset/conflict', error.message, {
        sessionId: error.sessionId,
        requestedPreset: error.requestedPreset,
      })
    }
    if (error instanceof ApiSessionCwdConflict) {
      throw new RemoteError('session/conflict', error.message, {
        sessionId: error.sessionId,
        requestedCwd: error.requestedCwd,
        ...(error.existingCwd === undefined ? {} : { existingCwd: error.existingCwd }),
      })
    }
    if (error instanceof ApiSessionSubagentOwnership) {
      throw apiSessionSubagentOwnershipError(error.sessionId)
    }
    throw new RemoteError('gateway/internal', `failed to create session: ${String(error)}`, {})
  }

  private async forkWorkspace(source: SessionHeader): Promise<Workspace | undefined> {
    const workspaces = this.ctx.workspaceRegistry.list()
    const direct = workspaces.find(workspace => workspace.sessionIds.includes(source.id))
    if (direct !== undefined || source.origin !== 'subagent') return direct
    const lineage = await this.ctx.sessionQuery.traceSession(source.id)
    for (const ancestor of lineage.ancestors) {
      const workspace = workspaces.find(candidate => candidate.sessionIds.includes(ancestor.header.id))
      if (workspace !== undefined) return workspace
    }
    return undefined
  }
}

/** Replace each file part with the file or image its staged receipt names. */
function resolvePromptFileReceipts(
  content: SessionPromptRequest['content'],
  staged: (receiptId: FileUploadReceiptId) => StagedAttachment | undefined,
): { readonly content: AttachmentAdmissionPart[]; readonly receiptIds: readonly FileUploadReceiptId[] } {
  const receiptIds = new Set<FileUploadReceiptId>()
  const resolved = content.map((part): AttachmentAdmissionPart => {
    if (part.type !== 'file') return part
    const attachment = staged(part.receiptId)
    if (attachment === undefined) {
      throw new RemoteError(
        'session/attachment-invalid',
        'File was not uploaded for this session.',
        { reason: 'FILE_NOT_STAGED' },
      )
    }
    receiptIds.add(part.receiptId)
    return attachment
  })
  return { content: resolved, receiptIds: [...receiptIds] }
}

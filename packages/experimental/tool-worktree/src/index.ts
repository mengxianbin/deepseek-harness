/**
 * Model tools for entering a Git worktree, which is created when no worktree has the requested name, and for
 * returning to the source checkout, through the shared runtime. The `tree_create` and `tree_switch` tools add
 * the tree binding gate contract: `tree_switch` never creates implicitly, and both register the Session's
 * binding in the workspace's tree occupancy account, failing closed when the registrar is absent.
 */

import type { Context } from '@deepseek-ai/cordis'
import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { WorktreeError } from '@deepseek-ai/dsh-experimental-worktree'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'

/** Cordis plugin name. */
export const name = 'tool-worktree'
/** Services required to register and execute the worktree tools. */
export const inject = ['tools', 'worktrees']

/** Result fields of the worktree a Session entered; a created one adds `baseCommit`, and `branch` is absent on a detached HEAD. */
const ENTERED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    branch: { type: 'string' },
    baseCommit: { type: 'string' },
    repositoryRoot: { type: 'string', required: true },
    created: { type: 'boolean', required: true },
  },
} as const

/** Result fields of the worktree a Session left: those of its creation, or of its entry. */
const EXITED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    branch: { type: 'string' },
    baseCommit: { type: 'string' },
    repositoryRoot: { type: 'string', required: true },
  },
} as const

/** Result fields of `tree_create` and `tree_switch`: the entered record plus `created` and the occupancy registration. */
const TREE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    branch: { type: 'string' },
    baseCommit: { type: 'string' },
    repositoryRoot: { type: 'string', required: true },
    created: { type: 'boolean', required: true },
    registered: { type: 'boolean', required: true },
  },
} as const

/** Promisified `execFile` for the tree occupancy registrar bridge. */
const runFile = promisify(execFile)

/**
 * Register the worktree in the workspace's tree occupancy account so the session binding gate accepts writes in
 * it. Fails closed: a workspace without the registrar, a missing session identity, or a failed registration
 * refuses the operation, and the gate keeps refusing writes in that worktree until a registration succeeds.
 * @param path - canonical checkout path of the worktree, also the registrar's working directory.
 * @param sessionId - calling Session identity the gate reverse-maps to this worktree.
 * @param topic - occupancy topic; the task this worktree serves.
 * @param tool - registering tool name, recorded for provenance.
 * @throws {Error} when the registrar is absent or the registration fails.
 */
async function registerOccupancy(path: string, sessionId: string, topic: string, tool: string): Promise<void> {
  if (sessionId.length === 0) {
    throw new Error('tree gate bridge fail-closed: the calling Session has no identity, so its worktree binding cannot be registered')
  }
  const script = join(path, 'scripts', 'worktree', 'occupancy.py')
  try {
    await access(script)
  } catch (cause) {
    throw new Error(`tree gate bridge fail-closed: ${script} does not exist, so the worktree at ${path} is not registered in the tree occupancy account`, { cause })
  }
  try {
    await runFile(process.platform === 'win32' ? 'python' : 'python3', [
      script, 'register', '--session', sessionId, '--topic', topic, '--tool', tool,
    ], { cwd: path, timeout: 30_000, windowsHide: true })
  } catch (cause) {
    throw new Error(`tree gate bridge fail-closed: registering the worktree at ${path} in the tree occupancy account failed; writes there stay refused until a registration succeeds`, { cause })
  }
}

/**
 * Register the worktree tools — enter/exit plus the tree binding gate's create/switch — for model and PTC callers.
 * @param ctx - tool registry and worktree runtime.
 */
export function apply(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'enter_worktree',
    description: 'Change this session\'s working directory to a Git worktree of the checkout it is in. An existing worktree named name is entered as it is. Otherwise a new branch and worktree are created from a local commit, branch, or tag, and uncommitted files stay in the source checkout. exit_worktree returns to the source checkout.',
    parameters: {
      name: { type: 'string', description: 'Worktree to enter, also the branch name and checkout directory of a new one: a few lowercase words joined by hyphens that describe the task, such as fix-login-retry. Omit to create a worktree with a generated name.' },
      from: { type: 'string', description: 'Local commit, branch, or tag a new worktree starts from. Defaults to HEAD; no fetch is performed. Fails when the worktree already exists.' },
    },
    output: {
      schema: ENTERED_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute({ name, from }, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('enter_worktree requires a calling agent')
      // A start revision asks for a new worktree, as does a call without a name.
      if (name !== undefined && from === undefined) {
        try {
          return { ...await ctx.worktrees.enter(exec.agent, { name }, exec.signal), created: false }
        } catch (error) {
          if (!(error instanceof WorktreeError && error.code === 'WORKTREE_NOT_FOUND')) throw error
        }
      }
      // The parameter object is open, so only the declared fields reach the runtime; it never fetches for this tool.
      const request = { ...name === undefined ? {} : { name }, ...from === undefined ? {} : { from } }
      return { ...await ctx.worktrees.create(exec.agent, request, exec.signal), created: true }
    },
    presentCall: args => ({ card: 'generic', title: 'enter_worktree', rawInput: args }),
  }))
  ctx.tools.register(defineTool({
    name: 'exit_worktree',
    description: 'Change this session\'s working directory from the worktree it is in back to the checkout it entered that worktree from, and report the worktree left. The worktree and its branch remain.',
    parameters: {},
    output: {
      schema: EXITED_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(_args: Record<string, never>, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('exit_worktree requires a calling agent')
      return ctx.worktrees.exit(exec.agent, exec.signal)
    },
    presentCall: args => ({ card: 'generic', title: 'exit_worktree', rawInput: args }),
  }))
  ctx.tools.register(defineTool({
    name: 'tree_create',
    description: 'Create a new Git worktree in the worktree pool of the checkout this session works in, move this session into it, and register the session\'s binding in the workspace tree occupancy account. The name is a plain worktree name, never a path; a path-shaped name is refused. Fails closed when the workspace has no tree occupancy registrar, so writes in a worktree whose binding is not registered stay refused by the tree binding gate.',
    parameters: {
      name: { type: 'string', required: true, description: 'Worktree to create and enter, also the branch name and checkout directory: a few lowercase words joined by hyphens that describe the task, such as fix-login-retry.' },
      taskRef: { type: 'string', description: 'Task this worktree serves, recorded as the occupancy topic. Defaults to the worktree name.' },
    },
    output: {
      schema: TREE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute({ name, taskRef }, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('tree_create requires a calling agent')
      const created = await ctx.worktrees.create(exec.agent, { name }, exec.signal)
      await registerOccupancy(created.path, exec.agent.session.header.id, taskRef ?? name, 'tree_create')
      return { ...created, created: true, registered: true }
    },
    presentCall: args => ({ card: 'generic', title: 'tree_create', rawInput: args }),
  }))
  ctx.tools.register(defineTool({
    name: 'tree_switch',
    description: 'Move this session into an existing Git worktree of the checkout it works in, by name, and register the session\'s binding in the workspace tree occupancy account. Names the pool does not hold are refused: no worktree is created implicitly. Fails closed when the workspace has no tree occupancy registrar. taskRef is required and recorded as the occupancy topic.',
    parameters: {
      name: { type: 'string', required: true, description: 'Registered worktree of the current pool to enter: a few lowercase words joined by hyphens, such as fix-login-retry.' },
      taskRef: { type: 'string', required: true, description: 'Task this worktree serves, recorded as the occupancy topic for traceability.' },
    },
    output: {
      schema: TREE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute({ name, taskRef }, exec) {
      if (exec.agent === undefined) throw new ToolContextUnavailableError('tree_switch requires a calling agent')
      // The pool lookup result is final: a missing name reports WORKTREE_NOT_FOUND and never falls back to creation.
      const entered = await ctx.worktrees.enter(exec.agent, { name }, exec.signal)
      await registerOccupancy(entered.path, exec.agent.session.header.id, taskRef, 'tree_switch')
      return { ...entered, created: false, registered: true }
    },
    presentCall: args => ({ card: 'generic', title: 'tree_switch', rawInput: args }),
  }))
}

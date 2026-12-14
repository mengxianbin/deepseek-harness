/**
 * `tree_create` / `tree_switch` (tree binding gate contract) through real Loader composition:
 * registration in the workspace occupancy account, no implicit creation on switch, required taskRef,
 * path-shaped name refusal, and the fail-closed bridge when the registrar script is absent.
 */
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { type ToolCallId } from '@deepseek-ai/dsh-llm'
import LocalSandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import WorktreeService from '@deepseek-ai/dsh-experimental-worktree'
import * as ToolWorktree from '../src/index.ts'

const exec = promisify(execFile)
let context: Context | undefined
let root: string | undefined

/** Stand-in for the m-note occupancy registrar: records its argv where the bridge runs it. */
const REGISTRAR_STUB = `import json, sys
with open("occupancy-args.json", "w", encoding="utf-8") as f:
    json.dump(sys.argv[1:], f)
`

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('tree binding tools through real Loader composition', () => {
  it('creates and switches with occupancy registration, refuses path-shaped names and unregistered targets, requires taskRef, and fails closed without the registrar', async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-tree-tools-loader-')))
    const repository = join(root, 'repo')
    await mkdir(repository)
    const git = (...args: string[]) => exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: repository,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_CONFIG_PARAMETERS: '', GIT_CONFIG_COUNT: '0', GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined },
    })
    await git('init', '-b', 'main')
    await git('config', 'core.autocrlf', 'false')
    await writeFile(join(repository, 'file.txt'), 'committed\n')
    await mkdir(join(repository, 'scripts', 'worktree'), { recursive: true })
    await writeFile(join(repository, 'scripts', 'worktree', 'occupancy.py'), REGISTRAR_STUB, 'utf8')
    await git('add', 'file.txt', 'scripts/worktree/occupancy.py')
    await git('-c', 'user.name=Tree fixture', '-c', 'user.email=tree@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-m', 'initial')

    const modules = new Map<string, unknown>([
      ['@deepseek-ai/dsh-agent', AgentRegistry],
      ['@deepseek-ai/dsh-session', SessionStore],
      ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],

      ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
      ['@deepseek-ai/dsh-llm', LlmRuntime],
      ['@deepseek-ai/dsh-tools', ToolRuntime],
      ['@deepseek-ai/dsh-tool-executor-native', NativeToolExecutor],
      ['@deepseek-ai/dsh-fs-local', LocalFileSystem],
      ['@deepseek-ai/dsh-subprocess-local', LocalSubprocessRuntime],
      ['@deepseek-ai/dsh-sandbox-local', LocalSandbox],
      ['@deepseek-ai/dsh-sandbox-policy', SandboxPolicyService],
      ['@deepseek-ai/dsh-working-directory', WorkingDirectoryService],
      ['@deepseek-ai/dsh-experimental-worktree', WorktreeService],
      ['@deepseek-ai/dsh-experimental-tool-worktree', ToolWorktree],
      ['@deepseek-ai/dsh-agent-loop', AgentLoop],
    ])
    const config = [...modules.keys()].flatMap(name => [
      `- name: 'cordis:${name}'`,
      ...name === '@deepseek-ai/dsh-sandbox-policy' ? ['  config:', '    mode: danger-full-access'] : [],
      ...name === '@deepseek-ai/dsh-agent-loop' ? ['  config:', '    agents: []'] : [],
    ]).join('\n') + '\n'
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, config)
    context = new Context()
    context.baseUrl = pathToFileURL(root).href + '/'
    await context.plugin(Loader)
    context.loader.builtins.include = Include
    for (const [specifier, plugin] of modules) context.loader.builtins[specifier] = plugin
    await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await context.loader.await()

    const agent = await context.agentLoop.create(brandString<SessionId>('tree-tools'), {}, { cwd: repository })
    let call = 0
    const run = (name: string, args: Record<string, unknown>) => executeToolFixture(context!, {
      name, callId: brandString<ToolCallId>(`tree-${name}-${++call}`), arguments: args,
      signal: new AbortController().signal, agent,
    })
    const text = (result: Awaited<ReturnType<typeof run>>) =>
      result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    const treePath = join(repository, '.agents/worktrees', 'gate-tree')
    const registrarArgs = async (at: string) =>
      JSON.parse(await readFile(join(at, 'occupancy-args.json'), 'utf8')) as string[]

    // Both tools are registered beside enter/exit.
    expect(context.tools.schemas().map(tool => tool.name)).toEqual(
      expect.arrayContaining(['tree_create', 'tree_switch']))

    // Create: enters the new tree and registers the binding with the session identity and taskRef topic.
    const created = await run('tree_create', { name: 'gate-tree', taskRef: 'task-alpha' })
    expect(created.isError).not.toBe(true)
    expect(created.value).toEqual({
      path: treePath, branch: 'gate-tree', baseCommit: (await git('rev-parse', 'HEAD')).stdout.trim(),
      repositoryRoot: repository, created: true, registered: true,
    })
    expect(context.workingDirectory.get(agent.session)).toBe(treePath)
    expect(await registrarArgs(treePath)).toEqual(
      ['register', '--session', 'tree-tools', '--topic', 'task-alpha', '--tool', 'tree_create'])

    // Return to the source checkout, then switch back in: no creation, topic from the required taskRef.
    expect((await run('exit_worktree', {})).isError).not.toBe(true)
    const switched = await run('tree_switch', { name: 'gate-tree', taskRef: 'task-beta' })
    expect(switched.isError).not.toBe(true)
    expect(switched.value).toEqual({
      path: treePath, branch: 'gate-tree', repositoryRoot: repository, created: false, registered: true,
    })
    expect(context.workingDirectory.get(agent.session)).toBe(treePath)
    expect(await registrarArgs(treePath)).toEqual(
      ['register', '--session', 'tree-tools', '--topic', 'task-beta', '--tool', 'tree_switch'])

    // A name the pool does not hold reports WORKTREE_NOT_FOUND and never falls back to creation.
    const create = vi.spyOn(context.worktrees, 'create')
    create.mockClear()
    const ghost = await run('tree_switch', { name: 'ghost-tree', taskRef: 'task-x' })
    expect(ghost.isError && ghost.error.info).toEqual({ name: 'WorktreeError', code: 'WORKTREE_NOT_FOUND' })
    expect(create).not.toHaveBeenCalled()

    // taskRef is required for traceability, and a path-shaped name never reaches the pool.
    const bare = await run('tree_switch', { name: 'gate-tree' })
    expect(bare.isError && bare.error.info).toMatchObject({ code: 'INVALID_ARGS' })
    const outside = await run('tree_create', { name: '../outside', taskRef: 'task-x' })
    expect(outside.isError && outside.error.info).toEqual({ name: 'WorktreeError', code: 'WORKTREE_INVALID_ARGUMENT' })

    expect(context.tools.get('tree_create')!.presentCall!({ name: 'named', taskRef: 'task' })).toEqual({
      card: 'generic', title: 'tree_create', rawInput: { name: 'named', taskRef: 'task' },
    })
    expect(context.tools.get('tree_switch')!.presentCall!({ name: 'named', taskRef: 'task' })).toEqual({
      card: 'generic', title: 'tree_switch', rawInput: { name: 'named', taskRef: 'task' },
    })

    // Fail closed when the workspace has no registrar: the tree exists but stays unregistered.
    expect((await run('exit_worktree', {})).isError).not.toBe(true)
    await git('rm', '-q', 'scripts/worktree/occupancy.py')
    await git('-c', 'user.name=Tree fixture', '-c', 'user.email=tree@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-m', 'drop registrar')
    const bareTree = await run('tree_create', { name: 'bare-tree', taskRef: 'task-y' })
    expect(bareTree.isError).toBe(true)
    expect(text(bareTree)).toContain('tree gate bridge fail-closed')
    expect(text(bareTree)).toContain('occupancy.py')
    expect(context.tools.get('exit_worktree')!.presentCall!({})).toEqual({
      card: 'generic', title: 'exit_worktree', rawInput: {},
    })
    // REAL-composition + registrar spawn measured 28.4s on the workstation host
    // (loader-composition: 58.4s same host) — the 5000ms default cannot pass here.
  }, 60_000)
})

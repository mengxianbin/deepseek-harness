/**
 * Freeze-layer acceptance fixtures (heavy-freeze-1130).
 *
 * Four re-runnable readings, one per acceptance item:
 *  ① a frozen non-build command HOLDS and never returns 0 — exit 2 after
 *     `DSH_HEAVY_IO_FREEZE_TIMEOUT_MS`, `freeze-hold` + `freeze-timeout`
 *     history lines, the command body never runs (CLI and in-process);
 *  ② a build command passes the freeze and runs to exit 0
 *     (`freeze-pass reason=build`);
 *  ③ an allow token (`DSH_HEAVY_IO_ALLOW` + token file) passes a non-build
 *     command (`freeze-pass reason=allow-token`), while a missing token still
 *     holds;
 *  ④ source grep: neither the freeze module nor the gate's freeze-aware
 *     layer contains a success return — the only `return` in the hold path
 *     re-judges admission; a timeout throws.
 *
 * Plus a mid-hold thaw case (the `freeze-thaw` observation line) and unit
 * coverage for state parsing / segment-wise whitelist / token shape.
 * Every case isolates state / history / lock / allow dir under tmpdir — the
 * real `~/.dsh/heavy-io-hibernate` is never touched by this suite.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { enterHeavyIoGate } from './heavy-io-gate.ts'
import {
  FREEZE_DENY_PATTERNS,
  allowTokenDir,
  freezeExemption,
  freezeStatePath,
  isBuildWhitelisted,
  readFreezeState,
  splitCommandSegments,
} from './heavy-io-freeze.ts'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const gateScript = fileURLToPath(new URL('./heavy-io-gate.ts', import.meta.url))
const tsxCli = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))

interface Fixture {
  readonly root: string
  readonly stateFile: string
  readonly history: string
  readonly lockDir: string
  readonly allowDir: string
  readonly repo: string
  readonly env: Record<string, string>
}

/**
 * Scratch fixture: fake package repo whose `build` / `typecheck` scripts echo
 * markers, plus isolated gate paths. `frozen` writes the state file (JSON with
 * a thaw password unless `stateContent` says otherwise).
 * @param name - Unique case name (scratch dir prefix).
 * @param options - `frozen` toggle and raw state file content.
 * @returns the fixture paths and the pinned gate environment.
 */
function makeFixture(name: string, options: { frozen?: boolean; stateContent?: string } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), `heavy-freeze-spec-${name}-`))
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    name: 'heavy-freeze-fixture',
    private: true,
    scripts: {
      build: "node -e \"process.stdout.write('BUILD-RAN')\"",
      typecheck: "node -e \"process.stdout.write('TYPECHECK-RAN')\"",
    },
  }))
  const stateFile = join(root, 'heavy-io-hibernate')
  if (options.frozen !== false) {
    writeFileSync(stateFile, options.stateContent ?? JSON.stringify({
      frozenAt: '2026-11-30T00:00:00.000Z',
      reason: 'heavy-freeze-1130 spec fixture',
      thawPassword: 'spec-thaw-pw',
    }))
  }
  const allowDir = join(root, 'allow')
  mkdirSync(allowDir, { recursive: true })
  const env: Record<string, string> = {
    NO_COLOR: '1',
    CI: 'false',
    DSH_HEAVY_IO_HELD: '',
    DSH_HEAVY_IO_LOCK_DIR: join(root, 'lock'),
    DSH_HEAVY_IO_HISTORY: join(root, 'history.log'),
    DSH_HEAVY_IO_DIELOG: join(root, 'die.log'),
    DSH_KILL_AUDIT_LOG: join(root, 'kill-audit.log'),
    DSH_HEAVY_IO_FLOOR_MB: '0',
    DSH_HEAVY_IO_POLL_MS: '100',
    DSH_FULLCHECK_TICKET: join(root, 'no-ticket.json'),
    // Stage table pinned off: the real table would route `pnpm run build`
    // through the staged chain (heavy-io-stage-split), whose stage commands
    // are real `build.ts` invocations this scratch repo does not have. Freeze
    // behavior is what this fixture measures; staging has its own spec.
    DSH_HEAVY_IO_STAGES_FILE: join(root, 'no-stage-table.json'),
    DSH_HEAVY_IO_FREEZE_STATE: stateFile,
    DSH_HEAVY_IO_ALLOW_DIR: allowDir,
  }
  return { root, stateFile, history: env.DSH_HEAVY_IO_HISTORY, lockDir: env.DSH_HEAVY_IO_LOCK_DIR, allowDir, repo, env }
}

function cleanup(fixture: Fixture): void {
  rmSync(fixture.root, { recursive: true, force: true })
}

/**
 * Spawn the gate CLI over one command (fresh process = fresh history).
 * @param fixture - Scratch fixture supplying paths and base env.
 * @param command - The gated command string.
 * @param extra - Per-case env overrides.
 * @returns the spawn result (status/stdout/stderr), 60s safety timeout.
 */
function runGate(
  fixture: Fixture,
  command: string,
  extra: Record<string, string> = {},
) {
  return spawnSync(process.execPath, [tsxCli, gateScript, command], {
    cwd: fixture.repo,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...fixture.env, ...extra },
  })
}

function historyLines(fixture: Fixture): string[] {
  try {
    return readFileSync(fixture.history, 'utf8').split(/\r?\n/).filter(line => line !== '')
  } catch {
    return []
  }
}

describe('freeze acceptance ① — frozen non-build command holds and never returns 0', () => {
  it('CLI: exit 2 after the hold timeout, FROZEN on stderr, freeze-hold + freeze-timeout lines, command never runs', () => {
    const fixture = makeFixture('hold-cli')
    try {
      const result = runGate(fixture, 'pnpm run typecheck', { DSH_HEAVY_IO_FREEZE_TIMEOUT_MS: '1200' })
      expect(result.status).toBe(2)
      expect(result.stderr).toContain('FROZEN')
      expect(result.stderr).toContain('hold timeout')
      expect(result.stdout).not.toContain('TYPECHECK-RAN')
      const lines = historyLines(fixture)
      expect(lines.some(line => line.includes(' freeze-hold '))).toBe(true)
      const timeoutLine = lines.find(line => line.includes(' freeze-timeout '))
      expect(timeoutLine).toBeDefined()
      const heldMs = Number(/heldMs=(\d+)/.exec(timeoutLine ?? '')?.[1] ?? 'NaN')
      expect(heldMs).toBeGreaterThanOrEqual(1000)
      expect(lines.some(line => line.includes(' acquire '))).toBe(false)
    } finally {
      cleanup(fixture)
    }
  })

  it('in-process: enterHeavyIoGate rejects with the frozen message (library callers never see success)', async () => {
    const fixture = makeFixture('hold-inproc')
    try {
      await expect(
        enterHeavyIoGate('pnpm run lint', { ...fixture.env, DSH_HEAVY_IO_FREEZE_TIMEOUT_MS: '800' }),
      ).rejects.toThrow(/frozen — hold timeout/)
      expect(historyLines(fixture).some(line => line.includes(' freeze-timeout '))).toBe(true)
    } finally {
      cleanup(fixture)
    }
  }, 30_000)

  it('observation: deleting the state file mid-hold releases the waiter with a freeze-thaw line', async () => {
    const fixture = makeFixture('thaw-midhold')
    try {
      const result = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [tsxCli, gateScript, 'pnpm run typecheck'], {
          cwd: fixture.repo,
          env: { ...process.env, ...fixture.env },
        })
        let stdout = ''
        child.stdout.on('data', (chunk) => { stdout += String(chunk) })
        setTimeout(() => { rmSync(fixture.stateFile, { force: true }) }, 600)
        child.on('error', reject)
        child.on('close', code => resolve({ code, stdout }))
      })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('TYPECHECK-RAN')
      const lines = historyLines(fixture)
      expect(lines.some(line => line.includes(' freeze-hold '))).toBe(true)
      expect(lines.some(line => line.includes(' freeze-thaw '))).toBe(true)
    } finally {
      cleanup(fixture)
    }
  }, 30_000)
})

describe('freeze acceptance ② — build family passes while frozen', () => {
  it('CLI: a build command runs to exit 0 with freeze-pass reason=build', () => {
    const fixture = makeFixture('build-pass')
    try {
      const result = runGate(fixture, 'pnpm run build')
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('BUILD-RAN')
      const passLine = historyLines(fixture).find(line => line.includes(' freeze-pass '))
      expect(passLine).toBeDefined()
      expect(passLine).toContain('reason=build')
    } finally {
      cleanup(fixture)
    }
  })

  it('unit: segment-wise whitelist accepts build shapes and rejects typecheck/vitest/lint tails', async () => {
    const env: NodeJS.ProcessEnv = {}
    const allowed = [
      'pnpm run build',
      'pnpm run build:lib:host',
      'pnpm --filter @deepseek-ai/dsh-web-frontend run build',
      'tsx scripts/build.ts',
      'tsx scripts/build.ts --scope artifacts',
      'scripts/build.ts --scope check',
      'pnpm exec tsx scripts/build.ts --profile official',
      'tsx website/build.ts && pnpm run verify-doc-site-fragments',
    ]
    for (const command of allowed) {
      expect(await isBuildWhitelisted(command, env), command).toBe(true)
    }
    const denied = [
      'pnpm run typecheck',
      'tsx scripts/build.ts --scope typecheck',
      'tsc -b tsconfig.host.json',
      'vitest run --config vitest.fast.config.ts',
      'pnpm run lint',
      'npm run build && npm run test:web:built',
      'pnpm --config.verify-deps-before-run=false exec vitest run --shard=4/4',
      'pnpm run check:all',
    ]
    for (const command of denied) {
      expect(await isBuildWhitelisted(command, env), command).toBe(false)
    }
    expect(splitCommandSegments('npm run build && npm run test:web:built')).toEqual([
      'npm run build',
      'npm run test:web:built',
    ])
    expect(FREEZE_DENY_PATTERNS.some(pattern => pattern.test('pnpm run typecheck'))).toBe(true)
  })
})

describe('freeze acceptance ③ — allow token passes, missing token holds', () => {
  it('CLI: a granted token runs a non-build command to exit 0 with freeze-pass reason=allow-token', () => {
    const fixture = makeFixture('token-pass')
    try {
      writeFileSync(join(fixture.allowDir, 'heavy-freeze-acceptance'), 'grant: heavy-freeze-1130 acceptance fixture')
      const result = runGate(fixture, 'pnpm run typecheck', { DSH_HEAVY_IO_ALLOW: 'heavy-freeze-acceptance' })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('TYPECHECK-RAN')
      const passLine = historyLines(fixture).find(line => line.includes(' freeze-pass '))
      expect(passLine).toBeDefined()
      expect(passLine).toContain('reason=allow-token')
      expect(passLine).toContain('grant: heavy-freeze-1130 acceptance fixture')
    } finally {
      cleanup(fixture)
    }
  })

  it('CLI: an unknown token still holds (exit 2, no success)', () => {
    const fixture = makeFixture('token-missing')
    try {
      const result = runGate(fixture, 'pnpm run typecheck', {
        DSH_HEAVY_IO_ALLOW: 'no-such-token',
        DSH_HEAVY_IO_FREEZE_TIMEOUT_MS: '900',
      })
      expect(result.status).toBe(2)
      expect(result.stdout).not.toContain('TYPECHECK-RAN')
      expect(historyLines(fixture).some(line => line.includes(' freeze-timeout '))).toBe(true)
    } finally {
      cleanup(fixture)
    }
  })

  it('unit: token shape is validated (no traversal) and an unreadable token fails closed', async () => {
    const fixture = makeFixture('token-unit')
    try {
      writeFileSync(join(fixture.allowDir, 'good-token'), 'ok')
      const base = { ...fixture.env }
      expect((await freezeExemption('pnpm run typecheck', { ...base, DSH_HEAVY_IO_ALLOW: 'good-token' })).exempt)
        .toBe('allow-token')
      expect((await freezeExemption('pnpm run typecheck', { ...base, DSH_HEAVY_IO_ALLOW: '../escape' })).exempt)
        .toBeNull()
      expect((await freezeExemption('pnpm run typecheck', { ...base, DSH_HEAVY_IO_ALLOW: 'absent' })).exempt)
        .toBeNull()
      expect((await freezeExemption('pnpm run typecheck', base)).exempt).toBeNull()
    } finally {
      cleanup(fixture)
    }
  })
})

describe('freeze acceptance ④ — no return-0 surface in the freeze paths', () => {
  it('the freeze module contains no success return', () => {
    const source = readFileSync(join(repositoryRoot, 'scripts', 'heavy-io-freeze.ts'), 'utf8')
    // Strip comments first: the header documents *why* `return 0` is banned —
    // the ban targets executable code, not prose.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(code).not.toMatch(/return\s+0\b/)
  })

  it('the gate freeze layer only re-judges admission or throws — never returns success', () => {
    const source = readFileSync(join(repositoryRoot, 'scripts', 'heavy-io-gate.ts'), 'utf8')
    const start = source.indexOf('async function freezeAwareAdmission')
    const end = source.indexOf('Lease handed out by')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const region = source.slice(start, end)
    expect(region).not.toMatch(/return\s+0\b/)
    const returns = region.match(/return [^;\n]+/g) ?? []
    expect(returns.length).toBeGreaterThan(0)
    for (const statement of returns) {
      expect(statement.startsWith('return admissionVerdict(command, env)'), statement).toBe(true)
    }
    expect(region).toContain('freeze-timeout')
    expect(region).toContain('throw new Error(')
  })
})

describe('freeze state parsing (fail-safe)', () => {
  it('absent = thawed; JSON carries the password; plain text is the password', async () => {
    const fixture = makeFixture('state-unit', { frozen: false })
    try {
      expect((await readFreezeState(fixture.env)).frozen).toBe(false)
      writeFileSync(fixture.stateFile, JSON.stringify({ reason: 'r', thawPassword: 'pw' }))
      const json = await readFreezeState(fixture.env)
      expect(json.frozen).toBe(true)
      expect(json.thawPassword).toBe('pw')
      writeFileSync(fixture.stateFile, 'plain-pw')
      const plain = await readFreezeState(fixture.env)
      expect(plain.frozen).toBe(true)
      expect(plain.thawPassword).toBe('plain-pw')
    } finally {
      cleanup(fixture)
    }
  })

  it('an unreadable state file reads as frozen (fail-safe) with stateError set', async () => {
    const fixture = makeFixture('state-error')
    try {
      // A directory in the state path = EISDIR on read: the fail-safe branch.
      rmSync(fixture.stateFile, { force: true })
      mkdirSync(fixture.stateFile)
      const state = await readFreezeState(fixture.env)
      expect(state.frozen).toBe(true)
      expect(state.stateError).toBe(true)
      expect(state.detail).toContain('read-failed')
      // Fail-safe extends to the verdict: no password path exists, typecheck holds.
      const verdict = await freezeExemption('pnpm run build', fixture.env)
      expect(verdict.state.stateError).toBe(true)
      // Build stays exempt under a fail-safe freeze (freeze never blocks builds).
      expect(verdict.exempt).toBe('build')
      const held = await freezeExemption('pnpm run typecheck', fixture.env)
      expect(held.exempt).toBeNull()
    } finally {
      cleanup(fixture)
    }
  })

  it('path helpers honor the env overrides', () => {
    expect(freezeStatePath({ DSH_HEAVY_IO_FREEZE_STATE: 'X:/state' })).toBe('X:/state')
    expect(allowTokenDir({ DSH_HEAVY_IO_ALLOW_DIR: 'X:/allow' })).toBe('X:/allow')
    expect(freezeStatePath({})).toContain('heavy-io-hibernate')
    expect(allowTokenDir({})).toContain('heavy-io-allow')
  })
})

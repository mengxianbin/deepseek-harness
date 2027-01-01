/**
 * Process-spawning cases set Vitest's case timeout to 90 seconds. Configuration-only
 * cases keep the default.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  acquireHeavyIoLock,
  breakStaleHeavyIoLock,
  defaultHistoryFile,
  defaultLockDirectory,
  dutyMatrixNightRows,
  dutyMatrixPath,
  fullScanAdmission,
  fullScanBandStatus,
  fullScanForm,
  fullcheckTicketPath,
  fullcheckTicketStatus,
  inNightlyWindow,
  isFullColdCommand,
  isNonEssentialCommand,
  isProcessAlive,
  isStagedLintForm,
  NIGHT_FORM_ROWS,
  readHeavyIoLock,
  releaseHeavyIoLock,
  splitEnvAssignments,
} from './heavy-io-gate.ts'
import { registerQueueEntry } from './heavy-io-queue.ts'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const gateScript = fileURLToPath(new URL('./heavy-io-gate.ts', import.meta.url))
const tsxCli = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
const packageScripts = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  scripts: Record<string, string>
}).scripts

function lockDir(name: string): string {
  return join(tmpdir(), `heavy-io-gate-spec-${name}`)
}

function historyPath(name: string): string {
  return join(tmpdir(), `heavy-io-gate-spec-history-${name}.log`)
}

function ticketPath(name: string): string {
  return join(tmpdir(), `heavy-io-gate-spec-ticket-${name}.json`)
}

/** 写一张短效 ticket 夹具（缺省在窗：issuedAt=now-5s, ttl=300s）。 */
function writeTicket(name: string, overrides: Record<string, unknown> = {}): string {
  const path = ticketPath(name)
  writeFileSync(path, JSON.stringify({
    issuedAt: Date.now() / 1000 - 5,
    ttlSec: 300,
    reason: 'spec fixture',
    actor: 'heavy-io-gate.spec',
    scope: 'fullcheck',
    ...overrides,
  }))
  return path
}

function runGate(args: readonly string[], env: Record<string, string>, cwd: string = repositoryRoot) {
  return spawnSync(process.execPath, [tsxCli, gateScript, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      NO_COLOR: '1',
      // Pin the gate ON regardless of the runner's environment (CI=true would
      // silently passthrough every case); per-case env below still overrides.
      CI: 'false',
      // Same class as the CI pin: running this suite through the sanctioned
      // `heavy-io-gate.ts "vitest run …"` wrapper injects DSH_HEAVY_IO_HELD=1
      // into the vitest process, which would otherwise leak into every
      // spawned gate and turn all queueing cases into held-passthroughs.
      // Held-specific cases override this with '1' per case.
      DSH_HEAVY_IO_HELD: '',
      // Default every spawned gate to a scratch history file so tests never
      // append to the machine-wide log; history cases override it per case.
      DSH_HEAVY_IO_HISTORY: join(tmpdir(), 'heavy-io-gate-spec-history.log'),
      // Freeze pinned OFF (heavy-freeze-1130): a real ~/.dsh/heavy-io-hibernate
      // on the machine must never hold these cases — same isolation class as
      // the ticket/history pins above; freeze behavior lives in
      // heavy-io-freeze.spec.ts with its own fixtures.
      DSH_HEAVY_IO_FREEZE_STATE: join(tmpdir(), 'heavy-io-gate-spec-no-hibernate'),
      // Same isolation for the death/exit audit (heavyio-silentdeath-1128):
      // spawned gates append exit/release/die lines, and cases that assert on
      // them override this per case. The kill-audit cross-reference points at
      // a path that never exists so no case can inherit a real reaper row.
      DSH_HEAVY_IO_DIELOG: join(tmpdir(), 'heavy-io-gate-spec-die.log'),
      DSH_KILL_AUDIT_LOG: join(tmpdir(), 'heavy-io-gate-spec-kill-audit.log'),
      // 档1 信号 pinned to a path that never exists (freeze-phase3-1202): a
      // stray file beside the scratch history (default seat = its directory)
      // must not park every case. The tier1 fixture overrides per case.
      DSH_HEAVY_IO_TIER1: join(tmpdir(), 'heavy-io-gate-spec-tier1-default'),
      // Pin the fullcheck ticket to a path that never exists (fullcheck-token-
      // short-1127): a real in-window ~/.dsh/fullcheck-ticket.json on the
      // machine must not flip refuse cases. Cases needing a ticket override
      // this with a scratch file from writeTicket().
      DSH_FULLCHECK_TICKET: ticketPath('nonexistent-default'),
      // full-scan admission isolation (heavyio-admit-gate-1214): the S2 band
      // reader and the q5 nightly queue ledger point at paths that never exist
      // unless a case writes its own — a real machine metrics/queue seat must
      // not flip pass/defer cases (same isolation class as the pins above).
      DSH_GATE_RUN_METRICS: join(tmpdir(), 'heavy-io-gate-spec-metrics.jsonl'),
      DSH_FULLSCAN_QUEUE: join(tmpdir(), 'heavy-io-gate-spec-nightly-queue.jsonl'),
      ...env,
    },
  })
}

describe('heavy-io gate lock', () => {
  it('keeps the default lock directory user-level and outside the per-shell tmpdir', () => {
    const directory = defaultLockDirectory({ LOCALAPPDATA: 'C:/Users/test/AppData/Local' })
    expect(directory).toContain('dsh-heavy-io-gate.lock')
    expect(directory.startsWith(tmpdir())).toBe(false)
  })

  it('lets exactly one caller hold the lock and releases it', async () => {
    const directory = lockDir('exclusive')
    try {
      await rm(directory, { recursive: true, force: true })
      const owner = await acquireHeavyIoLock(directory, 'pnpm run lint')
      expect(owner).toMatchObject({ pid: process.pid, command: 'pnpm run lint' })
      expect(await acquireHeavyIoLock(directory, 'pnpm run typecheck')).toBeUndefined()
      expect((await readHeavyIoLock(directory))?.command).toBe('pnpm run lint')
      await releaseHeavyIoLock(directory)
      expect(await readHeavyIoLock(directory)).toBeUndefined()
      expect(await acquireHeavyIoLock(directory, 'pnpm run typecheck')).toBeDefined()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps a lock whose owner is alive, no matter how long it has held', async () => {
    const directory = lockDir('fresh')
    try {
      await rm(directory, { recursive: true, force: true })
      await mkdir(directory, { recursive: true })
      // 纯排队（2026-11-12 定稿）：live owner 永不被抢，年龄不再构成 stale。
      await writeFile(join(directory, 'owner.json'), JSON.stringify({
        pid: process.pid,
        startedAt: new Date(Date.now() - 120 * 60_000).toISOString(),
        command: 'pnpm run lint',
      }))
      expect(await breakStaleHeavyIoLock(directory)).toBe(false)
      expect(await readHeavyIoLock(directory)).toBeDefined()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('breaks a lock whose owner died', async () => {
    const directory = lockDir('stale')
    try {
      await rm(directory, { recursive: true, force: true })
      await mkdir(directory, { recursive: true })
      const deadPid = 2_147_480_000
      expect(isProcessAlive(deadPid)).toBe(false)
      await writeFile(join(directory, 'owner.json'), JSON.stringify({
        pid: deadPid,
        startedAt: new Date().toISOString(),
        command: 'pnpm run lint',
      }))
      expect(await breakStaleHeavyIoLock(directory)).toBe(true)
      expect(await readHeavyIoLock(directory)).toBeUndefined()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps an ownerless directory while the winner is still writing its record', async () => {
    const directory = lockDir('ownerless-window')
    try {
      await rm(directory, { recursive: true, force: true })
      // Claim taken (mkdir won) but owner.json not yet written — the exact
      // window in which 2026-11-13 12:39:55Z a waiter broke a live holder.
      await mkdir(directory)
      const breaking = breakStaleHeavyIoLock(directory)
      // The winner finishes its write inside the read backoff.
      await new Promise(done => setTimeout(done, 50))
      await writeFile(join(directory, 'owner.json'), JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        command: 'pnpm run lint',
      }))
      expect(await breaking).toBe(false)
      expect((await readHeavyIoLock(directory))?.pid).toBe(process.pid)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('breaks an ownerless directory only after the read backoff, not immediately', async () => {
    const directory = lockDir('ownerless-orphan')
    try {
      await rm(directory, { recursive: true, force: true })
      await mkdir(directory)
      const startedAt = Date.now()
      // Nobody ever writes owner.json: the claimant died inside the window, so
      // the directory is an orphan and must still be broken — but only after
      // the backoff has given a live winner time to finish its write.
      expect(await breakStaleHeavyIoLock(directory)).toBe(true)
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100)
      expect(await readHeavyIoLock(directory)).toBeUndefined()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('reports nothing broken when the lock directory vanished under inspection', async () => {
    const directory = lockDir('vanished')
    await rm(directory, { recursive: true, force: true })
    // A holder released (or a rival broke the lock) between our read and our
    // rm: removing here could delete a fresh successor's claim.
    expect(await breakStaleHeavyIoLock(directory)).toBe(false)
  })

  it('runs the command under the lock and propagates its exit code', () => {
    const directory = lockDir('e2e')
    const result = runGate(['node -e "process.exit(7)"'], {
      DSH_HEAVY_IO_LOCK_DIR: directory,
      DSH_HEAVY_IO_POLL_MS: '100',
    })

    expect(result.error).toBeUndefined()
    expect(result.status).toBe(7)
  }, 90_000)

  it('marks the gated command as a nested holder so inner gates pass through', () => {
    const directory = lockDir('nested')
    const result = runGate(['node -e "process.stdout.write(process.env.DSH_HEAVY_IO_HELD ?? \'unset\')"'], {
      DSH_HEAVY_IO_LOCK_DIR: directory,
      DSH_HEAVY_IO_HELD: '1',
    })

    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('1')
  }, 90_000)

  it('fails fast without a command argument', () => {
    const result = runGate([], { CI: 'true' })

    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(`${result.stdout}${result.stderr}`).toContain('expected a shell command argument')
  }, 90_000)
})

describe('heavy-io gate wiring', () => {
  it('routes every heavy entry script through the gate without touching load-bearing originals', () => {
    const wiring = [
      ['heavy:build:lib', 'pnpm run build:lib'],
      ['heavy:build:lib:host', 'pnpm run build:lib:host'],
      ['heavy:build:lib:client', 'pnpm run build:lib:client'],
      // FORK dsh-local (fastlane-2s-1101): `test` split into a fast default
      // (static slow-list exclusion) and `test:all` (the former full run).
      // `heavy:test` keeps the full-suite semantics §5.7's 全量跑法 cites.
      ['heavy:test', 'pnpm run test:all'],
      ['heavy:test:coverage', 'pnpm run test:coverage'],
      ['heavy:test:coverage:partitioned', 'pnpm run test:coverage:partitioned'],
      ['heavy:test:gui', 'vitest run packages/client packages/host'],
      ['heavy:install', 'pnpm install'],
      // 0d25c4d66c (2026-11-19) wrapped 3 bare heavy keys but trailed this
      // list — reverse completeness went red; assertions only, no script changes.
      ['heavy:typecheck:contracts-ready', 'tsc -b tsconfig.client.json'],
      ['heavy:lint:contracts-ready', 'tsx scripts/run-oxlint.ts .'],
      ['heavy:lint:fix:contracts-ready', 'tsx scripts/run-oxlint.ts --config .oxlintrc.staged.json packages/typert/generator/tests/fixtures/type-model --fix && tsx scripts/run-oxlint.ts . --fix'],
      // B-case bare-path closure: `test` and `test:coverage` previously sat
      // ungated behind these twins, so a direct `pnpm run test` raced queued
      // jobs. Now wrapped in place. FORK dsh-local (fastlane-2s-1101): `test`
      // is the fast lane since the 2s slow-list split — its inner command
      // carries the fast config; `test:all` inherits the former full-run text
      // unchanged (still gated, still the true full suite).
      ['test', 'pnpm run build:native-system && vitest run --config vitest.fast.config.ts'],
      ['test:all', 'pnpm run build:native-system && vitest run'],
      ['test:coverage', 'pnpm run build:native-system && vitest run --coverage'],
      // heavy-test-split-1202 (2026-12-09, T2 receipt t2-package-json「1. 三处都
      // 授权」): the last bare test-family keys closed behind the gate. Each
      // `inner` below is the pre-wrap original byte-for-byte, so the `toBe`
      // above doubles as the reverse assertion that the inner never drifted.
      ['test:coverage:partitioned', 'tsx scripts/run-coverage-partitions.ts'],
      ['test:bench', 'npm run build:bench && npm run build:web && npm run test:bench:built'],
      ['test:bench:built', 'tsx scripts/run-bench-suite.ts'],
      ['test:bench:memory', 'tsx scripts/run-memory-pressure-bench.ts 4g'],
      ['test:docs', 'tsx scripts/run-gates.ts doc-quick'],
      // FORK dsh-local (heavy-gate-expand1-1103): build-family bare keys closed
      // behind the gate (错峰裁决 C · 缺口 G1 扩闸第一批). Each `inner` below is
      // the pre-wrap original byte-for-byte — the `toBe` above therefore doubles
      // as the reverse assertion that the inner command never drifted. Two-checks
      // (spec `toBe` on the key + run-gates/ci-workflow structured reads) passed
      // for all five; `ci-workflow.ts` has no such reader (only the .spec does).
      // treepeak-web-tsc-1222 b) 链入口去 tsx 化（ask q-round4-lever 按推荐 2026-12-24）：
      // build.ts 入口面 tsx → node --experimental-transform-types（gate 外壳原样），inner 仍逐字钉。
      ['build:artifacts', 'node --experimental-transform-types scripts/build.ts --scope artifacts'],
      ['build:check', 'node --experimental-transform-types scripts/build.ts --scope check'],
      ['build:official', 'node --experimental-transform-types scripts/build.ts --profile official'],
      ['build:web', 'pnpm --filter @deepseek-ai/dsh-web-frontend run build'],
      ['build:desktop', 'pnpm --filter @deepseek-ai/dsh-desktop run build'],
      // FORK dsh-local (heavy-gate-expand1-1103): these four were already gated
      // (build/lint/lint:fix from the original three-layer landing, test:slowlane
      // from fastlane-2s-1101) but never listed here, so the wiring count trailed
      // the package.json gated-key count. Listing them closes that gap with
      // assertions only — no script value changes.
      ['build', 'node --experimental-transform-types scripts/build.ts'],
      ['lint', 'tsx scripts/compile-referenced-projects.ts host-contracts && npm run lint:contracts-ready'],
      ['lint:fix', 'tsx scripts/compile-referenced-projects.ts host-contracts && npm run lint:fix:contracts-ready'],
      // FORK dsh-local (queue-lightwait-1209, 2026-12-09): the two *-contracts-ready
      // lint keys were the last bare entries of the lint family — a direct
      // `pnpm run lint:contracts-ready` queued inside the fully-loaded run-oxlint
      // tsx process, its whole import graph resident while waiting on the lock.
      // Wrapped in place so only the gate's own small graph waits; each `inner`
      // below is the pre-wrap original byte-for-byte (the heavy:* twins at the
      // top of this list already carry the same strings). Admission judges the
      // inner command exactly as before (full-cold `run-oxlint.ts .` included),
      // so CI / off / held passthrough order is unchanged.
      ['lint:contracts-ready', 'tsx scripts/run-oxlint.ts .'],
      ['lint:fix:contracts-ready', 'tsx scripts/run-oxlint.ts --config .oxlintrc.staged.json packages/typert/generator/tests/fixtures/type-model --fix && tsx scripts/run-oxlint.ts . --fix'],
      ['test:slowlane', 'tsx scripts/run-slow-lane.ts'],
      // FORK dsh-local (heavy-io-serial-1112): second wiring batch — 30 keys
      // wrapped in package.json (e2e/web/snapshot/expected test families,
      // doc-typecheck/docs, duplication, package:desktop*). Each `inner` is the
      // pre-wrap original byte-for-byte, so the `toBe` above doubles as the
      // reverse assertion that the inner command never drifted. The completeness
      // check below fails if a future gated key skips this list.
      ['test:e2e', 'vitest run --config vitest.e2e.config.ts'],
      ['test:web', 'npm run build && npm run test:web:built'],
      ['test:web:refresh', 'npm run build && DSH_SNAPSHOT=refresh vitest run --config vitest.web.config.ts'],
      ['test:web:built', 'vitest run --config vitest.web.config.ts'],
      ['test:web:ci', 'tsx scripts/run-web-snapshots.ts'],
      ['test:web:perf', 'npm run build && npm run test:web:perf:built'],
      ['test:web:perf:built', 'DSH_SNAPSHOT=replay vitest run --config vitest.web.perf.config.ts'],
      ['test:web:stress', 'npm run build && vitest run --config vitest.web-stress.config.ts'],
      ['test:snapshot', 'vitest run --config vitest.snapshot.config.ts'],
      ['test:snapshot:record', 'DSH_SNAPSHOT=record vitest run --config vitest.snapshot.config.ts --update'],
      ['test:snapshot:refresh', 'DSH_SNAPSHOT=refresh vitest run --config vitest.snapshot.config.ts'],
      ['test:expected', 'vitest run --config vitest.expected.config.ts'],
      ['test:expected:refresh', 'DSH_SNAPSHOT=refresh vitest run --config vitest.expected.config.ts'],
      ['doc-typecheck', 'tsx scripts/compile-referenced-projects.ts host-contracts && npm run doc-typecheck:contracts-ready'],
      ['doc-typecheck:contracts-ready', 'tsx scripts/doc-typecheck.ts'],
      ['docs:build', 'tsx website/build.ts && pnpm run verify-doc-site-fragments'],
      ['docs:build:mpa', 'tsx website/build.ts --mpa && pnpm run verify-doc-site-fragments'],
      ['docs:check', 'pnpm exec vitest run scripts/project-doc-site.spec.ts scripts/verify-doc-site-fragments.spec.ts website/tests/mermaid-viewer.spec.ts website/tests/image-viewer.spec.ts website/tests/code-groups.spec.ts website/tests/page-markdown-actions.spec.ts website/tests/raw-markdown.spec.ts website/tests/table-filter.spec.ts && pnpm run docs:build'],
      ['duplication', 'jscpd --config .jscpd.json packages scripts'],
      ['package:desktop', 'pnpm --filter @deepseek-ai/dsh-desktop run package'],
      ['package:desktop:dir', 'pnpm --filter @deepseek-ai/dsh-desktop run package:dir'],
      ['package:desktop:mac:arm64', 'pnpm --filter @deepseek-ai/dsh-desktop run package:mac:arm64'],
      ['package:desktop:mac:arm64:unsigned', 'pnpm --filter @deepseek-ai/dsh-desktop run package:mac:arm64:unsigned'],
      ['package:desktop:mac:arm64:dir', 'pnpm --filter @deepseek-ai/dsh-desktop run package:mac:arm64:dir'],
      ['package:desktop:mac:x64', 'pnpm --filter @deepseek-ai/dsh-desktop run package:mac:x64'],
      ['package:desktop:mac:x64:unsigned', 'pnpm --filter @deepseek-ai/dsh-desktop run package:mac:x64:unsigned'],
      ['package:desktop:mac:x64:dir', 'pnpm --filter @deepseek-ai/dsh-desktop run package:mac:x64:dir'],
      ['package:desktop:win:x64', 'pnpm --filter @deepseek-ai/dsh-desktop run package:win:x64'],
      ['package:desktop:win:x64:unsigned', 'pnpm --filter @deepseek-ai/dsh-desktop run package:win:x64:unsigned'],
      ['package:desktop:win:x64:dir', 'pnpm --filter @deepseek-ai/dsh-desktop run package:win:x64:dir'],
    ] as const
    for (const [entry, inner] of wiring) {
      expect(packageScripts[entry], entry).toBe(`tsx scripts/heavy-io-gate.ts "${inner}"`)
    }

    // Reverse completeness: every gate-wrapped key in package.json must appear
    // in the wiring list above. Without this, a newly gated key can sit
    // unwired-in-spec silently — the exact gap that let 30 keys trail the list
    // on 2026-11-12.
    const wired = new Set<string>(wiring.map(([entry]) => entry))
    for (const [key, value] of Object.entries(packageScripts)) {
      if (value.startsWith('tsx scripts/heavy-io-gate.ts ')) {
        expect(wired.has(key), `gated key missing from the wiring list: ${key}`).toBe(true)
      }
    }

    // The CI gate graph consumes these originals verbatim (ci-workflow/run-gates
    // contracts), so the gated entries must stay separate keys.
    expect(packageScripts.typecheck).toBe('node --experimental-transform-types scripts/build.ts --scope typecheck')
    // heavy-test-split-1202 (2026-12-09): `test:coverage:partitioned` is now a
    // gate-wrapped key, so its original is pinned by the wiring list above
    // (reverse completeness) instead of by a bare-value assertion here; `test:gui`
    // points at its existing gated twin (改指孪生), whose inner is pinned at
    // ['heavy:test:gui', …] above.
    expect(packageScripts['test:gui']).toBe('pnpm run heavy:test:gui')
    expect(packageScripts['build:lib']).toBe('pnpm run build:lib:host && pnpm run build:lib:client')
    // a61a221001 wrapped build:lib:host in the build-stamp runner and moved it
    // to `tsc -p` (the host face compiles under node's size cap, not tsc -b);
    // the lock follows the current load-bearing original.
    // buildlib-band-1229 (2026-12-29): both aggregates are `noEmit` typecheck-only
    // programs and moved to the check legs (`build:check` / `typecheck`), so the
    // chain carries only emitting steps; the Client face compiles its references
    // through the split `compile-referenced-projects.ts client` pass instead of
    // one `tsc -b tsconfig.client.json` program.
    expect(packageScripts['build:lib:host']).toContain('compile-referenced-projects.ts host-libraries')
    expect(packageScripts['build:lib:client']).toContain('compile-referenced-projects.ts client')
  })

  it('appends trailing wrapper arguments so filters reach the inner command', () => {
    const directory = lockDir('forwarding')
    const result = runGate(['echo', 'alpha', 'beta'], {
      DSH_HEAVY_IO_LOCK_DIR: directory,
      DSH_HEAVY_IO_POLL_MS: '100',
    })

    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('alpha beta')
  }, 90_000)
})

describe('heavy-io gate history log', () => {
  it('keeps the default history file user-level and outside the lock directory', () => {
    const file = defaultHistoryFile({ LOCALAPPDATA: 'C:/Users/test/AppData/Local' })
    expect(file).toContain('history.log')
    // The lock directory is removed wholesale on release; the log must not sit
    // inside it or every line would evaporate with the lock.
    expect(file).not.toContain('dsh-heavy-io-gate.lock')
    expect(file.startsWith(tmpdir())).toBe(false)
  })

  it('records acquire and release lines for a gated command', async () => {
    const directory = lockDir('history-run')
    const history = historyPath('run')
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      const result = runGate(['node -e "process.stdout.write(\'ok\')"'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_HEAVY_IO_POLL_MS: '100',
        DSH_HEAVY_IO_WAIT_MS: '2000',
        DSH_HEAVY_IO_STALE_MS: '60000',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      const lines = readFileSync(history, 'utf8').trim().split('\n')
      const acquire = lines.find(line => line.includes(' acquire '))
      const release = lines.find(line => line.includes(' release '))
      expect(acquire).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z acquire pid=\d+ cmd=node -e /)
      expect(release).toMatch(/ release pid=\d+ heldMs=\d+ cmd=node -e /)
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
    }
  }, 90_000)

  it('queues behind a live holder with no bound, then acquires after release (no fail-open)', async () => {
    const directory = lockDir('history-queue')
    const history = historyPath('queue')
    let child: ReturnType<typeof spawn> | undefined
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      await mkdir(directory)
      await writeFile(join(directory, 'owner.json'), JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        command: 'other heavy job',
      }))
      // 纯排队（2026-11-12 定稿）：waiter 没有等待上限，也不再 fail-open——
      // 在活持有者释放前它必须一直 waiting。
      child = spawn(process.execPath, [tsxCli, gateScript, 'node -e "process.stdout.write(\'queued\')"'], {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          NO_COLOR: '1',
          CI: 'false',
          DSH_HEAVY_IO_LOCK_DIR: directory,
          DSH_HEAVY_IO_HISTORY: history,
          DSH_HEAVY_IO_FREEZE_STATE: join(tmpdir(), 'heavy-io-gate-spec-no-hibernate'),
          DSH_HEAVY_IO_POLL_MS: '50',
          // These raw spawns bypass runGate's defaults: pin HELD off, or a
          // gate-wrapped vitest run (which injects DSH_HEAVY_IO_HELD=1) would
          // leak a held passthrough here.
          DSH_HEAVY_IO_HELD: '',
        },
      })
      let stdout = ''
      let stderr = ''
      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
      const exited = new Promise<number | null>(finish => child?.on('close', (code) => { finish(code) }))

      await new Promise(done => setTimeout(done, 1_500))
      // Still queued well past any former 400 ms wait bound: alive and waiting.
      expect(child.exitCode).toBeNull()
      expect(stderr).toContain('waiting for other heavy job')
      const during = readFileSync(history, 'utf8')
      expect(during).toMatch(new RegExp(`waiting pid=\\d+ waitedMs=\\d+ holderPid=${process.pid} holderCmd=other heavy job cmd=`))
      expect(during).not.toContain(' fail-open ')
      expect(during).not.toContain(' acquire ')

      // Simulate the holder releasing; the waiter must then acquire and run.
      await rm(directory, { recursive: true, force: true })
      expect(await exited).toBe(0)
      expect(stdout).toBe('queued')
      const after = readFileSync(history, 'utf8')
      expect(after).toMatch(/ acquire pid=\d+ cmd=node -e /)
      expect(after).toMatch(/ release pid=\d+ heldMs=\d+ cmd=node -e /)
      expect(after).not.toContain(' fail-open ')
    } finally {
      child?.kill()
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
    }
  }, 90_000)

  it('never stale-breaks a live holder under concurrent waiters', async () => {
    const directory = lockDir('two-waiters')
    const history = historyPath('two-waiters')
    const children: ReturnType<typeof spawn>[] = []
    const spawnWaiter = (): ReturnType<typeof spawn> => {
      const child = spawn(process.execPath, [tsxCli, gateScript, 'node -e "process.stdout.write(\'w\')"'], {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          NO_COLOR: '1',
          CI: 'false',
          DSH_HEAVY_IO_LOCK_DIR: directory,
          DSH_HEAVY_IO_HISTORY: history,
          DSH_HEAVY_IO_FREEZE_STATE: join(tmpdir(), 'heavy-io-gate-spec-no-hibernate'),
          DSH_HEAVY_IO_POLL_MS: '50',
          // These raw spawns bypass runGate's defaults: pin HELD off (see
          // runGate's default above).
          DSH_HEAVY_IO_HELD: '',
        },
      })
      children.push(child)
      return child
    }
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      await mkdir(directory)
      await writeFile(join(directory, 'owner.json'), JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        command: 'live holder',
      }))

      // 2026-11-13 12:39:55Z 事故重演：一个活持有者 + 两个并发等待者。
      // 任何一方对活持有者 stale-break 都会让第二方在其 owner.json 写入前
      // mkdir 成功，两张锁并发进入闸内。
      const waiters = [spawnWaiter(), spawnWaiter()]
      await new Promise(done => setTimeout(done, 1_500))
      for (const child of waiters) expect(child.exitCode).toBeNull()
      const during = readFileSync(history, 'utf8')
      expect(during).toMatch(/ waiting pid=\d+ waitedMs=\d+ holderPid=\d+ holderCmd=live holder cmd=/)
      expect((during.match(/ waiting /g) ?? []).length).toBe(2)
      expect(during).not.toContain(' stale-break ')
      expect(during).not.toContain(' acquire ')

      // 持有者释放后，两个等待者必须串行拿到锁（后到者读到前者的活 owner）。
      await rm(directory, { recursive: true, force: true })
      const codes = await Promise.all(waiters.map(child => new Promise<number | null>(
        finish => child.on('close', (code) => { finish(code) }),
      )))
      expect(codes).toEqual([0, 0])
      const after = readFileSync(history, 'utf8')
      expect(after).not.toContain(' stale-break ')
      expect((after.match(/ acquire /g) ?? []).length).toBe(2)
      expect((after.match(/ release /g) ?? []).length).toBe(2)
    } finally {
      for (const child of children) child.kill()
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
    }
  }, 90_000)

  it('records a stale-break line when a dead holder is broken', async () => {
    const directory = lockDir('history-stale')
    const history = historyPath('stale')
    const deadPid = 2_147_480_000
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      await mkdir(directory)
      await writeFile(join(directory, 'owner.json'), JSON.stringify({
        pid: deadPid,
        startedAt: new Date().toISOString(),
        command: 'dead job',
      }))
      const result = runGate(['node -e "process.stdout.write(\'recovered\')"'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_HEAVY_IO_POLL_MS: '100',
        DSH_HEAVY_IO_WAIT_MS: '2000',
        DSH_HEAVY_IO_STALE_MS: '60000',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ stale-break pid=\d+ holderPid=2147480000 holderAgeMs=\d+ holderAlive=false cmd=/)
      expect(text).toMatch(/ acquire pid=\d+ cmd=node -e /)
      expect(text).toMatch(/ release pid=\d+ heldMs=\d+ cmd=node -e /)
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
    }
  }, 90_000)

  it('records which passthrough path skipped the gate', async () => {
    const directory = lockDir('passthrough')
    const history = historyPath('passthrough')
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      const result = runGate(['node -e "process.stdout.write(\'direct\')"'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_HEAVY_IO: '0',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout).toBe('direct')
      // 留痕可审五字段（passthrough-audit-1124）：ISO 时刻 / 事件 / pid /
      // reason / holderCmd / cmd —— 一条 grep 即可按 "passthrough" 列出当日全部留痕。
      expect(readFileSync(history, 'utf8')).toMatch(
        /^\d{4}-\d{2}-\d{2}T[\d:.]+Z passthrough pid=\d+ reason=off holderCmd=none cmd=node -e /,
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
    }
  }, 90_000)

  it('records the live holder a passthrough jumps past (holderCmd audit field)', async () => {
    const directory = lockDir('passthrough-holder')
    const history = historyPath('passthrough-holder')
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      await mkdir(directory)
      await writeFile(join(directory, 'owner.json'), JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        command: 'live holder',
      }))
      const result = runGate(['node -e "process.stdout.write(\'jumped\')"'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_HEAVY_IO: '0',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout).toBe('jumped')
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ passthrough pid=\d+ reason=off holderCmd=live holder cmd=node -e /)
      // 审计读是纯观测：透传绝不拿锁、活持有者绝不被惊动（放行判定零改动）。
      expect(text).not.toContain(' acquire ')
      expect(text).not.toContain(' stale-break ')
      expect(existsSync(directory)).toBe(true)
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
    }
  }, 90_000)

  it('keeps running when the history path cannot be written', async () => {
    const directory = lockDir('history-failsoft')
    const blocker = join(tmpdir(), 'heavy-io-gate-spec-history-blocker')
    try {
      await rm(directory, { recursive: true, force: true })
      rmSync(blocker, { force: true })
      writeFileSync(blocker, 'not a directory')
      // Parent is a regular file, so the history mkdir/append must fail —
      // the gate itself has to run unaffected (fail-soft observation).
      const result = runGate(['node -e "process.stdout.write(\'alive\')"'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: join(blocker, 'history.log'),
        DSH_HEAVY_IO_POLL_MS: '100',
        DSH_HEAVY_IO_WAIT_MS: '2000',
        DSH_HEAVY_IO_STALE_MS: '60000',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout).toBe('alive')
      expect(readFileSync(blocker, 'utf8')).toBe('not a directory')
    } finally {
      await rm(directory, { recursive: true, force: true })
      rmSync(blocker, { force: true })
    }
  }, 90_000)
})

describe('heavy-io gate fullcheck token', () => {
  it('classifies full-cold commands and keeps hot/targeted forms queueable', () => {
    // 全-冷（无票必拒）：lint 家族 / 全仓 oxlint sink / 裸全量 vitest / 全量矩阵
    expect(isFullColdCommand('pnpm run lint')).toBe(true)
    expect(isFullColdCommand('pnpm lint')).toBe(true)
    expect(isFullColdCommand('tsx scripts/compile-referenced-projects.ts host-contracts && npm run lint:contracts-ready')).toBe(true)
    expect(isFullColdCommand('npm run lint:fix')).toBe(true)
    expect(isFullColdCommand('run-oxlint.ts .')).toBe(true)
    expect(isFullColdCommand('pnpm run build:native-system && vitest run')).toBe(true)
    expect(isFullColdCommand('vitest run --coverage')).toBe(true)
    expect(isFullColdCommand('tsx scripts/run-gates.ts check-all')).toBe(true)
    expect(isFullColdCommand('pnpm run check:all')).toBe(true)
    // 重-热 / 定向（无票照常排队）：typecheck/build/fast-config/单文件/staged
    expect(isFullColdCommand('pnpm run typecheck')).toBe(false)
    expect(isFullColdCommand('tsx scripts/build.ts --scope typecheck')).toBe(false)
    expect(isFullColdCommand('pnpm run build:native-system && vitest run --config vitest.fast.config.ts')).toBe(false)
    expect(isFullColdCommand('vitest run packages/client/ui-session/tests/ui-session.client.spec.ts')).toBe(false)
    expect(isFullColdCommand('run-oxlint.ts --config .oxlintrc.staged.json --fix apps/web/foo.ts')).toBe(false)
    expect(isFullColdCommand('node -e "process.exit(7)"')).toBe(false)
  })

  it('judges the short-lived ticket window (in-window pass, everything else fail-closed)', async () => {
    // 短效语义单测（判据①）：校验式 = 存在 ∧ 五字段齐 ∧ 0 ≤ age ≤ ttlSec；
    // 下界 0 = 未来时间戳永续证的 fail-closed 补强（§7.5）。
    const now = Date.now() / 1000
    const valid = await fullcheckTicketStatus({ DSH_FULLCHECK_TICKET: writeTicket('unit-valid') }, now)
    expect(valid.ok).toBe(true)
    expect(valid.detail).toContain('valid')

    const expired = await fullcheckTicketStatus({
      DSH_FULLCHECK_TICKET: writeTicket('unit-expired', { issuedAt: now - 400 }),
    }, now)
    expect(expired.ok).toBe(false)
    expect(expired.detail).toContain('expired')

    const future = await fullcheckTicketStatus({
      DSH_FULLCHECK_TICKET: writeTicket('unit-future', { issuedAt: now + 60 }),
    }, now)
    expect(future.ok).toBe(false)
    expect(future.detail).toContain('future')

    const incomplete = await fullcheckTicketStatus({
      DSH_FULLCHECK_TICKET: writeTicket('unit-incomplete', { ttlSec: undefined }),
    }, now)
    expect(incomplete.ok).toBe(false)
    expect(incomplete.detail).toContain('missing')

    const missing = await fullcheckTicketStatus({ DSH_FULLCHECK_TICKET: ticketPath('unit-absent') }, now)
    expect(missing.ok).toBe(false)
    expect(missing.detail).toContain('missing')

    // 落点缝：env 覆盖优先，缺省 = ~/.dsh/fullcheck-ticket.json。
    expect(fullcheckTicketPath({ DSH_FULLCHECK_TICKET: 'X' })).toBe('X')
    expect(fullcheckTicketPath({})).toContain('fullcheck-ticket.json')

    for (const name of ['unit-valid', 'unit-expired', 'unit-future', 'unit-incomplete']) {
      rmSync(ticketPath(name), { force: true })
    }
  })

  it('refuses a full-cold command before queueing and records a refused line', async () => {
    const directory = lockDir('fullcold-refuse')
    const history = historyPath('fullcold-refuse')
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      // 无票（runGate 缺省把落点钉到不存在路径）→ 排队前拒绝。
      const result = runGate(['echo npm run lint'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      expect(`${result.stdout}${result.stderr}`).toContain('full-cold command refused')
      expect(`${result.stdout}${result.stderr}`).toContain('DSH_FULLCHECK_OK')
      // 排队前拒绝：锁目录从未被创建，history 只有 refused 行、无 acquire
      expect(existsSync(directory)).toBe(false)
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ refused pid=\d+ reason=fullcheck-token cmd=echo npm run lint/)
      expect(text).not.toContain(' acquire ')
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
    }
  }, 90_000)

  it('admits a full-cold command holding a valid short-lived ticket', async () => {
    const directory = lockDir('fullcold-ticket')
    const history = historyPath('fullcold-ticket')
    const ticket = writeTicket('admit')
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      const result = runGate(['echo npm run lint'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLCHECK_TICKET: ticket,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout.trim()).toBe('npm run lint')
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ acquire pid=\d+ cmd=echo npm run lint/)
      expect(text).not.toContain(' refused ')
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      rmSync(ticket, { force: true })
    }
  }, 90_000)

  it('refuses a full-cold command whose ticket expired (re-issue required)', async () => {
    const directory = lockDir('fullcold-expired')
    const history = historyPath('fullcold-expired')
    const ticket = writeTicket('expired', { issuedAt: Date.now() / 1000 - 400 })
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      const result = runGate(['echo npm run lint'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLCHECK_TICKET: ticket,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      const output = `${result.stdout}${result.stderr}`
      expect(output).toContain('full-cold command refused')
      // 判词三件：现状（已过期 Ns）+ 重取入口（签发脚本）+ 指路设计档。
      expect(output).toContain('expired')
      expect(output).toContain('fullcheck-ticket-issue')
      expect(output).toContain('fullcheck-token-1114.md')
      expect(existsSync(directory)).toBe(false)
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ refused pid=\d+ reason=fullcheck-token cmd=echo npm run lint/)
      expect(text).not.toContain(' acquire ')
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      rmSync(ticket, { force: true })
    }
  }, 90_000)

  it('refuses a leaked DSH_FULLCHECK_OK=1 env without a ticket (hard cut: held-env ≠ authorization)', async () => {
    // 硬切反例（判据① 泄漏 → 拒）：旧静态 env 挂着也一律拒——授权只认短效票。
    const directory = lockDir('fullcold-leak-env')
    const history = historyPath('fullcold-leak-env')
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      const result = runGate(['echo npm run lint'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLCHECK_OK: '1',
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      expect(`${result.stdout}${result.stderr}`).toContain('full-cold command refused')
      expect(existsSync(directory)).toBe(false)
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ refused pid=\d+ reason=fullcheck-token cmd=echo npm run lint/)
      expect(text).not.toContain(' acquire ')
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
    }
  }, 90_000)

  it('queues hot commands without the token (three-tier boundary)', async () => {
    const directory = lockDir('fullcold-hot')
    const history = historyPath('fullcold-hot')
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      const result = runGate(['node -e "process.stdout.write(\'hot\')"'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout).toBe('hot')
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ acquire pid=\d+ cmd=node -e /)
      expect(text).not.toContain(' refused ')
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
    }
  }, 90_000)

  it('refuses full-cold even under a leaked DSH_HEAVY_IO_HELD (2026-11-14 17:12 incident)', async () => {
    // 持久壳 HELD 泄漏实证：两棵全量 lint 以 reason=held 绕闸并发跑 2h。
    // 票检必须排在 held/off 透传之前——泄漏的 HELD 不得连票一起绕过。
    const directory = lockDir('fullcold-held-refuse')
    const history = historyPath('fullcold-held-refuse')
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      const result = runGate(['echo npm run lint'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_HEAVY_IO_HELD: '1',
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      expect(`${result.stdout}${result.stderr}`).toContain('full-cold command refused')
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ refused pid=\d+ reason=fullcheck-token cmd=echo npm run lint/)
      expect(text).not.toContain(' reason=held cmd=echo npm run lint')
      expect(text).not.toContain(' acquire ')
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
    }
  }, 90_000)

  it('passes nested full-cold under HELD carrying a valid ticket (authorized parent tree)', async () => {
    const directory = lockDir('fullcold-held-ticket')
    const history = historyPath('fullcold-held-ticket')
    const ticket = writeTicket('held-ticket')
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      const result = runGate(['echo npm run lint'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_HEAVY_IO_HELD: '1',
        DSH_FULLCHECK_TICKET: ticket,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout.trim()).toBe('npm run lint')
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ passthrough pid=\d+ reason=held holderCmd=none cmd=echo npm run lint/)
      expect(text).not.toContain(' refused ')
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      rmSync(ticket, { force: true })
    }
  }, 90_000)
})

describe('heavy-io gate tier1-hold signal (freeze-phase3-1202)', () => {
  it('holds the next segment while the tier1-hold signal is present, then releases when it clears (freeze-phase3-1202)', async () => {
    const directory = lockDir('tier1-hold')
    const history = historyPath('tier1-hold')
    const signal = join(tmpdir(), 'heavy-io-gate-spec-tier1-hold')
    let child: ReturnType<typeof spawn> | undefined
    try {
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      await rm(signal, { force: true })
      // 黄夹具：信号在场 = 唯一持队机制 = 档1 信号本身（heavyio-floor-retire-1207
      // 起闸不读内存，地板检已下岗）。
      writeFileSync(signal, `${JSON.stringify({ on: true, since: new Date().toISOString(), zone: 'mid-band' })}\n`)
      child = spawn(process.execPath, [tsxCli, gateScript, 'node -e "process.stdout.write(\'must-not-run\')"'], {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          NO_COLOR: '1',
          CI: 'false',
          DSH_HEAVY_IO_LOCK_DIR: directory,
          DSH_HEAVY_IO_HISTORY: history,
          DSH_HEAVY_IO_TIER1: signal,
          DSH_HEAVY_IO_FREEZE_STATE: join(tmpdir(), 'heavy-io-gate-spec-no-hibernate'),
          DSH_HEAVY_IO_POLL_MS: '50',
          DSH_HEAVY_IO_HELD: '',
        },
      })
      let stdout = ''
      let stderr = ''
      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })

      await new Promise(done => setTimeout(done, 1_500))
      // 信号在场 = 下一段不放行：进程仍在队中、命令零执行、留 tier1-hold 观测行。
      expect(child.exitCode).toBeNull()
      expect(stderr).toContain('tier1-hold')
      expect(stdout).toBe('')
      const during = readFileSync(history, 'utf8')
      expect(during).toMatch(/ tier1-hold pid=\d+ waitedMs=\d+ cmd=/)
      expect(during).not.toContain(' acquire ')
      expect(during).not.toContain(' refused ')

      // 信号清除（生产 = watcher 满 ≥1600M 30s 删；此处等价人删文件）→ 放行并执行。
      await rm(signal, { force: true })
      const deadline = Date.now() + 10_000
      while (child.exitCode === null && Date.now() < deadline) {
        await new Promise(done => setTimeout(done, 100))
      }
      expect(child.exitCode).toBe(0)
      expect(stdout).toBe('must-not-run')
      expect(readFileSync(history, 'utf8')).toMatch(/ acquire pid=\d+ cmd=node -e /)
    } finally {
      child?.kill()
      await rm(directory, { recursive: true, force: true })
      await rm(history, { force: true })
      await rm(signal, { force: true })
    }
  }, 90_000)
})

describe('heavy-io sessionId observation field (session-row-redesign-1202 §七)', () => {
  it('writes sessionId into owner.json when DSH_SESSION_ID is set, and omits it when unset', async () => {
    const directory = lockDir('sessionid-owner')
    const previous = process.env.DSH_SESSION_ID
    try {
      await rm(directory, { recursive: true, force: true })
      // 带字段：值随 owner 一起写，既有字段（pid/startedAt/command）零漂移。
      process.env.DSH_SESSION_ID = 'sess-abc123'
      const withId = await acquireHeavyIoLock(directory, 'pnpm run lint')
      expect(withId).toMatchObject({ pid: process.pid, command: 'pnpm run lint', sessionId: 'sess-abc123' })
      const rawWith = JSON.parse(readFileSync(join(directory, 'owner.json'), 'utf8')) as Record<string, unknown>
      expect(rawWith.sessionId).toBe('sess-abc123')
      expect(rawWith.pid).toBe(process.pid)
      expect(typeof rawWith.startedAt).toBe('string')

      await releaseHeavyIoLock(directory)
      // 未设置 = 缺字段（fail-soft，绝不写空串、绝不改判据）。
      delete process.env.DSH_SESSION_ID
      const withoutId = await acquireHeavyIoLock(directory, 'pnpm run lint')
      expect(withoutId).toBeDefined()
      expect(withoutId).not.toHaveProperty('sessionId')
      const rawWithout = JSON.parse(readFileSync(join(directory, 'owner.json'), 'utf8')) as Record<string, unknown>
      expect('sessionId' in rawWithout).toBe(false)
      expect(rawWithout.command).toBe('pnpm run lint')
      expect(rawWithout.pid).toBe(process.pid)
      expect(typeof rawWithout.startedAt).toBe('string')
    } finally {
      if (previous === undefined) delete process.env.DSH_SESSION_ID
      else process.env.DSH_SESSION_ID = previous
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('writes sessionId into a queue entry when DSH_SESSION_ID is set, and omits it when unset', async () => {
    const directory = `${lockDir('sessionid-queue')}.queue`
    const previous = process.env.DSH_SESSION_ID
    try {
      await rm(directory, { recursive: true, force: true })
      process.env.DSH_SESSION_ID = 'sess-abc123'
      const withId = await registerQueueEntry(directory, { streamId: 'pid-1', command: 'c' })
      expect(withId).toBeDefined()
      const rawWith = JSON.parse(readFileSync(join(directory, `${String(withId)}.json`), 'utf8')) as Record<string, unknown>
      expect(rawWith.sessionId).toBe('sess-abc123')
      expect(rawWith.streamId).toBe('pid-1')
      expect(rawWith.command).toBe('c')
      expect(rawWith.pid).toBe(process.pid)
      expect(typeof rawWith.seq).toBe('number')
      expect(typeof rawWith.registeredAt).toBe('string')

      delete process.env.DSH_SESSION_ID
      const withoutId = await registerQueueEntry(directory, { streamId: 'pid-1', command: 'c' })
      expect(withoutId).toBeDefined()
      const rawWithout = JSON.parse(readFileSync(join(directory, `${String(withoutId)}.json`), 'utf8')) as Record<string, unknown>
      expect('sessionId' in rawWithout).toBe(false)
      expect(rawWithout.entryId).toBe(withoutId)
      expect(rawWithout.streamId).toBe('pid-1')
      expect(rawWithout.command).toBe('c')
    } finally {
      if (previous === undefined) delete process.env.DSH_SESSION_ID
      else process.env.DSH_SESSION_ID = previous
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('heavy-io gate POSIX env prefix (test-key-builtin-red-1210)', () => {
  it('lifts a leading assignment and returns the bare command', () => {
    expect(splitEnvAssignments('DSH_SNAPSHOT=refresh vitest run --config vitest.snapshot.config.ts')).toEqual({
      command: 'vitest run --config vitest.snapshot.config.ts',
      env: { DSH_SNAPSHOT: 'refresh' },
    })
  })

  it('lifts an assignment from every && segment', () => {
    expect(splitEnvAssignments('npm run build && DSH_SNAPSHOT=refresh vitest run --config vitest.web.config.ts')).toEqual({
      command: 'npm run build && vitest run --config vitest.web.config.ts',
      env: { DSH_SNAPSHOT: 'refresh' },
    })
  })

  it('lifts several assignments from one segment', () => {
    expect(splitEnvAssignments('DSH_COVERAGE_PARTITIONS=4 DSH_COVERAGE_SHARD=1/4 pnpm run test:coverage:partitioned')).toEqual({
      command: 'pnpm run test:coverage:partitioned',
      env: { DSH_COVERAGE_PARTITIONS: '4', DSH_COVERAGE_SHARD: '1/4' },
    })
  })

  it('returns a command without assignments byte-identical', () => {
    const command = 'tsx scripts/run-bench-suite.ts'
    expect(splitEnvAssignments(command)).toEqual({ command, env: {} })
  })

  it('keeps a trailing assignment-only segment untouched so the shell still reports it', () => {
    expect(splitEnvAssignments('echo ok && DSH_SNAPSHOT=refresh')).toEqual({
      command: 'echo ok && DSH_SNAPSHOT=refresh',
      env: {},
    })
  })

  it('does not read a dotted name or a shell builtin as an assignment', () => {
    expect(splitEnvAssignments('node -e "process.env.A=1"')).toEqual({
      command: 'node -e "process.env.A=1"',
      env: {},
    })
  })

  it('hands the lifted variable to the spawned process across &&', () => {
    // Own lock directory: the sanctioned `heavy-io-gate.ts "vitest run …"`
    // wrapper still holds the machine-wide lock while this suite runs, so a
    // nested gate on the default seat would queue behind its own parent.
    const directory = lockDir('env-prefix')
    try {
      const result = runGate(['echo ok && DSH_SPEC_ENV_PREFIX=lifted node -p process.env.DSH_SPEC_ENV_PREFIX'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
      })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('lifted')
      expect(result.stdout).not.toContain('not recognized')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('full-scan admission (heavyio-admit-gate-1214)', () => {
  const noon = String(new Date(2026, 11, 15, 12, 0).getTime())
  const nightly = String(new Date(2026, 11, 15, 5, 30).getTime())

  /** Fresh tmp git repo (+ linked worktree) so S4 sees a real mainline/worktree. */
  async function gitFixture(name: string): Promise<{ root: string; worktree: string }> {
    const root = join(tmpdir(), `heavy-io-gate-spec-repo-${name}`)
    const worktree = `${root}-wt`
    await rm(root, { recursive: true, force: true })
    await rm(worktree, { recursive: true, force: true })
    await mkdir(root, { recursive: true })
    const git = (args: readonly string[], cwd = root): void => {
      const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
      if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
    }
    git(['init', '-q'])
    git(['-c', 'user.email=spec@example.com', '-c', 'user.name=spec', 'commit', '-q', '--allow-empty', '-m', 'init'])
    git(['worktree', 'add', '-q', worktree, '-b', `spec-${name}`])
    return { root, worktree }
  }

  it('classifies S1 families, whitelist forms, install and unclassified commands', () => {
    expect(fullScanForm('pnpm run typecheck')).toEqual({ kind: 'full', family: 'typecheck' })
    expect(fullScanForm('scripts/build.ts --scope typecheck')).toEqual({ kind: 'full', family: 'typecheck' })
    expect(fullScanForm('tsc -b tsconfig.client.json')).toEqual({ kind: 'full', family: 'typecheck' })
    expect(fullScanForm('tsx scripts/build.ts')).toEqual({ kind: 'full', family: 'build' })
    expect(fullScanForm('scripts/build.ts --scope check')).toEqual({ kind: 'full', family: 'build' })
    expect(fullScanForm('pnpm run build')).toEqual({ kind: 'full', family: 'build' })
    expect(fullScanForm('pnpm run test:all')).toEqual({ kind: 'full', family: 'test' })
    expect(fullScanForm('pnpm run test:e2e')).toEqual({ kind: 'full', family: 'test' })
    expect(fullScanForm('vitest run --config vitest.e2e.config.ts')).toEqual({ kind: 'full', family: 'test' })
    expect(fullScanForm('npm run lint:contracts-ready')).toEqual({ kind: 'full', family: 'lint' })
    expect(fullScanForm('run-oxlint.ts .')).toEqual({ kind: 'full', family: 'lint' })
    expect(fullScanForm('pnpm run check:all')).toEqual({ kind: 'full', family: 'check-all' })
    expect(fullScanForm('pnpm run doc-sync')).toEqual({ kind: 'full', family: 'doc-sync' })
    // Whitelisted split faces pass S1 with no band opinion — their q1 band is
    // the model/budget seam (per-shard instrument; probe tree peaks would
    // over-block the daily driver)…
    expect(fullScanForm('pnpm run typecheck:split')).toBeNull()
    expect(fullScanForm('scripts/build.ts --scope check-split')).toBeNull()
    expect(fullScanForm('vitest run --shard 1/4')).toBeNull()
    // …staged/targeted oxlint keeps queue semantics too (q1 instrument ruling
    // extended 2026-12-15: the probe pool for that script is full-repo runs —
    // caught live when this gate deferred its own commit's lint hook)…
    expect(fullScanForm('run-oxlint.ts --config .oxlintrc.staged.json --fix scripts/a.ts scripts/b.ts')).toBeNull()
    // …a chain containing a full form stays full (whitelist never rescues)…
    expect(fullScanForm('pnpm run typecheck:split && pnpm run typecheck')).toEqual({ kind: 'full', family: 'typecheck' })
    // …install is q2-exempt, unknown commands keep today's queueing semantics.
    expect(fullScanForm('pnpm install')).toBeNull()
    expect(fullScanForm('pnpm install && pnpm run typecheck')).toEqual({ kind: 'full', family: 'typecheck' })
    expect(fullScanForm('node -e "process.exit(7)"')).toBeNull()
  })

  it('strips pnpm/npm/yarn exec|dlx launcher verbs from the band key (pnpm-exec-band-key-1230)', () => {
    // The launcher verb is not a package name: bare `pnpm exec <tool>` pools
    // under `<tool>` — never the heterogeneous key:exec whose inflated p95
    // false-S2'd light forms (the tsdown batch shards).
    expect(fullScanForm('pnpm exec tsdown --config-loader native --env.DSH_TSDOWN_BATCH 1/9')).toEqual({ kind: 'band', key: 'key:tsdown' })
    expect(fullScanForm('npm exec tsc --noEmit')).toEqual({ kind: 'band', key: 'key:tsc' })
    expect(fullScanForm('yarn dlx create-vite')).toEqual({ kind: 'band', key: 'key:create-vite' })
    expect(fullScanForm('pnpm exec tsx scripts/foo.ts')).toEqual({ kind: 'band', key: 'key:tsx' })
    // `pnpm run X` semantics untouched — even a script literally named exec.
    expect(fullScanForm('pnpm run exec')).toEqual({ kind: 'band', key: 'key:exec' })
    // Launcher with no target after it → no pool (fail-open, 无账不判).
    expect(fullScanForm('pnpm exec')).toBeNull()
    expect(fullScanForm('pnpm exec --version')).toBeNull()
    // S1 family / band-vitest checks all run before the package-manager line:
    // bare `vitest run` is family 'test', the spec-path targeted form is null.
    expect(fullScanForm('pnpm exec vitest run scripts/x.spec.ts')).toBeNull()
    expect(fullScanForm('pnpm exec vitest run')).toEqual({ kind: 'full', family: 'test' })
  })

  it('excludes the pure .oxlintrc.staged.json command form from the S1/N2 faces (lint-s1n2-pathmis-1222)', async () => {
    // 缺陷原形（lefthook staged 形 + 位置参含 scripts/build.ts / typecheck-split.ts）。
    const staged = 'run-oxlint.ts --config .oxlintrc.staged.json --fix --no-error-on-unmatched-pattern scripts/build.ts scripts/typecheck-split.ts'
    // N1 同款外层守卫：纯 staged 形 = 含 staged 配置 ∧ 无链式分隔符（& ; |）。
    expect(isStagedLintForm(staged)).toBe(true)
    expect(isStagedLintForm('run-oxlint.ts --fix scripts/build.ts')).toBe(false)
    expect(isStagedLintForm('run-oxlint.ts --config .oxlintrc.staged.json --fix && run-oxlint.ts . --fix')).toBe(false)
    // N1 面读数不变（⛔ 不动黑名单语义）：两位置参的纯 staged 形仍被 N1 守卫排除。
    expect(isNonEssentialCommand(staged)).toBeUndefined()
    // S1 face：位置参文件路径不再把纯 staged 形判成 build/typecheck family。
    expect(fullScanForm(staged)).toBeNull()
    // 不误放（反例面）：链含全形照旧 full（wiring 形 = spec 顶层「链含全形保持 full」钉）…
    expect(fullScanForm('tsx scripts/run-oxlint.ts --config .oxlintrc.staged.json packages/typert/generator/tests/fixtures/type-model --fix && tsx scripts/run-oxlint.ts . --fix')).toEqual({ kind: 'full', family: 'lint' })
    // …无 staged 配置的同名路径照旧 S1 build（守卫只认 staged 配置，非文件名白名单）。
    expect(fullScanForm('run-oxlint.ts --fix scripts/build.ts')).toEqual({ kind: 'full', family: 'build' })
    // N2 face（direct admission，矩阵单源显式钉死）：纯 staged 形放行；同 env 下
    // 链形仍入夜跑行 = 守卫只及纯形、不外溢。
    const env = {
      DSH_FULLSCAN_NOW_MS: noon,
      DSH_IO_DUTY_MATRIX: join(repositoryRoot, '..', '..', '..', 'm-note', 'content', 'tech', 'ai', 'dsh', 'io-duty-matrix.md'),
    }
    expect(await fullScanAdmission(staged, env)).toBeUndefined()
    expect(await fullScanAdmission('run-oxlint.ts --config .oxlintrc.staged.json --fix && pnpm run typecheck:split', env)).toMatchObject({ kind: 'nightly', signal: 'N2' })
  })

  it('reads the S3 nightly window as local [05:00, 07:00)（窗值随 q-nightly-window 乙放宽）', () => {
    expect(inNightlyWindow(new Date(2026, 11, 15, 5, 0).getTime())).toBe(true)
    expect(inNightlyWindow(new Date(2026, 11, 15, 5, 59).getTime())).toBe(true)
    expect(inNightlyWindow(new Date(2026, 11, 15, 4, 59).getTime())).toBe(false)
    expect(inNightlyWindow(new Date(2026, 11, 15, 6, 0).getTime())).toBe(true)
    expect(inNightlyWindow(new Date(2026, 11, 15, 6, 59).getTime())).toBe(true)
    expect(inNightlyWindow(new Date(2026, 11, 15, 7, 0).getTime())).toBe(false)
    expect(inNightlyWindow(new Date(2026, 11, 15, 14, 0).getTime())).toBe(false)
  })

  it('judges the S2 single sample: over-T violates, in-band passes, width no longer trips, thin/pre-epoch pools fail open', async () => {
    const metrics = join(tmpdir(), `heavy-io-gate-spec-band-${Date.now()}.jsonl`)
    const key = 'script:scripts/build.ts:artifacts'
    const rows = (peaks: readonly number[], ageDays = 0): string =>
      `${peaks.map(peak => JSON.stringify({
        ts: new Date(Date.now() - ageDays * 86_400_000).toISOString(),
        cmd: 'tsx scripts/build.ts --scope artifacts',
        peakWS_MB: peak,
      })).join('\n')}\n`
    const env = { DSH_GATE_RUN_METRICS: metrics }
    try {
      // Cap path: constant 3000 → B=0, T=min(2048−0−100,1331.2)=1331.2,
      // the last sample (3000) is over T (admit-coord-refound-1230 乙案).
      writeFileSync(metrics, rows(Array.from({ length: 12 }, () => 3000)))
      const over = await fullScanBandStatus(env, key)
      expect(over.violated).toBe(true)
      expect(over.detail).toContain('p95=3000')
      expect(over.detail).toContain('T=1331')

      writeFileSync(metrics, rows(Array.from({ length: 12 }, () => 800)))
      expect((await fullScanBandStatus(env, key)).violated).toBe(false)

      // Width is ref-only now: same wide pool shape as the old width-trip case,
      // but the LAST sample (100) sits under T=248 → admit (§六 池判退位).
      writeFileSync(metrics, rows([1300, ...Array.from({ length: 11 }, () => 100)]))
      const wide = await fullScanBandStatus(env, key)
      expect(wide.violated).toBe(false)
      expect(wide.detail).toContain('width=13.0')
      expect(wide.detail).toContain('T=248')

      // Formula binds below the cap: B=800 → T=848 (<1331.2), sample 800 passes
      // even though the pool p95 (1600) would have violated the old pool line.
      writeFileSync(metrics, rows([...Array.from({ length: 6 }, () => 1600), ...Array.from({ length: 6 }, () => 800)]))
      const formula = await fullScanBandStatus(env, key)
      expect(formula.violated).toBe(false)
      expect(formula.detail).toContain('T=848')

      // Fewer than BAND_MIN_ROWS same-epoch rows = no opinion (无账不判 ≠ 0).
      writeFileSync(metrics, rows([800, 800, 800]))
      expect((await fullScanBandStatus(env, key)).violated).toBe(false)

      // Pre-epoch rows never judge (只认新样本): 12 × 3000 before the epoch must
      // fail open — a regression that folds them into calibration trips violated.
      // (Once the 14d window also drops them the assertion stays fail-open.)
      writeFileSync(metrics, `${Array.from({ length: 12 }, () => JSON.stringify({
        ts: '2026-12-20T00:00:00.000Z',
        cmd: 'tsx scripts/build.ts --scope artifacts',
        peakWS_MB: 3000,
      })).join('\n')}\n`)
      const preEpoch = await fullScanBandStatus(env, key)
      expect(preEpoch.violated).toBe(false)
      expect(preEpoch.detail).toContain('uncalibrated')

      // Stale pre-refactor rows (older than the window) never poison the pool:
      // 11 fresh in-band rows + 5 stale 5000MB rows must read as in-band.
      writeFileSync(metrics, rows([...Array.from({ length: 11 }, () => 800)], 0)
        + rows(Array.from({ length: 5 }, () => 5000), 30))
      expect((await fullScanBandStatus(env, key)).violated).toBe(false)
    } finally {
      rmSync(metrics, { force: true })
    }
  })

  it('defers a daytime full-scan form on the mainline with S3 (queue ledger + nightly-defer line)', async () => {
    const name = `fs-daytime-${Date.now()}`
    const { root } = await gitFixture(name)
    const directory = lockDir(name)
    const history = historyPath(name)
    const queue = join(tmpdir(), `heavy-io-gate-spec-fsqueue-${name}.jsonl`)
    try {
      const result = runGate(['node -e "process.exit(7)" pnpm run typecheck'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLSCAN_NOW_MS: noon,
        DSH_FULLSCAN_QUEUE: queue,
        DSH_HEAVY_IO_POLL_MS: '100',
      }, root)

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      const output = `${result.stdout}${result.stderr}`
      expect(output).toContain('deferred to the nightly window (S3)')
      expect(output).toContain('nightly window')
      // 排队前 defer：锁从未被取、命令从未被跑。
      expect(existsSync(directory)).toBe(false)
      expect(readFileSync(history, 'utf8')).toMatch(/ nightly-defer pid=\d+ .*signal=S3 .*cmd=node -e /)
      expect(readFileSync(history, 'utf8')).not.toContain(' acquire ')
      // q5 转 nightly 队列：append-only 落账（无取消操作）。
      const queued = JSON.parse(readFileSync(queue, 'utf8').trim().split('\n').at(-1) ?? '{}') as { signal?: string; command?: string }
      expect(queued.signal).toBe('S3')
      expect(queued.command).toContain('pnpm run typecheck')
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(`${root}-wt`, { recursive: true, force: true })
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
      rmSync(queue, { force: true })
    }
  }, 90_000)

  it('dedups a repeat defer on the same command × cwd (件3 · 白天续杯止血，nightqueue-lockchain-0101)', async () => {
    const name = `fs-dedup-${Date.now()}`
    const { root } = await gitFixture(name)
    const directory = lockDir(name)
    const history = historyPath(name)
    const queue = join(tmpdir(), `heavy-io-gate-spec-fsqueue-${name}.jsonl`)
    const command = 'node -e "process.exit(7)" pnpm run typecheck'
    const env = {
      DSH_HEAVY_IO_LOCK_DIR: directory,
      DSH_HEAVY_IO_HISTORY: history,
      DSH_FULLSCAN_NOW_MS: noon,
      DSH_FULLSCAN_QUEUE: queue,
      DSH_HEAVY_IO_POLL_MS: '100',
    }
    try {
      // 队列里先摆两条「像但不同」的活行：① 同命令异 cwd ② 异命令同 cwd —— 查重只并
      // 「同 mergeKey × 同执行位」，这两条一条都不许被吃掉。
      const otherCwd = JSON.stringify({
        ts: '2027-01-01T00:00:00.000Z', signal: 'N1', detail: 'fixture',
        command, cwd: 'D:\\tech\\deepseek-harness\\.wt\\someone-else',
      })
      const otherCmd = JSON.stringify({
        ts: '2027-01-01T00:00:01.000Z', signal: 'N1', detail: 'fixture',
        command: 'pnpm run lint', cwd: root,
      })
      writeFileSync(queue, `${otherCwd}\n${otherCmd}\n`)

      const first = runGate([command], env, root)
      expect(first.error).toBeUndefined()
      expect(first.status).toBe(2)
      const afterFirst = readFileSync(queue, 'utf8').split('\n').filter(line => line !== '')
      expect(afterFirst).toHaveLength(3) // 两条既有行 + 本次 append

      const second = runGate([command], env, root)
      expect(second.error).toBeUndefined()
      expect(second.status).toBe(2)
      const afterSecond = readFileSync(queue, 'utf8').split('\n').filter(line => line !== '')
      expect(afterSecond).toHaveLength(3) // 同键已活 → 不再 append（续杯断）
      expect(afterSecond[0]).toBe(otherCwd)
      expect(afterSecond[1]).toBe(otherCmd)

      // defer 账一条不少：两行 nightly-defer，第二行带 dedup=1 留痕（⛔ 不新增行型）。
      const deferLines = readFileSync(history, 'utf8').split('\n').filter(line => line.includes(' nightly-defer '))
      expect(deferLines).toHaveLength(2)
      expect(deferLines[0]).not.toContain('dedup=')
      expect(deferLines[1]).toContain('dedup=1')
      // 排队前 defer：锁从未被取、命令从未被跑（与 S3 用例同口径）。
      expect(existsSync(directory)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(`${root}-wt`, { recursive: true, force: true })
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
      rmSync(queue, { force: true })
    }
  }, 90_000)

  it('admits a whitelisted split form in daytime (S1 miss + whitelist face keeps queue semantics)', () => {
    const name = `fs-split-${Date.now()}`
    const directory = lockDir(name)
    const history = historyPath(name)
    try {
      // runnable-floor-admit-1221 件②：`typecheck:split` 白日直放语义已按矩阵行 2
      // （夜跑过渡）翻为 N2 defer（金丝雀夹具见下方 N2 节）；白日放行面迁 `--shard`
      //（矩阵行 7 日常）同钉「whitelist face keeps queue semantics」。
      const result = runGate(['node -e "process.exit(7)" vitest run --shard 1/4'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLSCAN_NOW_MS: noon,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(7)
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ acquire pid=\d+ cmd=node -e /)
      expect(text).not.toContain(' nightly-defer ')
      expect(text).not.toContain(' refused ')
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
    }
  }, 90_000)

  it('defers a worktree full-scan form even inside the nightly window (S4), mainline passes the same window', async () => {
    const name = `fs-worktree-${Date.now()}`
    const { root, worktree } = await gitFixture(name)
    const directoryWt = lockDir(`${name}-wt`)
    const historyWt = historyPath(`${name}-wt`)
    const directoryMain = lockDir(`${name}-main`)
    const historyMain = historyPath(`${name}-main`)
    try {
      const blocked = runGate(['node -e "process.exit(7)" pnpm run typecheck'], {
        DSH_HEAVY_IO_LOCK_DIR: directoryWt,
        DSH_HEAVY_IO_HISTORY: historyWt,
        DSH_FULLSCAN_NOW_MS: nightly,
        DSH_HEAVY_IO_POLL_MS: '100',
      }, worktree)

      expect(blocked.error).toBeUndefined()
      expect(blocked.status).toBe(2)
      expect(`${blocked.stdout}${blocked.stderr}`).toContain('deferred to the nightly window (S4)')
      expect(existsSync(directoryWt)).toBe(false)
      expect(readFileSync(historyWt, 'utf8')).toMatch(/ nightly-defer pid=\d+ .*signal=S4 /)

      // 对照：同一时刻、mainline 检出 → S3 窗放行，命令真跑（exit 7）。
      const admitted = runGate(['node -e "process.exit(7)" pnpm run typecheck'], {
        DSH_HEAVY_IO_LOCK_DIR: directoryMain,
        DSH_HEAVY_IO_HISTORY: historyMain,
        DSH_FULLSCAN_NOW_MS: nightly,
        DSH_HEAVY_IO_POLL_MS: '100',
      }, root)

      expect(admitted.error).toBeUndefined()
      expect(admitted.status).toBe(7)
      expect(readFileSync(historyMain, 'utf8')).toMatch(/ acquire pid=\d+ cmd=node -e /)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(`${root}-wt`, { recursive: true, force: true })
      rmSync(directoryWt, { recursive: true, force: true })
      rmSync(historyWt, { force: true })
      rmSync(directoryMain, { recursive: true, force: true })
      rmSync(historyMain, { force: true })
    }
  }, 90_000)

  it('admits a full-scan form on the mainline with a valid fullcheck ticket (S3 token path)', async () => {
    const name = `fs-ticket-${Date.now()}`
    const { root } = await gitFixture(name)
    const directory = lockDir(name)
    const history = historyPath(name)
    const ticket = writeTicket(name)
    try {
      // Real clock (no NOW pin): daytime runs admit on the ticket, proving the
      // S3 人工令牌 path independently of the window.
      const result = runGate(['node -e "process.exit(7)" pnpm run typecheck'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLCHECK_TICKET: ticket,
        DSH_HEAVY_IO_POLL_MS: '100',
      }, root)

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(7)
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ acquire pid=\d+ cmd=node -e /)
      expect(text).not.toContain(' nightly-defer ')
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(`${root}-wt`, { recursive: true, force: true })
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
      rmSync(ticket, { force: true })
    }
  }, 90_000)

  it('defers an over-T form with S2 in daytime (the last single sample judges T)', async () => {
    const name = `fs-band-${Date.now()}`
    const directory = lockDir(name)
    const history = historyPath(name)
    const metrics = join(tmpdir(), `heavy-io-gate-spec-fsmetrics-${name}.jsonl`)
    const queue = join(tmpdir(), `heavy-io-gate-spec-fsqueue-${name}.jsonl`)
    try {
      writeFileSync(metrics, `${Array.from({ length: 12 }, () => JSON.stringify({
        ts: new Date().toISOString(),
        cmd: 'tsx scripts/build.ts --scope artifacts',
        peakWS_MB: 3000,
      })).join('\n')}\n`)
      const result = runGate(['node -e "process.exit(7)" tsx scripts/build.ts --scope artifacts'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLSCAN_NOW_MS: noon,
        DSH_GATE_RUN_METRICS: metrics,
        DSH_FULLSCAN_QUEUE: queue,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      expect(`${result.stdout}${result.stderr}`).toContain('deferred to the nightly window (S2)')
      expect(`${result.stdout}${result.stderr}`).toContain('p95=3000')
      expect(existsSync(directory)).toBe(false)
      expect(readFileSync(history, 'utf8')).toMatch(/ nightly-defer pid=\d+ .*signal=S2 /)
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
      rmSync(metrics, { force: true })
      rmSync(queue, { force: true })
    }
  }, 90_000)

  // ── N1 非刚需 backstop（nightly-defer-expand-1215 · 判据② 准入负例 ≥3）──

  it('classifies the non-essential blacklist v1 (4 rows + essential escapes)', () => {
    // 1 fast 全扫 → N1；带 spec/test 路径 = targeted dev-loop 刚需不列
    expect(isNonEssentialCommand('vitest run --config vitest.fast.config.ts')).toBe('vitest-fast-bare')
    expect(isNonEssentialCommand('pnpm run build:native-system && vitest run --config vitest.fast.config.ts')).toBe('vitest-fast-bare')
    expect(isNonEssentialCommand('vitest run --config vitest.fast.config.ts src/foo.spec.ts')).toBeUndefined()
    // 2 web 扫 → N1；快照刷新（提交链）与 e2e 专项不列
    expect(isNonEssentialCommand('vitest run --config vitest.web.config.ts')).toBe('vitest-web-scan')
    expect(isNonEssentialCommand('DSH_SNAPSHOT=refresh vitest run --config vitest.web.config.ts')).toBeUndefined()
    expect(isNonEssentialCommand('vitest run --config vitest.web.config.ts e2e/login.spec.ts')).toBeUndefined()
    // 3 run-oxlint.ts 多目录扫 → N1；staged 提交反馈与裸 `.`（S1 已管）不列
    expect(isNonEssentialCommand('tsx scripts/run-oxlint.ts ui-conversation ui-user-questions')).toBe('oxlint-multi-dir')
    expect(isNonEssentialCommand('run-oxlint.ts --config .oxlintrc.staged.json --fix scripts/a.ts')).toBeUndefined()
    expect(isNonEssentialCommand('run-oxlint.ts .')).toBeUndefined()
    // 4 pnpm exec oxlint <path…> 目录扫 → N1；无位置参不列
    expect(isNonEssentialCommand('pnpm exec oxlint packages/dsh-task-fsm')).toBe('oxlint-dir-scan')
    expect(isNonEssentialCommand('pnpm exec oxlint --version')).toBeUndefined()
    // 黑名单外 = 刚需（反例「刚需也拦」钉死：今天语义一字不变）
    expect(isNonEssentialCommand('pnpm run typecheck:split')).toBeUndefined()
    expect(isNonEssentialCommand('node -e "process.exit(7)"')).toBeUndefined()
  })

  it('defers a non-essential daytime form with N1 (backstop after S1/S2 admit; queue ledger + nightly-defer line)', async () => {
    const name = `fs-n1-${Date.now()}`
    const directory = lockDir(name)
    const history = historyPath(name)
    const queue = join(tmpdir(), `heavy-io-gate-spec-fsqueue-${name}.jsonl`)
    try {
      const result = runGate(['node -e "process.exit(7)" vitest run --config vitest.fast.config.ts'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLSCAN_NOW_MS: noon,
        DSH_FULLSCAN_QUEUE: queue,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      const output = `${result.stdout}${result.stderr}`
      expect(output).toContain('deferred to the nightly window (N1)')
      expect(output).toContain('N1 backstop')
      // 排队前 defer：锁从未被取、命令从未被跑。
      expect(existsSync(directory)).toBe(false)
      expect(readFileSync(history, 'utf8')).toMatch(/ nightly-defer pid=\d+ .*signal=N1 .*cmd=node -e /)
      expect(readFileSync(history, 'utf8')).not.toContain(' acquire ')
      // N1 与 S2/S3/S4 同队列同形（渲染路径复用，队列账零新形）。
      const queued = JSON.parse(readFileSync(queue, 'utf8').trim().split('\n').at(-1) ?? '{}') as { signal?: string; command?: string }
      expect(queued.signal).toBe('N1')
      expect(queued.command).toContain('vitest run --config vitest.fast.config.ts')
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
      rmSync(queue, { force: true })
    }
  }, 90_000)

  it('keeps an essential (targeted) form on the queue path — blacklist miss = today’s semantics', async () => {
    const name = `fs-n1-essential-${Date.now()}`
    const directory = lockDir(name)
    const history = historyPath(name)
    try {
      const result = runGate(['node -e "process.exit(7)" vitest run --config vitest.fast.config.ts src/foo.spec.ts'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLSCAN_NOW_MS: noon,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(7)
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ acquire pid=\d+ cmd=node -e /)
      expect(text).not.toContain(' nightly-defer ')
      expect(text).not.toContain(' refused ')
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
    }
  }, 90_000)

  it('admits a non-essential form with a valid fullcheck ticket (N1 escape hatch = 票)', async () => {
    const name = `fs-n1-ticket-${Date.now()}`
    const directory = lockDir(name)
    const history = historyPath(name)
    const ticket = writeTicket(name)
    try {
      // Real clock (no NOW pin) — same trap as the S3 ticket case above: a pinned
      // past `noon` would judge the fresh fixture ticket as future-dated/invalid.
      const result = runGate(['node -e "process.exit(7)" vitest run --config vitest.fast.config.ts'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLCHECK_TICKET: ticket,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(7)
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ acquire pid=\d+ cmd=node -e /)
      expect(text).not.toContain(' nightly-defer ')
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
      rmSync(ticket, { force: true })
    }
  }, 90_000)

  it('admits a non-essential form inside the nightly window (夜里就是给它们的)', async () => {
    const name = `fs-n1-window-${Date.now()}`
    const directory = lockDir(name)
    const history = historyPath(name)
    try {
      const result = runGate(['node -e "process.exit(7)" vitest run --config vitest.fast.config.ts'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLSCAN_NOW_MS: nightly,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(7)
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ acquire pid=\d+ cmd=node -e /)
      expect(text).not.toContain(' nightly-defer ')
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
    }
  }, 90_000)

  // ── runnable-floor-admit-1221（准入「跑得动底线」收口 · 段三施工 2026-12-21）──
  // 回执锁定 = Q2 B1 运行时读矩阵 · Q3 甲（N1 第 5 行）· Q4 不给票逃（票面零扩权）·
  // Q5 defer 落既有夜队列（夜槽无独立排程，队列是唯一夜送达通道）。

  it('classifies the targeted run-oxlint scan row (N1 第 5 行 oxlint-target-scan)', () => {
    // 事故原形单目录 + 单文件定向 → 新行命中（件①甲案）
    expect(isNonEssentialCommand('run-oxlint.ts packages/client/ui-workspace')).toBe('oxlint-target-scan')
    expect(isNonEssentialCommand('run-oxlint.ts scripts/heavy-io-gate.ts')).toBe('oxlint-target-scan')
    expect(isNonEssentialCommand('tsx scripts/run-oxlint.ts scripts/dsh')).toBe('oxlint-target-scan')
    // 裸 `.` 显式排除（S1 lint 族主导序；既有 spec:1155/:1405 断言不回归）
    expect(isNonEssentialCommand('run-oxlint.ts .')).toBeUndefined()
    // 多目录仍归行 3 既有键（四行语义不动 = 其票可逃面不变）
    expect(isNonEssentialCommand('run-oxlint.ts ui-conversation ui-user-questions')).toBe('oxlint-multi-dir')
    // staged 提交门轻活 = 日常档正式成员，排除项不入新行
    expect(isNonEssentialCommand('run-oxlint.ts --config .oxlintrc.staged.json --fix scripts/a.ts')).toBeUndefined()
    // 黑名单外面 = 刚需（既有反例一字不动）
    expect(isNonEssentialCommand('pnpm run typecheck:split')).toBeUndefined()
  })

  it('defers targeted single-directory oxlint scans in daytime (N1 第 5 行; queue ledger + nightly-defer line)', async () => {
    const targets = ['run-oxlint.ts packages/client/ui-workspace', 'run-oxlint.ts scripts/heavy-io-gate.ts']
    for (const [index, target] of targets.entries()) {
      const name = `fs-n1-target-${String(index)}-${Date.now()}`
      const directory = lockDir(name)
      const history = historyPath(name)
      const queue = join(tmpdir(), `heavy-io-gate-spec-fsqueue-${name}.jsonl`)
      try {
        const result = runGate([`node -e "process.exit(7)" ${target}`], {
          DSH_HEAVY_IO_LOCK_DIR: directory,
          DSH_HEAVY_IO_HISTORY: history,
          DSH_FULLSCAN_NOW_MS: noon,
          DSH_FULLSCAN_QUEUE: queue,
          DSH_HEAVY_IO_POLL_MS: '100',
        })

        expect(result.error).toBeUndefined()
        expect(result.status).toBe(2)
        const output = `${result.stdout}${result.stderr}`
        expect(output).toContain('deferred to the nightly window (N1)')
        expect(output).toContain('oxlint-target-scan')
        // 排队前 defer：锁从未被取、命令从未被跑。
        expect(existsSync(directory)).toBe(false)
        const lines = readFileSync(history, 'utf8')
        expect(lines).toMatch(/ nightly-defer pid=\d+ .*signal=N1 .*cmd=node -e /)
        expect(lines).not.toContain(' acquire ')
        // 与 S1–S4/N1 同队列同形（渲染路径复用，队列账零新形）。
        const queued = JSON.parse(readFileSync(queue, 'utf8').trim().split('\n').at(-1) ?? '{}') as { signal?: string; command?: string }
        expect(queued.signal).toBe('N1')
        expect(queued.command).toContain(target)
      } finally {
        rmSync(directory, { recursive: true, force: true })
        rmSync(history, { force: true })
        rmSync(queue, { force: true })
      }
    }
  }, 180_000)

  it('still defers a targeted oxlint scan with a valid fullcheck ticket (Q4 回执 = 票面零扩权)', async () => {
    const name = `fs-n1-target-ticket-${Date.now()}`
    const directory = lockDir(name)
    const history = historyPath(name)
    const queue = join(tmpdir(), `heavy-io-gate-spec-fsqueue-${name}.jsonl`)
    // 判定时刻钉 noon、票 issuedAt 同步钉在 noon-5s（跨钟判票 = 票必失效，测不到票口）。
    const ticket = writeTicket(name, { issuedAt: Number(noon) / 1000 - 5 })
    try {
      const result = runGate(['node -e "process.exit(7)" run-oxlint.ts scripts/heavy-io-gate.ts'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLSCAN_NOW_MS: noon,
        DSH_FULLCHECK_TICKET: ticket,
        DSH_FULLSCAN_QUEUE: queue,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      const output = `${result.stdout}${result.stderr}`
      expect(output).toContain('deferred to the nightly window (N1)')
      expect(output).toContain('not ticket-escapable')
      const lines = readFileSync(history, 'utf8')
      expect(lines).toMatch(/ nightly-defer pid=\d+ .*signal=N1 /)
      expect(lines).not.toContain(' acquire ')
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
      rmSync(queue, { force: true })
      rmSync(ticket, { force: true })
    }
  }, 90_000)

  it('defers a night-tier whitelist form in daytime with N2 (矩阵行 2 金丝雀; queue ledger + nightly-defer line)', async () => {
    const name = `fs-n2-${Date.now()}`
    const directory = lockDir(name)
    const history = historyPath(name)
    const queue = join(tmpdir(), `heavy-io-gate-spec-fsqueue-${name}.jsonl`)
    try {
      const result = runGate(['node -e "process.exit(7)" pnpm run typecheck:split'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLSCAN_NOW_MS: noon,
        DSH_FULLSCAN_QUEUE: queue,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      const output = `${result.stdout}${result.stderr}`
      expect(output).toContain('deferred to the nightly window (N2)')
      expect(output).toContain('row 2')
      expect(existsSync(directory)).toBe(false)
      const lines = readFileSync(history, 'utf8')
      expect(lines).toMatch(/ nightly-defer pid=\d+ .*signal=N2 .*cmd=node -e /)
      expect(lines).not.toContain(' acquire ')
      const queued = JSON.parse(readFileSync(queue, 'utf8').trim().split('\n').at(-1) ?? '{}') as { signal?: string; command?: string }
      expect(queued.signal).toBe('N2')
      expect(queued.command).toContain('typecheck:split')
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
      rmSync(queue, { force: true })
    }
  }, 90_000)

  it('admits the night-tier form inside the nightly window (N2 与 S3 同窗 = 夜窗就是给它们的)', async () => {
    const name = `fs-n2-window-${Date.now()}`
    const directory = lockDir(name)
    const history = historyPath(name)
    try {
      const result = runGate(['node -e "process.exit(7)" pnpm run typecheck:split'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLSCAN_NOW_MS: nightly,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(7)
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ acquire pid=\d+ cmd=node -e /)
      expect(text).not.toContain(' nightly-defer ')
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
    }
  }, 90_000)

  it('still defers the night-tier form with a valid fullcheck ticket (Q4 回执 = N2 无票口)', async () => {
    const name = `fs-n2-ticket-${Date.now()}`
    const directory = lockDir(name)
    const history = historyPath(name)
    const queue = join(tmpdir(), `heavy-io-gate-spec-fsqueue-${name}.jsonl`)
    const ticket = writeTicket(name, { issuedAt: Number(noon) / 1000 - 5 })
    try {
      const result = runGate(['node -e "process.exit(7)" pnpm run typecheck:split'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLSCAN_NOW_MS: noon,
        DSH_FULLCHECK_TICKET: ticket,
        DSH_FULLSCAN_QUEUE: queue,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      expect(`${result.stdout}${result.stderr}`).toContain('deferred to the nightly window (N2)')
      const lines = readFileSync(history, 'utf8')
      expect(lines).toMatch(/ nightly-defer pid=\d+ .*signal=N2 /)
      expect(lines).not.toContain(' acquire ')
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
      rmSync(queue, { force: true })
      rmSync(ticket, { force: true })
    }
  }, 90_000)

  it('keeps the duty-matrix single source honest (live 夜跑档行 ⊆ NIGHT_FORM_ROWS; row 7 daily stays out)', () => {
    const path = dutyMatrixPath({})
    expect(path).toBeDefined()
    const night = dutyMatrixNightRows(readFileSync(path as string, 'utf8'))
    // 金丝雀行在夜跑档；行 7 = 日常 —— 其档位随注含「前态夜跑过渡」历史词面，
    // 主档位前缀截断防误判（整格 includes 会把行 7 误判进夜跑档）。
    expect(night.has('2')).toBe(true)
    expect(night.has('7')).toBe(false)
    // 单源机检：矩阵翻出的新夜跑行若未入结构映射表 = 红（缺行 = 打回补映射）。
    for (const id of night) {
      expect(NIGHT_FORM_ROWS[id], `duty-matrix night row ${id} missing from NIGHT_FORM_ROWS`).toBeDefined()
    }
  })

  it('maps the artifacts shard form to its own matrix row without touching row 4 (artifacts-shard-run-1222)', () => {
    // 行4b = 分片形新行（矩阵 §三 立行、档位日常）：结构映射 additive 在场。
    expect(NIGHT_FORM_ROWS['4b']).toBeDefined()
    expect(NIGHT_FORM_ROWS['4b']?.test('tsx scripts/build.ts --scope shard')).toBe(true)
    expect(NIGHT_FORM_ROWS['4b']?.test('pnpm run build:artifacts:shard')).toBe(true)
    // 既有行4 形态零改（红线「只加不改既有行语义」自证）：整跑形照旧命中。
    expect(NIGHT_FORM_ROWS['4']?.test('tsx scripts/build.ts --scope artifacts')).toBe(true)
    expect(NIGHT_FORM_ROWS['4']?.test('pnpm run build:artifacts')).toBe(true)
    // 新形 inner `--scope shard` 靠 scope 取名零命中行4（无需收边）。
    expect(NIGHT_FORM_ROWS['4']?.test('scripts/build.ts --scope shard')).toBe(false)
  })

  it('fails open when the duty matrix is unreadable (识别 fail-open: N2 不判, queue semantics keep)', async () => {
    const name = `fs-n2-nomatrix-${Date.now()}`
    const directory = lockDir(name)
    const history = historyPath(name)
    const missing = join(tmpdir(), `heavy-io-gate-spec-missing-matrix-${Date.now()}.md`)
    try {
      const result = runGate(['node -e "process.exit(7)" pnpm run typecheck:split'], {
        DSH_HEAVY_IO_LOCK_DIR: directory,
        DSH_HEAVY_IO_HISTORY: history,
        DSH_FULLSCAN_NOW_MS: noon,
        DSH_IO_DUTY_MATRIX: missing,
        DSH_HEAVY_IO_POLL_MS: '100',
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(7)
      expect(`${result.stdout}${result.stderr}`).toContain('档位面不判')
      const text = readFileSync(history, 'utf8')
      expect(text).toMatch(/ acquire pid=\d+ cmd=node -e /)
      expect(text).not.toContain(' nightly-defer ')
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(history, { force: true })
    }
  }, 90_000)
})

/**
 * Stage chain / fair queue / nudge cases (heavy-io-stage-split-1129).
 *
 * Companion to heavy-io-gate.spec.ts (whose grammar and admission cases stay
 * untouched): this file proves the three new mechanisms —
 *  ① a declared stage list runs one hold per stage/group with other jobs
 *     inserting between stages and no re-entry inside a stage,
 *  ② a split big task and small tasks interleave (both advance, neither
 *     starves) under round-robin-across-streams + FIFO-inside-stream,
 *  ③ an undeclared long/broad hold gets a nudge that never refuses, never
 *     kills, never opens a bypass.
 * Spawned gates isolate lock/history/die/queue per case (the queue derives
 * from the lock dir, so fixtures never share the machine queue) and pin the
 * stage table to a nonexistent path unless a case brings its own fixture.
 */
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runAggregate } from './run-gates.ts'
import type { Gate } from './run-gates.ts'
import { isBroadCommand, parseGateArgv } from './heavy-io-stage-plan.ts'
import { enterHeavyIoGate } from './heavy-io-gate.ts'
import {
  listQueueEntries,
  markServed,
  pickQueueHead,
  queueDirectory,
  readLastServed,
  registerQueueEntry,
  removeQueueEntry,
} from './heavy-io-queue.ts'
import type { HeavyIoQueueEntry } from './heavy-io-queue.ts'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const gateScript = fileURLToPath(new URL('./heavy-io-gate.ts', import.meta.url))
const tsxCli = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))

function lockDir(name: string): string {
  return join(tmpdir(), `heavy-io-stage-spec-${name}`)
}

function historyPath(name: string): string {
  return join(tmpdir(), `heavy-io-stage-spec-history-${name}.log`)
}

function diePath(name: string): string {
  return join(tmpdir(), `heavy-io-stage-spec-die-${name}.log`)
}

function scratchPath(name: string): string {
  return join(tmpdir(), `heavy-io-stage-spec-${name}`)
}

function baseEnv(name: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...process.env,
    NO_COLOR: '1',
    CI: 'false',
    DSH_HEAVY_IO_HELD: '',
    DSH_HEAVY_IO_LOCK_DIR: lockDir(name),
    DSH_HEAVY_IO_HISTORY: historyPath(name),
    DSH_HEAVY_IO_DIELOG: diePath(name),
    DSH_KILL_AUDIT_LOG: scratchPath(`kill-audit-${name}.log`),
    DSH_HEAVY_IO_FLOOR_MB: '0',
    DSH_HEAVY_IO_POLL_MS: '50',
    DSH_FULLCHECK_TICKET: scratchPath(`no-ticket-${name}.json`),
    DSH_HEAVY_IO_STAGES_FILE: scratchPath(`no-table-${name}.json`),
    // 时间片预算隔离（heavy-io-timeslice-1220 P2）：本套夹具钉的是**按片轮转**
    // 语义本体（段间插队 / 组边界回队 / acquire 序列），断言一字不改——预算=0
    // 即退回该语义；预算>0 的按时段轮转由 heavy-io-timeslice-rotate.spec.ts 另钉。
    DSH_HEAVY_IO_TIMESLICE_BUDGET_MS: '0',
    // 票粒度隔离（heavy-io-timeslice-1220 P2 §3.2）：本套夹具按 pid 分流断言
    // 跨流轮转——运行器自带的 DSH_SESSION_ID 会把所有闸挤进同一条流，空串按未设。
    DSH_SESSION_ID: '',
    // Freeze pinned OFF (heavy-freeze-1130): a real ~/.dsh/heavy-io-hibernate
    // must never hold these cases (same isolation class as the ticket pin).
    DSH_HEAVY_IO_FREEZE_STATE: scratchPath(`no-hibernate-${name}`),
    ...extra,
  }
}

function cleanScratch(name: string): void {
  rmSync(lockDir(name), { recursive: true, force: true })
  rmSync(`${lockDir(name)}.queue`, { recursive: true, force: true })
  rmSync(historyPath(name), { force: true })
  rmSync(diePath(name), { force: true })
}

function runGate(args: readonly string[], env: Record<string, string>) {
  return spawnSync(process.execPath, [tsxCli, gateScript, ...args], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env,
  })
}

interface SpawnedGate {
  child: ChildProcess
  done: Promise<{ code: number | null; stdout: string; stderr: string }>
}

function spawnGate(args: readonly string[], env: Record<string, string>): SpawnedGate {
  const child = spawn(process.execPath, [tsxCli, gateScript, ...args], {
    cwd: repositoryRoot,
    env,
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((finish) => {
    child.on('close', (code) => {
      finish({ code, stdout, stderr })
    })
  })
  return { child, done }
}

async function sleep(ms: number): Promise<void> {
  await new Promise(done => setTimeout(done, ms))
}

/** Poll until predicate holds; false on timeout (never throws). */
async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(50)
  }
  return predicate()
}

interface HistoryLine {
  readonly event: string
  readonly cmd: string
}

function readHistory(name: string): string {
  try {
    return readFileSync(historyPath(name), 'utf8')
  } catch {
    return ''
  }
}

function historyLines(name: string): HistoryLine[] {
  return readHistory(name).split('\n').filter(line => line !== '').map((line) => {
    const event = line.split(' ')[1] ?? ''
    const marker = line.indexOf(' cmd=')
    return { event, cmd: marker >= 0 ? line.slice(marker + 5) : '' }
  })
}

function acquireCmds(name: string): string[] {
  return historyLines(name).filter(line => line.event === 'acquire').map(line => line.cmd)
}

function writeStagePlan(name: string, stages: unknown): string {
  const path = scratchPath(`plan-${name}.json`)
  writeFileSync(path, JSON.stringify({ stages }))
  return path
}

function writeStageTable(name: string, entries: unknown[]): string {
  const path = scratchPath(`table-${name}.json`)
  writeFileSync(path, JSON.stringify({ version: 1, entries }))
  return path
}

describe('heavy-io stage chain', () => {
  it('runs declared stages under separate holds; an outsider inserts between them, none re-enters inside', async () => {
    const name = 'chain-insert'
    const planFile = writeStagePlan(name, [
      { name: 'slow', cmd: 'node -e "setTimeout(()=>{},4000)"' },
      { name: 'fast', cmd: 'node -e "process.stdout.write(\'stage2\')"' },
    ])
    cleanScratch(name)
    try {
      const chain = spawnGate(['--stage-plan', planFile, 'node -e "process.stdout.write(\'orig\')"'], baseEnv(name))
      // Wait until stage 1 actually holds the lock (owner carries the staged flags).
      const holding = await waitFor(() => {
        try {
          const owner = JSON.parse(readFileSync(join(lockDir(name), 'owner.json'), 'utf8')) as Record<string, unknown>
          return owner.staged === true && owner.declared === true
        } catch {
          return false
        }
      }, 15_000)
      expect(holding).toBe(true)
      // owner.json keeps the ORIGINAL command across stages (family stability).
      const owner = JSON.parse(readFileSync(join(lockDir(name), 'owner.json'), 'utf8')) as Record<string, unknown>
      expect(owner.command).toBe('node -e "process.stdout.write(\'orig\')"')

      // 段间他任务可插入： the outsider queues while stage 1 holds, and must
      // acquire only after stage 1's release (段内不重入 = no acquire inside).
      const outsider = spawnGate(['node -e "process.stdout.write(\'outsider\')"'], baseEnv(name))
      const [chainResult, outsiderResult] = await Promise.all([chain.done, outsider.done])
      expect(chainResult.code).toBe(0)
      expect(outsiderResult.code).toBe(0)

      const acquires = acquireCmds(name)
      expect(acquires).toEqual([
        'node -e "setTimeout(()=>{},4000)"',
        'node -e "process.stdout.write(\'outsider\')"',
        'node -e "process.stdout.write(\'stage2\')"',
      ])
      const text = readHistory(name)
      // Stage observation lines: both stages, indexed, single-stage groups.
      expect(text).toMatch(/ stage pid=\d+ name=slow idx=1\/2 group=single cmd=node -e /)
      expect(text).toMatch(/ stage pid=\d+ name=fast idx=2\/2 group=single cmd=node -e /)
      // Ordering: chain acquire → chain release → outsider acquire → … → chain acquire.
      const order = historyLines(name).map(line => line.event)
      const firstRelease = order.indexOf('release')
      expect(order.indexOf('acquire')).toBeLessThan(firstRelease)
      expect(order.lastIndexOf('acquire')).toBeGreaterThan(firstRelease)
    } finally {
      rmSync(planFile, { force: true })
      cleanScratch(name)
    }
  }, 90_000)

  it('interleaves a split big task with small tasks — both advance, neither starves', async () => {
    const name = 'chain-fair'
    const planFile = writeStagePlan(name, [
      { name: 'hold', cmd: 'node -e "setTimeout(()=>{},5000)"' },
      { name: 'mid', cmd: 'node -e "process.stdout.write(\'mid\')"' },
      { name: 'tail', cmd: 'node -e "process.stdout.write(\'tail\')"' },
    ])
    cleanScratch(name)
    try {
      const chain = spawnGate(['--stage-plan', planFile, 'node -e "process.stdout.write(\'orig\')"'], baseEnv(name))
      const holding = await waitFor(() => {
        try {
          return (JSON.parse(readFileSync(join(lockDir(name), 'owner.json'), 'utf8')) as Record<string, unknown>).staged === true
        } catch {
          return false
        }
      }, 15_000)
      expect(holding).toBe(true)

      // Three small tasks queue while stage 1 holds (staggered registrations).
      const smalls = ['s1', 's2', 's3'].map(tag => spawnGate(
        [`node -e "process.stdout.write('${tag}')"`],
        baseEnv(name),
      ))
      await sleep(700)

      const results = await Promise.all([chain.done, ...smalls.map(small => small.done)])
      for (const result of results) expect(result.code).toBe(0)

      const acquires = acquireCmds(name)
      const chainStages = ['node -e "setTimeout(()=>{},5000)"', 'node -e "process.stdout.write(\'mid\')"', 'node -e "process.stdout.write(\'tail\')"']
      const smallCmds = ['s1', 's2', 's3'].map(tag => `node -e "process.stdout.write('${tag}')"`)
      const chainIdx = acquires.map((cmd, index) => (chainStages.includes(cmd) ? index : -1)).filter(index => index >= 0)
      const smallIdx = acquires.map((cmd, index) => (smallCmds.includes(cmd) ? index : -1)).filter(index => index >= 0)
      // Both sides advance to completion…
      expect(chainIdx).toHaveLength(3)
      expect(smallIdx).toHaveLength(3)
      // …and the two completion sequences interleave (neither runs entirely
      // before the other): the big task did not monopolize, the small tasks
      // did not starve it.
      expect(Math.min(...chainIdx)).toBeLessThan(Math.max(...smallIdx))
      expect(Math.min(...smallIdx)).toBeLessThan(Math.max(...chainIdx))
      // Anti-starvation: after the smalls were served, the chain still got the
      // lock again (rotation hands the head back to the least-recently-served).
      expect(Math.max(...smallIdx)).toBeLessThan(Math.max(...chainIdx))
      expect(Math.min(...chainIdx)).toBeLessThan(Math.min(...smallIdx))
    } finally {
      rmSync(planFile, { force: true })
      cleanScratch(name)
    }
  }, 90_000)

  it('keeps atomic groups under one hold and requeues at group boundaries', async () => {
    const name = 'chain-group'
    const planFile = writeStagePlan(name, [
      { name: 'a1', cmd: 'node -e "process.stdout.write(\'a1\')"', group: 'g' },
      { name: 'a2', cmd: 'node -e "process.stdout.write(\'a2\')"', group: 'g' },
      { name: 'b', cmd: 'node -e "process.stdout.write(\'b\')"' },
    ])
    cleanScratch(name)
    try {
      const result = runGate(['--stage-plan', planFile, 'node -e "process.stdout.write(\'orig\')"'], baseEnv(name))
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)

      const lines = historyLines(name)
      expect(lines.filter(line => line.event === 'acquire')).toHaveLength(2)
      expect(lines.filter(line => line.event === 'release')).toHaveLength(2)
      expect(lines.filter(line => line.event === 'stage')).toHaveLength(3)
      // One hold covers both group stages; the ungrouped stage gets its own.
      const events = lines.map(line => line.event)
      const firstRelease = events.indexOf('release')
      const secondAcquire = events.indexOf('acquire', 1)
      const stagePositions = events.map((event, index) => (event === 'stage' ? index : -1)).filter(index => index >= 0)
      expect(stagePositions[0]).toBeLessThan(firstRelease)
      expect(stagePositions[1]).toBeLessThan(firstRelease)
      expect(stagePositions[2]).toBeGreaterThan(secondAcquire)
      const text = readHistory(name)
      expect(text).toMatch(/ stage pid=\d+ name=a1 idx=1\/3 group=g cmd=/)
      expect(text).toMatch(/ stage pid=\d+ name=a2 idx=2\/3 group=g cmd=/)
      expect(text).toMatch(/ stage pid=\d+ name=b idx=3\/3 group=single cmd=/)
    } finally {
      rmSync(planFile, { force: true })
      cleanScratch(name)
    }
  }, 90_000)

  it('expands a command family from the sidecar table without any flag', async () => {
    const name = 'table-expand'
    const family = 'node -e "process.stdout.write(\'family\')"'
    const table = writeStageTable(name, [{
      id: 'family',
      pattern: '^node -e "process\\.stdout\\.write\\(\\\'family\\\'\\)"$',
      stages: [
        { name: 'f1', cmd: 'node -e "process.stdout.write(\'1\')"' },
        { name: 'f2', cmd: 'node -e "process.stdout.write(\'2\')"' },
      ],
    }])
    cleanScratch(name)
    try {
      const result = runGate([family], baseEnv(name, { DSH_HEAVY_IO_STAGES_FILE: table }))
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      const acquires = acquireCmds(name)
      expect(acquires).toEqual([
        'node -e "process.stdout.write(\'1\')"',
        'node -e "process.stdout.write(\'2\')"',
      ])
      expect(readHistory(name)).toMatch(/ stage pid=\d+ name=f1 idx=1\/2 /)
      expect(readHistory(name)).toMatch(/ stage pid=\d+ name=f2 idx=2\/2 /)
    } finally {
      rmSync(table, { force: true })
      cleanScratch(name)
    }
  }, 90_000)

  it('refuses a full-cold original BEFORE any expansion (stage plans never bypass the ticket)', async () => {
    const name = 'table-fullcold'
    const table = writeStageTable(name, [{
      id: 'lint-split-attempt',
      pattern: '^echo npm run lint$',
      stages: [
        { name: 'l1', cmd: 'echo stage-one' },
        { name: 'l2', cmd: 'echo stage-two' },
      ],
    }])
    cleanScratch(name)
    try {
      const result = runGate(['echo npm run lint'], baseEnv(name, { DSH_HEAVY_IO_STAGES_FILE: table }))
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      expect(`${result.stdout}${result.stderr}`).toContain('full-cold command refused')
      const text = readHistory(name)
      expect(text).toMatch(/ refused pid=\d+ reason=fullcheck-token cmd=echo npm run lint/)
      expect(text).not.toContain(' acquire ')
      expect(text).not.toContain(' stage ')
    } finally {
      rmSync(table, { force: true })
      cleanScratch(name)
    }
  }, 90_000)

  it('stops the chain with the failing stage’s exit code and still releases', async () => {
    const name = 'chain-fail'
    const planFile = writeStagePlan(name, [
      { name: 'boom', cmd: 'node -e "process.exit(9)"' },
      { name: 'never', cmd: 'node -e "process.stdout.write(\'nope\')"' },
    ])
    cleanScratch(name)
    try {
      const result = runGate(['--stage-plan', planFile, 'node -e "process.stdout.write(\'orig\')"'], baseEnv(name))
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(9)
      const lines = historyLines(name)
      expect(lines.filter(line => line.event === 'acquire')).toHaveLength(1)
      expect(lines.filter(line => line.event === 'release')).toHaveLength(1)
      expect(acquireCmds(name)).not.toContain('node -e "process.stdout.write(\'nope\')"')
      expect(readHistory(name)).not.toContain(' name=never ')
    } finally {
      rmSync(planFile, { force: true })
      cleanScratch(name)
    }
  }, 90_000)

  it('sink family stability: a yieldStage re-acquire keeps owner.json.command on the original aggregate', async () => {
    // design §六: watchdog tiers off owner.command — a stage's `tsc -b …` would
    // reclassify to the hot typecheck tier (tHard=258s) and kill cold stages.
    const name = `sink-owner-${Date.now()}`
    cleanScratch(name)
    const env = baseEnv(name)
    const original = 'scripts/build.ts --scope typecheck'
    const lease = await enterHeavyIoGate(original, env, {
      declared: true,
      staged: true,
      ownerCommand: original,
    })
    // 代修（ask-json-toggle-1130 收口授权，2026-11-30）：返回类型含 undefined，
    // 本测试语义要求 lease 在场——缺失即响亮失败，不静默跳过。
    if (!lease) throw new Error('heavy-io-gate lease unavailable in gate env')
    try {
      await lease.yieldStage('tsc -b tsconfig.host.json')
      const owner = JSON.parse(readFileSync(join(lockDir(name), 'owner.json'), 'utf8')) as Record<string, unknown>
      expect(owner.command).toBe(original)
      expect(owner.staged).toBe(true)
    } finally {
      await lease.release()
      cleanScratch(name)
    }
  }, 30_000)

  it('build.ts pins ownerCommand at the gate entry so sink yields cannot drift the family', () => {
    const source = readFileSync(fileURLToPath(new URL('./build.ts', import.meta.url)), 'utf8')
    expect(source).toContain('ownerCommand: command')
  })

})

describe('heavy-io fair queue', () => {
  const entry = (entryId: string, streamId: string, seq: number): HeavyIoQueueEntry => ({
    entryId,
    streamId,
    pid: process.pid,
    seq,
    registeredAt: new Date().toISOString(),
    command: 'c',
  })

  it('elects the head round-robin across streams with FIFO inside a stream', () => {
    const entries = [entry('a1', 'A', 1), entry('b1', 'B', 2), entry('a2', 'A', 3)]
    // Nothing served yet → arrival order decides (FIFO).
    expect(pickQueueHead(entries, {})?.entryId).toBe('a1')
    // A just served → B's turn (rotation across streams).
    expect(pickQueueHead(entries, { A: 100 })?.entryId).toBe('b1')
    // Both served, A least recently → back to A. Real operation removes a1 at
    // acquire and re-registers A's next stage at the tail, so the pending set
    // is [b1, a2] — A's next stage (a2) wins on the older rotation stamp.
    const requeued = [entry('b1', 'B', 2), entry('a2', 'A', 3)]
    expect(pickQueueHead(requeued, { A: 100, B: 200 })?.entryId).toBe('a2')
    // A never-served stream (0) jumps ahead of any served stream: newcomers
    // cannot be starved by an old stream's rotation stamp either.
    expect(pickQueueHead([entry('c1', 'C', 9), entry('a1', 'A', 1)], { A: 100 })?.entryId).toBe('c1')
    expect(pickQueueHead([], {})).toBeUndefined()
  })

  it('registers, prunes dead-pid leftovers, and removes idempotently', async () => {
    const directory = `${lockDir('queue-unit')}.queue`
    await rm(directory, { recursive: true, force: true })
    try {
      const mine = await registerQueueEntry(directory, { streamId: 'pid-1', command: 'c' })
      expect(mine).toBeDefined()
      // A crashed waiter's registration must not block the head forever.
      await writeFile(join(directory, 'dead-entry.json'), JSON.stringify({
        entryId: 'dead-entry',
        streamId: 'pid-dead',
        pid: 2_147_480_000,
        seq: 1,
        registeredAt: new Date().toISOString(),
        command: 'dead',
      }))
      const listed = await listQueueEntries(directory)
      expect(listed.map(item => item.entryId)).toEqual([mine])
      expect(() => readFileSync(join(directory, 'dead-entry.json'))).toThrow()
      await markServed(directory, 'pid-1')
      expect((await readLastServed(directory))['pid-1']).toBeGreaterThan(0)
      await removeQueueEntry(directory, mine)
      expect(await listQueueEntries(directory)).toEqual([])
      await removeQueueEntry(directory, mine)
      expect(queueDirectory({}, '/tmp/lock')).toBe('/tmp/lock.queue')
      expect(queueDirectory({ DSH_HEAVY_IO_QUEUE_DIR: '/x/q' }, '/tmp/lock')).toBe('/x/q')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('heavy-io nudge', () => {
  it('nudges once for a broad undeclared command and still runs it to completion', async () => {
    const name = 'nudge-broad'
    cleanScratch(name)
    try {
      const result = runGate(['echo pnpm run build'], baseEnv(name))
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout.trim()).toBe('pnpm run build')
      expect(result.stderr).toContain('nudge')
      expect(result.stderr).toContain('advice only')
      const text = readHistory(name)
      expect(text).toMatch(/ nudge pid=\d+ reason=broad-undeclared cmd=echo pnpm run build/)
      // Not a refusal, not a kill: the job ran, the exit line is normal.
      expect(text).toContain(' acquire ')
      expect(text).not.toContain(' refused ')
      const die = readFileSync(diePath(name), 'utf8')
      expect(die).toMatch(/ exit pid=\d+ path=normal exitCode=0 /)
      expect(die).not.toContain(' path=killed ')
    } finally {
      cleanScratch(name)
    }
  }, 90_000)

  it('stays silent for a narrow undeclared command', async () => {
    const name = 'nudge-quiet'
    cleanScratch(name)
    try {
      const result = runGate(['node -e "process.stdout.write(\'quiet\')"'], baseEnv(name))
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(readHistory(name)).not.toContain(' nudge ')
      expect(result.stderr).not.toContain('nudge')
    } finally {
      cleanScratch(name)
    }
  }, 90_000)

  it('a waiter nudges an undeclared long holder without refusing or killing anyone', async () => {
    const name = 'nudge-timeout'
    cleanScratch(name)
    try {
      const env = baseEnv(name, { DSH_HEAVY_IO_NUDGE_MS: '500' })
      const holder = spawnGate(['node -e "setTimeout(()=>{},5000)"'], env)
      const holding = await waitFor(() => {
        try {
          readFileSync(join(lockDir(name), 'owner.json'), 'utf8')
          return true
        } catch {
          return false
        }
      }, 15_000)
      expect(holding).toBe(true)

      const waiter = spawnGate(['node -e "process.stdout.write(\'w\')"'], env)
      const nudged = await waitFor(() => readHistory(name).includes('reason=hold-timeout'), 15_000)
      expect(nudged).toBe(true)
      // The nudge names the holder; the holder is still running (no kill path).
      const nudgeLine = readHistory(name).split('\n').find(line => line.includes('reason=hold-timeout')) ?? ''
      expect(nudgeLine).toMatch(/ nudge pid=\d+ reason=hold-timeout holderPid=\d+ heldMs=\d+ cmd=node -e /)
      const holderPid = Number(/holderPid=(\d+)/.exec(nudgeLine)?.[1] ?? '0')
      const firstAcquire = readHistory(name).split('\n').find(line => line.includes(' acquire ')) ?? ''
      expect(Number(/pid=(\d+)/.exec(firstAcquire)?.[1] ?? '-1')).toBe(holderPid)
      expect(holder.child.exitCode).toBeNull()

      const [holderResult, waiterResult] = await Promise.all([holder.done, waiter.done])
      // 任务照常完成： holder finishes its full run, waiter then acquires and runs.
      expect(holderResult.code).toBe(0)
      expect(waiterResult.code).toBe(0)
      const text = readHistory(name)
      expect(text).not.toContain(' refused ')
      expect((text.match(/ acquire /g) ?? []).length).toBe(2)
    } finally {
      cleanScratch(name)
    }
  }, 90_000)

  it('a declared single-quantum (empty stages) silences the nudge', async () => {
    const name = 'nudge-declared'
    const table = writeStageTable(name, [{
      id: 'broad-but-declared',
      pattern: '^echo pnpm run build$',
      stages: [],
      note: 'single quantum',
    }])
    cleanScratch(name)
    try {
      const result = runGate(['echo pnpm run build'], baseEnv(name, { DSH_HEAVY_IO_STAGES_FILE: table }))
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      const text = readHistory(name)
      expect(text).toContain(' acquire ')
      expect(text).not.toContain(' nudge ')
      expect(result.stderr).not.toContain('nudge')
    } finally {
      rmSync(table, { force: true })
      cleanScratch(name)
    }
  }, 90_000)

  it('classifies broad vs narrow command shapes (pure function)', () => {
    expect(isBroadCommand('tsx scripts/build.ts')).toBe(true)
    expect(isBroadCommand('pnpm run build')).toBe(true)
    expect(isBroadCommand('npm run typecheck')).toBe(true)
    expect(isBroadCommand('pnpm run lint')).toBe(true)
    expect(isBroadCommand('tsx scripts/run-oxlint.ts .')).toBe(true)
    expect(isBroadCommand('pnpm run build:native-system && vitest run')).toBe(true)
    // Scoped/profiled forms are family quanta, not broad.
    expect(isBroadCommand('tsx scripts/build.ts --scope typecheck')).toBe(false)
    expect(isBroadCommand('tsx scripts/build.ts --profile official')).toBe(false)
    // Targeted work stays narrow.
    expect(isBroadCommand('node -e "1"')).toBe(false)
    expect(isBroadCommand('vitest run packages/api/foo/tests/foo.spec.ts')).toBe(false)
    expect(isBroadCommand('pnpm run build:lib:host')).toBe(false)
  })

  it('parses leading --stage-plan flags and keeps argv join semantics', () => {
    expect(parseGateArgv(['echo', 'alpha', 'beta'])).toEqual({ command: 'echo alpha beta' })
    expect(parseGateArgv(['--stage-plan', 'p.json', 'echo', 'x'])).toEqual({ command: 'echo x', stagePlanFile: 'p.json' })
    expect(() => parseGateArgv(['--stage-plan'])).toThrow('requires a file path')
  })
})

describe('heavy-io stage hooks (run-gates)', () => {
  function nodeGate(id: string, needs: string[] = []): Gate {
    return {
      id,
      label: `spec ${id}`,
      displayCommand: `node -e ${id}`,
      command: process.execPath,
      args: ['-e', ''],
      needs,
      env: {},
    }
  }

  it('fires beforeGate once per gate at single-worker boundaries and refuses parallel hooks', async () => {
    const savedDie = process.env.DSH_HEAVY_IO_DIELOG
    const savedConcurrency = process.env.DSH_GATE_CONCURRENCY
    process.env.DSH_HEAVY_IO_DIELOG = scratchPath('die-runaggregate.log')
    delete process.env.DSH_GATE_CONCURRENCY
    try {
      const seen: string[] = []
      const code = await runAggregate(
        'spec-stage-hooks',
        [nodeGate('g1'), nodeGate('g2', ['g1'])],
        { workers: 1, source: 'spec' },
        { beforeGate: async (gate) => { seen.push(gate.id) } },
      )
      expect(code).toBe(0)
      expect(seen).toEqual(['g1', 'g2'])
      // Safety guard: yielding hooks with parallel workers must refuse loudly
      // (a stage boundary is only quiescent when one gate runs at a time).
      await expect(runAggregate(
        'spec-stage-hooks-parallel',
        [nodeGate('p1'), nodeGate('p2')],
        { workers: 2, source: 'spec' },
        { beforeGate: async () => {} },
      )).rejects.toThrow('single worker')
    } finally {
      if (savedDie === undefined) delete process.env.DSH_HEAVY_IO_DIELOG
      else process.env.DSH_HEAVY_IO_DIELOG = savedDie
      if (savedConcurrency === undefined) delete process.env.DSH_GATE_CONCURRENCY
      else process.env.DSH_GATE_CONCURRENCY = savedConcurrency
      rmSync(scratchPath('die-runaggregate.log'), { force: true })
    }
  }, 90_000)
})

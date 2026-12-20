/**
 * P2 时间片预算轮转（heavy-io-timeslice-1220 判据 4）。
 *
 * 两件事在这里钉死：
 *  ① **按 N 预算让位，而非按片让位**——持闸者预算内连跑多个分片（阶段边界
 *     不回队），累计到预算才 release → 回队尾；预算=0 即退回按片轮转（旧语义
 *     本体在 heavy-io-stage.spec.ts，其 baseEnv 已钉 budget=0，断言零改）；
 *  ② **票粒度**——`DSH_HEAVY_IO_STREAM` 注入的任务 ID 生效，pid 仅兜底
 *     （观察面 = P1 计量 JSONL 的 streamId 字段）。
 *
 * 用例刻意不靠墙钟精度断言：只数 acquire/release 次序与计量行，时间只作
 * 「预算内不放锁」的必要条件（预算给到 10s，分片各 300ms，余量 10 倍）。
 */
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const tsxCli = join(repositoryRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const gateScript = join(repositoryRoot, 'scripts', 'heavy-io-gate.ts')

interface Scratch {
  readonly dir: string
  readonly lock: string
  readonly history: string
  readonly metrics: string
}

function scratch(name: string): Scratch {
  const dir = mkdtempSync(join(tmpdir(), `timeslice-rotate-${name}-`))
  return {
    dir,
    lock: join(dir, 'lock'),
    history: join(dir, 'history.log'),
    metrics: join(dir, 'timeslice.jsonl'),
  }
}

function envFor(s: Scratch, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...process.env,
    NO_COLOR: '1',
    CI: 'false',
    DSH_HEAVY_IO_HELD: '',
    DSH_HEAVY_IO_LOCK_DIR: s.lock,
    DSH_HEAVY_IO_HISTORY: s.history,
    DSH_HEAVY_IO_DIELOG: join(s.dir, 'die.log'),
    DSH_KILL_AUDIT_LOG: join(s.dir, 'kill-audit.log'),
    DSH_HEAVY_IO_FLOOR_MB: '0',
    DSH_HEAVY_IO_POLL_MS: '50',
    DSH_FULLCHECK_TICKET: join(s.dir, 'no-ticket.json'),
    DSH_HEAVY_IO_STAGES_FILE: join(s.dir, 'no-table.json'),
    DSH_HEAVY_IO_FREEZE_STATE: join(s.dir, 'no-hibernate'),
    // 票粒度隔离（P2 §3.2 三级回退）：本套夹具要么显式注入 STREAM、要么断言
    // pid 兜底——运行器若自带 DSH_SESSION_ID 会顶到第二级，空串按未设处理。
    DSH_SESSION_ID: '',
    ...extra,
  }
}

interface SpawnedGate {
  readonly child: ChildProcess
  readonly done: Promise<{ code: number | null; stdout: string; stderr: string }>
}

function spawnGate(args: readonly string[], env: Record<string, string>): SpawnedGate {
  const child = spawn(process.execPath, [tsxCli, gateScript, ...args], { cwd: repositoryRoot, env })
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((finish) => {
    child.on('close', (code) => { finish({ code, stdout, stderr }) })
  })
  return { child, done }
}

function runGate(args: readonly string[], env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [tsxCli, gateScript, ...args], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env,
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

async function sleep(ms: number): Promise<void> {
  await new Promise(done => setTimeout(done, ms))
}

function readHistory(s: Scratch): string {
  try {
    return readFileSync(s.history, 'utf8')
  } catch {
    return ''
  }
}

function events(s: Scratch): string[] {
  return readHistory(s).split('\n').filter(line => line !== '').map(line => line.split(' ')[1] ?? '')
}

function acquireCmds(s: Scratch): string[] {
  return readHistory(s).split('\n')
    .filter(line => line.includes(' acquire '))
    .map((line) => {
      const marker = line.indexOf(' cmd=')
      return marker >= 0 ? line.slice(marker + 5) : ''
    })
}

function readMetrics(s: Scratch): Record<string, unknown>[] {
  try {
    return readFileSync(s.metrics, 'utf8')
      .split('\n')
      .filter(line => line.trim() !== '')
      .map(line => JSON.parse(line) as Record<string, unknown>)
  } catch {
    return []
  }
}

function writeStagePlan(s: Scratch, stages: unknown): string {
  const path = join(s.dir, 'plan.json')
  writeFileSync(path, JSON.stringify({ stages }), 'utf8')
  return path
}

const stage = (name: string, ms: number): Record<string, string> => ({
  name,
  cmd: `node -e "setTimeout(()=>{},${String(ms)})"`,
})

describe('P2 时间片预算轮转（按 N 让位，不按片让位）', () => {
  it('预算内：三个分片连跑，全程 1 次 acquire / 1 次 release（不回队）', async () => {
    const s = scratch('keep')
    const plan = writeStagePlan(s, [stage('a', 300), stage('b', 300), stage('c', 300)])
    try {
      const chain = spawnGate(
        ['--stage-plan', plan, 'node -e "process.stdout.write(\'orig\')"'],
        envFor(s, { DSH_HEAVY_IO_TIMESLICE_BUDGET_MS: '10000' }),
      )
      const result = await chain.done
      expect(result.code).toBe(0)

      const order = events(s)
      expect(order.filter(e => e === 'acquire')).toHaveLength(1)
      expect(order.filter(e => e === 'release')).toHaveLength(1)
      // 三片都跑了（stage 观察行在场），只是没有在段间放锁。
      expect(readHistory(s).match(/ stage pid=\d+ name=/g) ?? []).toHaveLength(3)
      // 计量：三片各一条（P1 ①），全 done。
      const shards = readMetrics(s).filter(record => record.kind === 'shard')
      expect(shards).toHaveLength(3)
      expect(shards.every(record => record.ending === 'done')).toBe(true)
    } finally {
      rmSync(s.dir, { recursive: true, force: true })
    }
  })

  it('预算=0：退回按片轮转（每段回队 → 三次 acquire），与 stage 回归夹具同义', async () => {
    const s = scratch('perchip')
    const plan = writeStagePlan(s, [stage('a', 120), stage('b', 120), stage('c', 120)])
    try {
      const chain = spawnGate(
        ['--stage-plan', plan, 'node -e "process.stdout.write(\'orig\')"'],
        envFor(s, { DSH_HEAVY_IO_TIMESLICE_BUDGET_MS: '0' }),
      )
      const result = await chain.done
      expect(result.code).toBe(0)
      expect(events(s).filter(e => e === 'acquire')).toHaveLength(3)
      expect(events(s).filter(e => e === 'release')).toHaveLength(3)
    } finally {
      rmSync(s.dir, { recursive: true, force: true })
    }
  })

  it('两流同队：外流只能在预算用尽（整链收口）后插入，不被按片踢回队尾', async () => {
    const s = scratch('two-streams')
    const plan = writeStagePlan(s, [stage('a', 400), stage('b', 400)])
    try {
      const chain = spawnGate(
        ['--stage-plan', plan, 'node -e "process.stdout.write(\'orig\')"'],
        envFor(s, { DSH_HEAVY_IO_TIMESLICE_BUDGET_MS: '10000' }),
      )
      // 外流在第一片持闸期间入场排队。
      await sleep(250)
      const outsider = spawnGate(['node -e "process.stdout.write(\'outsider\')"'], envFor(s))
      const [chainResult, outsiderResult] = await Promise.all([chain.done, outsider.done])
      expect(chainResult.code).toBe(0)
      expect(outsiderResult.code).toBe(0)

      // 按预算让位 = 整链 1 次 acquire，外流排在其 release 之后；
      // 按片让位（旧行为）则会插进两片之间 → acquire 变 3 条且外流在中间。
      const acquires = acquireCmds(s)
      expect(acquires).toHaveLength(2)
      expect(acquires[0]).toContain('setTimeout')
      expect(acquires[1]).toContain('outsider')
      const order = events(s)
      expect(order.indexOf('release')).toBeGreaterThan(-1)
      expect(order.lastIndexOf('acquire')).toBeGreaterThan(order.indexOf('release'))
    } finally {
      rmSync(s.dir, { recursive: true, force: true })
    }
  })
})

describe('P2 票粒度（任务 ID 注入，pid 兜底）', () => {
  it('DSH_HEAVY_IO_STREAM 注入任务 ID → 计量行 streamId 生效', () => {
    const s = scratch('stream-env')
    try {
      mkdirSync(s.dir, { recursive: true })
      const result = runGate(
        ['node -e "process.stdout.write(\'x\')"'],
        envFor(s, { DSH_HEAVY_IO_STREAM: 'task-alpha-1220' }),
      )
      expect(result.status).toBe(0)
      const shards = readMetrics(s).filter(record => record.kind === 'shard')
      expect(shards.length).toBeGreaterThan(0)
      expect(shards[0]?.streamId).toBe('task-alpha-1220')
      const waits = readMetrics(s).filter(record => record.kind === 'wait')
      expect(waits[0]?.streamId).toBe('task-alpha-1220')
    } finally {
      rmSync(s.dir, { recursive: true, force: true })
    }
  })

  it('未注入时 pid 兜底（pid-<n> 形）', () => {
    const s = scratch('stream-pid')
    try {
      const result = runGate(['node -e "process.stdout.write(\'x\')"'], envFor(s))
      expect(result.status).toBe(0)
      const shards = readMetrics(s).filter(record => record.kind === 'shard')
      expect(shards.length).toBeGreaterThan(0)
      expect(String(shards[0]?.streamId)).toMatch(/^pid-\d+$/)
    } finally {
      rmSync(s.dir, { recursive: true, force: true })
    }
  })

  it('DSH_SESSION_ID 作第二级回退（会话即票），空串按未设仍落 pid 兜底', () => {
    const s = scratch('stream-session')
    try {
      const withSession = runGate(
        ['node -e "process.stdout.write(\'x\')"'],
        envFor(s, { DSH_SESSION_ID: 'sess-ticket-9' }),
      )
      expect(withSession.status).toBe(0)
      const shards = readMetrics(s).filter(record => record.kind === 'shard')
      expect(shards.length).toBeGreaterThan(0)
      expect(shards[0]?.streamId).toBe('sess-ticket-9')
    } finally {
      rmSync(s.dir, { recursive: true, force: true })
    }

    const empty = scratch('stream-session-empty')
    try {
      const result = runGate(['node -e "process.stdout.write(\'x\')"'], envFor(empty, { DSH_SESSION_ID: '' }))
      expect(result.status).toBe(0)
      const shards = readMetrics(empty).filter(record => record.kind === 'shard')
      expect(shards.length).toBeGreaterThan(0)
      expect(String(shards[0]?.streamId)).toMatch(/^pid-\d+$/)
    } finally {
      rmSync(empty.dir, { recursive: true, force: true })
    }
  })
})

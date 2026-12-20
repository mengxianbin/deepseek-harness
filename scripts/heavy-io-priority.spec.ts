/**
 * P4 欠构建产物腿插队（heavy-io-timeslice-1220 判据 5，D1=A 推翻「无优先级插队」）。
 *
 * 两层各钉一件事：
 *  ① **单元 `electHead`** —— 优先层只在优先项在队且它不是公平头名时替换答案，
 *     并如实报出绕过了谁（`jump.bypassed` / `jump.fairEntryId`）；无谓词时与
 *     `pickQueueHead` 逐字等价（heavy-io-stage-split-1129 轮转语义零改）。
 *  ② **集成闸侧留痕** —— 排队中存在 `build:artifacts` 命令时它先拿锁，且胜出方
 *     在 history 记一条 ` jump `（reason=欠构建产物腿）；不存在优先项时**零** jump
 *     行（无未留痕的优先通道 = `#passthrough-audit-1124` 口径）。
 *
 * 夹具与 heavy-io-stage.spec.ts 同族：每例独立 lock/queue/history（队列由 lock 目录
 * 派生，绝不共享机器队列），stage 表钉不存在路径，budget=0（按片轮转语义，P2 另钉）。
 * 持闸者用「哨兵文件」放行，不靠墙钟：两个等待者登记入队后才写哨兵，顺序确定。
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { electHead, isPriorityArtifactsCommand } from './heavy-io-queue.ts'
import type { HeavyIoQueueEntry } from './heavy-io-queue.ts'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const tsxCli = join(repositoryRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const gateScript = join(repositoryRoot, 'scripts', 'heavy-io-gate.ts')

// ---------------------------------------------------------------- ① 单元 electHead

function entry(overrides: Partial<HeavyIoQueueEntry>): HeavyIoQueueEntry {
  return {
    entryId: 'e-ordinary',
    streamId: 'stream-a',
    pid: process.pid,
    seq: 1,
    registeredAt: '2026-12-21T00:00:00.000Z',
    command: 'node -e "process.stdout.write(\'ordinary\')"',
    ...overrides,
  }
}

const ordinary = entry({})
const artifacts = entry({
  entryId: 'e-artifacts',
  streamId: 'stream-b',
  seq: 2,
  command: 'pnpm run build:artifacts && pnpm run build:check-split',
})
// Fair rotation picks stream-b here (a served less recently than b) → 与优先项同向。
const fairPrefersArtifacts: Record<string, number> = { 'stream-a': 100, 'stream-b': 0 }
// Fair rotation picks stream-a → 与优先项反向（插队面）。
const fairPrefersOrdinary: Record<string, number> = { 'stream-a': 0, 'stream-b': 100 }

describe('P4 单元：electHead / isPriorityArtifactsCommand', () => {
  it('口径 = 命令含 build:artifacts（executor 两腿合一过闸，如实整条插队）', () => {
    expect(isPriorityArtifactsCommand('pnpm run build:artifacts && pnpm run build:check-split')).toBe(true)
    expect(isPriorityArtifactsCommand('tsx scripts/build.ts --scope artifacts')).toBe(false)
    expect(isPriorityArtifactsCommand('pnpm exec vitest run scripts/heavy-io-gate.spec.ts')).toBe(false)
  })

  it('无谓词 = pickQueueHead 原样（轮转语义零改），且无 jump 账', () => {
    const result = electHead([ordinary, artifacts], fairPrefersOrdinary)
    expect(result.head?.entryId).toBe(ordinary.entryId)
    expect(result.jump).toBeUndefined()
  })

  it('优先项在队但公平头名是别人 → 优先项得头 + jump 报出绕过者', () => {
    const result = electHead([ordinary, artifacts], fairPrefersOrdinary, entry2 => isPriorityArtifactsCommand(entry2.command))
    expect(result.head?.entryId).toBe(artifacts.entryId)
    expect(result.jump).toEqual({ bypassed: 1, fairEntryId: ordinary.entryId })
  })

  it('优先项本来就是公平头名 → 不算插队，无 jump 账', () => {
    const result = electHead([ordinary, artifacts], fairPrefersArtifacts, entry2 => isPriorityArtifactsCommand(entry2.command))
    expect(result.head?.entryId).toBe(artifacts.entryId)
    expect(result.jump).toBeUndefined()
  })

  it('队里没有优先项 → 公平头名原样，无 jump 账', () => {
    const other = entry({ entryId: 'e-other', streamId: 'stream-b', seq: 2 })
    const result = electHead([ordinary, other], fairPrefersOrdinary, entry2 => isPriorityArtifactsCommand(entry2.command))
    expect(result.head?.entryId).toBe(ordinary.entryId)
    expect(result.jump).toBeUndefined()
  })

  it('多个优先项 → 取最早到的（seq 升序），bypassed 只数更早的活项', () => {
    const later = entry({
      entryId: 'e-artifacts-2',
      streamId: 'stream-c',
      seq: 3,
      command: 'node -e "build:artifacts-later"',
    })
    const result = electHead([ordinary, artifacts, later], { 'stream-a': 0 }, entry2 => isPriorityArtifactsCommand(entry2.command))
    expect(result.head?.entryId).toBe(artifacts.entryId)
    expect(result.jump).toEqual({ bypassed: 1, fairEntryId: ordinary.entryId })
  })

  it('空队 → 头名 undefined（无谓词与带谓词一致）', () => {
    expect(electHead([], {}).head).toBeUndefined()
    expect(electHead([], {}, entry2 => isPriorityArtifactsCommand(entry2.command)).head).toBeUndefined()
    expect(electHead([], {}, entry2 => isPriorityArtifactsCommand(entry2.command)).jump).toBeUndefined()
  })
})

// ---------------------------------------------------------------- ② 集成闸侧留痕

interface Scratch {
  readonly dir: string
  readonly lock: string
  readonly history: string
  readonly queue: string
  readonly flag: string
}

function scratch(name: string): Scratch {
  const dir = mkdtempSync(join(tmpdir(), `heavy-io-priority-${name}-`))
  return {
    dir,
    lock: join(dir, 'lock'),
    history: join(dir, 'history.log'),
    queue: `${join(dir, 'lock')}.queue`,
    flag: join(dir, 'release.flag').replace(/\\/g, '/'),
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
    // 档1 信号钉死在夹具目录内（默认 = history 旁，本就隔离；显式写死防漂移）。
    DSH_HEAVY_IO_TIER1: join(s.dir, 'no-tier1-signal'),
    // P1 计量三文件钉进夹具：绝不把合成时长写进真实 ≥7 天分布（判据③ 原料）。
    DSH_TIMESLICE_METRICS: join(s.dir, 'timeslice.jsonl'),
    DSH_TIMESLICE_TASKS: join(s.dir, 'timeslice-tasks.json'),
    DSH_ALERT_INBOX: join(s.dir, 'alert-inbox.jsonl'),
    // 按片轮转语义（P2 预算轮转由 heavy-io-timeslice-rotate.spec.ts 另钉）。
    DSH_HEAVY_IO_TIMESLICE_BUDGET_MS: '0',
    // 票粒度隔离：夹具按 pid 分流，运行器自带会话 ID 不得顶到第二级。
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

async function sleep(ms: number): Promise<void> {
  await new Promise(done => setTimeout(done, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(50)
  }
  return predicate()
}

function readHistory(s: Scratch): string {
  try {
    return readFileSync(s.history, 'utf8')
  } catch {
    return ''
  }
}

function acquireCmds(s: Scratch): string[] {
  return readHistory(s).split('\n')
    .filter(line => line.includes(' acquire '))
    .map((line) => {
      const marker = line.indexOf(' cmd=')
      return marker >= 0 ? line.slice(marker + 5) : ''
    })
}

function queueCount(s: Scratch): number {
  try {
    return readdirSync(s.queue).filter(name => name.endsWith('.json')).length
  } catch {
    return 0
  }
}

function holderIsHolding(s: Scratch): boolean {
  try {
    return JSON.parse(readFileSync(join(s.lock, 'owner.json'), 'utf8')) !== undefined
  } catch {
    return false
  }
}

/**
 * 持闸者命令：等到哨兵文件出现才退出（上限 60s 兜底），放行不靠墙钟。
 * @param s - 夹具。
 * @returns the gated command string (asserted verbatim in acquire order).
 */
function holderCommand(s: Scratch): string {
  return `node -e "const fs=require('fs');const p='${s.flag}';const end=Date.now()+60000;(function w(){if(fs.existsSync(p)||Date.now()>end)return;setTimeout(w,100)})()"`
}

function spawnHolder(s: Scratch): SpawnedGate {
  return spawnGate([holderCommand(s)], envFor(s))
}

function cleanScratch(s: Scratch): void {
  rmSync(s.dir, { recursive: true, force: true })
}

describe('P4 集成：欠构建产物腿插队 + jump 留痕（判据 5）', () => {
  it('普通项先登记、产物项后到 → 产物项跳过它先拿锁，history 恰一条 jump', async () => {
    const s = scratch('jump')
    const ordinaryCmd = 'node -e "process.stdout.write(\'ordinary\')"'
    const artifactsCmd = 'node -e "process.stdout.write(\'build:artifacts\')"'
    cleanScratch(s)
    try {
      const holder = spawnHolder(s)
      expect(await waitFor(() => holderIsHolding(s), 30_000)).toBe(true)

      // 先登记普通项（seq 更早 = 公平头名），确认入队后再放产物项进来。
      const ordinaryWaiter = spawnGate([ordinaryCmd], envFor(s))
      expect(await waitFor(() => queueCount(s) === 1, 30_000)).toBe(true)
      const artifactsWaiter = spawnGate([artifactsCmd], envFor(s))
      expect(await waitFor(() => queueCount(s) === 2, 30_000)).toBe(true)

      // 两名等待者都已入队 → 放行持闸者，插队面在确定状态下展开。
      writeFileSync(s.flag, 'go\n', 'utf8')
      const results = await Promise.all([holder.done, ordinaryWaiter.done, artifactsWaiter.done])
      for (const result of results) expect(result.code).toBe(0)

      // 插队：产物项先于更早登记的普通项拿锁（持闸者最先）。
      expect(acquireCmds(s)).toEqual([holderCommand(s), artifactsCmd, ordinaryCmd])
      const jumpLines = readHistory(s).split('\n').filter(line => line.includes(' jump '))
      expect(jumpLines).toHaveLength(1)
      expect(jumpLines[0]).toContain('reason=欠构建产物腿')
      expect(jumpLines[0]).toContain('bypassed=1')
      expect(jumpLines[0]).toContain(`cmd=${artifactsCmd}`)
      // 留痕先于放行：jump 行落在产物项 acquire **之前**（行号对行号，审计可对齐）。
      const lines = readHistory(s).split('\n')
      const jumpLine = lines.findIndex(line => line.includes(' jump '))
      const artifactsAcquireLine = lines.findIndex(
        line => line.includes(' acquire ') && line.endsWith(`cmd=${artifactsCmd}`),
      )
      expect(jumpLine).toBeGreaterThanOrEqual(0)
      expect(artifactsAcquireLine).toBeGreaterThanOrEqual(0)
      expect(jumpLine).toBeLessThan(artifactsAcquireLine)
    } finally {
      cleanScratch(s)
    }
  }, 120_000)

  it('队里没有优先项 → 公平轮转照旧，history 零 jump 行', async () => {
    const s = scratch('no-jump')
    const firstCmd = 'node -e "process.stdout.write(\'first\')"'
    const secondCmd = 'node -e "process.stdout.write(\'second\')"'
    cleanScratch(s)
    try {
      const holder = spawnHolder(s)
      expect(await waitFor(() => holderIsHolding(s), 30_000)).toBe(true)

      const firstWaiter = spawnGate([firstCmd], envFor(s))
      expect(await waitFor(() => queueCount(s) === 1, 30_000)).toBe(true)
      const secondWaiter = spawnGate([secondCmd], envFor(s))
      expect(await waitFor(() => queueCount(s) === 2, 30_000)).toBe(true)

      writeFileSync(s.flag, 'go\n', 'utf8')
      const results = await Promise.all([holder.done, firstWaiter.done, secondWaiter.done])
      for (const result of results) expect(result.code).toBe(0)

      // 先到先得（同夹具、无 lastServed → 公平头名 = 更早登记者）。
      expect(acquireCmds(s)).toEqual([holderCommand(s), firstCmd, secondCmd])
      expect(readHistory(s)).not.toContain(' jump ')
    } finally {
      cleanScratch(s)
    }
  }, 120_000)
})

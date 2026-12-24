/**
 * P4 欠构建产物腿插队（heavy-io-timeslice-1220 判据 5，D1=A 推翻「无优先级插队」；
 * heavyio-priority-ticket-1223 把谓词从「认命令字面」改成「认身份票」）。
 *
 * 两层各钉一件事：
 *  ① **单元 `electHead`** —— 优先层只在优先项在队且它不是公平头名时替换答案，
 *     并如实报出绕过了谁（`jump.bypassed` / `jump.fairEntryId`）；无谓词时与
 *     `pickQueueHead` 逐字等价（heavy-io-stage-split-1129 轮转语义零改）。
 *     **优先类 = entry 带票（`DSH_HEAVY_IO_STREAM` 在场）**，命令字面不参与判定：
 *     持票的 `scripts/build.ts --scope shard` 与 `pnpm build` 两条腿选为 head、
 *     **无票同字面不选中**。改前口径 = `cmd.includes('build:artifacts')`，入口改造
 *     （`58481fc2c9` 改 `DEFAULT_BUILD_COMMAND`）后打空：全史
 *     `waiting|acquire.*build:artifacts &&` = 0 条、`jump` = 0 条。
 *  ② **集成闸侧留痕** —— 持票等待者先于更早登记的无票等待者拿锁，且胜出方在
 *     history 记一条 ` jump `（reason=欠构建产物腿）；**同一字面但无票**时零 jump
 *     行（无未留痕的优先通道 = `#passthrough-audit-1124` 口径）。
 *
 * 票只由 executor 注入（`auto-build-exec.ts` 自建腿 + linked 腿各一次，常量
 * `AUTO_BUILD_STREAM_TICKET`）；夹具里普通腿显式清空该变量，防宿主环境带票污染对照。
 *
 * 夹具与 heavy-io-stage.spec.ts 同族：每例独立 lock/queue/history（队列由 lock 目录
 * 派生，绝不共享机器队列），stage 表钉不存在路径，budget=0（按片轮转语义，P2 另钉）。
 * 持闸者用「哨兵文件」放行，不靠墙钟：两个等待者登记入队后才写哨兵，顺序确定。
 *
 * 载荷注记（2026-12-24 实读）：改前全量基线里本 spec 集成例在满载机上红过一次
 * （`waitFor(queueCount === 2, 30s)` 超时 → `9 tests | 1 failed`），故入队等待
 * 放宽到 60s、用例超时提到 240s —— **只放宽等待窗口，不弱化任何断言**。
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { electHead, isPriorityTicketedEntry } from './heavy-io-queue.ts'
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
/** 持票的自建腿字面（artifacts 腿分片形态 `build.ts --scope shard`）。 */
const ticketedShard = entry({
  entryId: 'e-shard',
  streamId: 'stream-b',
  seq: 2,
  command: 'tsx scripts/build.ts --scope shard',
  ticket: 'auto-build-exec',
})
/** 持票的 linked 欠建腿字面（`pnpm build`）。 */
const ticketedLinked = entry({
  entryId: 'e-linked',
  streamId: 'stream-c',
  seq: 3,
  command: 'pnpm build',
  ticket: 'auto-build-exec',
})
/** 与 `ticketedShard` **逐字同字面**、只是没票 —— 「无票同字面不选中」的反例。 */
const unticketedShard = entry({
  entryId: 'e-shard-noticket',
  streamId: 'stream-b',
  seq: 2,
  command: 'tsx scripts/build.ts --scope shard',
})
// Fair rotation picks stream-b here (a served less recently than b) → 与优先项同向。
const fairPrefersArtifacts: Record<string, number> = { 'stream-a': 100, 'stream-b': 0 }
// Fair rotation picks stream-a → 与优先项反向（插队面）。
const fairPrefersOrdinary: Record<string, number> = { 'stream-a': 0, 'stream-b': 100 }

describe('P4 单元：electHead / isPriorityTicketedEntry（认票不认字面）', () => {
  it('认票口径：entry 带票即优先类，命令字面不参与判定', () => {
    // 持票 + 自建腿字面 → 优先类。
    expect(isPriorityTicketedEntry(ticketedShard)).toBe(true)
    // 持票 + linked 腿字面 → 优先类。
    expect(isPriorityTicketedEntry(ticketedLinked)).toBe(true)
    // **无票 + 同一字面** → 不是优先类（本单修的打空面）。
    expect(isPriorityTicketedEntry(unticketedShard)).toBe(false)
    // 字面含 build:artifacts 但没票 → 也不是优先类（旧字面谓词已下岗）。
    expect(isPriorityTicketedEntry(entry({
      command: 'pnpm run build:artifacts && pnpm run build:check-split',
    }))).toBe(false)
    // 持票 + 非构建字面 → 仍是优先类（票是唯一凭据；票只由 executor 两条构建腿注入）。
    expect(isPriorityTicketedEntry(entry({
      ticket: 'auto-build-exec',
      command: 'node -e "process.stdout.write(\'probe\')"',
    }))).toBe(true)
    // 空串票 = 无票（与 resolveStreamId「绝不产生空票」同口径）。
    expect(isPriorityTicketedEntry(entry({ ticket: '' }))).toBe(false)
  })

  it('持票 scripts/build.ts --scope shard 腿被 electHead 选为 head（公平头名是别人 → 插队 + jump 账）', () => {
    const result = electHead([ordinary, ticketedShard], fairPrefersOrdinary, isPriorityTicketedEntry)
    expect(result.head?.entryId).toBe(ticketedShard.entryId)
    expect(result.jump).toEqual({ bypassed: 1, fairEntryId: ordinary.entryId })
  })

  it('持票 pnpm build 腿（linked 欠建腿）被 electHead 选为 head', () => {
    const result = electHead([ordinary, ticketedLinked], fairPrefersOrdinary, isPriorityTicketedEntry)
    expect(result.head?.entryId).toBe(ticketedLinked.entryId)
    expect(result.jump).toEqual({ bypassed: 1, fairEntryId: ordinary.entryId })
  })

  it('无票同字面不选中：公平头名原样、零 jump 账', () => {
    const result = electHead([ordinary, unticketedShard], fairPrefersOrdinary, isPriorityTicketedEntry)
    expect(result.head?.entryId).toBe(ordinary.entryId)
    expect(result.jump).toBeUndefined()
  })

  it('无谓词 = pickQueueHead 原样（轮转语义零改），且无 jump 账', () => {
    const result = electHead([ordinary, ticketedShard], fairPrefersOrdinary)
    expect(result.head?.entryId).toBe(ordinary.entryId)
    expect(result.jump).toBeUndefined()
  })

  it('持票项本来就是公平头名 → 不算插队，无 jump 账', () => {
    const result = electHead([ordinary, ticketedShard], fairPrefersArtifacts, isPriorityTicketedEntry)
    expect(result.head?.entryId).toBe(ticketedShard.entryId)
    expect(result.jump).toBeUndefined()
  })

  it('队里没有持票项 → 公平头名原样，无 jump 账', () => {
    const other = entry({ entryId: 'e-other', streamId: 'stream-b', seq: 2 })
    const result = electHead([ordinary, other], fairPrefersOrdinary, isPriorityTicketedEntry)
    expect(result.head?.entryId).toBe(ordinary.entryId)
    expect(result.jump).toBeUndefined()
  })

  it('多个持票项 → 取最早到的（seq 升序），bypassed 只数更早的活项', () => {
    const later = entry({
      entryId: 'e-later',
      streamId: 'stream-d',
      seq: 4,
      ticket: 'auto-build-exec',
      command: 'node -e "process.stdout.write(\'later\')"',
    })
    const result = electHead([ordinary, ticketedShard, later], { 'stream-a': 0 }, isPriorityTicketedEntry)
    expect(result.head?.entryId).toBe(ticketedShard.entryId)
    expect(result.jump).toEqual({ bypassed: 1, fairEntryId: ordinary.entryId })
  })

  it('空队 → 头名 undefined（无谓词与带谓词一致）', () => {
    expect(electHead([], {}).head).toBeUndefined()
    expect(electHead([], {}, isPriorityTicketedEntry).head).toBeUndefined()
    expect(electHead([], {}, isPriorityTicketedEntry).jump).toBeUndefined()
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
    // 票面隔离（heavyio-priority-ticket-1223）：普通腿显式清空 —— 空串 = 未设，
    // 防宿主/执行器环境带票把无票对照腿污染成优先类。
    DSH_HEAVY_IO_STREAM: '',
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

describe('P4 集成：持票腿插队 + jump 留痕（判据 5）', () => {
  it('普通项先登记、持票项后到 → 持票项跳过它先拿锁，history 恰一条 jump', async () => {
    const s = scratch('jump')
    const ordinaryCmd = 'node -e "process.stdout.write(\'ordinary\')"'
    // 持票腿命令**不含任何 build 字面**：插队只可能来自票，不是字面命中。
    const ticketedCmd = 'node -e "process.stdout.write(\'shard-leg\')"'
    cleanScratch(s)
    try {
      const holder = spawnHolder(s)
      expect(await waitFor(() => holderIsHolding(s), 60_000)).toBe(true)

      // 先登记普通项（seq 更早 = 公平头名），确认入队后再放持票项进来。
      const ordinaryWaiter = spawnGate([ordinaryCmd], envFor(s))
      expect(await waitFor(() => queueCount(s) === 1, 60_000)).toBe(true)
      const ticketedWaiter = spawnGate([ticketedCmd], envFor(s, { DSH_HEAVY_IO_STREAM: 'auto-build-exec' }))
      expect(await waitFor(() => queueCount(s) === 2, 60_000)).toBe(true)

      // 两名等待者都已入队 → 放行持闸者，插队面在确定状态下展开。
      writeFileSync(s.flag, 'go\n', 'utf8')
      const results = await Promise.all([holder.done, ordinaryWaiter.done, ticketedWaiter.done])
      for (const result of results) expect(result.code).toBe(0)

      // 插队：持票项先于更早登记的普通项拿锁（持闸者最先）。
      expect(acquireCmds(s)).toEqual([holderCommand(s), ticketedCmd, ordinaryCmd])
      const jumpLines = readHistory(s).split('\n').filter(line => line.includes(' jump '))
      expect(jumpLines).toHaveLength(1)
      expect(jumpLines[0]).toContain('reason=欠构建产物腿')
      expect(jumpLines[0]).toContain('bypassed=1')
      expect(jumpLines[0]).toContain(`cmd=${ticketedCmd}`)
      // 留痕先于放行：jump 行落在持票项 acquire **之前**（行号对行号，审计可对齐）。
      const lines = readHistory(s).split('\n')
      const jumpLine = lines.findIndex(line => line.includes(' jump '))
      const ticketedAcquireLine = lines.findIndex(
        line => line.includes(' acquire ') && line.endsWith(`cmd=${ticketedCmd}`),
      )
      expect(jumpLine).toBeGreaterThanOrEqual(0)
      expect(ticketedAcquireLine).toBeGreaterThanOrEqual(0)
      expect(jumpLine).toBeLessThan(ticketedAcquireLine)
    } finally {
      cleanScratch(s)
    }
  }, 240_000)

  it('队里没有持票项 → 公平轮转照旧，history 零 jump 行', async () => {
    const s = scratch('no-jump')
    const firstCmd = 'node -e "process.stdout.write(\'first\')"'
    const secondCmd = 'node -e "process.stdout.write(\'second\')"'
    cleanScratch(s)
    try {
      const holder = spawnHolder(s)
      expect(await waitFor(() => holderIsHolding(s), 60_000)).toBe(true)

      const firstWaiter = spawnGate([firstCmd], envFor(s))
      expect(await waitFor(() => queueCount(s) === 1, 60_000)).toBe(true)
      const secondWaiter = spawnGate([secondCmd], envFor(s))
      expect(await waitFor(() => queueCount(s) === 2, 60_000)).toBe(true)

      writeFileSync(s.flag, 'go\n', 'utf8')
      const results = await Promise.all([holder.done, firstWaiter.done, secondWaiter.done])
      for (const result of results) expect(result.code).toBe(0)

      // 先到先得（同夹具、无 lastServed → 公平头名 = 更早登记者）。
      expect(acquireCmds(s)).toEqual([holderCommand(s), firstCmd, secondCmd])
      expect(readHistory(s)).not.toContain(' jump ')
    } finally {
      cleanScratch(s)
    }
  }, 240_000)

  it('同一字面但无票 → 不进优先类：公平轮转照旧，history 零 jump 行', async () => {
    const s = scratch('no-ticket')
    const ordinaryCmd = 'node -e "process.stdout.write(\'ordinary\')"'
    // 与集成①持票腿**逐字同字面**，唯一差别 = 没有 DSH_HEAVY_IO_STREAM。
    const ticketedCmd = 'node -e "process.stdout.write(\'shard-leg\')"'
    cleanScratch(s)
    try {
      const holder = spawnHolder(s)
      expect(await waitFor(() => holderIsHolding(s), 60_000)).toBe(true)

      const ordinaryWaiter = spawnGate([ordinaryCmd], envFor(s))
      expect(await waitFor(() => queueCount(s) === 1, 60_000)).toBe(true)
      const unticketedWaiter = spawnGate([ticketedCmd], envFor(s))
      expect(await waitFor(() => queueCount(s) === 2, 60_000)).toBe(true)

      writeFileSync(s.flag, 'go\n', 'utf8')
      const results = await Promise.all([holder.done, ordinaryWaiter.done, unticketedWaiter.done])
      for (const result of results) expect(result.code).toBe(0)

      // 无票 = 公平 FIFO：更早登记者先拿锁，且零 jump 留痕。
      expect(acquireCmds(s)).toEqual([holderCommand(s), ordinaryCmd, ticketedCmd])
      expect(readHistory(s)).not.toContain(' jump ')
    } finally {
      cleanScratch(s)
    }
  }, 240_000)
})

/**
 * P3 分档阈值 + 分片超时强杀 + inbox 浮出（heavy-io-timeslice-1220 §3.3/§3.5/§3.6）。
 *
 * 四层各钉一件事：
 *  ① **档位表**（`heavy-io-tiers.ts` 单元）：daily|transition|nightly 解析、
 *     fail-open（未登记值 → daily）、env 覆盖（S / N）、0 合法、非法回落档默认。
 *  ② **族分类与浮出**（`heavy-io-timeslice.ts` 单元）：同族窗口内被杀 N 次 →
 *     inbox 恰一条 `family-surfaced`（不重复浮出）、窗口外不计数。
 *  ③ **S=0 默认零行为**（集成）：不配单片上限 = 今天的行为——长命令跑完、
 *     无 `shard-cap` 死因、release 正常收口（D2「先记账再定杀线」的机检面）。
 *  ④ **配了才杀**（集成）：S>0 超时 → 杀本闸自启子树 + `exit path=timeout
 *     reason=shard-cap` + `release reason=超时` + 计量 `ending=killed` + inbox。
 *
 * 夹具与 rotate/priority spec 同族：每例独立 lock/queue/history，tier1 信号、
 * 票粒度、计量三路径全部钉进夹具目录。
 */
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DEFAULT_REGIMES, resolveRegime, resolveRegimeThresholds } from './heavy-io-tiers.ts'
import { familyOfCommand, recordShard } from './heavy-io-timeslice.ts'

// ---------------------------------------------------------------- ① 档位表单元

describe('P3 单元：档位表（resolveRegime / resolveRegimeThresholds）', () => {
  it('默认 daily；已登记值生效（大小写不敏感）；未登记值 fail-open 回 daily', () => {
    expect(resolveRegime({})).toBe('daily')
    expect(resolveRegime({ DSH_HEAVY_IO_REGIME: 'transition' })).toBe('transition')
    expect(resolveRegime({ DSH_HEAVY_IO_REGIME: 'NIGHTLY' })).toBe('nightly')
    expect(resolveRegime({ DSH_HEAVY_IO_REGIME: 'turbo' })).toBe('daily')
    expect(resolveRegime({ DSH_HEAVY_IO_REGIME: '' })).toBe('daily')
  })

  it('三档默认阈值：S/W/P 本期全 0（D2 先记账再定杀线 / D3 零行为），N 逐档给', () => {
    expect(DEFAULT_REGIMES.daily).toEqual({ shardCapMs: 0, budgetMs: 30_000, waitCapMs: 0, leaseCapMs: 0 })
    expect(DEFAULT_REGIMES.transition.budgetMs).toBe(120_000)
    expect(DEFAULT_REGIMES.nightly.budgetMs).toBe(86_400_000)
    for (const regime of ['daily', 'transition', 'nightly'] as const) {
      expect(DEFAULT_REGIMES[regime].shardCapMs).toBe(0)
      expect(DEFAULT_REGIMES[regime].waitCapMs).toBe(0)
      expect(DEFAULT_REGIMES[regime].leaseCapMs).toBe(0)
    }
  })

  it('env 覆盖 S 与 N；0 合法；非法/负值回落档默认（fail-open）', () => {
    expect(resolveRegimeThresholds({}).budgetMs).toBe(30_000)
    expect(resolveRegimeThresholds({ DSH_HEAVY_IO_REGIME: 'nightly' }).budgetMs).toBe(86_400_000)
    expect(resolveRegimeThresholds({ DSH_HEAVY_IO_TIMESLICE_BUDGET_MS: '5000' }).budgetMs).toBe(5_000)
    expect(resolveRegimeThresholds({ DSH_HEAVY_IO_TIMESLICE_BUDGET_MS: '0' }).budgetMs).toBe(0)
    expect(resolveRegimeThresholds({ DSH_HEAVY_IO_SHARD_CAP_MS: '258000' }).shardCapMs).toBe(258_000)
    expect(resolveRegimeThresholds({ DSH_HEAVY_IO_SHARD_CAP_MS: '0' }).shardCapMs).toBe(0)
    expect(resolveRegimeThresholds({ DSH_HEAVY_IO_SHARD_CAP_MS: 'abc' }).shardCapMs).toBe(0)
    expect(resolveRegimeThresholds({ DSH_HEAVY_IO_TIMESLICE_BUDGET_MS: '-1' }).budgetMs).toBe(30_000)
    expect(resolveRegimeThresholds({ DSH_HEAVY_IO_REGIME: 'transition', DSH_HEAVY_IO_SHARD_CAP_MS: '9' }).regime).toBe('transition')
  })
})

// ---------------------------------------------------------------- ② 族分类 + 浮出

describe('P3 单元：族分类与同族浮出（§3.6）', () => {
  it('族分类启发式：install/typecheck/lint/test/build/other', () => {
    expect(familyOfCommand('pnpm install --frozen-lockfile --offline')).toBe('install')
    expect(familyOfCommand('tsc -b tsconfig.host.json')).toBe('typecheck')
    expect(familyOfCommand('pnpm exec tsx scripts/run-oxlint.ts .')).toBe('lint')
    expect(familyOfCommand('pnpm exec vitest run scripts/x.spec.ts')).toBe('test')
    expect(familyOfCommand('pnpm run build:artifacts && pnpm run build:check-split')).toBe('build')
    expect(familyOfCommand('node -e "process.stdout.write(\'x\')"')).toBe('other')
  })

  it('同族窗口内第 N 次被杀恰浮出一条 family-surfaced，之后不重复；窗口外不计数', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heavy-io-cap-family-'))
    try {
      const env = {
        DSH_TIMESLICE_METRICS: join(dir, 'timeslice.jsonl'),
        DSH_TIMESLICE_TASKS: join(dir, 'timeslice-tasks.json'),
        DSH_ALERT_INBOX: join(dir, 'alert-inbox.jsonl'),
        DSH_ALERT_FAMILY_WINDOW: join(dir, 'alert-family-window.json'),
        DSH_ALERT_FAMILY_WINDOW_MS: '60000',
        DSH_ALERT_FAMILY_KILL_N: '3',
      } satisfies NodeJS.ProcessEnv
      const readInbox = (): string[] => {
        try {
          return readFileSync(join(dir, 'alert-inbox.jsonl'), 'utf8').split('\n').filter(line => line !== '')
        } catch {
          return []
        }
      }
      const killOnce = (command: string): void =>
        recordShard(env, { streamId: 'pid-1', command, durMs: 100, ending: 'killed' })

      killOnce('pnpm run lint')   // 1
      killOnce('pnpm run lint')   // 2
      expect(readInbox().filter(line => line.includes('family-surfaced'))).toHaveLength(0)
      killOnce('pnpm run lint')   // 3 → 浮出
      killOnce('pnpm run lint')   // 4 → 不重复
      const surfaced = readInbox().filter(line => line.includes('family-surfaced'))
      expect(surfaced).toHaveLength(1)
      expect(surfaced[0]).toContain('"family":"lint"')
      expect(surfaced[0]).toContain('"count":3')
      // 每片各自的 shard-killed 条目照常（骨架）。
      expect(readInbox().filter(line => line.includes('shard-killed'))).toHaveLength(4)
      // 另一族独立计数：test 族 2 次不浮出。
      killOnce('pnpm exec vitest run a.spec.ts')
      killOnce('pnpm exec vitest run b.spec.ts')
      expect(readInbox().filter(line => line.includes('"family":"test"'))).toHaveLength(0)
      // 窗口 = 0ms → 所有旧计数被剪掉，永不浮出。
      const zeroWindow = mkdtempSync(join(tmpdir(), 'heavy-io-cap-family0-'))
      try {
        const env0 = {
          ...env,
          DSH_ALERT_FAMILY_WINDOW: join(zeroWindow, 'w.json'),
          DSH_ALERT_FAMILY_WINDOW_MS: '0',
          DSH_ALERT_INBOX: join(zeroWindow, 'alert-inbox.jsonl'),
          DSH_TIMESLICE_METRICS: join(zeroWindow, 'timeslice.jsonl'),
          DSH_TIMESLICE_TASKS: join(zeroWindow, 'timeslice-tasks.json'),
        } satisfies NodeJS.ProcessEnv
        for (let i = 0; i < 5; i += 1) recordShard(env0, { streamId: 'pid-2', command: 'pnpm install', durMs: 10, ending: 'killed' })
        const inbox0 = readFileSync(join(zeroWindow, 'alert-inbox.jsonl'), 'utf8')
        expect(inbox0).not.toContain('family-surfaced')
      } finally {
        rmSync(zeroWindow, { recursive: true, force: true })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------- ③④ 集成：S=0 不杀 / S>0 杀

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const tsxCli = join(repositoryRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const gateScript = join(repositoryRoot, 'scripts', 'heavy-io-gate.ts')

interface Scratch {
  readonly dir: string
  readonly lock: string
  readonly history: string
  readonly die: string
}

function scratch(name: string): Scratch {
  const dir = mkdtempSync(join(tmpdir(), `heavy-io-cap-${name}-`))
  return { dir, lock: join(dir, 'lock'), history: join(dir, 'history.log'), die: join(dir, 'die.log') }
}

function envFor(s: Scratch, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...process.env,
    NO_COLOR: '1',
    CI: 'false',
    DSH_HEAVY_IO_HELD: '',
    DSH_HEAVY_IO_LOCK_DIR: s.lock,
    DSH_HEAVY_IO_HISTORY: s.history,
    DSH_HEAVY_IO_DIELOG: s.die,
    DSH_KILL_AUDIT_LOG: join(s.dir, 'kill-audit.log'),
    DSH_HEAVY_IO_FLOOR_MB: '0',
    DSH_HEAVY_IO_POLL_MS: '50',
    DSH_FULLCHECK_TICKET: join(s.dir, 'no-ticket.json'),
    DSH_HEAVY_IO_STAGES_FILE: join(s.dir, 'no-table.json'),
    DSH_HEAVY_IO_FREEZE_STATE: join(s.dir, 'no-hibernate'),
    DSH_HEAVY_IO_TIER1: join(s.dir, 'no-tier1-signal'),
    DSH_SESSION_ID: '',
    DSH_TIMESLICE_METRICS: join(s.dir, 'timeslice.jsonl'),
    DSH_TIMESLICE_TASKS: join(s.dir, 'timeslice-tasks.json'),
    DSH_ALERT_INBOX: join(s.dir, 'alert-inbox.jsonl'),
    DSH_ALERT_FAMILY_WINDOW: join(s.dir, 'alert-family-window.json'),
    ...extra,
  }
}

function runGate(args: readonly string[], env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [tsxCli, gateScript, ...args], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env,
    timeout: 60_000,
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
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

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function readLines(path: string): string[] {
  return readText(path).split('\n').filter(line => line !== '')
}

function readMetrics(s: Scratch): Record<string, unknown>[] {
  return readLines(join(s.dir, 'timeslice.jsonl')).map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('P3 集成：单片上限 S（默认不杀，配了才杀）', () => {
  it('S=0（默认档）：长命令照常跑完——零行为，无 shard-cap 死因、正常收口', () => {
    const s = scratch('nocap')
    try {
      const result = runGate(['node -e "setTimeout(()=>{},700)"'], envFor(s))
      expect(result.status).toBe(0)
      const die = readText(s.die)
      expect(die).not.toContain('shard-cap')
      expect(die).toContain('path=normal')
      expect(die).toContain('reason=正常收口')
      const shards = readMetrics(s).filter(record => record.kind === 'shard')
      expect(shards).toHaveLength(1)
      expect(shards[0]?.ending).toBe('done')
      expect(readText(join(s.dir, 'alert-inbox.jsonl'))).toBe('')
    } finally {
      rmSync(s.dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('S>0：超时片被杀——exit path=timeout reason=shard-cap + release 超时 + 计量 killed + inbox', () => {
    const s = scratch('cap')
    try {
      const result = runGate(
        ['node -e "setTimeout(()=>{},8000)"'],
        envFor(s, { DSH_HEAVY_IO_SHARD_CAP_MS: '400' }),
      )
      expect(result.status).not.toBe(0)
      const die = readText(s.die)
      expect(die).toContain('path=timeout')
      expect(die).toContain('reason=shard-cap')
      expect(die).toContain('capMs=400')
      // 凡死必有死因：锁的离开也带 reason=超时（die-log release 行）。
      expect(die).toContain(' release ')
      expect(die).toMatch(/release .*reason=超时/)
      // 正常 exit 行不双记（权威死因行已写）。
      expect(die).not.toContain('path=normal')
      const shards = readMetrics(s).filter(record => record.kind === 'shard')
      expect(shards).toHaveLength(1)
      expect(shards[0]?.ending).toBe('killed')
      expect(Number(shards[0]?.durMs)).toBeGreaterThanOrEqual(300)
      const inbox = readText(join(s.dir, 'alert-inbox.jsonl'))
      expect(inbox).toContain('"kind":"shard-killed"')
      // 单次被杀不足 N=3 → 不浮出族级待办。
      expect(inbox).not.toContain('family-surfaced')
      // 冻结字段序面：history 的 release 行照常（字段序零改），无新事件类型。
      const history = readText(s.history)
      expect(history).toMatch(/ release pid=\d+ heldMs=\d+ cmd=/)
      expect(history).not.toContain(' jump ')
    } finally {
      rmSync(s.dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('S>0 + 阶段链：被杀片停链、锁带 reason=超时 放掉（组边界不吞死因）', async () => {
    const s = scratch('chain-cap')
    const plan = join(s.dir, 'plan.json')
    writeFileSync(plan, JSON.stringify({ stages: [{ name: 'slow', cmd: 'node -e "setTimeout(()=>{},8000)"' }] }), 'utf8')
    try {
      const chain = spawnGate(
        ['--stage-plan', plan, 'node -e "process.stdout.write(\'orig\')"'],
        envFor(s, { DSH_HEAVY_IO_SHARD_CAP_MS: '400' }),
      )
      const result = await chain.done
      expect(result.code).not.toBe(0)
      const die = readText(s.die)
      expect(die).toContain('reason=shard-cap')
      expect(die).toMatch(/release .*reason=超时/)
      const shards = readMetrics(s).filter(record => record.kind === 'shard')
      expect(shards).toHaveLength(1)
      expect(shards[0]?.ending).toBe('killed')
    } finally {
      rmSync(s.dir, { recursive: true, force: true })
    }
  }, 60_000)
})

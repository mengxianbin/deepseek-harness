/**
 * P1 计量可见（heavy-io-timeslice-1220 判据②）。
 *
 * These cases pin the four counters as **observation only**:
 *  ① 单片时长 — both endings (`done` / `killed`) recorded, never decided on;
 *  ② 单片排队 — one round per registration + per-task cumulative wait;
 *  ③ 执行期/租约 — one `lease` line per whole execution period;
 *  ④ 分片数量与任务总耗时 — running totals per stream, for 入档审核;
 * plus the alert-inbox **skeleton** (write-only, no consumer in P1).
 *
 * 反例钉死：本模块任何写失败都 fail-soft（计量绝不把调用方带崩），
 * 且三个路径全部 env 可覆盖（fixture 隔离，不碰真实 `history.log`）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  alertInboxFile,
  pushAlertInbox,
  readTaskTotals,
  recordLease,
  recordShard,
  recordWait,
  shardEndingOf,
  timesliceMetricsFile,
  timesliceTaskStateFile,
} from './heavy-io-timeslice.ts'

let root = ''
let env: NodeJS.ProcessEnv = {}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'timeslice-spec-'))
  env = {
    DSH_TIMESLICE_METRICS: join(root, 'timeslice.jsonl'),
    DSH_TIMESLICE_TASKS: join(root, 'timeslice-tasks.json'),
    DSH_ALERT_INBOX: join(root, 'alert-inbox.jsonl'),
  }
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function readLines(file: string): Record<string, unknown>[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('paths (env override + default)', () => {
  it('三个文件都接受 env 覆盖', () => {
    expect(timesliceMetricsFile(env)).toBe(join(root, 'timeslice.jsonl'))
    expect(timesliceTaskStateFile(env)).toBe(join(root, 'timeslice-tasks.json'))
    expect(alertInboxFile(env)).toBe(join(root, 'alert-inbox.jsonl'))
  })

  it('缺省落在 history.log 同目录（锁目录会被整删，日志不能放里面）', () => {
    const bare: NodeJS.ProcessEnv = {}
    expect(timesliceMetricsFile(bare).replace(/\\/g, '/')).toMatch(/dsh-heavy-io-gate\/timeslice\.jsonl$/)
    expect(timesliceTaskStateFile(bare).replace(/\\/g, '/')).toMatch(/dsh-heavy-io-gate\/timeslice-tasks\.json$/)
    expect(alertInboxFile(bare).replace(/\\/g, '/')).toMatch(/dsh-heavy-io-gate\/alert-inbox\.jsonl$/)
  })
})

describe('① 单片时长（两种结局都记）', () => {
  it('正常跑完：kind=shard / ending=done / durMs 取整', () => {
    recordShard(env, { streamId: 'task-a', command: 'pnpm test', durMs: 6123.6, ending: 'done' })
    const lines = readLines(timesliceMetricsFile(env))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ kind: 'shard', streamId: 'task-a', durMs: 6124, ending: 'done' })
    expect(lines[0]?.cmd).toBe('pnpm test')
    expect(typeof lines[0]?.at).toBe('string')
  })

  it('超时强杀：ending=killed 同样入账，并落 alert-inbox 骨架一条', () => {
    recordShard(env, { streamId: 'task-b', command: 'pnpm e2e', durMs: 120_000, ending: 'killed' })
    const lines = readLines(timesliceMetricsFile(env))
    expect(lines[0]).toMatchObject({ kind: 'shard', ending: 'killed', durMs: 120_000 })
    const inbox = readLines(alertInboxFile(env))
    expect(inbox).toHaveLength(1)
    expect(inbox[0]).toMatchObject({ kind: 'shard-killed', streamId: 'task-b', durMs: 120_000 })
  })

  it('结局映射：正常收口=done；被杀/超时/stale-break=killed', () => {
    expect(shardEndingOf('正常收口')).toBe('done')
    expect(shardEndingOf('被杀')).toBe('killed')
    expect(shardEndingOf('超时')).toBe('killed')
    expect(shardEndingOf('stale-break')).toBe('killed')
  })
})

describe('② 单片排队（单轮 + 任务累计）', () => {
  it('每轮一条 wait，任务账累计轮数与等待时长', () => {
    recordWait(env, { streamId: 'task-a', command: 'pnpm test', waitMs: 1_000 })
    recordWait(env, { streamId: 'task-a', command: 'pnpm test', waitMs: 2_500 })
    const lines = readLines(timesliceMetricsFile(env))
    expect(lines).toHaveLength(2)
    expect(lines.every(line => line.kind === 'wait')).toBe(true)
    expect(lines[1]).toMatchObject({ waitMs: 2_500 })

    const totals = readTaskTotals(env)['task-a']
    expect(totals).toMatchObject({ waits: 2, totalWaitMs: 3_500, shards: 0, totalShardMs: 0 })
  })
})

describe('③ 执行期/租约持有', () => {
  it('整段时长一条 lease 行', () => {
    recordLease(env, { name: 'auto-build-exec', durMs: 16_560_000 })
    const lines = readLines(timesliceMetricsFile(env))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ kind: 'lease', name: 'auto-build-exec', durMs: 16_560_000 })
  })
})

describe('④ 分片数量与任务总耗时', () => {
  it('同任务多片累计；不同任务分账', () => {
    recordShard(env, { streamId: 'task-a', command: 'a', durMs: 6_000, ending: 'done' })
    recordShard(env, { streamId: 'task-a', command: 'a', durMs: 120_000, ending: 'done' })
    recordShard(env, { streamId: 'task-b', command: 'b', durMs: 6_000, ending: 'done' })

    const totals = readTaskTotals(env)
    expect(totals['task-a']).toMatchObject({ shards: 2, totalShardMs: 126_000, lastEnding: 'done' })
    expect(totals['task-b']).toMatchObject({ shards: 1, totalShardMs: 6_000 })
  })

  it('账本损坏 = 空账起步，且不抛（计量绝不把调用方带崩）', () => {
    writeFileSync(timesliceTaskStateFile(env), '{ not json', 'utf8')
    expect(readTaskTotals(env)).toEqual({})
    expect(() =>
      recordShard(env, { streamId: 'task-a', command: 'a', durMs: 1, ending: 'done' }),
    ).not.toThrow()
    expect(readTaskTotals(env)['task-a']).toMatchObject({ shards: 1, totalShardMs: 1 })
  })
})

describe('fail-soft（写失败不抛、不静默）', () => {
  it('路径被文件占住：metrics / totals / inbox 三写全不抛', () => {
    const blocker = join(root, 'blocker')
    writeFileSync(blocker, 'x', 'utf8')
    const bad: NodeJS.ProcessEnv = {
      DSH_TIMESLICE_METRICS: join(blocker, 'nested', 'timeslice.jsonl'),
      DSH_TIMESLICE_TASKS: join(blocker, 'nested', 'tasks.json'),
      DSH_ALERT_INBOX: join(blocker, 'nested', 'inbox.jsonl'),
    }
    expect(() => recordShard(bad, { streamId: 's', command: 'c', durMs: 1, ending: 'done' })).not.toThrow()
    expect(() => recordWait(bad, { streamId: 's', command: 'c', waitMs: 1 })).not.toThrow()
    expect(() => recordLease(bad, { name: 'n', durMs: 1 })).not.toThrow()
    expect(() => pushAlertInbox(bad, { kind: 'shard-killed', streamId: 's', command: 'c', durMs: 1, at: 'x' })).not.toThrow()
  })

  it('目录不存在时自动创建', () => {
    const deep = join(root, 'a', 'b', 'c')
    const made: NodeJS.ProcessEnv = { ...env, DSH_TIMESLICE_METRICS: join(deep, 'm.jsonl') }
    recordLease(made, { name: 'n', durMs: 5 })
    expect(readLines(join(deep, 'm.jsonl'))).toHaveLength(1)
  })
})

describe('alert-inbox 骨架（P1 只写不读）', () => {
  it('骨架条目字段齐、追加不覆盖', () => {
    pushAlertInbox(env, { kind: 'shard-killed', streamId: 's1', command: 'c1', durMs: 10, at: 't1' })
    pushAlertInbox(env, { kind: 'shard-killed', streamId: 's2', command: 'c2', durMs: 20, at: 't2' })
    const inbox = readLines(alertInboxFile(env))
    expect(inbox).toHaveLength(2)
    expect(inbox[1]).toMatchObject({ streamId: 's2', command: 'c2', durMs: 20 })
  })
})

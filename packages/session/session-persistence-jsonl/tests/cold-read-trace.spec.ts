/**
 * cold-read-trace（restart-backfill-storm-1228 直证行）：满批打点、行形
 * 与 boot-trace 契约一致、观测面 fail-open（写不进也绝不抛）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const { recordColdDecode } = await import('../src/cold-read-trace.ts')

let home: string
let savedHome: string | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cold-read-trace-'))
  savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
})

afterEach(() => {
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
  rmSync(home, { recursive: true, force: true })
})

function traceLines(): Record<string, unknown>[] {
  try {
    return readFileSync(join(home, 'boot-trace.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as Record<string, unknown>)
  } catch {
    return []
  }
}

describe('recordColdDecode', () => {
  it('stays quiet below the batch size and emits one row per 50 decodes', () => {
    for (let i = 0; i < 49; i += 1) recordColdDecode(3, 1024)
    expect(traceLines()).toHaveLength(0)
    recordColdDecode(5, 2048)
    const rows = traceLines()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.label).toBe('cold-read-batch')
    expect(rows[0]!.reads).toBe(50)
    expect(rows[0]!.events).toBe(49 * 3 + 5)
    expect(rows[0]!.readsTotal).toBe(50)
    expect(typeof rows[0]!.heapMB).toBe('number')
    expect(typeof rows[0]!.rssMB).toBe('number')
    expect(typeof rows[0]!.durMs).toBe('number')
    expect(typeof rows[0]!.boot).toBe('string')
    // 第二批照常累计（totals 跨批连续）
    for (let i = 0; i < 50; i += 1) recordColdDecode(1, 512)
    const rows2 = traceLines()
    expect(rows2).toHaveLength(2)
    expect(rows2[1]!.readsTotal).toBe(100)
    expect(rows2[1]!.eventsTotal).toBe(49 * 3 + 5 + 50)
  })

  it('fails open when the trace file cannot be written', () => {
    process.env.DSH_HOME = join(home, 'no-such-dir', 'deeper')
    expect(() => {
      for (let i = 0; i < 60; i += 1) recordColdDecode(1, 1)
    }).not.toThrow()
  })
})

/**
 * auto-build journal cross-process fan-out — split out of
 * auto-build-journal.host.spec.ts per test-light-tail-1220: this is the only
 * describe in the journal suite that spawns REAL child processes (4× tsx
 * writers), so a multi-target light run that named the original file pulled
 * its tail over the band. The proof itself is unchanged — four real writers ×
 * N lines each = one gapless strictly increasing seq stream — and directory
 * runs still cover it alongside the protocol describes. The Python twin of
 * the protocol is proven by m-note's build-watchdog-test.py.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  AUTO_BUILD_JOURNAL_FALLBACK_FILE,
  AUTO_BUILD_JOURNAL_LOCK_DIR,
  AUTO_BUILD_JOURNAL_SEQ_FILE,
} from '../src/auto-build-journal.ts'

const JOURNAL_FILE = 'auto-build.log'
const TSX_CLI = fileURLToPath(new URL('../../../../node_modules/tsx/dist/cli.mjs', import.meta.url))
const WRITER_FIXTURE = fileURLToPath(new URL('./fixtures/journal-writer.host.ts', import.meta.url))

/** A throwaway tree whose `.dsh-build` is the only face we touch. */
function tempTree(): string {
  const root = mkdtempSync(join(tmpdir(), 'auto-build-journal-'))
  onTestFinished(() => {
    // Rotation leftovers (.old) live beside the file, still under root.
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

function journalPath(root: string): string {
  return join(root, '.dsh-build', JOURNAL_FILE)
}

function readLines(root: string): string[] {
  const path = journalPath(root)
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(line => line.trim() !== '')
}

function seqOf(line: string): number {
  const match = / seq=(\d+)$/.exec(line)
  expect(match, `line lacks a trailing seq: ${line}`).not.toBeNull()
  return Number(match?.[1])
}

describe('auto-build journal cross-process fan-out (① real concurrency)', () => {
  it('four real processes × N lines each = one gapless strictly increasing seq stream', async () => {
    const root = tempTree()
    const writers = ['host', 'watchdog', 'exec', 'collect']
    const perWriter = 25
    const runs = writers.map(writer => new Promise<number>((done, fail) => {
      const child = spawn(
        process.execPath,
        [TSX_CLI, WRITER_FIXTURE, root, writer, String(perWriter)],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
      let stderr = ''
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
      child.on('error', fail)
      child.on('close', (code) => {
        if (code === 0) done(0)
        else fail(new Error(`journal-writer ${writer} exited ${String(code)}: ${stderr}`))
      })
    }))
    await expect(Promise.all(runs)).resolves.toEqual([0, 0, 0, 0])
    const lines = readLines(root)
    expect(lines).toHaveLength(writers.length * perWriter)
    const seqs = lines.map(seqOf)
    // File order == lock order == seq order: strictly increasing, no gaps, no dups.
    expect(seqs).toEqual(Array.from({ length: writers.length * perWriter }, (_, index) => index + 1))
    // Every writer's tag survived the contention (归属明).
    for (const writer of writers) {
      expect(lines.filter(line => line.includes(`[${writer}]`))).toHaveLength(perWriter)
    }
    // The lock is free after the storm.
    expect(existsSync(join(root, '.dsh-build', AUTO_BUILD_JOURNAL_LOCK_DIR))).toBe(false)
    expect(existsSync(join(root, '.dsh-build', AUTO_BUILD_JOURNAL_SEQ_FILE))).toBe(true)
    expect(dirname(journalPath(root))).toBe(join(root, '.dsh-build'))
    expect(AUTO_BUILD_JOURNAL_FALLBACK_FILE).toBe('auto-build-fallback.log')
  }, 60_000)
})

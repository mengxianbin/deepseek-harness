/**
 * Startup-scan residue handling (A′ narrow fail-open): when the root already
 * belongs to the configured encoding, a stray opposite-encoding generation is
 * moved into the Session directory's `quarantine/` subdirectory with a loud
 * log so the root activates instead of refusing every session (the 2026-11-29
 * incident hid every session behind one 196-byte plaintext file). Two states
 * are pinned here: isolation succeeds, and isolation fails back to the
 * pre-existing whole-root refusal. A root with no configured-encoding
 * generation at all is still refused as a configuration mismatch. Targeted
 * lookup stays fail-closed in `jsonl.spec.ts` / `zstd.spec.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { projectDir, sessionDir, type JsonlCompression } from '../src/format.ts'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'

const roots: string[] = []
const contexts: Context[] = []

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-quarantine-'))
  roots.push(root)
  return root
}

async function mount(root: string, compression?: JsonlCompression): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(JsonlSessionPersistence, {
    root,
    ...(compression === undefined ? {} : { compression }),
  })
  return ctx
}

/** Create + append + close: persist one whole canonical generation. */
async function writeLog(persistence: SessionPersistence, header: SessionHeader, events: readonly SessionEvent[]): Promise<void> {
  const handle = await persistence.create(header)
  try {
    await handle.append(events)
  } finally {
    await handle.close()
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** Plant one plaintext (opposite-encoded) generation inside its Session directory. */
async function plantStray(root: string, id: string, filename: string, content: string): Promise<string> {
  const dir = sessionDir(root, undefined, brandString<SessionId>(id))
  await mkdir(dir, { recursive: true })
  const path = join(dir, filename)
  await writeFile(path, content)
  return path
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('JsonlSessionPersistence: startup-scan encoding quarantine', () => {
  it('quarantines a stray generation and activates the root', async () => {
    const root = await freshRoot()
    const writer = await mount(root)
    await writeLog(writer.sessionPersistence, meta('owned-canonical'), oneTurnLog())

    const strayBytes = `${JSON.stringify(meta('stray-holder'))}\n`
    const strayPath = await plantStray(root, 'stray-holder', 'session.v4.jsonl', strayBytes)

    const ctx = await mount(root)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)

    const sessions = await ctx.sessionPersistence.list()
    expect(sessions.map(session => String(session.header.id))).toContain('owned-canonical')
    expect(await exists(strayPath)).toBe(false)

    const quarantined = join(dirname(strayPath), 'quarantine', basename(strayPath))
    expect(await readFile(quarantined, 'utf8')).toBe(strayBytes)

    const warnings = warn.mock.calls.map(call => String(call[0]))
    expect(warnings.some(message => message.includes('quarantined stray') && message.includes(strayPath))).toBe(true)
    expect(warnings.some(message => message.includes('quarantine') && message.includes('at 20'))).toBe(true)
  })

  it('falls back to the whole-root refusal when the stray cannot be quarantined', async () => {
    const root = await freshRoot()
    const writer = await mount(root)
    await writeLog(writer.sessionPersistence, meta('owned-canonical'), oneTurnLog())

    const strayPath = await plantStray(root, 'stray-holder', 'session.v4.jsonl', 'stray content\n')
    // Occupy the quarantine destination with a plain file so `mkdir` refuses.
    const blocked = join(dirname(strayPath), 'quarantine')
    await writeFile(blocked, 'occupied by an earlier owner\n')

    const ctx = await mount(root)
    const error = vi.spyOn(ctx.logger, 'error').mockImplementation(() => undefined)

    await expect(ctx.sessionPersistence.list()).rejects.toThrow(/configured for compression "zstd"/)

    const errors = error.mock.calls.map(call => String(call[0]))
    expect(errors.some(message => message.includes('failed to quarantine') && message.includes(strayPath))).toBe(true)
    // The refusal keeps its loud report and moves nothing: the stray stays put.
    expect(await readFile(strayPath, 'utf8')).toBe('stray content\n')
    expect(await readFile(blocked, 'utf8')).toBe('occupied by an earlier owner\n')
  })

  it('still refuses a root that holds no configured-encoding generation', async () => {
    const root = await freshRoot()
    const dirA = sessionDir(root, undefined, brandString<SessionId>('stray-a'))
    const dirB = sessionDir(root, undefined, brandString<SessionId>('stray-b'))
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })
    await writeFile(join(dirA, 'session.v2.jsonl'), 'older\n')
    await writeFile(join(dirA, 'session.v4.jsonl'), 'newer\n')
    await writeFile(join(dirB, 'session.v3.jsonl'), 'other\n')

    const ctx = await mount(root)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const error = vi.spyOn(ctx.logger, 'error').mockImplementation(() => undefined)

    // First directory in listing order, highest generation in it — the exact
    // refusal the pre-quarantine startup scan produced.
    const project = projectDir(root, undefined)
    const first = (await readdir(project, { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => join(project, entry.name))[0] as string
    const highest = first === dirA ? 'session.v4.jsonl' : 'session.v3.jsonl'

    await expect(ctx.sessionPersistence.list()).rejects.toThrow(JSON.stringify(join(first, highest)))
    expect(await exists(join(first, 'quarantine'))).toBe(false)
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })
})

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SessionFormatUnsupportedError, SessionPersistenceCorruptionError } from '../src/errors.ts'
import {
  SESSION_STATE_FILENAME,
  SESSION_STATE_VERSION,
  readSessionState,
  sessionStatePath,
  writeSessionState,
} from '../src/state-file.ts'
import type { SessionStateFile } from '../src/state-file.ts'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-state-file-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('sessionStatePath', () => {
  it('addresses the state file inside one session directory', () => {
    expect(sessionStatePath(join('root', 'proj', 'sid'))).toBe(join('root', 'proj', 'sid', SESSION_STATE_FILENAME))
    expect(SESSION_STATE_FILENAME).toBe('state.json')
  })
})

describe('readSessionState', () => {
  it('reads absent as undefined without creating anything', async () => {
    const directory = join(root, 'never-written')
    await expect(readSessionState(directory)).resolves.toBeUndefined()
    await expect(readFile(sessionStatePath(directory), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('propagates a read failure that is not absence', async () => {
    // A directory where the state file belongs: reading it fails EISDIR on
    // every platform, and a failure that is not absence reaches the caller
    // unchanged (win32 reports ENOENT for a path through a regular file, so
    // that shape cannot distinguish the branches here).
    const directory = join(root, 'blocked')
    await mkdir(sessionStatePath(directory), { recursive: true })
    await expect(readSessionState(directory)).rejects.toMatchObject({ code: 'EISDIR' })
  })

  it('refuses a file that is not valid JSON as corruption', async () => {
    const directory = join(root, 'corrupt-json')
    await writeSessionState(directory, { version: SESSION_STATE_VERSION })
    await writeFile(sessionStatePath(directory), '{ not json')
    await expect(readSessionState(directory)).rejects.toThrow(SessionPersistenceCorruptionError)
    await expect(readSessionState(directory)).rejects.toThrow(/not valid JSON/)
  })

  it.each([
    ['a string', '"state"'],
    ['null', 'null'],
    ['an array', '[]'],
  ])('refuses %s as corruption', async (_label, text) => {
    const directory = join(root, 'not-object')
    await writeSessionState(directory, { version: SESSION_STATE_VERSION })
    await writeFile(sessionStatePath(directory), text)
    await expect(readSessionState(directory)).rejects.toThrow(/not a JSON object/)
  })

  it('refuses a missing or non-numeric state version as corruption', async () => {
    const directory = join(root, 'bad-version')
    await writeSessionState(directory, { version: SESSION_STATE_VERSION })
    await writeFile(sessionStatePath(directory), '{}')
    await expect(readSessionState(directory)).rejects.toThrow(/non-numeric state version/)
    await writeFile(sessionStatePath(directory), '{"version":"1"}')
    await expect(readSessionState(directory)).rejects.toThrow(SessionPersistenceCorruptionError)
  })

  it('refuses a newer state version fail-closed, pointing at the file', async () => {
    const directory = join(root, 'newer-version')
    await writeSessionState(directory, { version: SESSION_STATE_VERSION })
    await writeFile(sessionStatePath(directory), '{"version":2}')
    const failure = await readSessionState(directory).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionFormatUnsupportedError)
    expect(String(failure)).toMatch(/newer harness/)
    expect((failure as SessionFormatUnsupportedError).location?.path).toBe(sessionStatePath(directory))
  })

  it('refuses an older state version with no upgrade path', async () => {
    const directory = join(root, 'older-version')
    await writeSessionState(directory, { version: SESSION_STATE_VERSION })
    await writeFile(sessionStatePath(directory), '{"version":0}')
    await expect(readSessionState(directory)).rejects.toThrow(/no upgrade path/)
  })

  it('refuses fields outside the declared envelope as corruption', async () => {
    const directory = join(root, 'unknown-field')
    await writeSessionState(directory, { version: SESSION_STATE_VERSION })
    await writeFile(sessionStatePath(directory), '{"version":1,"extra":true}')
    await expect(readSessionState(directory)).rejects.toThrow(/unknown field\(s\): extra/)
  })

  it.each([
    ['a number', '{"version":1,"extensions":{"a":1}}'],
    ['an array', '{"version":1,"extensions":[]}'],
    ['null', '{"version":1,"extensions":null}'],
  ])('refuse an extensions %s as corruption', async (_label, text) => {
    const directory = join(root, 'bad-extensions')
    await writeSessionState(directory, { version: SESSION_STATE_VERSION })
    await writeFile(sessionStatePath(directory), text)
    await expect(readSessionState(directory)).rejects.toThrow(/extensions field that is not a string record/)
  })

  it.each([
    ['a string', '"seven"'],
    ['a negative', '-1'],
    ['a fraction', '1.5'],
  ])('refuse a rev that is %s as corruption', async (_label, rev) => {
    const directory = join(root, 'bad-rev')
    await writeSessionState(directory, { version: SESSION_STATE_VERSION })
    await writeFile(sessionStatePath(directory), `{"version":1,"rev":${rev}}`)
    await expect(readSessionState(directory)).rejects.toThrow(/rev field that is not a non-negative safe integer/)
  })
})

describe('writeSessionState', () => {
  it('round-trips state through the file and freezes the read value', async () => {
    const directory = join(root, 'round-trip', 'nested')
    const state: SessionStateFile = {
      version: SESSION_STATE_VERSION,
      extensions: { taskRef: 'content/tech/ai/dsh/tasks.md#example-1226', plan: 'v1' },
    }
    await writeSessionState(directory, state)
    const text = await readFile(sessionStatePath(directory), 'utf8')
    expect(text.endsWith('\n')).toBe(true)
    expect(JSON.parse(text)).toEqual(state)
    const read = await readSessionState(directory)
    expect(read).toEqual(state)
    expect(Object.isFrozen(read)).toBe(true)
    expect(Object.isFrozen(read?.extensions)).toBe(true)
  })

  it('round-trips a state without extensions', async () => {
    const directory = join(root, 'bare')
    await writeSessionState(directory, { version: SESSION_STATE_VERSION })
    const read = await readSessionState(directory)
    expect(read).toEqual({ version: SESSION_STATE_VERSION })
    expect(Object.keys(read ?? {})).toEqual(['version'])
  })

  it('replaces the whole file on overwrite', async () => {
    const directory = join(root, 'overwrite')
    await writeSessionState(directory, { version: SESSION_STATE_VERSION, extensions: { plan: 'v1', keep: 'x' } })
    await writeSessionState(directory, { version: SESSION_STATE_VERSION, extensions: { plan: 'v2' } })
    expect(await readSessionState(directory)).toEqual({
      version: SESSION_STATE_VERSION,
      extensions: { plan: 'v2' },
    })
  })

  it('refuses a state carrying another version', async () => {
    const directory = join(root, 'write-version')
    await expect(writeSessionState(directory, { version: SESSION_STATE_VERSION + 1 }))
      .rejects.toThrow(/state version/)
  })

  it('refuses fields outside the declared envelope', async () => {
    const directory = join(root, 'write-unknown')
    const state: SessionStateFile = { version: SESSION_STATE_VERSION }
    Object.defineProperty(state, 'extra', { value: true, enumerable: true })
    await expect(writeSessionState(directory, state)).rejects.toThrow(/unknown field\(s\): extra/)
  })

  it('refuses an extensions value that is not a string record', async () => {
    const directory = join(root, 'write-extensions')
    const state: SessionStateFile = { version: SESSION_STATE_VERSION, extensions: { a: 'b' } }
    Object.defineProperty(state, 'extensions', { value: { a: 1 }, enumerable: true, writable: true })
    await expect(writeSessionState(directory, state)).rejects.toThrow(/not a string record/)
  })

  it('refuses state that is not losslessly JSON-serializable', async () => {
    const directory = join(root, 'write-lossy')
    class OddState {
      readonly version = SESSION_STATE_VERSION
      readonly extensions = { a: 'b' }
    }
    await expect(writeSessionState(directory, new OddState())).rejects.toThrow(/losslessly JSON-serializable/)
  })

  it('round-trips a state carrying the write-position rev', async () => {
    const directory = join(root, 'rev')
    await writeSessionState(directory, { version: SESSION_STATE_VERSION, extensions: { a: 'b' }, rev: 7 })
    expect(await readSessionState(directory)).toEqual({
      version: SESSION_STATE_VERSION,
      extensions: { a: 'b' },
      rev: 7,
    })
  })

  it('refuses a rev that is not a non-negative safe integer', async () => {
    const directory = join(root, 'write-rev')
    const state: SessionStateFile = { version: SESSION_STATE_VERSION, rev: 0 }
    Object.defineProperty(state, 'rev', { value: -1, enumerable: true, writable: true })
    await expect(writeSessionState(directory, state)).rejects.toThrow(/rev field that is not a non-negative safe integer/)
  })
})

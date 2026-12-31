import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DISPATCH_JOURNAL_FILENAME, appendDispatchLine, formatDispatchLine, noteDispatch } from '../src/dispatch-journal.ts'

const dirs: string[] = []
const journalOf = (): string => join(dirs.at(-1) as string, DISPATCH_JOURNAL_FILENAME)
const savedHome = process.env.DSH_HOME

afterEach(() => {
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-journal-'))
  dirs.push(dir)
  return dir
}

const entry = {
  sessionId: 'session-2b0c4057-1439-461c-afb0-ffb92a0f4bb4',
  turn: 3,
  step: 2,
  provider: 'deepseek-official',
  model: 'deepseek-v4-flash',
  attempt: 1,
}

/** Let a fire-and-forget append land before asserting on the file. */
async function flush(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, 50) })
}

describe('formatDispatchLine', () => {
  it('stamps local wall clock to the millisecond with the caller facts', () => {
    const line = formatDispatchLine(entry, new Date(2026, 11, 31, 3, 4, 5, 67))
    expect(line).toBe(
      '[2026-12-31 03:04:05.067] dispatch session=session-2b0c4057-1439-461c-afb0-ffb92a0f4bb4'
      + ' turn=3 step=2 provider=deepseek-official model=deepseek-v4-flash attempt=1\n',
    )
  })

  it('zero-pads every clock component', () => {
    expect(formatDispatchLine(entry, new Date(2026, 0, 2, 3, 4, 5, 7)))
      .toContain('[2026-01-02 03:04:05.007]')
  })
})

describe('appendDispatchLine', () => {
  it('appends one line per dispatch, keeping earlier lines', async () => {
    tempDir()
    await appendDispatchLine(formatDispatchLine(entry), dirs.at(-1))
    await appendDispatchLine(formatDispatchLine({ ...entry, attempt: 2 }), dirs.at(-1))
    const lines = readFileSync(journalOf(), 'utf8').trimEnd().split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('attempt=1')
    expect(lines[1]).toContain('attempt=2')
  })

  it('fails open when the account path cannot be written', async () => {
    const missing = join(tmpdir(), `dispatch-journal-absent-${Date.now()}`, 'nope', DISPATCH_JOURNAL_FILENAME)
    await expect(appendDispatchLine('line\n', missing)).resolves.toBeUndefined()
  })
})

describe('noteDispatch', () => {
  it('records the dispatch under an isolated DSH_HOME', async () => {
    const home = tempDir()
    process.env.DSH_HOME = home
    noteDispatch(entry)
    await flush()
    expect(readFileSync(join(home, DISPATCH_JOURNAL_FILENAME), 'utf8')).toContain('dispatch session=')
  })

  it('records nothing in an unisolated vitest run (no DSH_HOME)', async () => {
    const home = tempDir()
    process.env.DSH_HOME = home
    noteDispatch(entry)
    await flush()
    expect(existsSync(join(home, DISPATCH_JOURNAL_FILENAME))).toBe(true)
    delete process.env.DSH_HOME
    noteDispatch({ ...entry, attempt: 9 })
    await flush()
    const lines = readFileSync(join(home, DISPATCH_JOURNAL_FILENAME), 'utf8').trimEnd().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('attempt=1')
  })
})

/**
 * Input-audit batch route (input-action-audit-1230): `POST
 * /api/input-audit/batch` rides Connection's authenticated exact-fetch fence,
 * appends whitelisted action-level events to `<dir>/<day>.jsonl`, rejects
 * malformed bodies without dying, strips content-shaped fields a forged
 * client might smuggle (the privacy backstop), stops at the day-file cap,
 * sweeps expired day files on the rollover, and answers 500 with one stderr
 * line when the append fails (fail-open: the client drops the batch).
 */
import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  INPUT_AUDIT_BATCH_PATH,
  INPUT_AUDIT_DAY_FILE_CAP_BYTES,
  registerInputAudit,
} from '../src/input-audit-host.ts'

/** Throwaway directories this spec wrote day files into. */
const temporary: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

/** Fresh context, real Connection fetch registry, temp audit dir, and a POST helper. */
function fixture(options: { day?: string; dir?: string } = {}) {
  const ctx = new Context()
  const connection = new HostConnectionService(ctx, [])
  const handler = connection.createSharedFetchHandler('/api')
  const directory = options.dir ?? mkdtempSync(join(tmpdir(), 'input-audit-'))
  if (options.dir === undefined) temporary.push(directory)
  const day = options.day ?? '2026-12-30'
  registerInputAudit(ctx, { dir: () => directory, day: () => day })
  const post = (body: unknown) => handler.fetch(new Request(`http://localhost${INPUT_AUDIT_BATCH_PATH}`, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  }), connection.browserPeer)
  const get = () => handler.fetch(new Request(`http://localhost${INPUT_AUDIT_BATCH_PATH}`, { method: 'GET' }),
    connection.browserPeer)
  return { ctx, post, get, directory }
}

/** Parsed lines of one day file. */
function readLines(directory: string, day: string): Record<string, unknown>[] {
  return readFileSync(join(directory, `${day}.jsonl`), 'utf8')
    .split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('input-audit batch route', () => {
  it('appends a sanitized batch as JSONL and answers the accepted count', async () => {
    const { post, directory } = fixture()
    const response = await post({
      events: [
        { ts: 1, kind: 'keydown', keyClass: 'enter', isComposing: true, active: { tag: 'input', nth: 0 } },
        { ts: 2, kind: 'click', button: 0, target: { tag: 'button', role: 'option', nth: 3, testid: 'ask-option' } },
        { ts: 3, kind: 'send-attempt', source: 'card', sessionId: 'session-fixture' },
      ],
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, accepted: 3 })
    expect(readLines(directory, '2026-12-30')).toEqual([
      { ts: 1, kind: 'keydown', keyClass: 'enter', isComposing: true, active: { tag: 'input', nth: 0 } },
      { ts: 2, kind: 'click', button: 0, target: { tag: 'button', role: 'option', nth: 3, testid: 'ask-option' } },
      { ts: 3, kind: 'send-attempt', source: 'card', sessionId: 'session-fixture' },
    ])
  })

  it('strips content-shaped fields a forged client smuggles in (privacy backstop)', async () => {
    const { post, directory } = fixture()
    const response = await post({
      events: [{
        ts: 1, kind: 'keydown', keyClass: 'printable',
        text: 'SECRET-TEXT', value: 'SECRET-VALUE', ariaLabel: 'SECRET-LABEL', data: 'SECRET-DATA',
        target: { tag: 'input', nth: 0, textContent: 'SECRET-TARGET' },
      }],
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, accepted: 1 })
    const raw = readFileSync(join(directory, '2026-12-30.jsonl'), 'utf8')
    expect(raw).not.toContain('SECRET')
    expect(readLines(directory, '2026-12-30')).toEqual([
      { ts: 1, kind: 'keydown', keyClass: 'printable', target: { tag: 'input', nth: 0 } },
    ])
  })

  it('rejects malformed bodies loudly and stays alive for the next batch', async () => {
    const { post, directory } = fixture()
    expect((await post('not json')).status).toBe(400)
    expect((await post({})).status).toBe(400)
    expect((await post({ events: 'nope' })).status).toBe(400)
    expect((await post({ events: new Array(201).fill({ ts: 1, kind: 'click' }) })).status).toBe(400)
    expect(existsSync(join(directory, '2026-12-30.jsonl'))).toBe(false)
    const response = await post({ events: [{ ts: 1, kind: 'click', button: 0 }] })
    expect(response.status).toBe(200)
    expect(readLines(directory, '2026-12-30')).toHaveLength(1)
  })

  it('drops inadmissible events and keeps the rest', async () => {
    const { post, directory } = fixture()
    const response = await post({
      events: [
        { ts: 1, kind: 'hack' },
        'not-an-object',
        { kind: 'click' },
        { ts: 4, kind: 'focus', to: { tag: 'body' } },
      ],
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, accepted: 1 })
    expect(readLines(directory, '2026-12-30')).toEqual([{ ts: 4, kind: 'focus', to: { tag: 'body' } }])
  })

  it('answers 404 to other methods (the route registers POST only)', async () => {
    const { get } = fixture()
    expect((await get()).status).toBe(404)
  })

  it('stops appending once the day file reaches the cap, with one drop marker', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'input-audit-cap-'))
    temporary.push(directory)
    const file = join(directory, '2026-12-30.jsonl')
    writeFileSync(file, `${'x'.repeat(INPUT_AUDIT_DAY_FILE_CAP_BYTES - 1)}\n`, 'utf8')
    const before = statSync(file).size
    const { post } = fixture({ dir: directory })
    const response = await post({ events: [{ ts: 1, kind: 'click', button: 0 }] })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, accepted: 1 })
    const after = statSync(file).size
    // Capped: only the single drop marker may land — never another event line.
    expect(after - before).toBeLessThan(128)
    const tail = readFileSync(file, 'utf8').slice(-128)
    expect(tail).toContain('"kind":"drop"')
    expect(tail).not.toContain('"kind":"click"')
  })

  it('sweeps day files older than the retention window on the rollover', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'input-audit-sweep-'))
    temporary.push(directory)
    writeFileSync(join(directory, '2020-01-01.jsonl'), '{"ts":1,"kind":"click"}\n', 'utf8')
    writeFileSync(join(directory, '2026-12-22.jsonl'), '{"ts":1,"kind":"click"}\n', 'utf8')
    writeFileSync(join(directory, '2026-12-23.jsonl'), '{"ts":1,"kind":"click"}\n', 'utf8')
    writeFileSync(join(directory, 'notes.txt'), 'not a day file', 'utf8')
    const { post } = fixture({ dir: directory })
    const response = await post({ events: [{ ts: 1, kind: 'click', button: 0 }] })
    expect(response.status).toBe(200)
    expect(existsSync(join(directory, '2020-01-01.jsonl'))).toBe(false)
    expect(existsSync(join(directory, '2026-12-22.jsonl'))).toBe(false)
    expect(existsSync(join(directory, '2026-12-23.jsonl'))).toBe(true)
    expect(existsSync(join(directory, 'notes.txt'))).toBe(true)
    expect(existsSync(join(directory, '2026-12-30.jsonl'))).toBe(true)
  })

  it('answers 500 with one stderr line when the append fails (fail-open)', async () => {
    const blocker = mkdtempSync(join(tmpdir(), 'input-audit-blocker-'))
    temporary.push(blocker)
    // A FILE where a directory must be: mkdir fails, the route reports, lives.
    const notADirectory = join(blocker, 'occupied')
    writeFileSync(notADirectory, 'x', 'utf8')
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const { post } = fixture({ dir: notADirectory })
    const response = await post({ events: [{ ts: 1, kind: 'click', button: 0 }] })
    expect(response.status).toBe(500)
    expect(write.mock.calls.some(([line]) => String(line).includes('input-audit append failed'))).toBe(true)
    const retry = await post({ events: [{ ts: 2, kind: 'click', button: 0 }] })
    expect(retry.status).toBe(500)
  })

  it('pins the batch path the browser sampler posts to', () => {
    expect(INPUT_AUDIT_BATCH_PATH).toBe('/api/input-audit/batch')
  })
})

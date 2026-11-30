/**
 * 真根复现 (opt-in, machine-local): plants one plaintext generation in the
 * REAL session root, boots a fresh backend against it, and proves the startup
 * scan quarantines that stray while `list()` stays ok — the 2026-11-29
 * incident shape (residue present at boot) without restarting dsh web.
 *
 *   DSH_QUARANTINE_REPRO=1 vitest run \
 *     packages/session/session-persistence-jsonl/tests/real-root-quarantine-repro.spec.ts
 *
 * The only write to the real root is one dedicated Session directory under
 * the `_no-cwd` project, removed in `finally`; no other session file is
 * touched, and the spec fails loudly if that cleanup did not take. Skipped
 * by default so CI and normal runs never touch the machine's sessions
 * (same opt-in shape as `ab-real-home.spec.ts`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { sessionDir } from '../src/format.ts'

const enabled = process.env.DSH_QUARANTINE_REPRO === '1'
const root = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, 'sessions')
  : join(homedir(), '.dsh', 'sessions')
const sessionId = brandString<SessionId>('repro-quarantine-1129')
const sessionPath = sessionDir(root, undefined, sessionId)
const strayPath = join(sessionPath, 'session.v4.jsonl')
const quarantinedPath = join(sessionPath, 'quarantine', 'session.v4.jsonl')
const strayBytes = 'planted by real-root-quarantine-repro (2026-11-29)\n'

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
})

describe.skipIf(!enabled || !existsSync(root))('真根复现: startup-scan quarantine (opt-in)', () => {
  it('plants a stray, boots a fresh root scan, quarantines it, and keeps list() ok', { timeout: 180_000 }, async () => {
    const ctx = new Context()
    try {
      // 1. 人为放残留 (residue present before this process boots the root).
      await mkdir(sessionPath, { recursive: true })
      await writeFile(strayPath, strayBytes)
      await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
      const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)

      // 2. 启动后 session/list: the boot scan quarantines, then listing serves.
      const sessions = await ctx.sessionPersistence.list()
      const warnings = warn.mock.calls.map(call => String(call[0]))

      // 3. 残留被隔离 + 响亮日志命中。
      expect(await exists(strayPath)).toBe(false)
      expect(await readFile(quarantinedPath, 'utf8')).toBe(strayBytes)
      expect(warnings.some(message => message.includes('quarantined stray') && message.includes(strayPath))).toBe(true)

      // The real home holds thousands of sessions; an empty listing would be
      // the wrong root (report, don't silently "pass").
      expect(sessions.length, `expected real home with >100 sessions at ${root}`).toBeGreaterThan(100)
      console.log(`REPRO ${JSON.stringify({
        ok: true,
        root,
        sessions: sessions.length,
        planted: strayPath,
        quarantined: quarantinedPath,
        warn: warnings.find(message => message.includes('quarantined stray')) ?? null,
      })}`)
    } finally {
      // 4. 清理测试残留: the whole Session directory this spec created.
      await ctx.fiber.dispose()
      await rm(sessionPath, { recursive: true, force: true })
      const leftover = await exists(sessionPath)
      console.log(`REPRO_CLEANUP ${JSON.stringify({ sessionPath, leftover })}`)
      expect(leftover, `cleanup must remove ${sessionPath}`).toBe(false)
    }
  })
})

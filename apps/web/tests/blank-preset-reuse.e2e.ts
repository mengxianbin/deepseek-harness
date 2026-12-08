/** Blank Session reuse under the requested or default Agent preset through the shipped Web composition. */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { newEnglishPage } from './support.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

/** A preset these blank Sessions recorded that the deployment no longer declares. */
const UNDECLARED = 'liangshen'

describe('web e2e: blank Session reuse under the requested preset', () => {
  let scaffold: WebScaffold
  let browser: Browser
  const tripwires: ReturnType<typeof watchConsole>[] = []

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    browser = await chromium.launch()
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  /** Store a blank Session recorded under `agentPreset`, with a plan-mode switch, as the only member of a new Workspace. */
  async function storeBlank(sessionId: SessionId, folder: string, agentPreset: string): Promise<void> {
    const path = join(scaffold.workspaceCwd, folder)
    await mkdir(path)
    const workspace = await scaffold.ctx.workspaceRegistry.create(path)
    const handle = await scaffold.ctx.agents.create({
      sessionId,
      meta: { cwd: path, agentPreset },
      agentOptions: scaffold.ctx.agentDefaultModel.currentSelection(),
    })
    try {
      handle.agent.session.append('plan/mode', { active: true })
      await workspace.attachSession(sessionId)
    } finally {
      await handle.dispose()
    }
  }

  async function openPage(saved?: SessionId): Promise<Page> {
    const page = await newEnglishPage(browser)
    tripwires.push(watchConsole(page))
    if (saved !== undefined) {
      await page.addInitScript((id) => {
        localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: id }))
      }, saved)
    }
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.locator('[data-composer-input]').first().waitFor({ timeout: 30_000 })
    return page
  }

  async function selected(page: Page): Promise<string | undefined> {
    return page.evaluate(() => {
      const value = localStorage.getItem('dsh.sessions.current')
      return value === null ? undefined : (JSON.parse(value) as { sessionId?: string }).sessionId
    })
  }

  /**
   * The recorded preset event trail reads through the Session handle; the
   * mount check below asserts the complement directly: under the sealed
   * startup nothing mounts these blanks, so no live Agent object exists.
   */

  async function storedSelections(sessionId: SessionId): Promise<unknown[]> {
    await scaffold.ctx.sessionPersistence.flush()
    const handle = await scaffold.ctx.sessionPersistence.open(sessionId, 'read')
    try {
      const { events } = await handle.read()
      return events
        .filter((event: SessionEvent) => event.type === 'agent-preset/selected')
        .map((event: SessionEvent) => event.data)
    } finally {
      await handle.close()
    }
  }

  it('leaves a recorded blank untouched when startup has no saved selection', async () => {
    // create-origin-instr-1204 (Q3 ruling): with no send intent the startup
    // settles empty instead of connecting the Workspace to reclaim the blank —
    // no preset fallback is written, nothing is minted, and the selection
    // store persisting `{}` marks the settled-empty state.
    const stale = brandString<SessionId>('blank-undeclared')
    await storeBlank(stale, 'undeclared', UNDECLARED)

    const page = await openPage()
    await expect.poll(() => page.evaluate(() => localStorage.getItem('dsh.sessions.current'))).toBe('{}')
    // Nobody opened it: the disposed seed Agent never re-mounted, so there is
    // no mounted preset to fall back through at all.
    expect(scaffold.ctx.agents.get(stale)).toBeUndefined()
    expect(await storedSelections(stale)).toEqual([])
    expect(scaffold.ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(stale))?.sessionIds).toEqual([stale])
    expect(await page.getByRole('alert').allTextContents()).toEqual([])
  })

  it('leaves a saved blank under the preset it recorded untouched at startup', async () => {
    // create-origin-instr-1204 (Q3 ruling): the recorded-preset reclamation
    // is gone — the refusal settles the shell empty (clearing the persisted
    // selection), no preset switch is written, and the listed blank keeps the
    // preset its log recorded.
    const picked = brandString<SessionId>('blank-picked')
    await storeBlank(picked, 'picked', 'minimal')

    const page = await openPage(picked)
    await expect.poll(() => selected(page)).toBeUndefined()
    // Not restored: no startup path mounted the blank under any preset.
    expect(scaffold.ctx.agents.get(picked)).toBeUndefined()
    expect(await storedSelections(picked)).toEqual([])
    expect(scaffold.ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(picked))?.sessionIds).toEqual([picked])
    expect(await page.getByRole('alert').allTextContents()).toEqual([])
  })

  it('leaves a saved blank with an undeclared recorded preset untouched at startup', async () => {
    // create-origin-instr-1204 (Q3 ruling): the default-preset fallback that
    // used to run through the recorded-preset reclaim never starts — no
    // agent-preset/selected event is written, and the recorded undeclared
    // preset stays as it was.
    const saved = brandString<SessionId>('saved-undeclared')
    await storeBlank(saved, 'saved-undeclared', UNDECLARED)

    const page = await openPage(saved)
    await expect.poll(() => selected(page)).toBeUndefined()
    // The default-preset fallback never runs because nothing mounts the blank.
    expect(scaffold.ctx.agents.get(saved)).toBeUndefined()
    expect(await storedSelections(saved)).toEqual([])
    expect(scaffold.ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(saved))?.sessionIds).toEqual([saved])
    expect(await page.getByRole('alert').allTextContents()).toEqual([])
    for (const tripwire of tripwires) {
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
    }
  })
})

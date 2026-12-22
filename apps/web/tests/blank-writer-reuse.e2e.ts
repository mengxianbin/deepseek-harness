/** Blank Session writer acquisition through the shipped Web composition. */

import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { newEnglishPage } from './support.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const HELD = brandString<SessionId>('blank-held')
const FREE = brandString<SessionId>('blank-free')

describe.each([false, true])('web e2e: selected blank writer held: %s', (held) => {
  let scaffold: WebScaffold
  let browser: Browser
  let writer: SessionHandle | undefined
  const tripwires: ReturnType<typeof watchConsole>[] = []

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
    for (const sessionId of [HELD, FREE]) {
      const handle = await scaffold.ctx.agents.create({
        sessionId,
        meta: { cwd: scaffold.workspaceCwd },
        agentOptions: scaffold.ctx.agentDefaultModel.currentSelection(),
      })
      try {
        handle.agent.session.append('plan/mode', { active: true })
        await workspace.attachSession(sessionId)
      } finally {
        await handle.dispose()
      }
    }
    if (held) writer = await scaffold.ctx.sessionPersistence.open(HELD, 'write')
    browser = await chromium.launch()
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await writer?.close()
    await scaffold?.close()
  })

  async function openSavedBlank(sessionId = HELD): Promise<Page> {
    const page = await newEnglishPage(browser)
    tripwires.push(watchConsole(page))
    await page.addInitScript((id) => {
      localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: id }))
    }, sessionId)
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

  it('leaves the saved blanks and their writers untouched at startup', async () => {
    const page = await openSavedBlank()
    // create-origin-instr-1204 (Q3 ruling): a persisted selection naming a
    // blank is no longer reclaimed at startup — the refusal settles the shell
    // empty (clearing the persisted selection), no session/create goes out,
    // and both listed blanks keep exactly the writer state the scaffold gave
    // them: the held writer stays held, the free one stays free.
    await expect.poll(() => selected(page)).toBeUndefined()
    const members = scaffold.ctx.workspaceRegistry.list()[0]!.sessionIds
    expect(members).toHaveLength(2)
    expect(members).toEqual(expect.arrayContaining([HELD, FREE]))
    // The sealed startup never opened either blank: both seed Agents stayed
    // unmounted (the disposed seed never re-mounted), so no writer reclaim,
    // preset fallback, or create had a live Session to act on.
    expect(scaffold.ctx.agents.get(HELD)).toBeUndefined()
    expect(scaffold.ctx.agents.get(FREE)).toBeUndefined()
    if (held) {
      // The writer this describe holds is still its only holder: no startup
      // attempt took it.
      await expect(scaffold.ctx.sessionPersistence.open(HELD, 'write'))
        .rejects.toMatchObject({ name: 'SessionAlreadyOwnedError' })
    } else {
      // A free writer stayed free — the old startup reclaim would have
      // acquired it before opening the blank.
      const handle = await scaffold.ctx.sessionPersistence.open(HELD, 'write')
      await handle.close()
    }
    for (const tripwire of tripwires) {
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
    }
  })
})

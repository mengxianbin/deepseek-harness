/**
 * Session panel layout in the shipped Web composition. The panel's stylesheet
 * decides whether the docked panel has room, in the Chat View's end gutter or
 * by the transcript moving into its start gutter, and tells the plugin
 * through a 1px dock probe, and it lays out the rows that contributors mark.
 * jsdom cannot evaluate that stylesheet, so this measures the probe, the
 * panel, the toggle, the transcript, and the composer around the docking
 * boundaries, the motion of a panel that shows and hides, the drag that
 * reorders sections, and the working folder row without and with a
 * directory context menu.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed, onTestFinished } from 'vitest'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { saveFailureShot } from './support.ts'

const FIXTURE = fileURLToPath(new URL('../../../snapshots/web/fresh-round-trip/session.v3.jsonl', import.meta.url))
const MODE = webSnapshotMode()
const SEED_ID = brandString<SessionId>('session-panel-layout-web-e2e')
/** The gutter that holds the docked panel: 40px clear of the transcript, its 300px minimum width, and the 8px edge inset. */
const DOCK_GUTTER = 348
/** What the column gives back while a Session panel holds the end: that gutter plus the start lane. */
const PANEL_ROOM = DOCK_GUTTER + 64
/** What it keeps on each side while nothing holds the end, in body widths. */
const SIDE_CLEARANCE = 112
/** The body width at which the column starts yielding the panel's room instead of filling; below it the probe reads no room. */
const YIELD_AT = 1092
/**
 * A frame the docked panel sits in with room to spare. The column no longer
 * has a width of its own to back-solve from, so the old `TRANSCRIPT + 2 * gutter`
 * sizing is gone: the frame is chosen directly, and the docked column takes
 * whatever the body leaves after {@link PANEL_ROOM}.
 */
const WIDE_FRAME = 1600

/**
 * A page at the lane's baseline size whose origin stores no docking choice.
 * The lane's standard page starts with docking off; this file measures the
 * panel as a reader first meets it.
 */
function newPanelPage(browser: Browser): Promise<Page> {
  return browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: 'en-US', timezoneId: 'Asia/Shanghai' })
}

/** What the layout says about docking: the gutter, the probe, the panel's presentation and insets, and the toggle. */
function docking(page: Page) {
  return page.evaluate(() => {
    const layer = document.querySelector<HTMLElement>('[data-chat-aside]')
    const column = document.querySelector<HTMLElement>('[data-chat-flow]')
    const probe = document.querySelector<HTMLElement>('[data-session-panel-probe]')
    const toggle = document.querySelector<HTMLElement>('[data-session-panel-toggle]')
    if (layer === null || column === null || probe === null || toggle === null) {
      throw new Error('aside layer, transcript column, dock probe, or panel toggle is missing')
    }
    const frame = layer.getBoundingClientRect()
    const flow = column.getBoundingClientRect()
    const panel = document.querySelector<HTMLElement>('[data-session-panel]')
    const box = panel?.getBoundingClientRect()
    const body = document.querySelector<HTMLElement>('[data-conversation-content]')
    const scroll = document.querySelector<HTMLElement>('[data-conversation-scroll]')
    const style = body === null ? null : getComputedStyle(body)
    const read = (name: string): string => style?.getPropertyValue(name).trim() ?? ''
    return {
      gutter: (frame.width - flow.width) / 2,
      probe: probe.getBoundingClientRect().width,
      presentation: panel?.dataset['sessionPanel'] ?? null,
      expanded: toggle.getAttribute('aria-expanded'),
      panel: box === undefined ? null : { width: box.width, clear: box.left - flow.right, edge: frame.right - box.right },
      // The lengths a docking failure is about, so one dump names the cause:
      // the axis the body publishes, the boxes measured around it, the column
      // it stands at, the largest reserve the start gutter can give, the
      // reserve the panel asks for (empty while no `:has()` rule asks), and
      // the room step the probe reads.
      axis: read('--dsh-conversation-column-width'),
      frame: frame.width,
      flow: flow.width,
      scroll: scroll?.clientWidth ?? -1,
      content: read('--dsh-chat-content-width'),
      reserveMax: read('--dsh-chat-end-reserve-max'),
      reserve: read('--dsh-chat-end-reserve'),
      room: read('--dsh-session-panel-reserve-room'),
    }
  })
}

/** Open the seeded Session through the sidebar and wait for the panel's dock probe. */
async function openSeed(page: Page): Promise<void> {
  const session = page.locator(`[data-row-key="session:${SEED_ID}"]`)
  await expect.poll(async () => {
    if (await session.isVisible()) return true
    const group = page.locator('[role="treeitem"][aria-expanded]').first()
    if (await group.count() > 0 && await group.getAttribute('aria-expanded') === 'false') await group.click()
    return session.isVisible()
  }, { timeout: 15_000 }).toBe(true)
  await session.click()
  await page.locator('[data-session-panel-probe]').waitFor({ state: 'attached', timeout: 30_000 })
}

/**
 * What the layout says around the panel: the frame and the transcript column
 * in it, the width axis the body publishes for that column, the scrollport's
 * end inset, how far the composer card's center sits from the column's, the
 * dock probe, the panel, and the toggle.
 */
function layout(page: Page) {
  return page.evaluate(() => {
    const need = (selector: string): HTMLElement => {
      const element = document.querySelector<HTMLElement>(selector)
      if (element === null) throw new Error(`${selector} is missing`)
      return element
    }
    const frame = need('[data-chat-aside]').getBoundingClientRect()
    const flow = need('[data-chat-flow]').getBoundingClientRect()
    const card = need('[data-composer-card]').getBoundingClientRect()
    const panel = document.querySelector<HTMLElement>('[data-session-panel]')
    const box = panel?.getBoundingClientRect()
    return {
      frame: frame.width,
      column: flow.width,
      axis: Number.parseFloat(getComputedStyle(need('[data-conversation-content]')).getPropertyValue('--dsh-conversation-column-width')),
      before: flow.left - frame.left,
      after: frame.right - flow.right,
      inset: getComputedStyle(need('[data-conversation-scroll]')).paddingInlineEnd,
      composerOffset: (card.left + card.right - flow.left - flow.right) / 2,
      probe: need('[data-session-panel-probe]').getBoundingClientRect().width,
      presentation: panel?.dataset['sessionPanel'] ?? null,
      expanded: need('[data-session-panel-toggle]').getAttribute('aria-expanded'),
      panel: box === undefined ? null : { width: box.width, clear: box.left - flow.right, edge: frame.right - box.right },
    }
  })
}

/** Wait until the panel shows this way (null: not at all) and its entrance has finished. */
async function shows(page: Page, presentation: 'docked' | 'overlay' | null): Promise<void> {
  try {
    await expect.poll(async () => (await docking(page)).presentation, { timeout: 10_000 }).toBe(presentation)
  } catch (error) {
    // The reading that never reached `presentation`: the whole docking state,
    // so a failure names the gutter, probe, and panel instead of one field.
    throw new Error(`panel never showed ${String(presentation)}: ${JSON.stringify(await docking(page))}`, { cause: error })
  }
  if (presentation === null) return
  await page.locator('[data-session-panel]').evaluate(async (element) => {
    await Promise.all(element.getAnimations().map(animation => animation.finished))
  })
}

/**
 * The working folder row as laid out: its line, how far the centers of its
 * icon and menu columns sit from its edges, the room after its text, and what
 * the pointer state shows. `menu` is null while the menu part renders nothing.
 */
function rowLayout(page: Page) {
  return page.locator('[data-session-panel] [data-session-panel-project]').evaluate((element) => {
    const box = element.getBoundingClientRect()
    const icon = element.querySelector('[data-row-part="icon"]')!.getBoundingClientRect()
    const content = element.querySelector('[data-row-part="content"]')!
    const menu = element.querySelector<HTMLElement>('[data-row-part="menu"]')!
    const column = menu.getBoundingClientRect()
    const button = menu.querySelector('button')?.getBoundingClientRect()
    return {
      height: box.height,
      iconCenter: icon.left + icon.width / 2 - box.left,
      iconSize: [icon.width, icon.height],
      clipped: getComputedStyle(content).textOverflow,
      afterText: box.right - content.getBoundingClientRect().right,
      menu: button === undefined
        ? null
        : {
          center: box.right - (column.left + column.width / 2),
          target: [button.width, button.height],
          opacity: getComputedStyle(menu).opacity,
        },
      hovered: element.matches(':hover'),
      highlighted: getComputedStyle(element).backgroundColor !== 'rgba(0, 0, 0, 0)',
    }
  })
}

describe.skipIf(MODE === 'record')('web e2e: Session panel layout', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  /** Viewport width the application keeps outside the Chat frame. */
  let chrome = 0

  /**
   * Resize the window so the Chat frame is exactly `width` wide, and wait for
   * the layout to follow: the body publishes the scrollport's width a frame
   * after the resize, and the end inset derives from it.
   */
  async function setFrame(width: number): Promise<void> {
    await page.setViewportSize({ width: width + chrome, height: page.viewportSize()!.height })
    await expect.poll(() => page.evaluate(() => {
      const body = document.querySelector<HTMLElement>('[data-conversation-content]')
      const scroll = document.querySelector<HTMLElement>('[data-conversation-scroll]')
      const frame = document.querySelector<HTMLElement>('[data-chat-aside]')
      if (body === null || scroll === null || frame === null) return null
      const published = body.style.getPropertyValue('--dsh-conversation-viewport-width')
      return published === `${scroll.clientWidth}px` ? frame.getBoundingClientRect().width : null
    }), { timeout: 10_000 }).toBe(width)
  }

  beforeAll(async () => {
    scaffold = await launchWebScaffold()
    await seedSession(scaffold, await readFile(FIXTURE, 'utf8'), SEED_ID)
    browser = await chromium.launch()
    page = await newPanelPage(browser)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  }, 120_000)

  /** Open the seeded Session and learn how much of the window lies outside the Chat frame. */
  async function openSession(): Promise<void> {
    if (chrome !== 0) return
    await openSeed(page)
    const frame = await page.locator('[data-chat-aside]').evaluate(element => element.getBoundingClientRect().width)
    chrome = page.viewportSize()!.width - frame
  }

  afterAll(async () => {
    const failures: unknown[] = []
    try { await browser?.close() } catch (error) { failures.push(error) }
    try { await scaffold?.close() } catch (error) { failures.push(error) }
    if (failures.length > 0) throw new AggregateError(failures, 'Session panel layout teardown failed')
  })

  it('fills the transcript up to the dock it holds, keeps the end lane for the turn rail, and hands the width back when the preference is off', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-session-panel-dock'))
    await openSession()
    expect(Number.isInteger(chrome)).toBe(true)
    const toggle = page.locator('[data-session-panel-toggle]')
    const docked = { probe: 1, presentation: 'docked', expanded: 'true' }

    // A wide window: the column takes every pixel the panel's room leaves,
    // the panel docks at its minimum, and the start lane stays wide enough
    // for the turn rail parked inside the frame's end edge.
    await setFrame(1600)
    await shows(page, 'docked')
    const wide = await layout(page)
    expect(wide).toMatchObject({ after: DOCK_GUTTER, ...docked, panel: { width: 300, clear: 40, edge: 8 } })
    expect(wide.column).toBeCloseTo(wide.axis - PANEL_ROOM, 0)
    expect(wide.before).toBeGreaterThanOrEqual(40)

    // A narrower window keeps the same contract: the panel still has its
    // room, and the column still fills what the body leaves over.
    await setFrame(1200)
    await shows(page, 'docked')
    const narrow = await layout(page)
    expect(narrow.axis).toBeGreaterThanOrEqual(YIELD_AT)
    expect(narrow).toMatchObject({ after: DOCK_GUTTER, ...docked, panel: { width: 300, clear: 40, edge: 8 } })
    expect(narrow.column).toBeCloseTo(narrow.axis - PANEL_ROOM, 0)
    expect(narrow.before).toBeGreaterThanOrEqual(40)

    // The toggle hides the panel, which hands the whole width back: the
    // column fills the body less its side clearance, centered both ways. The
    // probe keeps reading room while the body can still give it — it reports
    // whether the docked panel would fit, not whether this reader asked for
    // it — so it stays at 1 here and only falls to 0 where the yield step
    // takes the room away.
    await toggle.click()
    await shows(page, null)
    const alone = await layout(page)
    expect(alone).toMatchObject({ inset: '0px', probe: 1, presentation: null, expanded: 'false', panel: null })
    expect(alone.column).toBeCloseTo(alone.axis - SIDE_CLEARANCE, 0)
    expect(Math.abs(alone.before - alone.after)).toBeLessThanOrEqual(2)
    expect(alone.before).toBeGreaterThanOrEqual(40)

    // It docks again, and a reload mounts it docked with the column already moved.
    await toggle.click()
    await shows(page, 'docked')
    expect((await layout(page)).after).toBe(DOCK_GUTTER)
    await page.reload({ waitUntil: 'load' })
    await openSeed(page)
    await shows(page, 'docked')
    const reloaded = await layout(page)
    expect(reloaded).toMatchObject({ after: DOCK_GUTTER, ...docked, panel: { width: 300, clear: 40, edge: 8 } })
    expect(reloaded.column).toBeCloseTo(reloaded.axis - PANEL_ROOM, 0)
    expect(tripwire.pageErrors).toEqual([])
  })

  it('hides the panel where the window cannot afford its room, floats it on request, and docks once it can', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-session-panel-overlay'))
    await openSession()
    const toggle = page.locator('[data-session-panel-toggle]')

    // Below the width at which the column yields the panel's room it fills
    // instead, the probe reads no room, and the panel hides.
    await setFrame(800)
    await shows(page, null)
    const cramped = await layout(page)
    expect(cramped.axis).toBeLessThan(YIELD_AT)
    expect(cramped).toMatchObject({ probe: 0, expanded: 'false', panel: null, inset: '0px' })
    expect(cramped.column).toBeCloseTo(cramped.axis - SIDE_CLEARANCE, 0)
    expect(Math.abs(cramped.before - cramped.after)).toBeLessThanOrEqual(2)

    // The toggle then opens it over the transcript, narrower than docked and at the same edge inset.
    await toggle.click()
    await shows(page, 'overlay')
    const overlay = await layout(page)
    expect(overlay).toMatchObject({ presentation: 'overlay', expanded: 'true', panel: { width: 280, edge: 8 } })
    expect(overlay.panel?.clear).toBeLessThan(0)
    await page.keyboard.press('Escape')
    await shows(page, null)
    expect((await layout(page)).expanded).toBe('false')

    // An open overlay gives way to the docked panel once the window can make the room.
    await toggle.click()
    await shows(page, 'overlay')
    await setFrame(1600)
    await shows(page, 'docked')
    expect(await layout(page)).toMatchObject({
      after: DOCK_GUTTER, probe: 1, expanded: 'true', panel: { width: 300, clear: 40, edge: 8 },
    })
    expect(tripwire.pageErrors).toEqual([])
  })

  it('moves the transcript with the panel when a press shows or hides it, and shows it at once on a reload', async () => {
    await openSession()
    // A page that does not ask for reduced motion, as the page of the other cases does.
    const moving = await newPanelPage(browser)
    onTestFinished(() => moving.close())
    onTestFailed(() => saveFailureShot(moving, 'web-e2e-session-panel-motion'))
    const errors = watchConsole(moving)
    // A window wide enough for the panel's room: the column moves into its start lane and the scrollport pads its end.
    await moving.setViewportSize({ width: 1600 + chrome, height: 1000 })
    await moving.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await openSeed(moving)
    await shows(moving, 'docked')
    /** The inset the settled layout holds, so the motion reads as a share of it rather than of a fixed number. */
    const total = await moving.evaluate(() => Number.parseFloat(
      getComputedStyle(document.querySelector<HTMLElement>('[data-conversation-scroll]')!).paddingInlineEnd,
    ))
    expect(total).toBeGreaterThan(0)
    /**
     * Sample what each frame shows until the page settles, in a task queued from the frame callback: it runs after
     * that frame's style, layout, size observers, and paint, so a state a size observer replaces is not reported.
     */
    const startSampling = () => moving.evaluate(() => {
      const frames: { inset: number; motion: string | null; opacity: number | null; edge: number | null; sideways: number }[] = []
      Object.assign(window, { sampled: frames })
      const channel = new MessageChannel()
      channel.port1.onmessage = (): void => {
        const scroll = document.querySelector<HTMLElement>('[data-conversation-scroll]')
        const panel = document.querySelector<HTMLElement>('[data-session-panel]')
        if (scroll !== null) {
          frames.push({
            inset: Number.parseFloat(getComputedStyle(scroll).paddingInlineEnd),
            motion: panel === null ? null : panel.dataset['sessionPanelMotion'] ?? 'none',
            opacity: panel === null ? null : Number(getComputedStyle(panel).opacity),
            edge: panel === null ? null : scroll.getBoundingClientRect().left + scroll.clientWidth - panel.getBoundingClientRect().right,
            sideways: scroll.scrollWidth - scroll.clientWidth,
          })
        }
        requestAnimationFrame(() => { channel.port2.postMessage(0) })
      }
      requestAnimationFrame(() => { channel.port2.postMessage(0) })
    })
    const sampled = () => moving.evaluate(() => (window as never as { sampled: {
      inset: number
      motion: string | null
      opacity: number | null
      edge: number | null
      sideways: number
    }[] }).sampled.splice(0))
    const toggle = moving.locator('[data-session-panel-toggle]')
    await startSampling()

    // The toggle hides the panel: it leaves over the same frames the transcript takes its room back.
    await toggle.click()
    await shows(moving, null)
    const leaving = await sampled()
    const exit = leaving.filter(frame => frame.motion === 'exit')
    expect(exit.length).toBeGreaterThan(4)
    expect(leaving.every((frame, index) => index === 0 || frame.inset <= leaving[index - 1]!.inset)).toBe(true)
    expect(exit.some(frame => frame.inset > total / 10 && frame.inset < total * 9 / 10)).toBe(true)
    // The slide stays inside the scrollport: a panel past its end edge would give the body a sideways scroll range,
    // whose bar lifts the composer for as long as it shows.
    expect(leaving.map(frame => frame.sideways).filter(range => range !== 0)).toEqual([])
    // One time and one curve: the panel's opacity and its slide across its 8px edge follow the inset's progress.
    for (const frame of exit) {
      expect(Math.abs(frame.opacity! - frame.inset / total)).toBeLessThan(0.06)
      expect(Math.abs(frame.edge! - 8 * frame.inset / total)).toBeLessThan(0.8)
    }
    expect(leaving.at(-1)).toEqual({ inset: 0, motion: null, opacity: null, edge: null, sideways: 0 })

    // The toggle shows it again: the same motion in reverse.
    await toggle.click()
    await shows(moving, 'docked')
    await expect.poll(() => moving.locator('[data-session-panel]').getAttribute('data-session-panel-motion')).toBeNull()
    const entering = await sampled()
    const enter = entering.filter(frame => frame.motion === 'enter')
    expect(enter.length).toBeGreaterThan(4)
    expect(entering.every((frame, index) => index === 0 || frame.inset >= entering[index - 1]!.inset)).toBe(true)
    expect(enter.some(frame => frame.inset > total / 10 && frame.inset < total * 9 / 10)).toBe(true)
    expect(entering.map(frame => frame.sideways).filter(range => range !== 0)).toEqual([])
    for (const frame of enter) {
      expect(Math.abs(frame.opacity! - frame.inset / total)).toBeLessThan(0.06)
      expect(Math.abs(frame.edge! - 8 * frame.inset / total)).toBeLessThan(0.8)
    }
    expect(entering.at(-1)).toEqual({ inset: total, motion: 'none', opacity: 1, edge: 8, sideways: 0 })

    // A window resized past the room and back shows and hides the panel at once: no frame is in between.
    const viewport = moving.viewportSize()!
    await moving.setViewportSize({ width: 700 + chrome, height: viewport.height })
    await shows(moving, null)
    await moving.setViewportSize(viewport)
    await shows(moving, 'docked')
    const resized = await sampled()
    expect(resized.filter(frame => frame.motion === 'enter' || frame.motion === 'exit')).toEqual([])
    expect(resized.map(frame => frame.sideways).filter(range => range !== 0)).toEqual([])
    expect(resized.filter(frame => frame.motion === 'none').every(frame => frame.opacity === 1 && frame.edge === 8)).toBe(true)

    // A reload, like a switch to another Session, mounts the panel shown: it is opaque and in place in its first frame.
    await moving.reload({ waitUntil: 'load' })
    await startSampling()
    await openSeed(moving)
    await shows(moving, 'docked')
    await moving.waitForTimeout(300)
    const arriving = (await sampled()).filter(frame => frame.motion !== null)
    expect(arriving.length).toBeGreaterThan(0)
    expect(new Set(arriving.map(frame => JSON.stringify(frame)))).toEqual(new Set([JSON.stringify({ inset: total, motion: 'none', opacity: 1, edge: 8, sideways: 0 })]))
    expect(errors.pageErrors).toEqual([])
  })

  it('reorders sections by dragging a title row, keeps Environment first, and keeps the order across a reload', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-session-panel-order'))
    await openSession()
    await setFrame(WIDE_FRAME)
    await shows(page, 'docked')
    // Give the Session a subagent and a running background job, so the panel shows three sections.
    const agent = scaffold.ctx.agents.get(SEED_ID)
    if (agent === undefined) throw new Error('the seeded Session has no live Agent')
    const release = Promise.withResolvers<{ status: 'completed' }>()
    onTestFinished(() => { release.resolve({ status: 'completed' }) })
    agent.session.append('subagent/catalog', {
      version: 2, childId: brandString<SessionId>('session-panel-layout-external'), childCreatedAt: Date.now(), mode: 'external',
      label: 'Review the docking rules',
    })
    // With Environment and one other section there is nowhere to move it: its title row offers no drag.
    const lone = page.locator('[data-session-panel] [data-session-panel-section="subagents"]').locator('h2').locator('..')
    await lone.waitFor({ timeout: 20_000 })
    await lone.hover()
    expect(await lone.evaluate(element => ({
      cursor: getComputedStyle(element).cursor,
      handle: getComputedStyle(element.querySelector('[data-session-panel-grip]')!).opacity,
      trailing: getComputedStyle(element.children[1]!).visibility,
    }))).toEqual({ cursor: 'auto', handle: '0', trailing: 'visible' })
    const start = (await lone.boundingBox())!
    await page.mouse.move(start.x + 40, start.y + start.height / 2)
    await page.mouse.down()
    await page.mouse.move(start.x + 40, start.y - 30, { steps: 6 })
    expect(await page.locator('[data-session-panel-section][data-dragging]').count()).toBe(0)
    await page.mouse.up()
    scaffold.ctx.jobs.start({
      kind: 'bash', label: 'pnpm run build', owner: agent.id,
      run: () => ({ done: release.promise, cancel: () => { release.resolve({ status: 'completed' }) } }),
    })
    const panel = page.locator('[data-session-panel]')
    const section = (id: string) => panel.locator(`[data-session-panel-section="${id}"]`)
    const head = (id: string) => section(id).locator('h2').locator('..')
    /** The ids of the sections that show, top to bottom. */
    const order = (): Promise<(string | null)[]> => panel.evaluate(element => [...element.querySelectorAll('[data-session-panel-section]')]
      .filter(node => getComputedStyle(node).display !== 'none').map(node => node.getAttribute('data-session-panel-section')))
    const stored = async (): Promise<unknown> =>
      JSON.parse(await page.evaluate(() => localStorage.getItem('dsh.sessionPanel.sectionOrder')) ?? 'null')
    const registered = ['environment', 'subagents', 'background-jobs']
    await expect.poll(order, { timeout: 20_000 }).toEqual(registered)

    // At rest the handle does not show and takes no room: the title's trailing count runs to the row's 6px padding.
    // Over the title row the handle shows on the rows' More column in place of the count, which keeps its box.
    await page.mouse.move(5, 5)
    const handle = (id: string) => head(id).evaluate((element) => {
      const mark = element.querySelector<HTMLElement>('[data-session-panel-grip]')!
      const trailing = element.children[1] as HTMLElement
      const box = element.getBoundingClientRect()
      const target = mark.getBoundingClientRect()
      return {
        cursor: getComputedStyle(element).cursor,
        opacity: getComputedStyle(mark).opacity,
        size: [target.width, target.height],
        center: box.right - (target.left + target.width / 2),
        trailing: trailing.textContent,
        trailingEnd: box.right - trailing.getBoundingClientRect().right,
        shown: getComputedStyle(trailing).visibility === 'visible',
      }
    })
    const resting = { cursor: 'grab', size: [24, 24], center: 14, trailing: '1 external', trailingEnd: 6 }
    expect(await handle('subagents')).toEqual({ ...resting, opacity: '0', shown: true })
    await head('subagents').hover()
    await expect.poll(async () => (await handle('subagents')).opacity).toBe('1')
    expect(await handle('subagents')).toEqual({ ...resting, opacity: '1', shown: false })
    expect(await head('background-jobs').locator('[data-session-panel-grip]').evaluate(element => getComputedStyle(element).opacity)).toBe('0')
    // Environment does not move: its title row is no drag source and has no handle.
    expect(await head('environment').evaluate(element => ({
      draggable: (element as HTMLElement).draggable,
      cursor: getComputedStyle(element).cursor,
      handles: element.querySelectorAll('[data-session-panel-grip]').length,
    }))).toEqual({ draggable: false, cursor: 'auto', handles: 0 })
    // The handle is a mark: the panel's title rows hold no button for it.
    expect(await panel.locator('h2 ~ [data-session-panel-grip]').evaluateAll(marks => marks.map(mark => mark.tagName))).toEqual(['SPAN', 'SPAN', 'SPAN'])

    /** Drag a section's title row to a point `dy` below the top of another section, resting there. */
    const dragOnto = async (from: string, onto: string, dy: number): Promise<void> => {
      const source = (await head(from).boundingBox())!
      const target = (await section(onto).boundingBox())!
      await page.mouse.move(source.x + 40, source.y + source.height / 2)
      await page.mouse.down()
      await page.mouse.move(source.x + 40, source.y - 12, { steps: 4 })
      await page.mouse.move(target.x + 40, target.y + dy, { steps: 8 })
      // A move onto a new element reports only the enter and the leave; one more within it reports the drag over it.
      await page.mouse.move(target.x + 42, target.y + dy)
    }
    const marks = () => panel.evaluate(element => [...element.querySelectorAll<HTMLElement>('[data-session-panel-section]')]
      .filter(node => getComputedStyle(node).display !== 'none')
      .map(node => [node.dataset['sessionPanelSection'], node.hasAttribute('data-dragging'), node.dataset['dropTarget'] ?? null]))

    // Drag Background jobs by its title row onto the upper half of Subagents.
    await dragOnto('background-jobs', 'subagents', 6)
    await expect.poll(marks).toEqual([['environment', false, null], ['subagents', false, 'before'], ['background-jobs', true, null]])
    // The landing line: 2px in the accent color on Subagents' top edge; the dragged section dims.
    const line = await section('subagents').evaluate((element) => {
      const style = getComputedStyle(element, '::after')
      return { height: style.height, top: style.top, painted: style.backgroundColor !== 'rgba(0, 0, 0, 0)' }
    })
    expect(line).toEqual({ height: '2px', top: '-1px', painted: true })
    expect(await section('background-jobs').evaluate(element => getComputedStyle(element).opacity)).toBe('0.5')
    await page.mouse.up()
    await expect.poll(order).toEqual(['environment', 'background-jobs', 'subagents'])
    // The stored order names every live section, including Shared tasks, which shows nothing in this Session.
    expect(await stored()).toEqual(['environment', 'background-jobs', 'subagents', 'shared-tasks'])
    await expect.poll(marks).toEqual([['environment', false, null], ['background-jobs', false, null], ['subagents', false, null]])

    // Over the upper half of Environment the line is on its bottom edge: a section lands after it, never before.
    await dragOnto('subagents', 'environment', 6)
    await expect.poll(marks).toEqual([['environment', false, 'after'], ['background-jobs', false, null], ['subagents', true, null]])
    await page.mouse.up()
    await expect.poll(order).toEqual(registered)
    expect(await stored()).toEqual(['environment', 'subagents', 'background-jobs', 'shared-tasks'])

    // The order survives a reload.
    await dragOnto('background-jobs', 'subagents', 6)
    await page.mouse.up()
    await expect.poll(order).toEqual(['environment', 'background-jobs', 'subagents'])
    await page.reload({ waitUntil: 'load' })
    await openSeed(page)
    await shows(page, 'docked')
    await expect.poll(order, { timeout: 20_000 }).toEqual(['environment', 'background-jobs', 'subagents'])
    // The arrow keys move nothing: only a drag reorders.
    await head('background-jobs').click()
    await page.keyboard.press('ArrowDown')
    expect(await order()).toEqual(['environment', 'background-jobs', 'subagents'])
    expect(tripwire.pageErrors).toEqual([])
  })

  it('lays the working folder row out by its marks, with no room or highlight for a menu that renders nothing', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-session-panel-row'))
    await openSession()
    await setFrame(WIDE_FRAME)
    await shows(page, 'docked')
    const row = page.locator('[data-session-panel] [data-session-panel-project]')
    await row.waitFor()
    await page.mouse.move(5, 5)
    // This composition registers no directory menu entries, so the shared More button renders nothing:
    // the text runs to the row's 6px padding, and the row has nothing to highlight for.
    const resting = { height: 28, iconCenter: 14, iconSize: [16, 16], clipped: 'ellipsis', afterText: 6, menu: null, highlighted: false }
    expect(await rowLayout(page)).toEqual({ ...resting, hovered: false })
    await row.hover()
    expect(await rowLayout(page)).toEqual({ ...resting, hovered: true })
    expect(tripwire.pageErrors).toEqual([])
  })

  it('puts a rendered menu on the panel end column and shows it, with the row highlight, on hover', async () => {
    // The directory context menu comes from Open In; SSH facts keep it from probing this runner's native applications.
    const withMenu = await launchWebScaffold({ openInAppEnvironment: createLaunchEnvironmentSnapshot([
      { source: 'process', values: { SSH_CONNECTION: '10.0.0.2 55000 10.0.0.9 22' } },
    ]) })
    onTestFinished(() => withMenu.close())
    await seedSession(withMenu, await readFile(FIXTURE, 'utf8'), SEED_ID)
    const other = await newPanelPage(browser)
    onTestFinished(() => other.close())
    onTestFailed(() => saveFailureShot(other, 'web-e2e-session-panel-row-menu'))
    await other.emulateMedia({ reducedMotion: 'reduce' })
    const errors = watchConsole(other)
    // Wide enough for the gutter to hold the docked panel.
    await other.setViewportSize({ width: 2200, height: 1000 })
    await other.goto(withMenu.authenticatedUrl, { waitUntil: 'load' })
    await openSeed(other)
    await shows(other, 'docked')
    const row = other.locator('[data-session-panel] [data-session-panel-project]')
    await row.locator('[data-row-part="menu"] button').waitFor({ state: 'attached' })
    await other.mouse.move(5, 5)
    // The 16px menu column and the 8px gap before it follow the text; the 24px target reaches past the column.
    const resting = { height: 28, iconCenter: 14, iconSize: [16, 16], clipped: 'ellipsis', afterText: 30 }
    expect(await rowLayout(other)).toEqual({
      ...resting, menu: { center: 14, target: [24, 24], opacity: '0' }, hovered: false, highlighted: false,
    })
    await row.hover()
    await expect.poll(async () => (await rowLayout(other)).menu?.opacity).toBe('1')
    expect(await rowLayout(other)).toEqual({
      ...resting, menu: { center: 14, target: [24, 24], opacity: '1' }, hovered: true, highlighted: true,
    })
    await other.mouse.move(5, 5)
    await expect.poll(async () => (await rowLayout(other)).highlighted).toBe(false)
    // The row's open menu keeps the row highlighted and the More button shown after the pointer leaves for the menu.
    await row.locator('[data-row-part="menu"] button').click()
    await other.getByRole('menu').waitFor()
    await other.mouse.move(5, 5)
    expect(await rowLayout(other)).toEqual({
      ...resting, menu: { center: 14, target: [24, 24], opacity: '1' }, hovered: false, highlighted: true,
    })
    await other.keyboard.press('Escape')
    await expect.poll(async () => (await rowLayout(other)).highlighted).toBe(false)
    expect(errors.pageErrors).toEqual([])
  })
})

/**
 * WorkspaceBrowser spacing contract, asserted against the CSS text on disk:
 * row fills share the shell's trailing inset, the stable scrollbar counts
 * inside it, and flat, grouped, and search views keep their intended rhythm.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/rows/WorkspaceBrowser.module.css', import.meta.url)), 'utf8')
const rowsCss = readFileSync(fileURLToPath(new URL('../src/client/rows/Rows.module.css', import.meta.url)), 'utf8')

/**
 * Declarations of one selector rule, keyed by property with whitespace collapsed.
 * Declaration order and trailing semicolons are normalized away.
 * @param selector - one exact selector, including a leading dot for local classes.
 * @returns the rule's declarations, or undefined when no such rule exists.
 */
function declarationsFrom(source: string, selector: string): Map<string, string> | undefined {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, ' ')
  const found = new Map<string, string>()
  for (const [, selectorList = '', body = ''] of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectorList.split(',').map(value => value.trim()).includes(selector)) continue
    for (const part of body.split(';')) {
      const colon = part.indexOf(':')
      if (colon === -1) continue
      found.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim().replace(/\s+/g, ' '))
    }
  }
  return found.size === 0 ? undefined : found
}

const declarations = (selector: string): Map<string, string> | undefined => declarationsFrom(css, selector)
const rowDeclarations = (selector: string): Map<string, string> | undefined => declarationsFrom(rowsCss, selector)

describe('WorkspaceBrowser.module.css list', () => {
  it('hides touch timestamps without hiding pending-interaction labels', () => {
    const touch = /@media \(hover: none\) \{([\s\S]*?)\n\}/.exec(rowsCss)?.[1]
    expect(touch).toContain('.sessionRow .timestamp')
    expect(touch).not.toMatch(/\.sessionRow(?:\.selected)? \.time[\s,{]/)
    // 置顶退役 (1202 face②): the pin strip rules are gone with PinSession.
    expect(rowDeclarations('.sessionRow .pinnedAction')).toBeUndefined()
    expect(rowDeclarations('.pinIndicator')).toBeUndefined()
    // The touch strip keeps hiding the quick-action block as a whole (its
    // archive verb lives in the More menu on touch).
    expect(touch).toContain('.sessionRow .rowQuickActions')
  })

  const root = declarations('.root')
  const listArea = declarations('.listArea')
  const list = declarations('.list')

  // The scroll-state rule repeats the expanded list-area selector, so ordinary rules are read before it.
  const [ordinaryCss = '', scrollStateCss = ''] = css.split('@container scroll-state(scrollable: bottom)')
  const expandedListArea = declarationsFrom(ordinaryCss, '.root:not(.rail) .listArea')

  it('scrolls the expanded list area as the section\'s own scroller while rows keep natural height', () => {
    expect(list?.get('overflow')).toBe('visible')
    expect(list?.get('overflow-y')).toBeUndefined()
    expect(list?.get('scrollbar-gutter')).toBeUndefined()
    expect(list?.get('padding-bottom')).toBe('16px')
    expect(listArea?.get('overflow')).toBe('visible')
    expect(expandedListArea?.get('display')).toBe('block')
    expect(expandedListArea?.get('overflow-x')).toBe('hidden')
    expect(expandedListArea?.get('overflow-y')).toBe('auto')
    expect(expandedListArea?.get('scrollbar-gutter')).toBe('stable')
    expect(expandedListArea?.get('margin-left')).toBe('-4px')
    expect(expandedListArea?.get('padding-left')).toBe('4px')
    expect(expandedListArea?.get('margin-right')).toBe('calc(2px - var(--dsh-sidebar-inline-padding))')
    expect(expandedListArea?.get('padding-right'))
      .toBe('calc(var(--dsh-sidebar-inline-padding) - var(--dsh-scrollbar-width) - 2px)')
    expect(root?.get('padding-right')).toBeUndefined()
    expect(declarations('.rail .listArea')).toBeUndefined()
    expect(declarations('.list::-webkit-scrollbar')).toBeUndefined()
  })

  it('leaves user scrolling to the sidebar viewport until it reaches its end', () => {
    const block = /^ \{([\s\S]*?)\n\}/.exec(scrollStateCss)?.[1] ?? ''
    expect(declarationsFrom(block, '.root:not(.rail) .listArea')?.get('overflow-y')).toBe('hidden')
  })

  it('keeps the expanded section at most one viewport tall, and exactly that tall while searching', () => {
    const expanded = declarations('.root:not(.rail)')
    expect(root?.get('position')).toBe('relative')
    expect(expanded?.get('flex')).toBe('none')
    // One shell viewport minus the shell's own spacer rows: the section then
    // fills the scrollport exactly, so the wheel has no shell slack to move the
    // toolbar or the list top with (sticky-list-anchored-1206). Outside the
    // sidebar the vars are unset and the cap falls back to a bare 100cqh.
    expect(expanded?.get('max-height'))
      .toBe('calc(100cqh - var(--dsh-sidebar-scroll-gap-top, 0px) - var(--dsh-sidebar-scroll-gap-bottom, 0px))')
    expect(expanded?.get('height')).toBeUndefined()
    expect(declarations('.root:not(.rail):has(.searchExpanded)')?.get('height')).toBe('100cqh')
    expect(declarations('.sectionHeader')?.get('background')).toBeUndefined()
    expect(root?.get('--workspace-toolbar-height')).toBe('36px')
    expect(root?.get('--workspace-toolbar-gap')).toBe('0px')
    expect(declarations('.sectionHeader')?.get('height')).toBe('var(--workspace-toolbar-height)')
    expect(declarations('.sectionHeader')?.get('margin-bottom')).toBe('var(--workspace-toolbar-gap)')
    expect(declarations('.searchExpanded')?.get('width')).toBe('100%')
    expect(declarations('.searchExpanded')?.get('margin-inline')).toBe('0')
  })

  it('keeps a keyboard-scrolled row clear of the workspace header pinned over it', () => {
    // Home/End/arrows focus a row, and the focus scroll subtracts the target's
    // scroll-margin — without it the first session landed behind the group's
    // pinned header and only a manual wheel pulled it back out.
    expect(rowDeclarations('.sessionRow')?.get('scroll-margin-top')).toBe('var(--dsh-workspace-header-clear, 0px)')
    expect(declarations('.groupSection > .sessionOverflowButton')?.get('scroll-margin-top')).toBe('var(--dsh-workspace-header-clear, 0px)')
    // The clearance is the header box plus the gap the rows keep under it, so
    // both stay in step with the layout the group section actually paints.
    expect(declarations('.groupSection')?.get('--dsh-workspace-header-clear')).toBe('calc(32px + 2px)')
    expect(rowDeclarations('.projectRow')?.get('height')).toBe('32px')
    // Only a grouped body publishes the var: flat and search rows keep a zero
    // margin and still scroll flush to the seat top.
    expect(rowDeclarations('.flatList .sessionRow')).toBeUndefined()
  })

  it('keeps 2px between rows and 4px between workspace groups', () => {
    expect(declarations('.flatList > * + *')?.get('margin-top')).toBe('2px')
    expect(declarations(".searchTree > [role='treeitem'] + [role='treeitem']")?.get('margin-top')).toBe('2px')
    expect(declarations('.groupSection > * + *')?.get('margin-top')).toBe('2px')
    expect(declarations('.groupSection + .groupSection')?.get('margin-top')).toBe('4px')
  })

  it('draws drag targets as a leading chevron joined to the insertion line', () => {
    const listTopMarker = declarations('.listTopDropIndicator')
    const workspaceMarker = declarations('.workspaceDropBefore::before')
    const sessionMarker = rowDeclarations('.sessionRow.dropBefore::before')
    expect(listTopMarker?.get('top')).toBe('-8px')
    expect(listTopMarker?.get('left')).toBe('0')
    expect(listTopMarker?.get('right')).toBe('0')
    expect(workspaceMarker?.get('left')).toBe('0')
    expect(sessionMarker?.get('left')).toBe('calc(-1 * var(--dsh-sidebar-paint-inset))')
    expect(sessionMarker?.get('right')).toBe('calc(4px - var(--dsh-sidebar-paint-inset))')
    for (const marker of [listTopMarker, workspaceMarker, sessionMarker]) {
      expect(marker?.get('height')).toBe('12px')
      expect(marker?.get('background')).not.toContain('radial-gradient')
      expect(marker?.get('background')).toContain('55deg')
      expect(marker?.get('background')).toContain('125deg')
      expect(marker?.get('background')).toContain('calc(50% - 1px) calc(50% + 1px)')
      expect(marker?.get('background')).toContain('0 0 / 5px 7px')
      expect(marker?.get('background')).toContain('0 5px / 5px 7px')
      expect(marker?.get('background')).toContain('4px 5px / calc(100% - 4px) 2px')
    }
  })

  it('keeps the overflow control, search field, and row heights', () => {
    expect(declarations('.sessionOverflowButton')?.get('height')).toBe('28px')
    expect(declarations('.searchExpanded')?.get('height')).toBe('32px')
    expect(rowDeclarations('.projectRow')?.get('height')).toBe('32px')
    expect(rowDeclarations('.sessionRow')?.get('height')).toBe('32px')
    // One leading status cell for every session row, grouped or flat: the cell
    // hosts either the row's status dot or the leading seat, and it reserves its
    // own box, so the title's one shared margin below needs no per-view override.
    expect(rowDeclarations('.slot')?.get('width')).toBe('16px')
    expect(rowDeclarations('.slot')?.get('height')).toBe('20px')
    expect(rowDeclarations('.sessionRow .title')?.get('margin')).toBe('0 12px 0 var(--dsh-sidebar-label-gap)')
    expect(rowDeclarations('.searchResultRow')?.get('min-height')).toBe('48px')
    expect(rowDeclarations('.searchResultTitle')?.get('margin')).toBe('0 var(--dsh-sidebar-label-gap)')
  })

  it('paints selected as a blue frame and hover as a brightness layer, never the same fill (session-row-redesign-1202 ②)', () => {
    // §五: selected = the sky-blue frame on the row's EXISTING border-inline
    // paint slot — a color, not a fill, so it never reads as hover.
    const selected = rowDeclarations('.sessionRow.selected')
    expect(selected?.get('border-inline-color')).toBe('#58a2f2')
    expect(selected?.get('background-color')).toBeUndefined()
    // §五: hover = the brightness layer (label-primary mixed down), a different
    // channel AND a different value than the selected frame — the two states
    // can never collapse into one color (the pre-1202 shared-var defect).
    // 档位钮拦截 (2026-12-03): the hover layer is gated off while the pointer
    // rests on [data-fsm-tri] — the control is its own hover domain.
    const hover = rowDeclarations('.sessionRow:hover:not(:has([data-fsm-tri]:hover))')?.get('background-color')
    expect(hover).toBe('color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent)')
    expect(hover).not.toBe('#58a2f2')
    // §五: archivable = the constant faint-green base layer under both.
    expect(rowDeclarations('.sessionRow.archivable')?.get('background-color'))
      .toBe('color-mix(in srgb, #34c759 14%, transparent)')
  })

  it('keeps the trailing tier seat resident while hover swaps time for actions (session-row-redesign-1202 ②)', () => {
    // The resident fifth segment: fixed box pushed to the flex end.
    const trailing = rowDeclarations('.rowTrailing')
    expect(trailing?.get('flex')).toBe('none')
    expect(trailing?.get('display')).toBe('inline-flex')
    expect(trailing?.get('margin-inline-start')).toBe('auto')
    // The swap itself: the resting strip hides, the action strip shows… (both
    // gated off [data-fsm-tri]: the tier control never swaps the row under it)
    expect(rowDeclarations('.sessionRow:hover:not(:has([data-fsm-tri]:hover)) .rowResting')?.get('display')).toBe('none')
    expect(rowDeclarations('.sessionRow:hover:not(:has([data-fsm-tri]:hover)) .rowActions')?.get('display')).toBe('inline-flex')
    // …but no rule ever hides the trailing seat with them (换内容不挪列: the
    // title's flex:1 absorbs the swap while the seat's column stands still).
    const hiding = [...rowsCss.replace(/\/\*[\s\S]*?\*\//g, ' ').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, selectors, body]) => (selectors ?? '').includes('.rowTrailing') && /display:\s*none/.test(body ?? ''))
    expect(hiding).toHaveLength(0)
    expect(rowDeclarations('.sessionRow .title')?.get('flex')).toBe('1')
  })

  it('shares action spacing and inset backgrounds without moving the title column', () => {
    for (const selector of ['.projectRow', '.sessionRow']) {
      expect(rowDeclarations(selector)?.get('padding')).toBe('0 8px')
      expect(rowDeclarations(selector)?.get('background-clip')).toBe('padding-box')
      expect(rowDeclarations(selector)?.get('border-inline')).toBe('var(--dsh-sidebar-paint-inset) solid transparent')
    }
    expect(rowDeclarations('.rowActions')?.get('gap')).toBe('12px')
    expect(rowDeclarations('.iconButton')?.get('width')).toBe('24px')
    expect(rowDeclarations('.time')?.get('margin-inline-end')).toBe('-1px')
  })

  it('pins the workspace group header at the seat top while its section scrolls (header-sticky-1113)', () => {
    expect(rowDeclarations('.projectRow')?.get('position')).toBe('sticky')
    expect(rowDeclarations('.projectRow')?.get('top')).toBe('0')
    expect(rowDeclarations('.projectRow')?.get('background-color')).toBe('var(--dsw-specific-sidebar-fill)')
    // The wrapper is the sticky subject (the row itself is clamped by that
    // 32px containing block), and the live DOM wrapper is a block-level span —
    // never a bare div — so the subject selector must match any classed parent.
    expect(rowDeclarations('[class]:has(> .projectRow)')?.get('position')).toBe('sticky')
    expect(rowDeclarations('[class]:has(> .projectRow)')?.get('top')).toBe('0')
  })

  it('left-aligns the whole header row now that the title label is gone (2026-11-26)', () => {
    // No 工作区 / 会话 label leads the row any more, so the search control and
    // every icon after it pack against the left edge instead of floating right.
    expect(declarations('.sectionHeader')?.get('justify-content')).toBe('flex-start')
    expect(declarations('.searchSlot')?.get('margin-left')).toBeUndefined()
    expect(declarations('.sectionLabel')).toBeUndefined()
    expect(declarations('.sectionLabelHidden')).toBeUndefined()
    // The clipped action window still holds exactly the two cluster buttons;
    // the 安康位 shield and alert inbox stay their siblings AFTER it.
    expect(declarations('.headerActions')?.get('max-width')).toBe('60px')
  })

  it('extends native row action targets while retaining the compact layout footprint', () => {
    const button = rowDeclarations('.iconButton')
    expect(button?.get('width')).toBe('24px')
    expect(button?.get('height')).toBe('24px')
    expect(button?.get('margin')).toBe('-4px')
    expect(button?.get('background')).toBe('transparent')
    expect(rowDeclarations('.iconButton::after')).toBeUndefined()
    expect(rowDeclarations('.iconButton:focus-visible')?.get('outline-offset')).toBe('-2px')
  })

  it('enables header spacing transitions only for search gestures in wide layout', () => {
    expect(declarations('.root:not(.rail) .sectionHeader')?.get('transition')).toBeUndefined()
    const selector = '.root:not(.rail) .sectionHeader.searchSpacingMotion'
    const [ordinary = '', reduced = ''] = css.split('@media (prefers-reduced-motion: reduce)')
    expect(declarationsFrom(ordinary, selector)?.get('transition'))
      .toBe('margin-right 180ms var(--ds-ease-in-out), padding-inline 180ms var(--ds-ease-in-out), gap 180ms var(--ds-ease-in-out)')
    expect(declarationsFrom(reduced, selector)?.get('transition')).toBe('none')
  })

  it('aligns the expanded search field without changing list scroll ownership', () => {
    const header = declarations('.root:not(.rail) .sectionHeader:has(.searchExpanded)')
    expect(header?.get('margin-right')).toBe('0')
    expect(header?.get('padding-inline')).toBe('calc(var(--dsh-sidebar-paint-inset) + 1px)')
    expect(header?.get('gap')).toBe('0')
    expect(declarations('.root:not(.rail) .sectionHeader:not(:has(.searchExpanded))')?.get('padding-right')).toBe('1px')
    expect(declarations('.root:not(.rail) .sectionHeader:not(:has(.searchExpanded))')?.get('margin-right')).toBe('-4px')
    expect(declarations('.searchExpanded')?.get('width')).toBe('100%')
    expect(declarations('.searchExpanded')?.get('margin-inline')).toBe('0')
    expect(declarations('.searchExpanded .searchButton')?.get('height')).toBe('32px')
    expect(declarations('.sectionHeader .wide.sectionLabelHidden')?.get('margin-right')).toBe('0')
    expect(declarations('.list')?.get('overflow')).toBe('visible')
    expect(declarations('.listArea')?.get('min-height')).toBe('0')
  })

  it('marquees a clipped session title on row hover', () => {
    // The shared MarqueeText animates the travel and fades the clipping
    // edges; the row's stylesheet sizes the cell and keeps it unclipped on hover.
    expect(rowDeclarations('.sessionRow .title')?.get('flex')).toBe('1')
    expect(rowDeclarations('.sessionRow:hover:not(:has([data-fsm-tri]:hover)) .title')?.get('text-overflow')).toBe('clip')
  })

  it('the trailing tier control owns its hover: every .sessionRow:hover rule is gated off it (2026-12-03 拦截)', () => {
    // 用户 2026-12-03:「挡位按钮的 hover 没有拦截会话行的 hover」— the button's
    // hover domain is the button alone, so no row-hover rule may fire while the
    // pointer rests on [data-fsm-tri] (bg / action strip / time swap / title).
    const hoverSelectors = [...rowsCss.replace(/\/\*[\s\S]*?\*\//g, ' ').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .map(([, selectors]) => (selectors ?? '').split(',').map(value => value.trim()))
      .flat()
      .filter(selector => selector.includes('.sessionRow:hover'))
    expect(hoverSelectors.length).toBeGreaterThanOrEqual(4)
    for (const selector of hoverSelectors) {
      expect(selector).toContain(':not(:has([data-fsm-tri]:hover))')
    }
  })

  it('pins both rail controls to the shared left anchor during the column slide', () => {
    expect(declarations('.rail .sectionHeader')?.get('justify-content')).toBe('flex-start')
    expect(declarations('.rail .iconButton')?.get('width')).toBe('36px')
    expect(declarations('.rail .search')?.get('width')).toBe('36px')
  })

  it('drops the removed queue segment and alarm line styles (queue-zone-1113)', () => {
    // The global segment (section, count bar, rows clip, empty line, fold
    // chevron) went away with the ruling — no rule may survive for it.
    for (const removed of [
      '.queueSection', '.queueToggle', '.queueRows', '.queueEmpty', '.queueChevron', '.queueChevronOpen',
    ]) expect(declarations(removed), removed).toBeUndefined()
    expect(css).not.toContain('[data-queue-scroll]')
    // 2026-11-26: the 安康位 alarm line is gone from the list head too, so its
    // box, button and expansion body all lose their rules with it.
    for (const removed of ['.queueHealth', '.queueHealthButton', '.queueHealthDetail']) {
      expect(declarations(removed), removed).toBeUndefined()
    }
    expect(css).not.toContain('queue-health')
    // The group header's two counts ride the title's line as plain grey
    // statistics (header-count-1213): same 12px/20px, spaced clear of the
    // name; the retired red/yellow badge rules are gone entirely (全灰裁定 —
    // statistics carry no colour, the row lights keep the anchors).
    expect(rowDeclarations('.stoppedCount')?.get('font-size')).toBe('12px')
    expect(rowDeclarations('.stoppedCount')?.get('line-height')).toBe('20px')
    expect(rowDeclarations('.stoppedCount')?.get('margin-inline-start')).toBe('14px')
    expect(rowDeclarations('.stoppedCount')?.get('color')).toBe('var(--dsw-alias-label-secondary)')
    for (const removed of ['.attentionBadges', '.attentionCount', '.attentionDot', '.attentionSeparator']) {
      expect(rowDeclarations(removed), removed).toBeUndefined()
    }
    expect(css).not.toContain("data-attention='failed'")
    expect(css).not.toContain("data-attention='pending'")
  })

  it('sizes both group header counts as matching plain grey statistics (header-count-1213)', () => {
    // Both counts ride the same 12px/20px line at weight 500 (reference
    // information, not an attention target) in the secondary label grey,
    // tabular so the numbers never jitter — colour stays reserved for the row
    // lights. The circled-pause glyph carries no box rule (the ring lives in
    // the svg); only its geometry-pinning rule may exist.
    const total = rowDeclarations('.sessionCount')
    const stopped = rowDeclarations('.stoppedCount')
    expect(total?.get('font-size')).toBe('12px')
    expect(total?.get('line-height')).toBe('20px')
    expect(total?.get('font-weight')).toBe('500')
    expect(total?.get('font-variant-numeric')).toBe('tabular-nums')
    expect(total?.get('color')).toBe('var(--dsw-alias-label-secondary)')
    expect(total?.get('margin-inline-start')).toBe('14px')
    // Same geometry on both — one visual family, no second definition drifting.
    expect(stopped?.get('font-size')).toBe(total?.get('font-size'))
    expect(stopped?.get('font-weight')).toBe(total?.get('font-weight'))
    expect(stopped?.get('color')).toBe(total?.get('color'))
    expect(stopped?.get('margin-inline-start')).toBe(total?.get('margin-inline-start'))
    // No box geometry leaks onto either count (the glyph draws its own ring).
    for (const count of [total, stopped]) {
      expect(count?.get('width')).toBeUndefined()
      expect(count?.get('border-radius')).toBeUndefined()
    }
    expect(rowDeclarations('.stoppedGlyph')?.get('display')).toBe('block')
  })
})

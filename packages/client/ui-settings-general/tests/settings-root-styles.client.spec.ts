/** Settings carrier geometry is independent of contributed launcher markup. */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/SettingsRoot.module.css', import.meta.url), 'utf8')

it('keeps the indicator carrier full-width without inspecting account state', () => {
  expect(css).toMatch(/\.triggerRow\s*\{[^}]*width: 100%;[^}]*margin: 4px 0;/)
  expect(css).not.toContain('data-signed-out')
  expect(css).toMatch(/\.triggerRow\.railRow\s*\{[^}]*width: 36px;/)
})

it('grows the fallback carrier so the trailing cluster docks at the row end (FORK sidebar-foot-dock-1202)', () => {
  // The foot's settings seat fills the row (ui-sidebar); this growth inside it
  // parks the start stamp / frame pill / restart against the ⋯ anchor, so the
  // cluster's x derives from the sidebar width. The contributed launcher
  // carries the same growth (AccountMenu.root, asserted there).
  expect(css).toMatch(/\.trigger\s*\{[^}]*flex: 1;[^}]*min-width: 0;/)
  // The trigger keeps compressing (min-width: 0) so the cluster never loses
  // its dock, but the gear glyph inside it must not compress along: flex:none
  // pins the svg at its natural size at every column width.
  expect(css).toMatch(/\.trigger > svg\s*\{[^}]*flex: none;[^}]*\}/)
})

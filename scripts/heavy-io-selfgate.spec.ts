import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SELF_GATING_SCRIPT_PATHS, isSelfGatingCommand } from './heavy-io-selfgate.ts'

/**
 * List truthfulness (heavy-bareface-gate-1202): every listed script really
 * calls `enterHeavyIoGate`, so the runner-side deferral (build-stamp segments,
 * run-gates raw leaves) agrees with the guard-side structural admission check
 * (m-note `tree-bind-gate._io_script_self_gating` reads the same token from
 * the script source). A list entry without the call would make the two layers
 * disagree — guard blocks while the runner defers the wrap — so the list is
 * pinned against the sources here instead of by bare memory (AGENTS #14).
 */
describe('heavy-io-selfgate list truthfulness', () => {
  for (const relative of SELF_GATING_SCRIPT_PATHS) {
    it(`${relative} source calls enterHeavyIoGate`, () => {
      const source = readFileSync(resolve(import.meta.dirname, '..', relative), 'utf8')
      expect(source).toContain('enterHeavyIoGate')
    })
  }

  it('boundary-aware match: a nested scripts/build.ts path does not match', () => {
    // The documented non-self-gating entry (`native/system/scripts/build.ts`)
    // must not be swallowed by the `scripts/build.ts` pattern.
    expect(isSelfGatingCommand('node scripts/native/system/scripts/build.ts')).toBe(false)
    expect(isSelfGatingCommand('node scripts/build.ts --scope check-split')).toBe(true)
  })
})

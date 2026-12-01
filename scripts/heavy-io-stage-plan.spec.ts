/**
 * Stage-table cwd scoping (stage-table-scope-1201).
 *
 * The sidecar table is knowledge of the tree that owns it: its stage commands
 * are repo-relative harness commands. The gate, however, is invoked cross-repo
 * — the linked leg dispatches `pnpm build` inside dsh-web, where applying the
 * harness table replaced a runnable build with `'tsx' is not recognized`
 * (34 consecutive linked-build failures, 2026-11-30 → 2026-12-01). These
 * cases pin the scope rule:
 *  ① default table declares inside its owning tree (own build unchanged),
 *  ② default table is silent in any foreign cwd (linked leg runs the
 *     original command undeclared — fail-open, never a refusal),
 *  ③ an explicit DSH_HEAVY_IO_STAGES_FILE override is operator intent and
 *     applies in any cwd,
 *  ④ an explicit --stage-plan flag still wins over both.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { defaultStageTablePath, resolveStagePlan } from './heavy-io-stage-plan.ts'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))

function scratchDir(name: string): string {
  return mkdtempSync(join(tmpdir(), `stage-plan-scope-${name}-`))
}

function writeTable(dir: string, entries: unknown[]): string {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'table.json')
  writeFileSync(path, JSON.stringify({ version: 1, entries }))
  return path
}

/** Write a tree-local sidecar table at `<tree>/scripts/heavy-io-stages.json` (本树表本树带). */
function writeLocalTable(tree: string, entries: unknown[]): void {
  mkdirSync(join(tree, 'scripts'), { recursive: true })
  writeFileSync(join(tree, 'scripts', 'heavy-io-stages.json'), JSON.stringify({ version: 1, entries }))
}

const BUILD_ENTRY = {
  id: 'build-complete-scopes',
  pattern: '^(?:tsx scripts/build\\.ts|(?:pnpm|npm|yarn) (?:run )?build)$',
  stages: [
    { name: 'artifacts', cmd: 'tsx scripts/build.ts --scope artifacts' },
    { name: 'check', cmd: 'tsx scripts/build.ts --scope check' },
  ],
}

/**
 * The real dsh-web entry shape (dshweb-stage-split-1202): the linked leg feeds
 * the literal `pnpm build` with cwd inside the dsh-web tree, and the tree's
 * own table splits it into the dependency waves. Stage cmds are package.json
 * `build:stage-*` keys so the freeze build-family whitelist admits them.
 */
const DSH_WEB_ENTRY = {
  id: 'dsh-web-build-split',
  pattern: '^(?:pnpm|npm|yarn) (?:run )?build$',
  stages: [
    { name: 'packages', cmd: 'pnpm run build:stage-packages' },
    { name: 'aggregate', cmd: 'pnpm run build:stage-aggregate' },
  ],
}

describe('stage table cwd scope', () => {
  it('① default table declares `pnpm build` inside its owning tree', async () => {
    const plan = await resolveStagePlan('pnpm build', {}, undefined, repositoryRoot)
    expect(plan.declared).toBe(true)
    expect(plan.source).toBe('table')
    expect(plan.stages.map(stage => stage.name)).toEqual(['artifacts', 'check'])
  })

  it('② default table stays silent in a foreign cwd — the original command runs undeclared', async () => {
    const foreign = scratchDir('foreign')
    try {
      // The exact linked-leg shape: harness gate, dsh-web cwd, `pnpm build`.
      const plan = await resolveStagePlan('pnpm build', {}, undefined, foreign)
      expect(plan).toEqual({ stages: [], declared: false, source: 'none' })
      // A subdirectory of the foreign tree is foreign too.
      const subdir = join(foreign, 'packages', 'dsh-task-fsm')
      mkdirSync(subdir, { recursive: true })
      const nested = await resolveStagePlan('pnpm build', {}, undefined, subdir)
      expect(nested.declared).toBe(false)
    } finally {
      rmSync(foreign, { recursive: true, force: true })
    }
  })

  it('②b a subdirectory of the owning tree still declares (cwd below root)', async () => {
    const subdir = join(repositoryRoot, 'scripts')
    const plan = await resolveStagePlan('pnpm build', {}, undefined, subdir)
    expect(plan.declared).toBe(true)
    expect(plan.source).toBe('table')
  })

  it('③ an explicit table override applies in any cwd (operator intent)', async () => {
    const dir = scratchDir('override')
    try {
      const table = writeTable(dir, [BUILD_ENTRY])
      const foreign = join(dir, 'foreign-tree')
      mkdirSync(foreign, { recursive: true })
      const plan = await resolveStagePlan('pnpm build', { DSH_HEAVY_IO_STAGES_FILE: table }, undefined, foreign)
      expect(plan.declared).toBe(true)
      expect(plan.source).toBe('table')
      expect(plan.entryId).toBe('build-complete-scopes')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('③b a missing explicit override stays fail-soft undeclared in any cwd', async () => {
    const plan = await resolveStagePlan('pnpm build', { DSH_HEAVY_IO_STAGES_FILE: join(tmpdir(), 'no-such-stage-table.json') }, undefined, repositoryRoot)
    expect(plan).toEqual({ stages: [], declared: false, source: 'none' })
  })

  it('④ an explicit --stage-plan flag wins over cwd scoping', async () => {
    const dir = scratchDir('flag')
    try {
      const planFile = join(dir, 'plan.json')
      writeFileSync(planFile, JSON.stringify({ stages: [{ name: 'only', cmd: 'echo staged' }] }))
      const foreign = join(dir, 'foreign-tree')
      mkdirSync(foreign, { recursive: true })
      const plan = await resolveStagePlan('pnpm build', {}, planFile, foreign)
      expect(plan).toEqual({ stages: [{ name: 'only', cmd: 'echo staged' }], declared: true, source: 'flag' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('default table path resolves beside the module (scope root derivation depends on it)', () => {
    const path = defaultStageTablePath()
    expect(path.replace(/\\/g, '/')).toMatch(/\/scripts\/heavy-io-stages\.json$/)
  })
})

describe('cwd-local sidecar table (dshweb-stage-split-1202, 本树表本树带)', () => {
  it('⑤ a foreign tree carrying its own table declares for its linked-leg cwd (stages 非空)', async () => {
    const tree = scratchDir('local-table')
    try {
      writeLocalTable(tree, [DSH_WEB_ENTRY])
      // The exact linked-leg shape: harness gate, dsh-web-shaped cwd, `pnpm build`.
      const plan = await resolveStagePlan('pnpm build', {}, undefined, tree)
      expect(plan.declared).toBe(true)
      expect(plan.source).toBe('table')
      expect(plan.entryId).toBe('dsh-web-build-split')
      expect(plan.stages.map(stage => stage.name)).toEqual(['packages', 'aggregate'])
      expect(plan.stages.every(stage => stage.cmd !== '')).toBe(true)
    } finally {
      rmSync(tree, { recursive: true, force: true })
    }
  })

  it('⑤b a subdirectory of that tree still declares (the walk climbs to the table)', async () => {
    const tree = scratchDir('local-table-sub')
    try {
      writeLocalTable(tree, [DSH_WEB_ENTRY])
      const subdir = join(tree, 'packages', 'dsh-usage')
      mkdirSync(subdir, { recursive: true })
      const plan = await resolveStagePlan('pnpm build', {}, undefined, subdir)
      expect(plan.declared).toBe(true)
      expect(plan.entryId).toBe('dsh-web-build-split')
      expect(plan.stages).toHaveLength(2)
    } finally {
      rmSync(tree, { recursive: true, force: true })
    }
  })

  it('⑤c the nearest table wins — an inner tree shadows its outer tree\'s table', async () => {
    const outer = scratchDir('nested-outer')
    try {
      writeLocalTable(outer, [{ id: 'outer-table', pattern: '^pnpm build$', stages: [{ name: 'outer', cmd: 'echo outer' }] }])
      const inner = join(outer, 'repo-inner')
      writeLocalTable(inner, [{ id: 'inner-table', pattern: '^pnpm build$', stages: [{ name: 'inner', cmd: 'echo inner' }] }])
      const fromInner = await resolveStagePlan('pnpm build', {}, undefined, inner)
      expect(fromInner.entryId).toBe('inner-table')
      const fromOuter = await resolveStagePlan('pnpm build', {}, undefined, outer)
      expect(fromOuter.entryId).toBe('outer-table')
    } finally {
      rmSync(outer, { recursive: true, force: true })
    }
  })

  it('⑤d a non-matching command in a declaring tree stays fail-soft undeclared', async () => {
    const tree = scratchDir('local-table-nomatch')
    try {
      writeLocalTable(tree, [DSH_WEB_ENTRY])
      const plan = await resolveStagePlan('pnpm test', {}, undefined, tree)
      expect(plan).toEqual({ stages: [], declared: false, source: 'none' })
    } finally {
      rmSync(tree, { recursive: true, force: true })
    }
  })

  it('⑤e an env override still outranks the cwd-local table (operator intent)', async () => {
    const dir = scratchDir('local-table-override')
    try {
      writeLocalTable(join(dir, 'tree'), [DSH_WEB_ENTRY])
      const table = writeTable(dir, [BUILD_ENTRY])
      const plan = await resolveStagePlan('pnpm build', { DSH_HEAVY_IO_STAGES_FILE: table }, undefined, join(dir, 'tree'))
      expect(plan.entryId).toBe('build-complete-scopes')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

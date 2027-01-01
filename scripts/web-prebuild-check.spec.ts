/**
 * web-prebuild-check.spec — e2e 起跑核验四态（e2e-prebuild-check-1231 分期2 判据①②）。
 *
 * 负三态（无记录 / 版本不符 / 记录早于 dist）= 集成形 spawn run-web-snapshots，
 * 断言非零退出 + 报文含 `pnpm run build`（核验拦在任何 vitest spawn 之前，故负态
 * 不会真跑测试）；正夹具 = 函数级放行（集成放行会真进 vitest，由夜排链 DSH-NightE2e-0101 实证）。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { PREBUILD_HINT, checkWebPrebuild, prebuildRoot } from './web-prebuild-check.ts'

const tsxCli = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
const runner = fileURLToPath(new URL('./run-web-snapshots.ts', import.meta.url))

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface FixtureOptions {
  /** false = 不写构建记录（负态① 无记录）。 */
  record?: boolean
  /** 记录里的版本；缺省与 package.json 对齐。 */
  recordVersion?: string
  /** true = 记录不带 DSH_CLIENT_VERSION 键（partial build 形）。 */
  omitVersionKey?: boolean
  /** true = dist mtime 晚于记录（负态③ 记录早于 dist）。 */
  distNewer?: boolean
  /** true = 不建 apps/web/dist（dist 缺失态；记录照建）。 */
  omitDist?: boolean
}

/** 造一个最小仓根夹具；mtime 用 utimesSync 钉死（零时序竞态）。 */
function makeRoot(name: string, options: FixtureOptions = {}): string {
  const root = mkdtempSync(join(tmpdir(), `web-prebuild-${name}-`))
  roots.push(root)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '1.2.3' }))
  const distDir = join(root, 'apps', 'web', 'dist')
  const distFile = join(distDir, 'index.html')
  if (options.omitDist !== true) {
    mkdirSync(distDir, { recursive: true })
    writeFileSync(distFile, '<html/>')
  }
  if (options.record !== false) {
    const recordDir = join(root, '.dsh-build')
    mkdirSync(recordDir, { recursive: true })
    const environment: Record<string, string> = {}
    if (options.omitVersionKey !== true) environment.DSH_CLIENT_VERSION = options.recordVersion ?? '1.2.3'
    const recordPath = join(recordDir, 'client-build-environment.json')
    writeFileSync(recordPath, JSON.stringify({ formatVersion: 1, environment }))
    const recordTime = new Date('2026-12-31T10:00:00Z')
    const distTime = options.distNewer === true ? new Date('2026-12-31T11:00:00Z') : new Date('2026-12-31T09:00:00Z')
    utimesSync(recordPath, recordTime, recordTime)
    if (options.omitDist !== true) utimesSync(distFile, distTime, distTime)
  }
  return root
}

/** 集成形：spawn run-web-snapshots（核验在 vitest 之前，负态必速败）。 */
function runRunner(root: string) {
  return spawnSync(process.execPath, [tsxCli, runner], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, DSH_WEB_PREBUILD_ROOT: root, NO_COLOR: '1' },
  })
}

describe('web prebuild check (e2e-prebuild-check-1231)', () => {
  it('正夹具（记录在场 + 版本对齐 + 记录新于 dist）→ 放行', () => {
    expect(checkWebPrebuild(makeRoot('fresh'))).toEqual({ ok: true })
  })

  it('负态① 无构建记录 → 集成非零退出 + 报文含 pnpm run build', () => {
    const root = makeRoot('missing', { record: false })
    const result = runRunner(root)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('build record missing')
    expect(result.stderr).toContain('pnpm run build')
  })

  it('负态② 记录版本与 package.json 不符 → 集成非零退出 + 报文含 pnpm run build', () => {
    const root = makeRoot('mismatch', { recordVersion: '9.9.9' })
    const result = runRunner(root)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('DSH_CLIENT_VERSION mismatch: record=9.9.9 package.json=1.2.3')
    expect(result.stderr).toContain('pnpm run build')
  })

  it('负态③ dist 晚于构建记录 → 集成非零退出 + 报文含 pnpm run build', () => {
    const root = makeRoot('stale', { distNewer: true })
    const result = runRunner(root)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('dist is newer than build record')
    expect(result.stderr).toContain('pnpm run build')
  })

  it('记录缺 DSH_CLIENT_VERSION 键（partial build 形）→ 拦', () => {
    const verdict = checkWebPrebuild(makeRoot('nokey', { omitVersionKey: true }))
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toContain('DSH_CLIENT_VERSION absent')
  })

  it('dist 缺失 → 拦（从未构建的仓根）', () => {
    const verdict = checkWebPrebuild(makeRoot('nodist', { omitDist: true }))
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toContain('built dist missing')
  })

  it('prebuildRoot：test hook 注入优先，缺省 = 仓根（不依赖 cwd）', () => {
    expect(prebuildRoot({ DSH_WEB_PREBUILD_ROOT: 'X:/fixture' })).toBe('X:/fixture')
    const fallback = prebuildRoot({})
    expect(fallback.replace(/\\/g, '/')).toMatch(/\/deepseek-harness\/?$|\/test-web-ci-red-1213\/?$/)
  })

  it('PREBUILD_HINT 含修法原话（判据断言面）', () => {
    expect(PREBUILD_HINT).toContain('pnpm run build')
  })
})

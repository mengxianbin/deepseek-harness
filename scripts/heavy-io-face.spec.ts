/**
 * heavy-io-face — 固定安装面代理（题①甲 主检出 pin）+ 题②乙 行10 三姿势识别 +
 * 丙前置判定序 的专项 spec（lint-admit-build-1228 · 母单 #lint-admit-drift-1227
 * 五裁 2026-12-28）。
 *
 * 与 heavy-io-gate.spec.ts 分工：那边钉闸整体契约（字节包装配方、锁、队列、
 * S1–S4 语义本体）；本文件钉**本单新增面**：
 *   ① resolveGateFacePath 的 git pin 数学与三路 fail-open（VITEST / LOCAL / 升级窗）
 *   ② 行10 三姿势（--files-from / --stdin / 管道尾 oxlint --stdin）白日 N2 defer、
 *      夜窗 admit、band key 维持 undefined（12-21 乙否决零动）
 *   ③ row5 `oxlint-target-scan` N1 原样（N2 前置不劫持黑名单行）
 *   ④ 丙前置只对夜跑行短路：staged 纯形守卫、非夜行（--scope artifacts → S2）零动
 *
 * ⛔ 判据与执行方式只归用户；本 spec 只读判定（fullScanAdmission 零副作用）。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  fullScanAdmission,
  fullScanForm,
  isNonEssentialCommand,
  isStagedLintForm,
  NIGHT_FORM_ROWS,
  resolveGateFacePath,
} from './heavy-io-gate.ts'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const selfPath = fileURLToPath(new URL('./heavy-io-gate.ts', import.meta.url))
const noon = String(new Date(2026, 11, 15, 12, 0).getTime())
const nightly = String(new Date(2026, 11, 15, 5, 30).getTime())
const matrix = join(repositoryRoot, '..', '..', '..', 'm-note', 'content', 'tech', 'ai', 'dsh', 'io-duty-matrix.md')

function envAt(nowMs: string): NodeJS.ProcessEnv {
  return { DSH_FULLSCAN_NOW_MS: nowMs, DSH_IO_DUTY_MATRIX: matrix }
}

/** 题②乙 三姿势（= 母单探针队列原样：files-from / stdin / 管道尾）。 */
const THREE_FORMS: ReadonlyArray<string> = [
  'tsx scripts/run-oxlint.ts --files-from .tmp/list.txt',
  'tsx scripts/run-oxlint.ts --stdin',
  'cat x.txt | oxlint --stdin',
]

describe('题① 固定安装面（甲 主检出 pin · resolveGateFacePath）', () => {
  it('fail-open 两路：DSH_GATE_FACE_LOCAL / VITEST → undefined（本树 impl）', () => {
    expect(resolveGateFacePath(selfPath, { DSH_GATE_FACE_LOCAL: '1' })).toBeUndefined()
    expect(resolveGateFacePath(selfPath, { VITEST: '1' })).toBeUndefined()
  })

  it('git pin 数学：common-dir 反推 → sibling scripts/heavy-io-gate.impl.ts', () => {
    // 确定性夹具 = 临时 git 仓（自足，不依赖主检出是否已有 impl —— 升级窗前后同判）。
    const base = join(tmpdir(), `gate-face-fixture-${process.pid}`)
    const scriptsDir = join(base, 'scripts')
    mkdirSync(scriptsDir, { recursive: true })
    writeFileSync(join(base, '.keep'), '')
    const init = spawnSync('git', ['init', '-q', base], { encoding: 'utf8' })
    expect(init.status).toBe(0)
    const impl = join(scriptsDir, 'heavy-io-gate.impl.ts')
    writeFileSync(impl, '// fixture impl\n')

    // ① 代理在树内、impl 在同树且 ≠ 自身 → 解析到 impl（pin 生效形）。
    const fakeSelf = join(scriptsDir, 'heavy-io-gate.ts')
    expect(resolveGateFacePath(fakeSelf, {})).toBe(impl)

    // ② 空串 env = 未设 → 照走 git pin（不被空串误判成本地 fail-open）。
    expect(resolveGateFacePath(fakeSelf, { DSH_GATE_FACE_LOCAL: '' })).toBe(impl)

    // ③ 解析结果 == 自身（impl 与代理同路径）→ undefined（不自我回环）。
    expect(resolveGateFacePath(impl, {})).toBeUndefined()

    // ④ 升级窗：主检出尚无 impl → undefined fail-open（本树 impl 照旧，今日语义零变）。
    rmSync(impl, { force: true })
    expect(resolveGateFacePath(fakeSelf, {})).toBeUndefined()
  })

  it('代理导出面在场（值解构 + main 转发所需的符号）', () => {
    expect(typeof fullScanAdmission).toBe('function')
    expect(typeof fullScanForm).toBe('function')
    expect(typeof isNonEssentialCommand).toBe('function')
    expect(typeof isStagedLintForm).toBe('function')
    expect(typeof resolveGateFacePath).toBe('function')
    expect(NIGHT_FORM_ROWS).toBeTypeOf('object')
    expect(typeof NIGHT_FORM_ROWS['10']).toBe('object') // RegExp
  })
})

describe('题②乙 行10 三姿势（白日 defer N2 · 夜窗 admit · band key 零动）', () => {
  it('行10 正则恰收三姿势、不外溢（staged 纯形 / 定向扫不入）', () => {
    const row10 = NIGHT_FORM_ROWS['10']
    for (const cmd of THREE_FORMS) expect(row10.test(cmd)).toBe(true)
    expect(row10.test('run-oxlint.ts --config .oxlintrc.staged.json --fix')).toBe(false)
    expect(row10.test('tsx scripts/run-oxlint.ts packages/foo')).toBe(false)
    expect(row10.test('tsx scripts/run-oxlint.ts . --fix')).toBe(false)
  })

  it('白日（noon）三姿势全部 N2 defer，detail 点名 row 10', async () => {
    for (const cmd of THREE_FORMS) {
      const verdict = await fullScanAdmission(cmd, envAt(noon))
      expect(verdict, cmd).toMatchObject({ kind: 'nightly', signal: 'N2' })
      expect(verdict?.detail, cmd).toContain('row 10')
    }
  })

  it('夜窗（05:30）三姿势 admit（N2 腿让位既有序）', async () => {
    for (const cmd of THREE_FORMS) {
      expect(await fullScanAdmission(cmd, envAt(nightly)), cmd).toBeUndefined()
    }
  })

  it('band key 对 oxlint 维持 undefined（12-21 乙否决零动：绝不落 band 池）', () => {
    for (const cmd of THREE_FORMS) {
      expect(fullScanForm(cmd)?.kind, cmd).not.toBe('band')
    }
    // 全仓形同判（S1 lint 族主导，注释在案：full form never reaches the band）。
    expect(fullScanForm('tsx scripts/run-oxlint.ts . --fix')?.kind).not.toBe('band')
  })
})

describe('row5 oxlint-target-scan N1 原样（丙前置不劫持黑名单行）', () => {
  it('分类器照旧命中第 5 行 key', () => {
    expect(isNonEssentialCommand('tsx scripts/run-oxlint.ts packages/foo')).toBe('oxlint-target-scan')
    expect(isNonEssentialCommand('run-oxlint.ts --config .oxlintrc.staged.json --fix a.ts')).toBeUndefined()
  })

  it('白日 → N1 且 not-ticket-escapable（Q4 票面零扩权）；夜窗 → admit', async () => {
    const day = await fullScanAdmission('tsx scripts/run-oxlint.ts packages/foo', envAt(noon))
    expect(day).toMatchObject({ kind: 'nightly', signal: 'N1' })
    expect(day?.detail).toContain('not ticket-escapable')
    expect(await fullScanAdmission('tsx scripts/run-oxlint.ts packages/foo', envAt(nightly)))
      .toBeUndefined()
  })
})

describe('丙前置判定序（只对夜跑行短路；S1–S4 语义零动）', () => {
  it('staged 纯形守卫：白日不被夜跑行劫持（admit）', async () => {
    expect(isStagedLintForm('run-oxlint.ts --config .oxlintrc.staged.json --fix')).toBe(true)
    expect(await fullScanAdmission(
      'run-oxlint.ts --config .oxlintrc.staged.json --fix', envAt(noon))).toBeUndefined()
  })

  it('链式形不算纯 staged：含夜跑形照旧 N2（守卫只及纯形、不外溢）', async () => {
    expect(isStagedLintForm(
      'run-oxlint.ts --config .oxlintrc.staged.json --fix && pnpm run typecheck:split')).toBe(false)
    const verdict = await fullScanAdmission(
      'run-oxlint.ts --config .oxlintrc.staged.json --fix && pnpm run typecheck:split', envAt(noon))
    expect(verdict).toMatchObject({ kind: 'nightly', signal: 'N2' })
  })

  it('夜跑行（check:all / 裸 build.ts / test:coverage）白日 N2-first', async () => {
    for (const cmd of ['pnpm run check:all', 'tsx scripts/build.ts', 'pnpm run test:coverage']) {
      const verdict = await fullScanAdmission(cmd, envAt(noon))
      expect(verdict, cmd).toMatchObject({ kind: 'nightly', signal: 'N2' })
    }
  })

  it('非夜跑行（--scope artifacts → 行4 日常）仍走 Base → S2 原样', async () => {
    const verdict = await fullScanAdmission('tsx scripts/build.ts --scope artifacts', envAt(noon))
    expect(verdict).toMatchObject({ kind: 'nightly', signal: 'S2' })
  })
})

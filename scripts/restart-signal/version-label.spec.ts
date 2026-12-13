/**
 * version-label 合成与格式钉（E案生效版, prod-version-mgmt-1211 分期3）:
 * combineVersionHash = 源码号 / host 生效号(R) / 构建期烤入三座位共用的唯一
 * 合成实现 —— 夹具锁排序无关、分隔归一、null→ABSENT、空集不撒谎;
 * formatVersionLabel 从 VersionButton 原样迁至 restart.ts（单格式器零行为改），
 * 本处只钉形状（完整分支名 + 本地时钟 YYMMDD.HHMMSS + hash8 + 脏星，
 * 2026-12-13 改判首字母 → 完整分支名）。
 * @module scripts/restart-signal/version-label.spec
 */
import { describe, expect, it } from 'vitest'
import { combineVersionHash, normalizeRepositoryPath } from './version-label.ts'
import { formatVersionLabel } from '../../packages/client/ui-settings-general/src/restart.ts'

describe('combineVersionHash', () => {
  const twoRepos = [
    { repository: 'D:\\tech\\deepseek-harness', hostFaceHash: 'a1b2c3d4e5f6', clientFaceHash: '0f1e2d3c4b5a' },
    { repository: 'D:/tech/dsh-web', hostFaceHash: '112233445566', clientFaceHash: '778899aabbcc' },
  ]

  it('折叠为排序归一后的8 hex（跨座位同源可比）', () => {
    expect(combineVersionHash(twoRepos)).toBe('71686e2e')
  })

  it('与组件顺序无关（排序在映射后的行上）', () => {
    expect(combineVersionHash([twoRepos[1]!, twoRepos[0]!])).toBe('71686e2e')
  })

  it('null 面折叠为 ABSENT 字面（与判定 combine 同口径）', () => {
    expect(combineVersionHash([
      { repository: 'D:/tech/deepseek-harness', hostFaceHash: null, clientFaceHash: '0f1e2d3c4b5a' },
    ])).toBe('0b253075')
  })

  it('空集 = undefined（不撒谎，座位隐藏）', () => {
    expect(combineVersionHash([])).toBeUndefined()
  })

  it('路径分隔归一（反斜杠 → 正斜杠）', () => {
    expect(normalizeRepositoryPath('D:\\tech\\deepseek-harness')).toBe('D:/tech/deepseek-harness')
  })
})

describe('formatVersionLabel（自 VersionButton 原样迁移，形状钉）', () => {
  it('输出 <完整分支名>-<YYMMDD.HHMMSS>-<hash8>，脏树带 *（2026-12-13 改判：首字母 → 完整分支名）', () => {
    const clean = formatVersionLabel({
      branch: 'master', time: '2026-12-12T03:19:02.442Z', hash: '36f0aff2', dirty: false,
    })
    expect(clean).toMatch(/^master-\d{6}\.\d{6}-36f0aff2$/)
    const dirty = formatVersionLabel({
      branch: 'master', time: '2026-12-12T03:19:02.442Z', hash: '36f0aff2', dirty: true,
    })
    expect(dirty).toMatch(/^master-\d{6}\.\d{6}-36f0aff2\*$/)
    // The branch name rides verbatim — a slash branch keeps every segment.
    expect(formatVersionLabel({
      branch: 'wt/prod-version-mgmt-1211', time: '2026-12-12T03:19:02.442Z', hash: '36f0aff2', dirty: false,
    })).toMatch(/^wt\/prod-version-mgmt-1211-\d{6}\.\d{6}-36f0aff2$/)
  })
})

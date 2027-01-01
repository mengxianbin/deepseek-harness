/**
 * 判据③（nightly-defer-expand-1215 + 裁② R1 = nightly-queue-wire-1219）：合并夹具
 * （同型 3 条 → 夜里恰跑 1 次）+ 执行位夹具（dsh-web 行照其 cwd 跑 / worktree 行派生
 * 所属仓 main + 相对子路径 / 空 cwd → mainCwd / 派生目标不存在 → dropped 留痕）+
 * 反例（不同参同型不互吞、同命令异仓不互吞）+ 流水线序 + 起跑窗机检。
 * 除派生目标 existsSync 一查外全纯函数（零时钟依赖）。
 */
import { describe, expect, it } from 'vitest'
import {
  mergeKey,
  nightlyStartDeadlineOk,
  planNightlyConsumption,
  stripLeadingCd,
  withFirstEntryTicket,
  type NightlyQueueRow,
} from './nightly-queue-consume.ts'

const MAIN = 'D:\\tech\\deepseek-harness'
const WT = 'D:\\tech\\deepseek-harness\\.wt\\some-other-task'

function row(command: string, ts: string, cwd: string = MAIN): NightlyQueueRow {
  return { ts, signal: 'S2', detail: 'fixture', command, cwd }
}

describe('nightly-queue-consume plan (nightly-defer-expand-1215 · 判据③)', () => {
  it('merges same-operation rows into one nightly execution (同型 3 条 → 恰 1 条)', () => {
    const rows = [
      row('tsx scripts/build.ts --scope artifacts', '2026-12-14T20:12:21.980Z'),
      row('  tsx   scripts/build.ts --scope artifacts  ', '2026-12-14T21:00:00.000Z'),
      row('pnpm exec tsx scripts/build.ts --scope artifacts', '2026-12-15T01:00:00.000Z'),
    ]
    const plan = planNightlyConsumption(rows, { mainCwd: MAIN })
    expect(plan.execute).toHaveLength(1)
    expect(plan.execute[0]!.members).toHaveLength(3)
    // 代表 = 组内首见行（ts FIFO）剥前缀后的原命令；键只分组，不改写执行体。
    expect(plan.execute[0]!.command).toBe('tsx scripts/build.ts --scope artifacts')
    expect(plan.execute[0]!.cwd).toBe(MAIN)
    expect(plan.dropped).toHaveLength(0)
  })

  it('keeps different-argument same-shape commands apart (反例：合并键吞掉不同参同型 → 打回)', () => {
    const rows = [
      row('vitest run --config vitest.fast.config.ts a.spec.ts', '2026-12-15T01:00:00.000Z'),
      row('vitest run --config vitest.fast.config.ts b.spec.ts', '2026-12-15T02:00:00.000Z'),
      row('pnpm run lint', '2026-12-15T03:00:00.000Z'),
      row('pnpm run lint:fix', '2026-12-15T04:00:00.000Z'),
    ]
    const plan = planNightlyConsumption(rows, { mainCwd: MAIN })
    expect(plan.execute).toHaveLength(4)
  })

  it('re-judges harness worktree rows to the repo main (裁② R1 c：worktree cwd / cd 前缀 → 派生所属仓 main 检出)', () => {
    const rows = [
      row('pnpm exec vitest run --config vitest.web.config.ts', '2026-12-16T20:48:00.000Z', WT),
      row(`cd /d ${WT} && pnpm exec tsx scripts/build.ts --scope typecheck`, '2026-12-16T21:00:00.000Z'),
    ]
    const plan = planNightlyConsumption(rows, { mainCwd: MAIN })
    expect(plan.execute).toHaveLength(2)
    for (const entry of plan.execute) {
      expect(entry.cwd).toBe(MAIN)
      // 级 1：前导 cd 前缀已剥（执行体不再携带 worktree 路径）。
      expect(entry.command).not.toContain('.wt')
    }
    expect(plan.dropped).toHaveLength(0)
  })

  it('runs dsh-web rows at their own cwd (裁② R1 b：绝不出现「在 harness main 跑 dsh-web 命令」)', () => {
    const rows = [
      row('pnpm build', '2026-12-19T21:00:00.000Z', 'D:\\tech\\dsh-web'),
      row('pnpm run build', '2026-12-19T21:01:00.000Z', MAIN),
    ]
    const plan = planNightlyConsumption(rows, { mainCwd: MAIN })
    expect(plan.dropped).toHaveLength(0)
    expect(plan.execute).toHaveLength(2)
    const dshWebEntry = plan.execute.find(entry => entry.command === 'pnpm build')
    expect(dshWebEntry?.cwd).toBe('D:\\tech\\dsh-web')
    const harnessEntry = plan.execute.find(entry => entry.command === 'pnpm run build')
    expect(harnessEntry?.cwd).toBe(MAIN)
  })

  it('keeps same command in different repos apart (同命令异执行位 = 异组，否则 R1 每行执行位落空)', () => {
    const rows = [
      row('pnpm build', '2026-12-19T21:00:00.000Z', 'D:\\tech\\dsh-web'),
      row('pnpm build', '2026-12-19T21:01:00.000Z', MAIN),
    ]
    const plan = planNightlyConsumption(rows, { mainCwd: MAIN })
    expect(plan.execute).toHaveLength(2)
    expect(plan.execute.map(entry => entry.cwd).sort())
      .toEqual([MAIN, 'D:\\tech\\dsh-web'].sort())
  })

  it('keeps the relative subpath under the repo main (裁② R1 c：.wt/<slug>/apps/web → main\\apps\\web)', () => {
    const rows = [
      row('pnpm exec vitest run x.spec.ts', '2026-12-19T21:00:00.000Z',
        'D:\\tech\\deepseek-harness\\.wt\\some-other-task\\apps\\web'),
    ]
    const plan = planNightlyConsumption(rows, { mainCwd: MAIN })
    expect(plan.execute).toHaveLength(1)
    expect(plan.execute[0]!.cwd).toBe('D:\\tech\\deepseek-harness\\apps\\web')
    expect(plan.dropped).toHaveLength(0)
  })

  it('falls back to mainCwd for empty row.cwd (裁② R1 a)', () => {
    const rows = [row('pnpm run lint', '2026-12-19T21:00:00.000Z', '')]
    const plan = planNightlyConsumption(rows, { mainCwd: MAIN })
    expect(plan.execute).toHaveLength(1)
    expect(plan.execute[0]!.cwd).toBe(MAIN)
    expect(plan.dropped).toHaveLength(0)
  })

  it('drops rows whose derived main checkout is missing (裁② R1 d：响亮丢行，绝不回退 mainCwd)', () => {
    const rows = [
      row('pnpm run lint', '2026-12-19T21:00:00.000Z',
        'D:\\tech\\no-such-repo-nightly-queue-wire-1219\\.wt\\task'),
      row('pnpm run lint', '2026-12-19T21:01:00.000Z', MAIN),
    ]
    const plan = planNightlyConsumption(rows, { mainCwd: MAIN })
    expect(plan.dropped).toHaveLength(1)
    expect(plan.dropped[0]!.reason).toBe('cwd-unresolvable')
    expect(plan.execute).toHaveLength(1)
    expect(plan.execute[0]!.cwd).toBe(MAIN)
  })

  it('drops hard-pinned worktree rows (级 2：命令体硬编码 .wt/ 路径 → 丢弃留痕，不进执行列表)', () => {
    const rows = [
      row('node D:\\tech\\deepseek-harness\\.wt\\other-task\\run.ts --fix', '2026-12-16T21:10:00.000Z'),
      row('pnpm exec tsx scripts/build.ts --scope artifacts', '2026-12-16T21:11:00.000Z'),
    ]
    const plan = planNightlyConsumption(rows, { mainCwd: MAIN })
    expect(plan.execute).toHaveLength(1)
    expect(plan.execute[0]!.command).toBe('pnpm exec tsx scripts/build.ts --scope artifacts')
    expect(plan.dropped).toHaveLength(1)
    expect(plan.dropped[0]!.reason).toBe('worktree-pinned')
    expect(plan.dropped[0]!.row.command).toContain('.wt')
  })

  it('orders execution build → typecheck → lint → test → other (组内 FIFO，构建暖后续)', () => {
    const rows = [
      // 故意让 test 最早进队、build 最晚：排序必须按流水线序而不是 ts 序。
      row('vitest run --config vitest.fast.config.ts', '2026-12-15T01:00:00.000Z'),
      row('run-oxlint.ts ui-conversation ui-user-questions', '2026-12-15T02:00:00.000Z'),
      row('tsx scripts/build.ts --scope artifacts', '2026-12-15T03:00:00.000Z'),
      row('tsx scripts/build.ts --scope typecheck', '2026-12-15T04:00:00.000Z'),
      row('echo pnpm run build', '2026-12-15T05:00:00.000Z'),
    ]
    const plan = planNightlyConsumption(rows, { mainCwd: MAIN })
    expect(plan.execute.map(entry => entry.command)).toEqual([
      'tsx scripts/build.ts --scope artifacts', // build (0)
      'echo pnpm run build', // build (0)，组内 FIFO：ts 早于 typecheck 之外的同 stage 保序
      'tsx scripts/build.ts --scope typecheck', // typecheck (1)
      'run-oxlint.ts ui-conversation ui-user-questions', // lint (2)
      'vitest run --config vitest.fast.config.ts', // test (3)
    ])
  })

  it('mergeKey normalizes cd / env / executor prefixes but never pnpm run or node', () => {
    expect(stripLeadingCd(`cd /d ${WT} && tsx scripts/build.ts`)).toBe('tsx scripts/build.ts')
    expect(mergeKey(`cd /d ${WT} && tsx scripts/build.ts --scope artifacts`))
      .toBe('scripts/build.ts --scope artifacts')
    expect(mergeKey('DSH_SNAPSHOT=refresh vitest run --config vitest.web.config.ts'))
      .toBe('vitest run --config vitest.web.config.ts')
    expect(mergeKey('tsx a.ts')).toBe(mergeKey('pnpm exec tsx a.ts'))
    // ⛔ 不剥：脚本键自带包装与闸语义；node 运行参数可能携带内存差异。
    expect(mergeKey('pnpm run lint')).toBe('pnpm run lint')
    expect(mergeKey('pnpm run lint')).not.toBe(mergeKey('npm run lint'))
    expect(mergeKey('node --max-old-space-size=8192 x.js')).toBe('node --max-old-space-size=8192 x.js')
    expect(mergeKey('node a.js')).not.toBe(mergeKey('node b.js'))
  })

  it('nightlyStartDeadlineOk = local [05:00, 07:00) — 白日不执行夜间队列条目（窗值随 q-nightly-window 乙放宽）', () => {
    expect(nightlyStartDeadlineOk(new Date(2026, 11, 17, 5, 0).getTime())).toBe(true)
    expect(nightlyStartDeadlineOk(new Date(2026, 11, 17, 5, 54).getTime())).toBe(true)
    expect(nightlyStartDeadlineOk(new Date(2026, 11, 17, 5, 55).getTime())).toBe(true)
    expect(nightlyStartDeadlineOk(new Date(2026, 11, 17, 6, 0).getTime())).toBe(true)
    expect(nightlyStartDeadlineOk(new Date(2026, 11, 17, 6, 59).getTime())).toBe(true)
    expect(nightlyStartDeadlineOk(new Date(2026, 11, 17, 7, 0).getTime())).toBe(false)
    expect(nightlyStartDeadlineOk(new Date(2026, 11, 17, 4, 59).getTime())).toBe(false)
    expect(nightlyStartDeadlineOk(new Date(2026, 11, 17, 14, 0).getTime())).toBe(false)
    expect(nightlyStartDeadlineOk(new Date(2026, 11, 17, 0, 30).getTime())).toBe(false)
  })
})

describe('件2 · 夜窗首条一次性优先（nightqueue-lockchain-0101）', () => {
  it('run 期间闸环境带首条票，返回后 ambient 原样还原（原本没设 = 删键）', async () => {
    delete process.env.DSH_HEAVY_IO_STREAM
    let seen: string | undefined
    const value = await withFirstEntryTicket(async () => {
      seen = process.env.DSH_HEAVY_IO_STREAM
      return 42
    })
    expect(value).toBe(42)
    expect(seen).toBe('nightly-queue-consume')
    expect(process.env.DSH_HEAVY_IO_STREAM).toBeUndefined()
  })

  it('ambient 已有票值时还原原值（不吞外部票）', async () => {
    process.env.DSH_HEAVY_IO_STREAM = 'someone-else'
    try {
      let seen: string | undefined
      await withFirstEntryTicket(async () => {
        seen = process.env.DSH_HEAVY_IO_STREAM
      })
      expect(seen).toBe('nightly-queue-consume')
      expect(process.env.DSH_HEAVY_IO_STREAM).toBe('someone-else')
    } finally {
      delete process.env.DSH_HEAVY_IO_STREAM
    }
  })

  it('run 抛错也还原（失败不漏票 → 后续 entry 不会一直带票插队）', async () => {
    delete process.env.DSH_HEAVY_IO_STREAM
    await expect(withFirstEntryTicket(async () => {
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(process.env.DSH_HEAVY_IO_STREAM).toBeUndefined()
  })
})

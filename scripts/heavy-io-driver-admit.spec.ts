/**
 * heavy-io-driver-admit — 驱动形入册判定清单 + 档位判前置 + admission 判一次 的专项 spec
 * （driver-tier-admit-1230 · 母单 #lint-admit-drift-1227 §二推荐②乙/丙 + 推荐③）。
 *
 * 分工：heavy-io-gate.spec.ts 钉闸整体契约；heavy-io-face.spec.ts 钉 1228 的行10 三姿势 /
 * 丙前置判定序；本文件钉本单三面：
 *   ① 驱动形入册判定清单（DRIVER_FORM_REGISTRY / isDriverFormCommand）+ 输入源旗分类器
 *      （§二乙 逐项：--files-from/--config-from 不计目标位置参；行10 收输入源形兜档位）
 *   ② 档位判前置：判定发生在 acquire 之前 —— 白日 defer / 夜窗 acquire 两态史录都带 tier=
 *      （非驱动形 / 无命中行 → 不带 tier 字段 = 既有史录逐字节不变）
 *   ③ admission 判一次：preAdjudged 沿用不二判（重复判定=0）、识别失败每腿恰 1 条 warn
 *      （漏判=0）、yieldStage 同腿复用同一判定产物
 *
 * ⛔ 判据与执行方式只归用户；本 spec 只读判定 + 合成夹具史录，不改准入语义
 * （N2 / S1–S4 / N1、票口、带数值、夜队列全部零动）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  DRIVER_FORM_REGISTRY,
  enterHeavyIoGate,
  fullScanAdmission,
  isDriverFormCommand,
  isNonEssentialCommand,
  NIGHT_FORM_ROWS,
} from './heavy-io-gate.ts'
import { SELF_GATING_SCRIPT_PATHS } from './heavy-io-selfgate.ts'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const gateScript = fileURLToPath(new URL('./heavy-io-gate.ts', import.meta.url))
const tsxCli = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
const matrix = join(repositoryRoot, '..', '..', '..', 'm-note', 'content', 'tech', 'ai', 'dsh', 'io-duty-matrix.md')
const noon = String(new Date(2026, 11, 15, 12, 0).getTime())
const nightly = String(new Date(2026, 11, 15, 5, 30).getTime())

/**
 * 驱动形命令（本单主角）：node -e 前缀 = 既有 spec 同款「跑完即退」载体 ——
 * 闸判整串、shell 只执行 node（run-oxlint.ts 本体永不真跑），退出码 7 可断言。
 * 整串同时命中：入册驱动（scripts/run-oxlint.ts）∧ 行10（run-oxlint.ts --files-from）。
 */
const DRIVER_FORM = 'node -e "process.exit(7)" run-oxlint.ts --files-from .tmp/list.txt'

interface Scratch {
  readonly dir: string
  readonly history: string
  readonly queue: string
  readonly lock: string
}

/** 一测试一夹具目录：史录 / 夜队列 / 锁 / 全部旁路文件都在其内，互不串味。 */
function scratch(name: string): Scratch {
  const dir = join(tmpdir(), `heavy-io-driver-admit-${name}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return { dir, history: join(dir, 'history.log'), queue: join(dir, 'nightly-queue.jsonl'), lock: join(dir, 'lock') }
}

function cleanup(s: Scratch): void {
  rmSync(s.dir, { recursive: true, force: true })
}

/** CLI 形跑闸（heavy-io-gate.spec.ts runGate 同款隔离钉：宿主机器态一律指到不存在路径）。 */
function runGate(args: readonly string[], env: Record<string, string>) {
  return spawnSync(process.execPath, [tsxCli, gateScript, ...args], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      NO_COLOR: '1',
      CI: 'false',
      DSH_HEAVY_IO_HELD: '',
      DSH_HEAVY_IO_HISTORY: join(tmpdir(), 'heavy-io-driver-admit-default-history.log'),
      DSH_HEAVY_IO_FREEZE_STATE: join(tmpdir(), 'heavy-io-driver-admit-no-freeze'),
      DSH_HEAVY_IO_DIELOG: join(tmpdir(), 'heavy-io-driver-admit-die.log'),
      DSH_KILL_AUDIT_LOG: join(tmpdir(), 'heavy-io-driver-admit-kill-audit.log'),
      DSH_HEAVY_IO_TIER1: join(tmpdir(), 'heavy-io-driver-admit-no-tier1'),
      DSH_FULLCHECK_TICKET: join(tmpdir(), 'heavy-io-driver-admit-no-ticket.json'),
      DSH_GATE_RUN_METRICS: join(tmpdir(), 'heavy-io-driver-admit-metrics.jsonl'),
      DSH_FULLSCAN_QUEUE: join(tmpdir(), 'heavy-io-driver-admit-queue.jsonl'),
      DSH_IO_DUTY_MATRIX: matrix,
      ...env,
    },
  })
}

/** 进程内形 env（heavy-io-priority.spec.ts envFor 同款隔离钉）。 */
function gateEnv(s: Scratch, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NO_COLOR: '1',
    CI: 'false',
    DSH_HEAVY_IO_HELD: '',
    DSH_HEAVY_IO_LOCK_DIR: s.lock,
    DSH_HEAVY_IO_HISTORY: s.history,
    DSH_HEAVY_IO_DIELOG: join(s.dir, 'die.log'),
    DSH_KILL_AUDIT_LOG: join(s.dir, 'kill-audit.log'),
    DSH_HEAVY_IO_POLL_MS: '50',
    DSH_FULLCHECK_TICKET: join(s.dir, 'no-ticket.json'),
    DSH_HEAVY_IO_STAGES_FILE: join(s.dir, 'no-table.json'),
    DSH_HEAVY_IO_FREEZE_STATE: join(s.dir, 'no-hibernate'),
    DSH_HEAVY_IO_TIER1: join(s.dir, 'no-tier1'),
    DSH_HEAVY_IO_FLOOR_MB: '0',
    DSH_TIMESLICE_METRICS: join(s.dir, 'timeslice.jsonl'),
    DSH_TIMESLICE_TASKS: join(s.dir, 'timeslice-tasks.json'),
    DSH_ALERT_INBOX: join(s.dir, 'alert-inbox.jsonl'),
    DSH_GATE_RUN_METRICS: join(s.dir, 'metrics.jsonl'),
    DSH_FULLSCAN_QUEUE: s.queue,
    DSH_IO_DUTY_MATRIX: matrix,
    DSH_SESSION_ID: '',
    DSH_HEAVY_IO_STREAM: '',
    ...extra,
  }
}

/** 识别失败夹具：矩阵覆盖指向不存在的文件（识别 fail-open，非「没矩阵这回事」）。 */
function missingMatrix(s: Scratch): string {
  return join(s.dir, 'no-matrix.md')
}

function warnCount(spy: { mock: { calls: readonly unknown[][] } }, needle: string): number {
  return spy.mock.calls.filter(call => String(call[0]).includes(needle)).length
}

describe('驱动形入册判定清单（§二推荐②乙 · ①命令归一到脚本身份）', () => {
  it('清单基底单源 = selfgate 清单，实调补两员在场', () => {
    for (const path of SELF_GATING_SCRIPT_PATHS) expect(DRIVER_FORM_REGISTRY).toContain(path)
    // git grep 实调第 7 个自闸调用方（selfgate 清单漏册面归 1202，本清单按实调补齐）
    expect(DRIVER_FORM_REGISTRY).toContain('scripts/restart-signal/build-stamp.ts')
    // 全仓 lint 三片驱动（未入库形在 .tmp/，名字唯一 → 任意路径拼法同判）
    expect(DRIVER_FORM_REGISTRY).toContain('lint-chunks.mjs')
    expect(DRIVER_FORM_REGISTRY).toHaveLength(SELF_GATING_SCRIPT_PATHS.length + 2)
  })

  it('正例：全路径拼法与裸名拼法同判（边界感知 = selfgate 同款）', () => {
    const positives: readonly string[] = [
      'tsx scripts/run-oxlint.ts --files-from .tmp/list.txt',
      'run-oxlint.ts --files-from .tmp/list.txt',
      'node scripts/lint-chunks.mjs',
      'node .tmp/lint-chunks.mjs',
      'tsx scripts/build.ts --scope shard',
      'pnpm exec tsx scripts/restart-signal/build-stamp.ts',
      'node scripts/typecheck-split.ts',
      'node scripts/nightly-queue-consume.ts',
    ]
    for (const cmd of positives) expect(isDriverFormCommand(cmd), cmd).toBe(true)
  })

  it('负例：非驱动命令与后缀伪装不入清单（N2 canary 形 tier 恒缺）', () => {
    const negatives: readonly string[] = [
      // N2 canary（heavy-io-gate.spec.ts 钉 acquire 的命令形）：pnpm 键不是脚本 → 不入册
      'node -e "process.exit(7)" pnpm run typecheck:split',
      'echo npm run lint',
      'pnpm exec oxlint packages/dsh-task-fsm',
      'cat x.txt | oxlint --stdin',
      // 后缀伪装：'/' 不在边界字符类，`…/scripts/build.ts` 不算调用入册驱动
      'native/system/scripts/build.ts',
    ]
    for (const cmd of negatives) expect(isDriverFormCommand(cmd), cmd).toBe(false)
  })
})

describe('输入源旗分类器（§二推荐②乙 ④：--files-from/--config-from 不计目标位置参）', () => {
  it('输入源值不再被计为目标位置参（旧行 = 误判 oxlint-target/dir-scan）', () => {
    expect(isNonEssentialCommand('run-oxlint.ts --files-from .tmp/list.txt')).toBeUndefined()
    expect(isNonEssentialCommand('run-oxlint.ts --config-from .tmp/oxlintrc.json')).toBeUndefined()
    expect(isNonEssentialCommand('oxlint --files-from .tmp/list.txt')).toBeUndefined()
    expect(isNonEssentialCommand('pnpm exec oxlint --config-from .tmp/oxlintrc.json')).toBeUndefined()
  })

  it('真目标照计：目标位置参仍在 → 既有四行 + 第 5 行语义一字不变', () => {
    expect(isNonEssentialCommand('run-oxlint.ts --files-from .tmp/list.txt scripts/foo')).toBe('oxlint-target-scan')
    expect(isNonEssentialCommand('run-oxlint.ts ui-conversation ui-user-questions')).toBe('oxlint-multi-dir')
    expect(isNonEssentialCommand('pnpm exec oxlint packages/dsh-task-fsm')).toBe('oxlint-dir-scan')
    expect(isNonEssentialCommand('run-oxlint.ts .')).toBeUndefined()
    expect(isNonEssentialCommand('run-oxlint.ts --config .oxlintrc.staged.json --fix')).toBeUndefined()
  })

  it('行10 收输入源形兜档位：白日 N2（分类器误判网消失后由行10 接住，判定归位）', async () => {
    expect(NIGHT_FORM_ROWS['10'].test('oxlint --files-from .tmp/list.txt')).toBe(true)
    expect(NIGHT_FORM_ROWS['10'].test('cat x.txt | oxlint --stdin')).toBe(true)
    expect(NIGHT_FORM_ROWS['10'].test('run-oxlint.ts --files-from .tmp/list.txt')).toBe(true)
    const verdict = await fullScanAdmission('oxlint --files-from .tmp/list.txt', {
      DSH_FULLSCAN_NOW_MS: noon,
      DSH_IO_DUTY_MATRIX: matrix,
    })
    expect(verdict).toMatchObject({ kind: 'nightly', signal: 'N2' })
    expect(verdict?.detail).toContain('row 10')
  })
})

describe('档位判前置（②）：判定先于 acquire，acquire/defer 两态史录带 tier', () => {
  it('白日驱动形 defer：nightly-defer 行带 tier=10，锁从未被取', async () => {
    const s = scratch(`day-defer-${Date.now()}`)
    try {
      const result = runGate([DRIVER_FORM], {
        DSH_FULLSCAN_NOW_MS: noon,
        DSH_HEAVY_IO_LOCK_DIR: s.lock,
        DSH_HEAVY_IO_HISTORY: s.history,
        DSH_FULLSCAN_QUEUE: s.queue,
        DSH_HEAVY_IO_POLL_MS: '100',
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      expect(`${result.stdout}${result.stderr}`).toContain('deferred to the nightly window (N2)')
      const text = readFileSync(s.history, 'utf8')
      // tier 字段紧邻 cmd（recordHistory 字段序）= 档位判发生在 acquire 之前的落史证明。
      expect(text).toMatch(/ nightly-defer pid=\d+ .*tier=10 cmd=/)
      expect(text).not.toContain(' acquire ')
      expect(existsSync(s.lock)).toBe(false)
    } finally {
      cleanup(s)
    }
  }, 90_000)

  it('夜窗驱动形 acquire：acquire 行带 tier=10（同一次判定贯穿该腿）', async () => {
    const s = scratch(`night-acquire-${Date.now()}`)
    try {
      const result = runGate([DRIVER_FORM], {
        DSH_FULLSCAN_NOW_MS: nightly,
        DSH_HEAVY_IO_LOCK_DIR: s.lock,
        DSH_HEAVY_IO_HISTORY: s.history,
        DSH_FULLSCAN_QUEUE: s.queue,
        DSH_HEAVY_IO_POLL_MS: '100',
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(7)
      const text = readFileSync(s.history, 'utf8')
      expect(text).toMatch(/ acquire pid=\d+ tier=10 cmd=/)
      expect(text).not.toContain('nightly-defer')
    } finally {
      cleanup(s)
    }
  }, 90_000)

  it('非驱动形零改：行命中但非入册驱动 → acquire 行无 tier 字段（既有严格断言逐字节不变）', async () => {
    const s = scratch(`plain-acquire-${Date.now()}`)
    try {
      const result = runGate(['node -e "process.exit(7)" oxlint --stdin'], {
        DSH_FULLSCAN_NOW_MS: nightly,
        DSH_HEAVY_IO_LOCK_DIR: s.lock,
        DSH_HEAVY_IO_HISTORY: s.history,
        DSH_FULLSCAN_QUEUE: s.queue,
        DSH_HEAVY_IO_POLL_MS: '100',
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(7)
      const text = readFileSync(s.history, 'utf8')
      // heavy-io-gate.spec.ts 钉死的 `acquire pid=\d+ cmd=` 严格语法：非驱动形不加字段。
      expect(text).toMatch(/ acquire pid=\d+ cmd=/)
      expect(text).not.toContain(' tier=')
    } finally {
      cleanup(s)
    }
  }, 90_000)
})

describe('admission 判一次（③）：重复判定 = 0、漏判 = 0', () => {
  it('preAdjudged 沿用：中午夜跑行命令直接 acquire（不二判、矩阵零二读）', async () => {
    const s = scratch(`preadjudged-${Date.now()}`)
    const warnSpy = vi.spyOn(console, 'warn')
    try {
      const lease = await enterHeavyIoGate('run-oxlint.ts --files-from .tmp/list.txt', gateEnv(s, {
        DSH_FULLSCAN_NOW_MS: noon,
      }), {
        declared: true,
        preAdjudged: { verdict: { kind: 'queue' }, tier: '2' },
      })
      if (!lease) throw new Error('heavy-io-gate lease unavailable in gate env')
      await lease.release()
      // 缺省判定路径才会读矩阵：0 条 = 本腿沿用 main 入口那次判定（重复判定 = 0）。
      expect(warnCount(warnSpy, 'N2 duty matrix')).toBe(0)
      const text = readFileSync(s.history, 'utf8')
      expect(text).toMatch(/ acquire pid=\d+ tier=2 cmd=/)
      // 中午的夜跑行本该 N2 defer —— 没有 defer = 判定没被重跑。
      expect(text).not.toContain('nightly-defer')
    } finally {
      warnSpy.mockRestore()
      cleanup(s)
    }
  }, 30_000)

  it('preAdjudged defer 腿也沿用：nightly-defer 带入参 tier，矩阵零二读', async () => {
    const s = scratch(`preadjudged-defer-${Date.now()}`)
    const warnSpy = vi.spyOn(console, 'warn')
    try {
      await expect(enterHeavyIoGate('run-oxlint.ts --files-from .tmp/list.txt', gateEnv(s), {
        declared: true,
        preAdjudged: {
          verdict: { kind: 'nightly', signal: 'N2', detail: 'fixture pre-judged' },
          tier: '10',
        },
      })).rejects.toThrow(/deferred to the nightly window \(N2\)/)
      expect(warnCount(warnSpy, 'N2 duty matrix')).toBe(0)
      const text = readFileSync(s.history, 'utf8')
      expect(text).toMatch(/ nightly-defer pid=\d+ .*tier=10 cmd=/)
      expect(text).not.toContain(' acquire ')
    } finally {
      warnSpy.mockRestore()
      cleanup(s)
    }
  }, 30_000)

  it('识别失败 acquire 腿：stderr 恰 1 条 N2 duty matrix 行（判定发生过 = 漏判 0，且只一次）', () => {
    const s = scratch(`nofilter-acq-${Date.now()}`)
    try {
      const result = runGate([DRIVER_FORM], {
        DSH_IO_DUTY_MATRIX: missingMatrix(s),
        DSH_FULLSCAN_NOW_MS: nightly,
        DSH_HEAVY_IO_LOCK_DIR: s.lock,
        DSH_HEAVY_IO_HISTORY: s.history,
        DSH_FULLSCAN_QUEUE: s.queue,
        DSH_HEAVY_IO_POLL_MS: '100',
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(7)
      const output = `${result.stdout}${result.stderr}`
      expect(output.match(/N2 duty matrix/g) ?? []).toHaveLength(1)
      const text = readFileSync(s.history, 'utf8')
      // 识别失败 = 不判 → 无 tier 字段（fail-open 面，非漏判）。
      expect(text).toMatch(/ acquire pid=\d+ cmd=/)
      expect(text).not.toContain(' tier=')
    } finally {
      cleanup(s)
    }
  }, 90_000)

  it('识别失败 defer 腿（N1）：stderr 恰 1 条（判定发生过且只一次 —— 与 acquire 腿同数）', () => {
    const s = scratch(`nofilter-def-${Date.now()}`)
    try {
      const result = runGate(['node -e "process.exit(7)" vitest run --config vitest.fast.config.ts'], {
        DSH_IO_DUTY_MATRIX: missingMatrix(s),
        DSH_FULLSCAN_NOW_MS: noon,
        DSH_HEAVY_IO_LOCK_DIR: s.lock,
        DSH_HEAVY_IO_HISTORY: s.history,
        DSH_FULLSCAN_QUEUE: s.queue,
        DSH_HEAVY_IO_POLL_MS: '100',
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(2)
      const output = `${result.stdout}${result.stderr}`
      expect(output).toContain('deferred to the nightly window (N1)')
      expect(output.match(/N2 duty matrix/g) ?? []).toHaveLength(1)
      expect(readFileSync(s.history, 'utf8')).toMatch(/ nightly-defer pid=\d+ .*signal=N1 /)
    } finally {
      cleanup(s)
    }
  }, 90_000)

  it('yieldStage 同腿复用：预算尽重取锁仍带同一 tier，不二判', async () => {
    const s = scratch(`yield-${Date.now()}`)
    const warnSpy = vi.spyOn(console, 'warn')
    try {
      const env = gateEnv(s, {
        DSH_FULLSCAN_NOW_MS: noon,
        // 0 = 退回按片轮转（heavy-io-timeslice-1220 §3.5）→ yield 必放锁重取。
        DSH_HEAVY_IO_TIMESLICE_BUDGET_MS: '0',
      })
      const lease = await enterHeavyIoGate('run-oxlint.ts --files-from .tmp/list.txt', env, {
        declared: true,
        preAdjudged: { verdict: { kind: 'queue' }, tier: '7' },
      })
      if (!lease) throw new Error('heavy-io-gate lease unavailable in gate env')
      try {
        await lease.yieldStage('node -e "process.exit(0)"')
      } finally {
        await lease.release()
      }
      warnSpy.mockRestore()
      expect(warnCount(warnSpy, 'N2 duty matrix')).toBe(0)
      const acquires = readFileSync(s.history, 'utf8').split('\n').filter(line => line.includes(' acquire '))
      expect(acquires).toHaveLength(2)
      // 两次 acquire 同带入口那次判定的 tier = 一次判定贯穿该腿（不二次判）。
      expect(acquires[0]).toMatch(/ acquire pid=\d+ tier=7 cmd=/)
      expect(acquires[1]).toMatch(/ acquire pid=\d+ tier=7 cmd=node -e "process\.exit\(0\)"/)
    } finally {
      warnSpy.mockRestore()
      cleanup(s)
    }
  }, 30_000)
})

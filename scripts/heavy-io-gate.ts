/**
 * heavy-io-gate — 固定安装面代理（题①丙 · lint-admit-build-1228 · 母单
 * #lint-admit-drift-1227 五裁 2026-12-28：主检出 pin）。
 *
 * 判定面物理单源：本文件只是转发壳——真实闸实现 = `heavy-io-gate.impl.ts`，
 * 且**优先加载主检出那一份**（`git rev-parse --git-common-dir` 反推主检出根，
 * 零配置）。效果 = 新树 / 更新过的树跑任何闸内命令（package.json 包装形、
 * self-gate import、CLI 直呼）恒用主检出最新闸，「树旧闸旧」结构性消失；
 * 主检出升级即时对全部新树生效，旧树（无本代理的旧拷贝）靠生命周期换掉
 * （窗口期设计 = 母单方案档 §一丙）。
 *
 * fail-open（今日语义零变）：非 git 上下文 / 主检出尚无 impl（升级窗）/
 * `DSH_GATE_FACE_LOCAL=1`（闸开发本地判）/ `VITEST`（测试判本树码）→ 加载
 * 本树 `heavy-io-gate.impl.ts`。包装配方（package.json `tsx scripts/
 * heavy-io-gate.ts "<inner>"` 字节契约）与 self-gate import 路径零改。
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SELF = fileURLToPath(import.meta.url)

/**
 * 固定安装面解析：主检出根 → `scripts/heavy-io-gate.impl.ts`。
 * @param selfPath - 本（代理）文件绝对路径。
 * @param env - 环境（测试可注入空串视作未设）。
 * @returns 主检出 impl 路径；fail-open 形返回 undefined = 用本树 impl。
 */
export function resolveGateFacePath(selfPath: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.DSH_GATE_FACE_LOCAL !== undefined && env.DSH_GATE_FACE_LOCAL !== '') return undefined
  if (env.VITEST !== undefined && env.VITEST !== '') return undefined
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: dirname(selfPath),
      encoding: 'utf8',
      windowsHide: true,
    }).trim()
    if (commonDir === '') return undefined
    const face = join(dirname(commonDir), 'scripts', 'heavy-io-gate.impl.ts')
    if (existsSync(face) && resolve(face) !== resolve(selfPath)) return face
  } catch {
    // fail-open：识别不了固定面 = 本树闸照旧（与矩阵识别 fail-open 同哲学）。
  }
  return undefined
}

const facePath = resolveGateFacePath(SELF)
const implPath = facePath ?? join(dirname(SELF), 'heavy-io-gate.impl.ts')
const target = await import(pathToFileURL(implPath).href)

export const {
  defaultLockDirectory,
  defaultHistoryFile,
  TIER1_SIGNAL_NAME,
  acquireHeavyIoLock,
  readHeavyIoLock,
  isProcessAlive,
  breakStaleHeavyIoLock,
  releaseHeavyIoLock,
  splitEnvAssignments,
  isFullColdCommand,
  isNonEssentialCommand,
  isStagedLintForm,
  fullScanForm,
  fullScanNowMs,
  inNightlyWindow,
  nightlyQueuePath,
  nightlyQueueRowKey,
  nightlyQueueHasRow,
  mergeKey,
  stripLeadingCd,
  fullScanMetricsPath,
  fullScanBandStatus,
  fullcheckTicketPath,
  fullcheckTicketStatus,
  fullScanAdmission,
  NIGHT_FORM_ROWS,
  dutyMatrixPath,
  dutyMatrixNightRows,
  enterHeavyIoGate,
  DRIVER_FORM_REGISTRY,
  isDriverFormCommand,
} = target

export type {
  HeavyIoLockOwner,
  HeavyIoAcquireOptions,
  FullScanForm,
  HeavyIoLease,
  HeavyIoGateOptions,
  AdmissionVerdict,
  JudgedAdmission,
} from './heavy-io-gate.impl.ts'

// CLI 入口（与 impl 原守卫同形）：argv[1] = 本代理时跑主实现的 main（impl 自身
// 守卫在此路径下不触发 —— argv[1] ≠ impl 路径 —— 不会双跑）。
const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === SELF && typeof target.main === 'function') {
  await target.main()
}

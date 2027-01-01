/**
 * web-prebuild-check — e2e 起跑前构建元数据核验（e2e-prebuild-check-1231 分期2）。
 *
 * 归因（2026-12-31，settings-chrome 4 红根因链）：e2e 服务面 = built dist（scaffold 注释
 * "webserver pinned to port 0 with the built dist"），而 `test:web:ci` 自身零构建步
 * （run-web-snapshots 只调度 vitest）；dist 若产自未设 DSH_CLIENT_VERSION 的构建，
 * CurrentVersionRow 的死分支连同 'general.currentVersion' 字面被 minifier 删光 →
 * 版本行静默缺失 → 3 超时 + 1 a11y 快照缺行。本核验 = 起跑前 fail-loud：
 * partial build 的省略语义保留在构建面（组件照旧 return null），e2e 面只报不改。
 *
 * 判据源 = ask 回执 q-ci-build-contract「Q1 按推荐」2026-12-31（甲 = 起跑核验 + 立单）。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 报文尾巴：修法一句话（负夹具断言含 `pnpm run build`）。 */
export const PREBUILD_HINT = 'run `pnpm run build` first — it writes .dsh-build/client-build-environment.json'

export interface PrebuildVerdict {
  ok: boolean
  reason?: string
}

/**
 * 三态核验：① 记录与 dist 在场 ② DSH_CLIENT_VERSION 与根 package.json 对齐
 * ③ 记录 mtime ≥ dist 最新产物 mtime。
 * @param root — 仓库根；夹具经 DSH_WEB_PREBUILD_ROOT 注入临时 root（test hook 形，
 * 同 DSH_FULLSCAN_NOW_MS 先例），缺省 = 本文件所在仓根（不依赖调用方 cwd）。
 * @returns ok=true 放行；ok=false 带 reason（调用方 fail-loud 报「先跑 pnpm run build」）。
 */
export function checkWebPrebuild(root: string): PrebuildVerdict {
  const pkgPath = join(root, 'package.json')
  const distDir = join(root, 'apps', 'web', 'dist')
  const recordPath = join(root, '.dsh-build', 'client-build-environment.json')

  if (!existsSync(pkgPath)) return { ok: false, reason: `package.json missing: ${pkgPath}` }
  if (!existsSync(distDir)) return { ok: false, reason: `built dist missing: ${distDir}` }
  if (!existsSync(recordPath)) return { ok: false, reason: `build record missing: ${recordPath}` }

  let recorded: string | undefined
  try {
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as { environment?: Record<string, string> }
    recorded = record.environment?.DSH_CLIENT_VERSION
  } catch (error) {
    return { ok: false, reason: `build record unreadable: ${String(error)}` }
  }
  if (recorded === undefined || recorded === '') {
    return { ok: false, reason: 'DSH_CLIENT_VERSION absent from build record (partial build)' }
  }

  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
  if (recorded !== pkg.version) {
    return { ok: false, reason: `DSH_CLIENT_VERSION mismatch: record=${recorded} package.json=${String(pkg.version)}` }
  }

  const recordMtime = statSync(recordPath).mtimeMs
  const distNewest = newestMtimeMs(distDir)
  if (distNewest > recordMtime) {
    return {
      ok: false,
      reason: `dist is newer than build record: dist=${new Date(distNewest).toISOString()} record=${new Date(recordMtime).toISOString()}`,
    }
  }
  return { ok: true }
}

/** 起跑核验 root 解析：test hook 注入优先，缺省 = 仓根（本文件 scripts/ 的上一层）。 */
export function prebuildRoot(
  env: NodeJS.ProcessEnv = process.env,
  selfPath: string = import.meta.url,
): string {
  const injected = env.DSH_WEB_PREBUILD_ROOT
  if (injected !== undefined && injected !== '') return injected
  return new URL('..', selfPath).pathname.replace(/^\/([A-Za-z]:)/, '$1')
}

/** 递归取目录最新 mtime（dist 产物面；文件量 = 百级，毫秒开销）。 */
function newestMtimeMs(dir: string): number {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    const mtime = entry.isDirectory() ? newestMtimeMs(path) : statSync(path).mtimeMs
    if (mtime > newest) newest = mtime
  }
  return newest
}

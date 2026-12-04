/**
 * 生成 `scripts/typecheck-split-vehicle.ts`（mainline-split-1130 腿1「车引文件」）。
 *
 * 用法：`pnpm exec tsx scripts/gen-vehicle.ts`
 *
 * 读 `tsconfig.base.json` 的 `compilerOptions.paths`，取具体键（不含尾 `*` 的
 * wildcard 键），过滤 client 面（映射目标以 `./packages/client/ 开头的、或键名含
 * `dsh-client-` 的、或目标路径含 `client` 目录段的——后者是 experimental/api 包的
 * `src/client/**` 客户端入口，进 host 片会拉出 jsx/css 模块错误与
 * `packages/client/<pkg>/src/**`（host exclude 面，include 永不生效 → TS6307 死循环）），
 * 其余逐键生成一条纯副作用 import。效果 = 每片分片程序都包含全部 host 面包的
 * .d.ts → cordis Context / 事件名 union 增强面对齐全量。
 *
 * 目标不存在的 stale paths 键跳过（进车引会出 TS2307），清单打印在生成日志里。
 */
import { existsSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

const root = resolve(import.meta.dirname, '..')
const loaded = ts.readConfigFile(resolve(root, 'tsconfig.base.json'), ts.sys.readFile)
if (loaded.error) {
  throw new Error(ts.flattenDiagnosticMessageText(loaded.error.messageText, '\n'))
}
const paths = (loaded.config as { compilerOptions?: { paths?: Record<string, string[]> } })
  .compilerOptions?.paths
if (!paths) throw new Error('tsconfig.base.json has no compilerOptions.paths')

/** paths 目标能否解析到实体文件（file / dir+index / 补 .ts、.d.ts 后缀）。 */
function targetExists(target: string): boolean {
  const abs = resolve(root, target)
  if (!existsSync(abs)) return false
  if (statSync(abs).isFile()) return true
  return ['index.ts', 'index.tsx', 'index.d.ts'].some(f => existsSync(resolve(abs, f)))
}

const specific = Object.keys(paths).filter(key => !key.endsWith('*')).sort()

/**
 * 硬性剔除的键（实证理由，勿随手增删）：
 * vendor `cordis-plugin-hmr` 与 boot `@deepseek-ai/dsh-hmr` 都 declare
 * `Context.hmr` 且类型不同（vendor 无 `runExclusive`、boot 有）；skipLibCheck 吞掉
 * TS2717 后先加载者胜——全量程序里没有任何源 import vendor hmr（rg 实证 0 处），
 * `ctx.hmr.runExclusive`（default-model.e2e）走的是 boot/hmr。车引若带 vendor 键
 * 会把它先塞进程序 → Hmr 类型错面 → TS2339（2026-12-01 实证）。
 */
const FORCE_DROP = new Set(['@deepseek-ai/cordis-plugin-hmr'])

/**
 * 增强面直引（腿1残余补，2026-12-01 实证）：这些包的 `index.d.ts` 引不到增强声明
 * 文件——declaration emit 会修剪 `import type {}` 与「仅作私有字段类型」的 import
 * （agent-loop 的 `import type {} from './runtime-context.ts'`、schedule 的
 * `private runtime` 型 import 均被剪掉）。全量程序靠各包测试根直引这些文件拉入
 * 增强；分片没有那些测试根，故车引相对直引同一文件（referenced project → 重定向
 * 到 `lib/types/*.d.ts`，`declare module` 增强随 d.ts 生效；若某天不重定向则出
 * TS6307，由吸收循环并入 include 兜住）。
 */
const EXTRA_IMPORTS = [
  '../packages/core/agent-loop/src/runtime-context.ts', // MessageSourceMap 'runtime-context'
  '../packages/schedule/schedule/src/runtime.ts', // MessageSourceMap 'schedule'
]

const vehicle: string[] = []
const clientSkipped: string[] = []
const unresolved: string[] = []

for (const key of specific) {
  const target = paths[key]?.[0]
  if (!target || target.includes('*')) {
    unresolved.push(`${key} (无具体目标: ${String(target)})`)
    continue
  }
  if (FORCE_DROP.has(key)) continue
  if (target.startsWith('./packages/client/') || target.startsWith('packages/client/') || key.includes('dsh-client-')) {
    clientSkipped.push(key)
    continue
  }
  // 目标路径含 `client` 目录段 = 包的客户端入口面（src/client/**、sdk/client/src…）：
  // host 片绝不进（两面冲突 + host exclude 面 include 不生效）。
  if (target.split('/').includes('client')) {
    clientSkipped.push(key)
    continue
  }
  if (!targetExists(target)) {
    unresolved.push(`${key} (目标不存在: ${target})`)
    continue
  }
  vehicle.push(key)
}

const header = `/**
 * 车引文件（vehicle imports，mainline-split-1130）——由 \`scripts/gen-vehicle.ts\`
 * 自动生成，请勿手改。
 *
 * 用途：三份分片配置 \`tsconfig.split.*.json\` 的 include 都带上本文件，经
 * \`tsconfig.base.json\` 的 \`paths\` 把 host 面全部包的声明面（.d.ts）拉进每片
 * 分片程序——分片程序与 \`tsconfig.host.json\` 全量程序的 cordis Context /
 * 事件名 union 增强面对齐。增强体在 reference 项目源码里，只有其 .d.ts 被
 * import 进程序才程序级生效；全量靠 3135 根文件的任意旁链拉入，分片缺旁链
 * 就红 TS2339/2367/2678（两面冲突说明见 tsconfig.host.json 头注释）。
 *
 * client 面（映射目标 ./packages/client/、键名含 dsh-client-、或目标路径含
 * \`client\` 目录段的客户端入口）绝不进 host 片：host/client 两面合并同一个
 * cordis Context 键，一个程序不能同时看到两面（tsconfig.host.json 头注释）；
 * 且 \`packages/client/<pkg>/src/**\` 在 host exclude 里，include 它永不生效
 * （TS6307 死循环，实证 2026-12-01）。
 *
 * 再生成：\`pnpm exec tsx scripts/gen-vehicle.ts\`（取 paths 具体键、剔 client 面、
 * 剔目标不存在的 stale 键，跳过清单见生成日志）。
 * 纯副作用 import —— 不触发 noUnusedLocals。
 */
`

const body = vehicle.map(key => `import '${key}'`).join('\n')
const extras = [
  '',
  '// —— 增强面直引（见文件头 EXTRA_IMPORTS 注释；再生成时保留）——',
  ...EXTRA_IMPORTS.map(spec => `import '${spec}'`),
].join('\n')
const out = `${header}${body}\n${extras}\n`
writeFileSync(resolve(root, 'scripts', 'typecheck-split-vehicle.ts'), out, 'utf8')

console.log(`[gen-vehicle] host 面车引键 ${String(vehicle.length)} 条 → scripts/typecheck-split-vehicle.ts`)
console.log(`[gen-vehicle] client 面剔除 ${String(clientSkipped.length)} 条`)
console.log(`[gen-vehicle] stale/无目标跳过 ${String(unresolved.length)} 条：`)
for (const line of unresolved) console.log(`  - ${line}`)

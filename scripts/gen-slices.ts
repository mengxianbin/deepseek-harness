/**
 * mainline-split-1130 再拆版分片 tsconfig 生成器（2026-12-03 毕业入库：升级重切工具随仓走；产物 tsconfig.split.*.json 亦入库）。
 *
 * 用法：
 *   全量：`pnpm exec tsx scripts/gen-slices.ts`（完整重跑顺序见下方三轮注；
 *         全量 regen 前置毕业表 = `scripts/gen-slices-graduation.md`）
 *   增量：`pnpm exec tsx scripts/gen-slices.ts --incremental [--files a.ts,b.ts] [--dry-run]`
 *         —— 新 case 只动受影响片（A 案，gen-slices-incremental-1204）：无 `--files`
 *         时从 `git diff` 派生新增/删除；只读写锚定片，超硬停线片调 split-over
 *         局部再拆 + 自动贴 driver 两表；手工修正面（web-e2e.4 exclude 等）天然保护。
 *   核对：`pnpm exec tsx scripts/gen-slices.ts --verify-only`
 *         —— 不变量读数（并集无洞 / 车引 / seeds / 预算 / 盘面==导出），只读不写。
 *   ⛔ spec 断言不放宽：盘面红的处置 = 跑增量入口或全量 regen，不是改断言。
 *
 * 产出 `tsconfig.split.<family>.<n>.json`（host 三族 web-e2e/pkg-tests/scripts-misc +
 * client；**片数自动**，2026-12-02 缩片 B 案起不再受 driver 既定片数约束，产出片名
 * 清单由脚本末尾打印、贴回 driver 两表）。
 *
 * 三条规则（2026-12-01 lead 拍板；2026-12-02 缩片修订 = BUDGET 145 / 片数自动；
 * 2026-12-03 B 案二轮 = BUDGET 100 / HARD 155，判据源 = 用户 Q1 选 B「继续缩片」）：
 *  1. **单条目 >BUDGET 解析文件先细化**：把第一个通配段用父目录真实子名逐一代入
 *     （扇出过大 → 按首字符分桶成 `p*`，如 `scripts/v*.ts`），递归到每条 ≤BUDGET。
 *     细化产出仍是 glob、且与原条目构成**精确划分**（并集 == 原条目文件集）——
 *     保住既有目录内新文件的 auto-coverage；「全新目录 / 全新首字符」两类新文件
 *     的覆盖缺口由 spec 文件级断言兜底（红 = 重跑本生成器）。
 *  2. **按条目装箱、片数自动**（装不下开新片；2026-12-02 缩片起），装箱代价用**增量并集**——条目间有重叠
 *     （client 侧「packages/client 各包 tests 的 .ts/.tsx」与「packages 两层测试
 *     目录下的 client.spec 族」大量重叠，按求和会虚高）：每条放进「放入后解析
 *     文件数最小且 ≤BUDGET」的片。
 *  3. 每片显式带：include（本片条目 + 车引进 host 每片）、exclude（host 13 条 =
 *     host exclude 单减车引行 / client 3 条——extends 会把 exclude 泄进解析态，
 *     必须显式重声明）、references（全量——extends 不继承 references）。
 */
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { hostSliceFamily, sliceFamily } from './typecheck-split.ts'
import type { HostSliceFamily, SliceFamily } from './typecheck-split.ts'
import { splitSlice } from './split-over.ts'

const root = resolve(import.meta.dirname, '..')
/** 145（2026-12-02 lead 裁定「缩片」B 案）：有机 `tsc -b` 实测 19/19 片超 1228.8MB 红线 → 目标 ≤145 解析文件/片。 */
const BUDGET = 100
/** 硬停线（2026-12-02 lead 裁定）：种子补种后单片解析 >200 才算失败；145–200 = 豁免线只告警。 */
const HARD_BUDGET = 155
const FANOUT = 80
const VEHICLE = 'scripts/typecheck-split-vehicle.ts'

/**
 * 定点补种表（2026-12-02 lead 批准「AUGMENTATION_SEEDS 放生成器」，禁手改 JSON）：
 * 跨片 `declare module` 全局增强的**提供方**不在消费方 import 链上（project reference
 * 只做重定向、不整包入程序），6307 吸收抓不到 → 按红片残余错误逐点把提供方文件
 * 写进该片 include（只增不减，不动族分区/union 覆盖/车引/解析态 exclude 四断言）。
 * 提供方形态：注册方包的 `src/client/index.ts`（t/owner/slot 键）或精确注册文件。
 * 红了的处置 = 改本表重跑本生成器再跑 absorb（spec 处置指引同源）。
 */
/**
 * 三轮局部细化（2026-12-03 用户裁「局部细化超线14片」）——**本生成器只复现 47 片态**：
 * 冷峰超 1228.8MB 的 14 片（pkg.2/3/4/6/14/15/18/21/22/23 + misc.2/4/5 + client.14）
 * 由 `scripts/split-over.ts` 二次拆半 → 61 片（pkg.26-35 / misc.6-8 / client.15）。
 * 拆法 = 本表种子 ∪ 非 /tests/ 字面条目两半共用，glob 展开按文件粒度逐个装轻箱
 * （±1 均衡），输出保持原 include 序（种子仍在首位 = 胜者定律程序序）。
 * **完整重跑顺序：`gen-slices.ts` → `split-over.ts` → `absorb.ts`**（只重跑 gen
 * 会丢拆半层 = 盘面 47 vs driver 61 → spec ⑥ 红）。
 */
const AUGMENTATION_SEEDS: Record<string, readonly string[]> = {
  // ---- host：单点缺增强（提供方不在消费方 import 链上） ----
  // web-e2e.2：Context.clientModules 增强由本文件的 import type {} 触达 client-modules 包入口。
  'tsconfig.split.web-e2e.2.json': ['apps/cli/tests/profiles/web/tests/runtime-roster.ts'],
  // pkg-tests.5/.8：MessageSourceMap['test-compaction'] 的 declare module 在 loop.spec.ts 里。
  'tsconfig.split.pkg-tests.5.json': ['packages/core/agent-loop/tests/loop.spec.ts'],
  'tsconfig.split.pkg-tests.8.json': ['packages/core/agent-loop/tests/loop.spec.ts'],
  // scripts-misc.2：`declare module '*.css'` 在 vitepress 主题 css.d.ts（website 条目细化分家）。
  'tsconfig.split.scripts-misc.2.json': ['website/.vitepress/theme/css.d.ts', 'scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  // scripts-misc.12：heavy-io-gate S4 复用 detectCheckout → 跨片 import prepush-typecheck
  // （+ 其唯一叶依赖 release/process.ts，闭包 2 文件；heavyio-admit-gate-1214，跨片重复 = 合法吸收产物）。
  'tsconfig.split.scripts-misc.12.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  // scripts-misc 其余16 片（heavy-io-gate 被吸收进全部19 片；.1/.2 已有键合并入、.12 上行）：同闭包补种，
  // 否则各片编 heavy-io-gate.ts:110 → TS6307 红族（pre-push typecheck 拒推，heavyio-admit-gate-1214 活体回填）。
  'tsconfig.split.scripts-misc.3.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.4.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.5.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.6.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.7.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.10.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.11.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.13.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.14.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.15.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.16.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.17.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.19.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.20.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.21.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  'tsconfig.split.scripts-misc.22.json': ['scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  // ---- client：跨片注册方（按 absorb run7 残余错误逐点定位） ----
  'tsconfig.split.client.1.json': [
    'packages/client/ui-settings-account/src/client/index.ts', // 'settings.launcher.notifications' owner → active
    'packages/client/ui-plugin-market/src/client/index.ts', // LocaleNamespaceMap['pluginMarket'] → t
    'packages/client/ui-schedule/src/client/index.ts', // t ×14 + schedule 槽位
    'packages/client/ui-settings-subagent/src/client/index.ts', // t
    'packages/client/ui-sidebar-documentpreview/src/client/index.ts', // t + fixtures
    'packages/client/ui-conversation/src/client/index.ts', // InputZone/ComposerChain 注册（band）
    'packages/experimental/client-ui-cot-translation/src/client/index.ts', // t
    'packages/experimental/cua/src/client/index.ts', // t
    'packages/experimental/deepseek-chat-import/src/client/index.ts', // t
    'packages/client/ui-tool/src/client/contract/slots.ts', // ToolCallCommonProps.useDisclosure
    'packages/core/tool-executor-ptc/src/types.ts', // SessionEvent 'tool/ptc-dispatch*'（liveshare fixture）
    // run9 二轮：office 增强网 + claude-code-mods mount（font-notice/renderer-loading/band 残余）
    'packages/client/ui-sidebar-documentpreview/src/client/office/index.ts', // LocaleNamespaceMap['sidebarOffice'] → t + OfficeState（font-notice TS2353×2 / renderer-loading TS2352）
    'packages/experimental/client-ui-claude-code-mods/src/client/mount.ts', // LocaleNamespaceMap['claudeCodeMods'] → t（band TS2352）
    // 2026-12-03 B案二轮：round-1 复刻 —— css 通配（21×TS2307）+ plugin-manager tests 胜者闭包（7×TS2352 neither-overlaps 愈）
    'packages/client/*/src/css-modules.d.ts', // *.module.css 通配（round-1 同款）
    'packages/client/ui-plugin-manager/tests/**/*.client.spec.ts', // 胜者提供者：TranslationSettingsProps/VoiceSetupPromptProps/Schedule*Props 转换重叠愈（type Procedure 双声明先声明者胜）
    'packages/client/ui-plugin-manager/tests/**/*.ts',
  ],
  // client.2（run14 合并：原表13条 + run13 两条 + 残余反推补6条；此前 run13 重复键把本表覆盖成2条 → 新红族）
  'tsconfig.split.client.2.json': [
    'packages/client/ui-agent-preset/src/client/index.ts', // t + plugins.add.actions
    'packages/client/ui-trajectory/src/client/trajectory-contract.ts', // 'conversation.trajectory.images' 槽键
    'packages/client/ui-jobs/src/client/index.ts', // t
    'packages/client/ui-session-panel/src/client/index.ts', // SessionPanelSectionOwnerProps
    'packages/client/ui-model-selection/src/client/index.ts', // t/locked/openPane
    'packages/client/ui-plugin-manager/src/client/index.ts', // plugins.* 注册 + t
    'packages/client/ui-plugin-manager/src/client/slot-contract.ts', // SlotMap plugins.bundle.config/activation + plugins.row.config（cot/voice/cua/forge mount TS2345）
    'packages/client/ui-settings-models/src/client/index.ts', // 'settings.models.sign-in'
    'packages/client/ui-settings-agent-loop/src/client/index.ts', // t
    'packages/client/ui-settings-web-search/src/client/index.ts', // t
    'packages/client/ui-session-status/src/client/status.ts', // GlobalStandardProps.useSessionStatus（sidebar TS2339×4/TS2561/TS7006/TS2322×8）
    'packages/client/ui-workspace/src/client/index.ts', // sidebar.session.row.* + workspace/archive-* Events + useWorkspaceAccess
    'packages/client/ui-workspace/src/client/contract/slots.ts', // SlotMap sidebar.session.row.trailing/hover（forge mount TS2345×4）
    'packages/client/ui-conversation/src/client/index.ts', // conversation.hero.*（forge/timeline mount）
    'packages/client/ui-conversation/src/client/contract/slots.ts', // SlotMap conversation.input.dock（timeline TS2345×2）
    'packages/client/ui-commands/src/client/service.ts', // cordis 'command/executed' 事件签名提供方（forge TS2769×12）
    'packages/client/ui-primitives/src/css-modules.d.ts', // *.module.css / *.css 通配（run13）
    'packages/client/resources/src/client/contract.ts', // GlobalStandardProps.useResource（run13）
    'packages/client/ui-layout/src/client/index.ts', // SlotMap 'shell.overlay'（cua mount TS2345×2）
    'packages/client/ui-tool/src/client/contract/slots.ts', // SlotMap 'tool.call.toolview'（timeline TS2345）
    'packages/client/ui-sidebar-right/src/client/contract/slots.ts', // SlotMap 'sidebar.right.pane.tab'（timeline TS2345）
    // 2026-12-03 B案二轮补：TS2345×11 槽键提供方
    'packages/client/ui-sidebar-files/src/client/index.ts', // SlotMap 'sidebar.right.tab.files.actions' ×8
    'packages/client/ui-sidebar-documentpreview/src/client/document/contract.ts', // document.actions/.unpreviewable ×3
  ],
  // client.3（run14）：B 案重装箱后当前绿案 = 仅 liveshare viewer-fixture 的 ptc 键（round1 exit=0），
  // 原表13条是旧装箱产物，保持不回填以免扰动绿片。
  'tsconfig.split.client.3.json': [
    'packages/client/ui-primitives/src/css-modules.d.ts', // ui-primitives tests *.module.css ×2（2026-12-03 B案二轮换血；ptc 种随内容撤除）
  ],
  // client.4（run14 合并：原表13条 + run13 三条；run13 重复键覆盖原表 → sidebarRight/fileDrag 回红）
  'tsconfig.split.client.4.json': [
    // run16 回退（2026-12-03 探针实证，run15「second-wins」模型证伪）：胜者 = **程序序先声明者**（ON/OFF 同）。
    // 证据链：① 主干 ON（api@675 < core@1074）绿；② 本片 api-first ON 探针 .tmp/tsconfig.probe-client4-on.json
    // （与 absorb#3 配置同构、fresh buildinfo）= EXIT 0 零错，trio 三测试文件均在程序内（api@262 < core@901）；
    // ③ OFF 探针 trio 消失、TS2717 报点落 core 的 .d.ts（=第二声明者）。core 首根（run15/absorb#4）→
    // SessionStore 先声明胜 → client-apply TS2352 / apply-inject TS2345×2 trio。故 api 必须占首根、
    // 不设 core 种子（core .d.ts 经 api 参考链传递进入，探针 idx901 佐证在程序内）。
    // 注：absorb#3（同 api-first 配置）曾报 trio 红，fresh 复测两次（OFF 21:01 / ON 02:59）均绿——
    // 疑其运行时 tsbuildinfo 陈旧态所致（错跑不刷新，tsconfig.split.client.4.tsbuildinfo mtime 20:16 = 末次绿构建）；
    // absorb#5 配置必变（core 种子摘除）→ 强制 fresh build → 判据以探针为准。
    'packages/api/session-controller/src/client/index.ts', // Context.sessions=ISessions（程序序首根=先声明者=胜者；client-apply TS2352 / apply-inject TS2345×2 修复位）
    'packages/client/ui-workspace/src/client/index.ts', // useWorkspaceAccess（deliverables 穷举字面量）+ row 键 + uiWorkspace
    'packages/client/ui-plugin-manager/src/client/index.ts', // plugins.add.actions / plugins.item
    'packages/client/ui-plugin-market/src/client/index.ts', // plugins.tab
    'packages/client/ui-schedule/src/client/index.ts', // sidebar.session.row.*（schedule browser-plugin）
    'packages/client/ui-plan/src/client/index.ts', // conversation.plan-review.actions
    'packages/client/ui-settings-session-log/src/client/index.ts', // t cast
    'packages/client/ui-sidebar-right/src/client/index.ts', // SidebarRightNavigationParams + Context.sidebarRight（apply-inject TS2339×2）
    'packages/client/ui-skill/src/client/index.ts', // t
    'packages/client/ui-file-drag/src/client/index.ts', // Context.fileDrag ×3（chat-apply/quota-notice TS2339×2）
    'packages/client/ui-tool/src/client/contract/slots.ts', // useDisclosure（skill-row cast）
    'packages/client/ui-primitives/src/css-modules.d.ts', // css ×4（conversation + primitives）
    // run9 二轮：plan-review 区域联合 + browser tab url 参数（TS2345×3 / TS2322×1）
    'packages/client/ui-user-questions/src/client/contract/slots.ts', // 'conversation.plan-review.actions' 槽键 → 区域联合
    'packages/client/ui-sidebar-browser/src/client/index.ts', // TabParamsMap 'browser: { url? }'（browser-body navigation params）
    'packages/client/ui-approval/src/client/contract/slots.ts', // SlotMap 'conversation.approval.detail' + ChildrenDecl
    'packages/client/ui-trajectory/src/client/trajectory-contract.ts', // SessionStandardProps.useTrajectory（chat-view TS2353）
  ],
  // client.5（run14 合并：原表11条 + run13 七条；run13 重复键覆盖原表 → Context.fileDrag×5 回红）
  'tsconfig.split.client.5.json': [
    'packages/client/ui-agent-team/src/client/index.ts', // t/locked ×15
    'packages/client/ui-commands/src/client/index.ts', // t（PopupSelectInjected）
    'packages/client/ui-sidebar-files/src/client/index.ts', // 'sidebar.right.tab.files.actions'
    'packages/client/ui-settings-account/src/client/index.ts', // quota-notice-hold t
    'packages/client/ui-plugin-manager/src/client/index.ts', // plugins.item（agent-loop apply）
    'packages/client/ui-settings-shell/src/client/index.ts', // t cast
    'packages/client/ui-tool/src/client/tool/models/todo-history.ts', // 'tool-todo-history' snapshot map
    'packages/client/ui-model-selection/src/client/slots.ts', // openPane / reportFailure（team TestProps）
    'packages/client/ui-file-drag/src/client/index.ts', // Context.fileDrag（document-seat/assembly/chat-ptc/toolview TS2339×5）
    'packages/client/ui-approval/src/client/contract/slots.ts', // approval.detail 槽 children 声明提供方
    'packages/client/ui-user-questions/src/client/contract/slots.ts', // SessionPendingInteractionMap['question']
    // run13 七条：
    'packages/client/ui-primitives/src/css-modules.d.ts', // ContextMeter/ConversationRoot/CodeBody/CodeBlock *.module.css
    'packages/client/ui-trajectory/src/client/trajectory-contract.ts', // useTrajectory（queue-dock/skeleton）
    'packages/client/ui-slots/tests/type-chain.client.spec.tsx', // PROPLESS 工厂语义（Mock<RenderFactorySlot> TS2322×4）
    'packages/client/ui-sidebar/src/client/contract/slots.ts', // SlotMap 'sidebar.panellist' / 'sidebar.panellist.actions' / 'sidebar.more.action'
    'packages/client/ui-settings-models/src/client/slot-contract.ts', // SlotMap 'settings.models.sign-in'
    'packages/client/ui-sidebar-documentpreview/src/client/office/index.ts', // LocaleNamespaceMap sidebarOffice → t + OfficeState
    'packages/client/ui-workspace/src/client/index.ts', // GlobalStandardProps.useWorkspaceAccess（client-runtime access TS18046/TS2344）
  ],
  // ---- 2026-12-02 缩片 B 案重装箱后 12 红补种（run13：按 absorb 残余错误逐条反推提供方） ----
  // pkg-tests.2/.6：MessageSourceMap['test-compaction'] 的 declare module 在 loop.spec.ts（与旧表 .5/.8 同因）。
  'tsconfig.split.pkg-tests.2.json': ['packages/core/agent-loop/tests/loop.spec.ts'],
  'tsconfig.split.pkg-tests.6.json': ['packages/core/agent-loop/tests/loop.spec.ts'],
  // scripts-misc.1：theme/index.ts 四条 `import './xxx.css'` 副作用导入 →
  // `declare module '*.css'` 在 css.d.ts（与旧表 scripts-misc.2 同因，website 主题分家后归 .1）。
  'tsconfig.split.scripts-misc.1.json': ['website/.vitepress/theme/css.d.ts', 'scripts/prepush-typecheck.ts', 'scripts/release/process.ts'],
  // （run14：原 run13 的 client.2/3/4/5 重复键已并入上方各唯一键——JS 对象重复键后者覆盖前者，
  //  这正是 run13 后 client.2/4/5 回红的根因；今后同片只允许一个键。）
  // client.6：schedule/workspace tests 的 *.module.css ×12 + useResource ×多。
  'tsconfig.split.client.6.json': [
    'packages/client/ui-primitives/src/css-modules.d.ts', // TaskManagerPage/TaskMenu/Rows/Modal/PluginManagerPage 等 *.module.css
    'packages/client/resources/src/client/contract.ts', // GlobalStandardProps.useResource（TaskManagerPageProps/GlobalStandardProps/WorkspaceBrowserProps）
    // 2026-12-03 B案二轮：fixtures:154 t 方向 + viewer-fixture ptc-dispatch×4
    'packages/client/ui-sidebar-documentpreview/src/client/index.ts', // NS → fixtures.client t 方向（PaneId 品牌只挡源→目标）
    'packages/core/tool-executor-ptc/src/types.ts', // SessionEvent 'tool/ptc-dispatch*'
  ],
  // client.7：useSessionStatus ×多、useWorkspaceAccess、sidebar/settings 槽键、approval、fileDrag、右栏 tab actions、workspaces 菜单。
  'tsconfig.split.client.7.json': [
    'packages/client/ui-session-status/src/client/status.ts', // GlobalStandardProps.useSessionStatus（settings-general/models/sidebar-right/onboarding）
    'packages/client/ui-workspace/src/client/index.ts', // GlobalStandardProps.useWorkspaceAccess（deliverables TS2561）
    'packages/client/ui-workspace/src/client/contract/slots.ts', // SlotMap 'sidebar.workspaces.session.menu.item' + ContextMenuTargetMap['workspace']
    'packages/client/ui-sidebar/src/client/contract/slots.ts', // SlotMap 'sidebar.settings' / 'sidebar.toggle.badge'（shell.spec TS2345×9 + SettingsRoot owner wide TS2375）
    'packages/client/ui-approval/src/client/contract/slots.ts', // 'conversation.approval.detail' ChildrenDecl（quota-notice-hold TS2353）
    'packages/client/ui-file-drag/src/client/index.ts', // cordis Context.fileDrag（quota-notice-hold TS2339）
    'packages/client/ui-sidebar-files/src/client/index.ts', // SlotMap 'sidebar.right.tab.files.actions'（open-in-app browser-plugin TS2345×9）
    'packages/client/ui-sidebar-documentpreview/src/client/document/contract.ts', // SlotMap 'sidebar.right.tab.document.actions' / '.unpreviewable'
    'packages/client/ui-slots/tests/type-chain.client.spec.tsx', // Mock<RenderFactorySlot>（settings-root TS2322）
    // 2026-12-03 B案二轮：useResource/useTrajectory 直访族 + css×2
    'packages/client/resources/src/client/contract.ts', // useResource 直访族
    'packages/client/ui-trajectory/src/client/trajectory-contract.ts', // useTrajectory 直访族
    'packages/client/ui-primitives/src/css-modules.d.ts', // ContextMeter/ConversationRoot *.module.css
  ],
  // client.8：plugins 槽键、agent-team t/openPane/dismiss/reportFailure、useResource/useWorkspaceAccess、open-in-app t。
  'tsconfig.split.client.8.json': [
    'packages/client/ui-plugin-manager/src/client/slot-contract.ts', // SlotMap 'plugins.add.actions'（agent-preset apply TS2345×2 + CreatePluginMenuItem owner onDismiss）/ 'plugins.tab'（plugin-market TS2345×2）
    'packages/client/resources/src/client/contract.ts', // GlobalStandardProps.useResource（agent-preset/terminal/theme/trajectory）
    'packages/client/ui-workspace/src/client/index.ts', // GlobalStandardProps.useWorkspaceAccess（deliverables/session-log-export TS2561）
    'packages/client/ui-agent-team/src/client/mount.ts', // LocaleNamespaceMap agentTeam → t（team-board 't' TS2339/TS2344）
    'packages/client/ui-model-selection/src/client/slots.ts', // SlotMap conversation.input.model.options/pane owner+inject（TestProps openPane/dismiss/reportFailure）
    'packages/client/ui-session-panel/src/client/index.ts', // SessionPanelSectionOwnerProps presentation/dismissOverlay（team-board TS2352×3）
    'packages/client/ui-open-in-app/src/client/index.ts', // LocaleNamespaceMap openInApp → t（open-in-app-action TS2339/2353）
    // run14：open-path-action 残余 TS2352/TS2375（props 转型与 exactOptional）→ 补齐 GlobalStandardProps 缺员 + document owner
    'packages/client/ui-trajectory/src/client/trajectory-contract.ts', // GlobalStandardProps.useTrajectory（对齐主干）
    'packages/client/ui-session-status/src/client/status.ts', // GlobalStandardProps.useSessionStatus（对齐主干）
    'packages/client/ui-sidebar-documentpreview/src/client/document/contract.ts', // SlotMap sidebar.right.tab.document.actions/.unpreviewable owner（OpenPathAction）
    // 2026-12-03 B案二轮：sign-in 槽键×3 / css×5 / Context.fileDrag×5 / office NS
    'packages/client/ui-settings-models/src/client/slot-contract.ts', // SlotMap 'settings.models.sign-in' ×3
    'packages/client/ui-primitives/src/css-modules.d.ts', // *.module.css ×5
    'packages/client/ui-file-drag/src/client/index.ts', // Context.fileDrag ×5
    'packages/client/ui-sidebar-documentpreview/src/client/office/index.ts', // office NS → font-notice t×2 + renderer-loading t 方向
  ],
  // client.9：sidebar/entry 槽键、images 槽、locale t、useTrajectory、导航参数、SessionSummary tokenUsage/subagentTiming。
  'tsconfig.split.client.9.json': [
    'packages/client/ui-sidebar/src/client/contract/slots.ts', // SlotMap 'sidebar.panellist.actions' / 'sidebar.settings' + Seats 约束（entry-customization menu/shortcuts/reader-boot）
    'packages/client/ui-conversation/src/client/contract/slots.ts', // SlotMap 'conversation.session.header.views.actions'
    'packages/client/ui-sidebar-right/src/client/contract/slots.ts', // SlotMap 'sidebar.right.tab.guide.actions'
    'packages/client/ui-sidebar-right/src/client/contract/params.ts', // SidebarRightNavigationParams（sidebar-browser browser-body TS2322）
    'packages/client/ui-sidebar-browser/src/client/index.ts', // TabParamsMap 'browser: { url? }'（同上）
    'packages/client/ui-attachment/src/client/index.ts', // SlotMap 'conversation.chat.message.images' / 'conversation.chat.user.images' / 'tool.call.images'
    'packages/client/ui-settings-account/src/client/index.ts', // SlotMap 'settings.launcher.notifications' owner → active（view TS2353/2375）
    'packages/client/ui-permission-presets/src/client/index.ts', // LocaleNamespaceMap → permission-select 't'
    'packages/client/ui-plugin-market/src/client/index.ts', // LocaleNamespaceMap pluginMarket → discover/plugin-detail 't'
    'packages/client/ui-user-questions/src/client/index.ts', // LocaleNamespaceMap → composer 't'
    'packages/client/ui-conversation/src/client/apply.ts', // LocaleNamespaceMap conversation → ComposerChainProps 't'（plan-review/user-questions-composer）
    'packages/client/ui-trajectory/src/client/trajectory-contract.ts', // useTrajectory（user-questions/workflow-run）
    'packages/llm/token-meter/src/projection.ts', // SessionProjectionMap tokenUsage（subagent conversation-ui TS2345 projectionValues）
    'packages/subagent/subagent/src/index.ts', // SessionProjectionMap subagentTiming（同上第二变体）
    // 2026-12-03 B案二轮：seeds-only 实测全绿（含原判 B 类 6 文件，免搬片）
    'packages/client/ui-schedule/src/client/index.ts', // schedule NS → delivery-history/new-session-limit/task-manager-page/turn-card t 族
    'packages/client/resources/src/client/contract.ts', // useResource 直访（workspace-picker/host-task-editor）
    'packages/client/ui-primitives/src/css-modules.d.ts', // *.module.css ×12
  ],

  // ---- 2026-12-03 B案二轮：47 片态 12 红补种（seeds-only 正道；bclass 搬片降级为后备） ----
  // client.11/12：冷峰暴露的重装箱新红（吸收期被陈旧 buildinfo 掩盖 = 错跑不刷新），种子按 client.5/7/8 同型先例
  'tsconfig.split.client.11.json': [
    'packages/client/ui-primitives/src/css-modules.d.ts', // AccountSection/GuideBody *.module.css TS2307
    'packages/client/ui-file-drag/src/client/index.ts', // Context.fileDrag（quota-notice-hold TS2339）
    'packages/client/ui-approval/src/client/contract/slots.ts', // 'conversation.approval.detail' ChildrenDecl（TS2353）
    'packages/client/ui-slots/tests/type-chain.client.spec.tsx', // PROPLESS 工厂（settings-root Mock<RenderFactorySlot> TS2322）
    'packages/client/ui-sidebar/src/client/contract/slots.ts', // sidebar.settings/toggle.badge（shell TS2345×8 + SettingsRoot wide TS2375）
    'packages/client/ui-sidebar-documentpreview/src/client/index.ts', // NavigationParams {line}（navigation TS2345）
    'packages/client/ui-user-questions/src/client/contract/slots.ts', // SessionPendingInteractionMap['question'] → PendingApproval（status TS2352×2）
    'packages/client/ui-settings-account/src/client/index.ts', // 12-18 LocaleNamespaceMap（原 403 撞键行并集并入）
    'packages/client/resources/src/client/index.ts', // 12-18 useResource 族（同上）
  ],
  'tsconfig.split.client.12.json': [
    'packages/client/ui-plugin-manager/src/client/slot-contract.ts', // 'plugins.add.actions'（apply TS2345×2）
    'packages/client/ui-agent-team/src/client/index.ts', // t/locked ×15 + TeamBoardProps 胜者（team-* TS2339/2352/2353）
    'packages/client/ui-model-selection/src/client/slots.ts', // openPane/reportFailure/dismiss（team-mode TestProps TS2339）
    'packages/client/ui-session-panel/src/client/index.ts', // SessionPanelSectionOwnerProps（team-board TS2375）
    'packages/client/resources/src/client/contract.ts', // useResource（deliverables/sidebar-right/sidebar/trajectory TS2353/2339）
    'packages/client/ui-open-in-app/src/client/index.ts', // t + OpenInAppToastProps 胜者（open-in-app/open-toast TS2339/2352）
    'packages/client/ui-primitives/src/css-modules.d.ts', // GuideBody.module.css TS2307
    'packages/client/ui-workspace/src/client/index.ts', // useWorkspaces 解析（sidebar-root TS2322 never 族）
    'packages/client/ui-trajectory/src/client/trajectory-contract.ts', // 对齐主干 useTrajectory（open-path TS2352/2375，client.8 run14 实证）
    'packages/client/ui-session-status/src/client/status.ts', // 对齐主干 useSessionStatus（同上）
    'packages/client/ui-sidebar-documentpreview/src/client/document/contract.ts', // document owner（同上）
  ],
  'tsconfig.split.pkg-tests.9.json': ['packages/core/agent-loop/tests/loop.spec.ts'], // MessageSourceMap['test-compaction'] declare module（与 .2/.5/.6/.8 同因）
  'tsconfig.split.pkg-tests.22.json': ['packages/core/agent-loop/tests/loop.spec.ts'], // 同上
  'tsconfig.split.client.10.json': [
    'packages/client/ui-trajectory/src/client/trajectory-contract.ts', // useTrajectory（deliverables:56）
    'packages/client/ui-sidebar-documentpreview/src/client/index.ts', // SidebarRightResourceParamsMap.file {line} 变体（navigation:169）
  ],
  'tsconfig.split.client.13.json': [
    'packages/client/ui-settings-account/src/client/account-ui.ts', // AccountNotificationsOwnerProps.active（type-only 包链不保证入程序，直种保底）
    'packages/client/ui-action-cards/src/client/mount.ts', // actionCards NS → settings-row t（subject 包胜者）
    'packages/client/ui-agent-preset/src/client/index.ts', // agentPreset NS → components t×2 + TS7006×2
    'packages/client/ui-trajectory/src/client/trajectory-contract.ts', // useTrajectory（terminal-guide/user-questions×4）
    'packages/client/ui-subagent/src/client/index.ts', // NS → conversation-ui t×3 + sidebar-chat TranslateNS
    'packages/client/ui-user-questions/src/client/index.ts', // NS → plan-review-panel/composer t 族
    'packages/llm/token-meter/src/projection.ts', // SessionProjectionMap tokenUsage（实核 llm/ 非 client/）
  ],
  'tsconfig.split.client.14.json': [
    'packages/client/ui-jobs/src/client/index.ts', // NS:20 → jobs-section t 族
    'packages/client/ui-permission-presets/src/client/index.ts', // NS:66
    'packages/client/ui-plugin-market/src/client/index.ts', // NS:22 → discover/plugin-detail t（subject 包胜者）
    'packages/client/ui-settings-web-search/src/client/index.ts', // NS:35 → card t
    'packages/client/ui-skill/src/client/index.ts', // NS:68 → skill-row t
    'packages/client/ui-entry-customization/src/client/index.ts', // NS:16 + menu owner 键
    'packages/client/ui-shortcuts/src/client/index.ts', // NS:15
    'packages/client/ui-plan/src/client/index.ts', // NS:33 + plan-review.actions
    'packages/client/ui-reference/src/client/locales.ts', // LocaleNamespaceMap:39（实核）
    'packages/client/ui-secret-mask/src/client/locales.ts', // LocaleNamespaceMap:18（实核）
    'packages/client/ui-user-questions/src/client/contract/slots.ts', // 'conversation.plan-review.actions' 槽键（browser-plugin TS2345×3；client.4 同款）
    'packages/client/ui-sidebar/src/client/contract/slots.ts', // panellist.actions + sidebar.settings（menu owner 键）
    'packages/client/ui-conversation/src/client/contract/slots.ts', // session.header.views.actions + user.text.node 槽:222 + keyProps 基座
    'packages/client/ui-sidebar-right/src/client/contract/slots.ts', // right.tab.guide.actions
    'packages/client/ui-attachment/src/client/index.ts', // images 槽键×15
    'packages/client/ui-reference/src/client/user-text-rules.ts', // UserTextDataMap['file']:13（never 级联真根）
    'packages/client/ui-secret-mask/src/client/secret-rule.ts', // UserTextDataMap['secret']:14（never 级联真根）
    'packages/client/ui-sidebar-right/src/client/index.ts', // Context.sidebarRightTabs + NavigationParams
    'packages/client/ui-sidebar-browser/src/client/index.ts', // TabParamsMap 'browser: {url?}'
    'packages/client/ui-trajectory/src/client/trajectory-contract.ts', // useTrajectory（attachment+workflow-run）
    'packages/client/ui-tool/src/client/contract/slots.ts', // skill-row useDisclosure（round-1 client.4 同片绿证）
    'packages/client/ui-workflow-run/src/client/index.ts', // 12-18 NS（原 404 撞键行并集并入）
    'packages/client/resources/src/client/index.ts', // 12-18 useResource（同上）
    'packages/client/ui-session-status/src/client/index.ts', // 12-18 NS（同上）
  ],
  // ---- r5 五轮红片补种（2026-12-05 absorb 红 2 确诊 = 再拆斩断声明合并）----
  // 病根：r4 建 client.16 时种子未镜像进本表 → 五轮对半再拆 genSeeds 取空，增补源
  // 随池切开（16 缺 resources/contract.ts → useResource TS2353/2322/2339；18 缺
  // ui-schedule/index.ts → schedule.manager→t TS2322/2352/2375；r4 单片 98 文件全绿为证）。
  // 处置 = 补键（旧 16 全部 20 条非 tests 增广根两半共用）→ 重拆 → absorb（禁手改 JSON）。
  'tsconfig.split.client.16.json': [
    'packages/client/ui-approval/src/client/contract/slots.ts',
    'packages/client/ui-primitives/src/css-modules.d.ts',
    'packages/client/resources/src/client/contract.ts', // GlobalStandardProps.useResource（16 红根）
    'packages/client/ui-schedule/src/client/index.ts', // schedule.manager→t + 槽位（18 红根）
    'packages/client/ui-sidebar/src/client/contract/slots.ts',
    'packages/client/ui-conversation/src/client/contract/slots.ts',
    'packages/client/ui-sidebar-right/src/client/contract/slots.ts',
    'packages/client/ui-sidebar-right/src/client/contract/params.ts',
    'packages/client/ui-sidebar-browser/src/client/index.ts',
    'packages/client/ui-attachment/src/client/index.ts',
    'packages/client/ui-settings-account/src/client/index.ts',
    'packages/client/ui-permission-presets/src/client/index.ts',
    'packages/client/ui-plugin-market/src/client/index.ts',
    'packages/client/ui-user-questions/src/client/index.ts',
    'packages/client/ui-conversation/src/client/apply.ts',
    'packages/client/ui-trajectory/src/client/trajectory-contract.ts',
    'packages/llm/token-meter/src/projection.ts',
    'packages/subagent/subagent/src/index.ts',
    'scripts/shipped-locales.ts',
    'packages/client/ui-slots/src/index.ts',
  ],
  // client.18 镜像键（五轮重拆产物；此后再拆 18 时 genSeeds 可用 —— 同集 20 条）。
  'tsconfig.split.client.18.json': [
    'packages/client/ui-approval/src/client/contract/slots.ts',
    'packages/client/ui-primitives/src/css-modules.d.ts',
    'packages/client/resources/src/client/contract.ts',
    'packages/client/ui-schedule/src/client/index.ts',
    'packages/client/ui-sidebar/src/client/contract/slots.ts',
    'packages/client/ui-conversation/src/client/contract/slots.ts',
    'packages/client/ui-sidebar-right/src/client/contract/slots.ts',
    'packages/client/ui-sidebar-right/src/client/contract/params.ts',
    'packages/client/ui-sidebar-browser/src/client/index.ts',
    'packages/client/ui-attachment/src/client/index.ts',
    'packages/client/ui-settings-account/src/client/index.ts',
    'packages/client/ui-permission-presets/src/client/index.ts',
    'packages/client/ui-plugin-market/src/client/index.ts',
    'packages/client/ui-user-questions/src/client/index.ts',
    'packages/client/ui-conversation/src/client/apply.ts',
    'packages/client/ui-trajectory/src/client/trajectory-contract.ts',
    'packages/llm/token-meter/src/projection.ts',
    'packages/subagent/subagent/src/index.ts',
    'scripts/shipped-locales.ts',
    'packages/client/ui-slots/src/index.ts',
  ],
  // ---- 2026-12-18 拆半残余补种（r6g 中止取证 → 按 absorb 残余错误逐点定位，只增不减） ----
  // 45：Context.timeline 增强在 timeline/src/storage.ts（对偶半片 88 拿走了它）。
  'tsconfig.split.pkg-tests.45.json': ['packages/experimental/timeline/src/storage.ts'],
  // 88：LlmRequestPurposeMap['timeline-report'] 的 declare 在 timeline/src/summary.ts（parent 靠闭包吃进、拆半散失）。
  'tsconfig.split.pkg-tests.88.json': ['packages/experimental/timeline/src/summary.ts'],
  // 52/63：MessageSourceMap['test'] 的 declare 在 session.spec / surface.spec（双供方齐补）。
  'tsconfig.split.pkg-tests.52.json': ['packages/core/session/tests/session.spec.ts', 'packages/core/session/tests/surface.spec.ts'],
  'tsconfig.split.pkg-tests.63.json': ['packages/core/session/tests/session.spec.ts', 'packages/core/session/tests/surface.spec.ts'],
  // 132 毒种墓碑（2026-12-18 实测）：deepseek-llm-api-extensions/src/types.ts 一度作为
  // 「接口源」种子加入，实测参与即让 extensions.spec.ts 的 declare module 根增强失效
  //（同配置带它红 7 / 去它绿 0，其余字段逐字全同）——禁回填，判据 = 冷验对照。
  'tsconfig.split.pkg-tests.132.json': [],
  // web-e2e.6：Context.clientModules 增强车辆 = runtime-roster.ts（与既有 web-e2e.2 同方）。
  'tsconfig.split.web-e2e.6.json': ['apps/cli/tests/profiles/web/tests/runtime-roster.ts'],
  // ---- 2026-12-18 client 残余 9 片补种（absorb 报告 16 残余的 client 面：LocaleNamespaceMap /
  // GlobalStandardProps.useResource / 槽位注册三族，按报错包名逐点定位 = client.1 既有种子同款） ----
  'tsconfig.split.client.15.json': ['packages/client/resources/src/client/index.ts', 'packages/client/locale/src/client/index.ts', 'packages/client/ui-permission-presets/src/client/index.ts', 'packages/client/ui-plan/src/client/index.ts', 'packages/client/ui-plugin-recommendations/src/client/index.ts', 'packages/client/ui-plugin-recommendations/src/client/locales.ts'],
  'tsconfig.split.client.17.json': ['packages/client/ui-attachment/src/client/index.ts', 'packages/client/ui-entry-customization/src/client/index.ts', 'packages/client/ui-chat/src/client/contract/slots.ts', 'packages/client/ui-attachment/src/client/labels.ts', 'packages/client/ui-slots/src/index.ts', 'packages/client/ui-plan/src/client/index.ts', 'packages/client/ui-conversation/src/client/apply.ts', 'packages/client/ui-reference/src/client/FileReference.tsx', 'packages/client/ui-sidebar/src/client/contract/slots.ts', 'packages/client/ui-sidebar/src/client/index.ts', 'packages/client/ui-plugin-manager/src/client/index.ts', 'packages/client/ui-user-questions/src/client/contract/slots.ts', 'packages/client/ui-entry-customization/src/client/EntryMenuContent.tsx'],
  'tsconfig.split.client.19.json': ['packages/client/ui-jobs/src/client/index.ts', 'packages/client/ui-jobs/src/client/locales.ts', 'packages/client/ui-model-selection/src/client/index.ts', 'packages/client/ui-model-selection/src/client/locales.ts', 'packages/client/ui-plugin-manager/src/client/slot-contract.ts', 'packages/client/ui-sidebar/src/client/contract/slots.ts', 'packages/client/ui-sidebar-right/src/client/contract/slots.ts'],
  'tsconfig.split.client.20.json': ['packages/client/ui-plugin-manager/src/client/index.ts', 'packages/client/ui-settings-subagent/src/client/index.ts', 'packages/client/ui-settings-subagent/src/client/locales.ts'],
  'tsconfig.split.client.22.json': ['packages/client/ui-creation-recommendations/src/client/index.ts'],
  'tsconfig.split.client.25.json': ['packages/client/ui-model-selection/src/client/index.ts', 'packages/client/ui-session-panel/src/client/index.ts', 'packages/client/ui-sidebar-browser/src/client/index.ts', 'packages/client/ui-sidebar-browser/src/client/locales.ts', 'packages/client/ui-model-selection/src/client/locales.ts'],
  'tsconfig.split.client.27.json': ['packages/client/ui-schedule/src/client/index.ts', 'packages/client/ui-workspace/src/client/index.ts'],
}

/** 取某片的种子（去重、保持表序；未列 = 无种子）。 */
function seedsFor(config: string): string[] {
  return [...new Set(AUGMENTATION_SEEDS[config] ?? [])]
}

interface Aggregate {
  readonly include: string[]
  readonly exclude: string[]
  readonly references: Array<{ path: string }>
}

const strip = (text: string): string => text.replace(/^\s*\/\/.*$/gm, '')
const host = JSON.parse(strip(readFileSync(resolve(root, 'tsconfig.host.json'), 'utf8'))) as Aggregate
const client = JSON.parse(strip(readFileSync(resolve(root, 'tsconfig.client.json'), 'utf8'))) as Aggregate

/** 展开一条 include 的文件集（posix 仓相对、去重）。与 tsc 同一套 glob/exclude/include 语义。 */
function filesOf(base: Aggregate, entry: string): Set<string> {
  const parsed = ts.parseJsonConfigFileContent({ ...base, include: [entry] }, ts.sys, root)
  const fatal = parsed.errors.filter(d => d.category === ts.DiagnosticCategory.Error)
  if (fatal.length > 0) throw new Error(`${entry}: ${fatal.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n')}`)
  return new Set(parsed.fileNames.map(f => f.replace(/\\/g, '/')))
}

/** 段 → 名字是否匹配（本仓 include 只用 `*` `**` `?`）。 */
function segMatches(seg: string, name: string): boolean {
  if (seg === '**') return true
  let source = ''
  for (let i = 0; i < seg.length; i += 1) {
    const char = seg[i]
    if (char === undefined) continue
    if (char === '*') source += seg[i + 1] === '*' ? '.*' : '[^/]*'
    else if (char === '?') source += '[^/]'
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${source}$`).test(name)
}

function replaceSeg(entry: string, index: number, name: string): string {
  const segments = entry.split('/')
  segments[index] = name
  return segments.join('/')
}

const oversize: string[] = []

/**
 * 细化一条超限条目：把第一个通配段逐一代入父目录真实子名（扇出 >FANOUT 时按
 * 首字符分桶成 `head<首字符>*tail`），递归直到每条 ≤BUDGET。
 * `**` 段单独处理：零目录形（删该段）+ 每个子目录字面代入且**保留 `**`**。
 */
function refine(base: Aggregate, entry: string, out: string[], depth = 0): void {
  if (depth > 10) { oversize.push(`${entry} (细化深度超限)`); out.push(entry); return }
  const count = filesOf(base, entry).size
  if (count <= BUDGET) { out.push(entry); return }
  const segments = entry.split('/')
  const index = segments.findIndex(s => /[*?]/.test(s))
  const seg = segments[index]
  if (seg === undefined) { oversize.push(`${entry} (${String(count)} 文件，字面路径无法再细分)`); out.push(entry); return }
  const parent = resolve(root, segments.slice(0, index).join('/'))

  if (seg === '**') {
    const zero = [...segments.slice(0, index), ...segments.slice(index + 1)].join('/')
    if (zero !== entry) refine(base, zero, out, depth + 1)
    for (const name of readdirSync(parent)) {
      if (name.startsWith('.') || !statSync(resolve(parent, name)).isDirectory()) continue
      refine(base, replaceSeg(entry, index, `${name}/**`), out, depth + 1)
    }
    return
  }

  const followedBySlash = index < segments.length - 1
  const children = readdirSync(parent).filter(name =>
    !name.startsWith('.') && segMatches(seg, name)
    && (!followedBySlash || statSync(resolve(parent, name)).isDirectory()))
  if (children.length === 0) { oversize.push(`${entry} (${String(count)} 文件，无子名可代入)`); out.push(entry); return }
  if (children.length <= FANOUT) {
    for (const name of children) refine(base, replaceSeg(entry, index, name), out, depth + 1)
    return
  }
  // 扇出过大 → 首字符分桶：`<head><首字符>*<tail>`（仍是 glob、仍是划分）
  const starAt = seg.indexOf('*')
  const head = starAt < 0 ? seg : seg.slice(0, starAt)
  const tail = starAt < 0 ? '' : seg.slice(starAt + 1)
  const seen = new Set<string>()
  for (const name of children) seen.add(name[head.length] ?? '?')
  for (const char of seen) refine(base, replaceSeg(entry, index, `${head}${char}*${tail}`), out, depth + 1)
}

/** 一条 include 的「可用条目清单」：≤BUDGET 原样保留；超限则细化（丢弃细化出的 0 文件条目）。 */
function entriesFor(base: Aggregate, entry: string): string[] {
  if (filesOf(base, entry).size <= BUDGET) return [entry]
  const refined: string[] = []
  refine(base, entry, refined)
  const kept = refined.filter(sub => filesOf(base, sub).size > 0)
  const dropped = refined.length - kept.length
  console.log(`  细化 ${entry} → ${String(kept.length)} 条（丢 0 文件 ${String(dropped)} 条）`)
  return kept
}

/**
 * 装箱（返回每片的条目清单）：条目按文件数降序，每条放进「放入后解析文件数最小
 * 且 ≤BUDGET」的片——代价用**增量并集**（条目间重叠时按求和会虚高）。
 * **片数自动**（2026-12-02 缩片 B 案）：装不下就开新片，不再受 driver 既定片数约束；
 * 产出的片名清单由主流程打印（贴回 scripts/typecheck-split.ts 的两表）。
 * @throws 单条目 >BUDGET 且无法细化（响亮停点）。
 */
function packEntries(entries: readonly string[], base: Aggregate, label: string): string[][] {
  const sliceFiles: Array<Set<string>> = []
  const sliceEntries: string[][] = []
  const payloads = entries
    .map(entry => ({ entry, files: filesOf(base, entry) }))
    .sort((a, b) => b.files.size - a.files.size || a.entry.localeCompare(b.entry))
  for (const payload of payloads) {
    let best = -1
    let bestSize = Number.POSITIVE_INFINITY
    for (let i = 0; i < sliceFiles.length; i += 1) {
      const existing = sliceFiles[i]
      if (existing === undefined) continue
      let added = 0
      for (const file of payload.files) if (!existing.has(file)) added += 1
      const size = existing.size + added
      if (size > BUDGET) continue
      if (size < bestSize) { best = i; bestSize = size }
    }
    if (best < 0) {
      // 开新片（条目本身 >BUDGET = 细化漏网的字面路径，落单片后由硬停线兜底）
      sliceFiles.push(new Set<string>())
      sliceEntries.push([])
      best = sliceFiles.length - 1
    }
    for (const file of payload.files) sliceFiles[best]?.add(file)
    sliceEntries[best]?.push(payload.entry)
  }
  console.log(`  ${label}: ${String(entries.length)} 条目 → ${String(sliceFiles.length)} 片，各片解析文件 [${sliceFiles.map(s => String(s.size)).join(', ')}]`)
  return sliceEntries
}

/** 写一份分片配置。 */
function writeSlice(config: string, base: Aggregate, extendsPath: string, include: string[], exclude: string[]): void {
  const out = { extends: extendsPath, include, exclude, references: base.references }
  writeFileSync(resolve(root, config), `${JSON.stringify(out, null, 2)}\n`, 'utf8')
  // 失效硬化（2026-12-03 P2' 实证：include 顺序/语义变更但程序文件集收敛时，tsbuildinfo 判 up-to-date 不失效 →
  // 旧胜者态残留 = client.4 三连红假象；改配置即删根 buildinfo，下次跑必全量真检，杜绝毒化绿/红）。
  const bi = resolve(root, config.replace(/\.json$/, '.tsbuildinfo'))
  try { unlinkSync(bi) } catch { /* 不存在即无需清 */ }
}

/** 解析态核对：写完后逐片读回，报文件数 + 并集覆盖。 */
function verify(configs: readonly string[], whole: Set<string>, label: string): void {
  const union = new Set<string>()
  const sizes: number[] = []
  for (const config of configs) {
    const parsed = ts.getParsedCommandLineOfConfigFile(resolve(root, config), {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(`${config}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`) },
    })
    const files = (parsed?.fileNames ?? []).map(f => f.replace(/\\/g, '/'))
    sizes.push(files.length)
    for (const file of files) union.add(file)
    if (files.length > HARD_BUDGET) oversize.push(`${config} 解析 ${String(files.length)} 文件 > ${String(HARD_BUDGET)} 硬停线`)
    else if (files.length > BUDGET) console.log(`  · 豁免线：${config} 解析 ${String(files.length)} 文件 > ${String(BUDGET)}（≤${String(HARD_BUDGET)}，种子补种豁免，lead 2026-12-02 裁定）`)
  }
  const missing = [...whole].filter(f => !union.has(f))
  console.log(
    `  ${label} 解析态：各片 [${sizes.join(', ')}] 并集 ${String(union.size)} / 全集 ${String(whole.size)}`
    + ` 漏 ${String(missing.length)}`,
  )
  if (missing.length > 0) console.log(`  !! 漏样例: ${missing.slice(0, 8).join(', ')}`)
  if (missing.length > 0) oversize.push(`${label} 并集漏 ${String(missing.length)} 文件`)
}

function fullRegen(): void {
  // ---------- 1. Host 三族 ----------
  console.log('== host 三族条目细化 + 装箱 ==')
  const hostEntriesByFamily = new Map<HostSliceFamily, string[]>()
  for (const entry of host.include) {
    const family = hostSliceFamily(entry)
    const list = hostEntriesByFamily.get(family) ?? []
    list.push(...entriesFor(host, entry))
    hostEntriesByFamily.set(family, list)
  }
  const producedHost: string[] = []
  for (const family of ['web-e2e', 'pkg-tests', 'scripts-misc'] as const) {
    const entries = hostEntriesByFamily.get(family)
    if (entries === undefined) throw new Error(`gen-slices: 族 ${family} 缺条目`)
    const unique = [...new Set(entries)]
    const packed = packEntries(unique, host, `host/${family}`)
    packed.forEach((include, i) => {
      const config = `tsconfig.split.${family}.${i + 1}.json`
      producedHost.push(config)
      const seeds = seedsFor(config)
      if (seeds.length > 0) console.log(`  补种 ${config}: ${String(seeds.length)} 条`)
      writeSlice(config, host, './tsconfig.host.json',
        [...new Set([...include, VEHICLE, ...seeds])], host.exclude.filter(e => e !== VEHICLE))
    })
  }

  // ---------- 2. Client 片（片数自动） ----------
  console.log('== client 条目细化 + 装箱 ==')
  const clientEntries: string[] = []
  for (const entry of client.include) clientEntries.push(...entriesFor(client, entry))
  const clientPacked = packEntries([...new Set(clientEntries)], client, 'client')
  const producedClient: string[] = []
  clientPacked.forEach((include, i) => {
    const config = `tsconfig.split.client.${i + 1}.json`
    producedClient.push(config)
    const seeds = seedsFor(config)
    if (seeds.length > 0) console.log(`  补种 ${config}: ${String(seeds.length)} 条`)
    // run15 裁点二 A（lead 2026-12-02 批，B 实测 api 文件在程序内）：种子数组前置于打包条目——
    // 对齐主干 tsconfig.client.json「client 侧 ISessions 先到」语义（Context.sessions 双增强先到先得）。
    // 仅改 client 装配行；host 行不动（host 种子无同键冲突，缩小扰动面）。
    writeSlice(config, client, './tsconfig.client.json', [...new Set([...seeds, ...include])], client.exclude)
  })
  const producedAll = new Set([...producedHost, ...producedClient])

  // ---------- 3. 清孤儿（不在本次产出清单的盘面分片配置） ----------
  for (const name of readdirSync(root)) {
    if (!/^tsconfig\.split\..+\.json$/.test(name)) continue
    if (producedAll.has(name)) continue
    unlinkSync(resolve(root, name))
    console.log(`== 清孤儿配置 ${name} ==`)
  }

  // ---------- 4. 解析态核对 ----------
  console.log('== 解析态核对 ==')
  const hostUnion = new Set<string>()
  for (const entry of host.include) for (const file of filesOf(host, entry)) hostUnion.add(file)
  verify(producedHost, hostUnion, 'host')
  const clientUnion = new Set<string>()
  for (const entry of client.include) for (const file of filesOf(client, entry)) clientUnion.add(file)
  verify(producedClient, clientUnion, 'client')

  console.log('\n== driver 片表更新建议（贴 scripts/typecheck-split.ts 两表；absorb/驱动导入同表） ==')
  console.log('HOST_SLICE_CONFIGS = [')
  for (const config of producedHost) console.log(`  '${config}',`)
  console.log(']')
  console.log('CLIENT_SLICE_CONFIGS = [')
  for (const config of producedClient) console.log(`  '${config}',`)
  console.log(']')

  if (oversize.length > 0) {
    console.log('\n!! 停点/告警：')
    for (const item of oversize) console.log(`  - ${item}`)
    process.exitCode = 1
  } else {
    console.log(`\ngen-slices: 全部片 ≤${String(HARD_BUDGET)} 硬停线 且并集全覆盖 ✓（>${String(BUDGET)} 的片见上方豁免线行）`)
  }
}

// ===================== 增量模式（gen-slices-incremental-1204 · A 案） =====================
//
// 新 case 只动受影响片：新文件 F → 聚合 include 条目 E → 族内定家（已被某片解析
// 覆盖 = 零改动；未覆盖 = 兄弟锚定到该族的一片，不重装箱、无贪心级联漂移）→ 只往
// 该片 include 追加 F（host 插在车引前 / client 追加在尾 = 生成器装配形状）→ 解析
// 超硬停线 → 复用 split-over.splitSlice 局部再拆 + 自动贴 driver 两表（spec ⑥
// 盘面==导出）。增量只读写触片 JSON —— 手工修正面（web-e2e.4 exclude 手改、
// pkg-tests.45/52 absorb 补种等）天然保护；全量 regen 仍是重置工具，其前置毕业表
// = scripts/gen-slices-graduation.md。
// ⛔ spec 断言不放宽：盘面红的处置 = 跑本增量入口或全量 regen，不是改断言。

/** 路径 glob 匹配（`**` = 零或多段；其余段复用上方 segMatches）。 */
function pathMatches(pattern: string, file: string): boolean {
  const p = pattern.split('/')
  const f = file.split('/')
  const walk = (i: number, j: number): boolean => {
    if (i === p.length) return j === f.length
    const seg = p[i]
    if (seg === undefined) return false
    if (seg === '**') return walk(i + 1, j) || (j < f.length && walk(i, j + 1))
    if (j >= f.length) return false
    return segMatches(seg, f[j] ?? '') && walk(i + 1, j + 1)
  }
  return walk(0, 0)
}

/** 盘面 `tsconfig.split.*.json`（与 spec ⑥ 同一正则；族名字典序、族内按号升序）。 */
function onDiskSlices(): string[] {
  return readdirSync(root)
    .filter(name => /^tsconfig\.split\..+\.json$/.test(name))
    .map((name) => {
      const matched = /\.(\d+)\.json$/.exec(name)
      return { name, family: sliceFamily(name), n: matched?.[1] === undefined ? 0 : Number(matched[1]) }
    })
    .sort((a, b) => a.family.localeCompare(b.family) || a.n - b.n)
    .map(item => item.name)
}

const resolvedCache = new Map<string, Set<string>>()
const includeCache = new Map<string, string[]>()

/** 读一份分片配置（slice JSON 无注释；键序保持 = 改写只动 include）。 */
function readSliceCfg(config: string): { include: string[]; [key: string]: unknown } {
  const loaded = ts.readConfigFile(resolve(root, config), f => ts.sys.readFile(f))
  if (loaded.error !== undefined) throw new Error(`${config}: ${ts.flattenDiagnosticMessageText(loaded.error.messageText, '\n')}`)
  const cfg = loaded.config as { include?: unknown }
  if (!Array.isArray(cfg.include)) throw new Error(`${config}: include 非数组`)
  return cfg as { include: string[]; [key: string]: unknown }
}

function invalidate(config: string): void {
  resolvedCache.delete(config)
  includeCache.delete(config)
}

/** 一份分片的 include（读缓存；写后失效）。 */
function includeOf(config: string): string[] {
  const cached = includeCache.get(config)
  if (cached !== undefined) return cached
  const include = readSliceCfg(config).include
  includeCache.set(config, include)
  return include
}

/** 一份分片的解析态文件（posix 仓相对；读缓存；写后失效）。 */
function resolvedOf(config: string): Set<string> {
  const cached = resolvedCache.get(config)
  if (cached !== undefined) return cached
  const parsed = ts.getParsedCommandLineOfConfigFile(resolve(root, config), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(`${config}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`) },
  })
  const files = new Set((parsed?.fileNames ?? []).map(f => f.replace(/\\/g, '/')))
  resolvedCache.set(config, files)
  return files
}

/** 改写一份分片 JSON（只动 include）+ 删根 buildinfo（对齐 writeSlice 失效硬化）。 */
function writeSliceJson(config: string, cfg: object): void {
  writeFileSync(resolve(root, config), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8')
  try { unlinkSync(resolve(root, config.replace(/\.json$/, '.tsbuildinfo'))) } catch { /* 无 buildinfo 即无需清 */ }
  invalidate(config)
}

interface Covering {
  readonly aggregateName: 'host' | 'client'
  readonly entry: string
}

/** F 的绝对 posix 形（filesOf/resolvedOf 的 fileNames 是绝对路径，判定须同形）。 */
function absPosix(f: string): string {
  return resolve(root, f).replace(/\\/g, '/')
}

/** F 命中的聚合条目（模式命中 + 解析确认；只命中模式、被 exclude 面挡住的单列）。 */
function coveringEntries(f: string): { hits: Covering[]; patternOnly: string[] } {
  const abs = absPosix(f)
  const hits: Covering[] = []
  const patternOnly: string[] = []
  for (const [aggregateName, base] of [['host', host], ['client', client]] as const) {
    for (const entry of base.include) {
      if (!pathMatches(entry, f)) continue
      if (filesOf(base, entry).has(abs)) hits.push({ aggregateName, entry })
      else patternOnly.push(`${aggregateName}:${entry}`)
    }
  }
  return { hits, patternOnly }
}

/** include 条目的字面静态段（遇通配段即止）。 */
function staticSegs(entry: string): string[] {
  const out: string[] = []
  for (const seg of entry.split('/')) {
    if (/[*?[\]]/.test(seg)) break
    out.push(seg)
  }
  return out
}

function commonPrefixLen(a: readonly string[], b: readonly string[]): number {
  let n = 0
  while (n < a.length && b.length > n && a[n] === b[n]) n += 1
  return n
}

/** 兄弟锚定分：片内每条 include 的静态段与 F 的公共前缀段数之和（同分取族内小号）。 */
function siblingScore(config: string, f: string): number {
  const fSegs = f.split('/')
  let score = 0
  for (const entry of includeOf(config)) score += commonPrefixLen(fSegs, staticSegs(entry))
  return score
}

type HomePlan =
  | { readonly kind: 'covered'; readonly by: string }
  | { readonly kind: 'append'; readonly home: string }

/** 族内定家：F 已被某片解析覆盖 = 零改动；否则兄弟锚定（分数最高，同分小号）。 */
function planHome(family: SliceFamily, f: string): HomePlan {
  const abs = absPosix(f)
  const slices = onDiskSlices().filter(config => sliceFamily(config) === family)
  if (slices.length === 0) throw new Error(`gen-slices 增量: 族 ${family} 无盘面分片`)
  for (const config of slices) if (resolvedOf(config).has(abs)) return { kind: 'covered', by: config }
  let home = ''
  let best = -1
  for (const config of slices) {
    const score = siblingScore(config, f)
    if (score > best) { best = score; home = config }
  }
  if (home === '') throw new Error(`gen-slices 增量: 族 ${family} 锚定失败`)
  return { kind: 'append', home }
}

/** 往一片 include 追加条目（幂等；host 插车引前、client 追加在尾 = 生成器装配形状）。 */
function appendEntry(config: string, entry: string): boolean {
  const cfg = readSliceCfg(config)
  if (cfg.include.includes(entry)) return false
  const at = cfg.include.indexOf(VEHICLE)
  if (at >= 0) cfg.include.splice(at, 0, entry)
  else cfg.include.push(entry)
  writeSliceJson(config, cfg)
  return true
}

/** 新片名贴回 driver 两表（spec ⑥ 盘面==导出；数据行追加，跑面语义零改）。 */
function addSliceToDriverTable(newName: string): void {
  const family = sliceFamily(newName)
  const arrayName = family === 'client' ? 'CLIENT_SLICE_CONFIGS' : 'HOST_SLICE_CONFIGS'
  const path = resolve(root, 'scripts/typecheck-split.ts')
  const src = readFileSync(path, 'utf8')
  if (src.includes(`'${newName}',`)) { console.log(`  driver 表已有 ${newName}（跳过）`); return }
  const start = src.indexOf(`export const ${arrayName} = [`)
  if (start < 0) throw new Error(`driver 表未找到 ${arrayName}`)
  const end = src.indexOf('] as const', start)
  if (end < 0) throw new Error(`driver 表 ${arrayName} 收口未找到`)
  const block = src.slice(start, end)
  const esc = family.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const entryLine = new RegExp(`^  'tsconfig\\.split\\.${esc}\\.\\d+\\.json',$`, 'gm')
  let last: RegExpExecArray | null = null
  for (const matched of block.matchAll(entryLine)) last = matched
  if (last === null || last.index === undefined) throw new Error(`${arrayName} 中无 ${family} 条目行`)
  const at = start + last.index + last[0].length
  const out = `${src.slice(0, at)}\n  '${newName}',${src.slice(at)}`
  writeFileSync(path, out, 'utf8')
  console.log(`  driver 表已贴 ${newName} → ${arrayName}（spec ⑥ 盘面==导出）`)
}

/** 从 git diff（工作树 vs HEAD）派生新增/删除的 ts 文件（M 内容修改不动片）。 */
function gitChanged(): { added: string[]; deleted: string[] } {
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '')
  const isTs = (p: string): boolean => /\.(ts|tsx|mts|cts)$/.test(p)
  const added = new Set<string>()
  const deleted = new Set<string>()
  const diff = execFileSync('git', ['diff', '--name-status', 'HEAD'], { cwd: root, encoding: 'utf8' })
  for (const line of diff.split(/\r?\n/)) {
    if (line.trim() === '') continue
    const parts = line.split('\t')
    const status = parts[0] ?? ''
    const first = parts[1]
    const second = parts[2]
    if (status.startsWith('R') || status.startsWith('C')) {
      if (first !== undefined && isTs(first)) deleted.add(norm(first))
      if (second !== undefined && isTs(second)) added.add(norm(second))
    } else if (status === 'D') {
      if (first !== undefined && isTs(first)) deleted.add(norm(first))
    } else if (status === 'A') {
      if (first !== undefined && isTs(first)) added.add(norm(first))
    }
    // M = 已在盘文件的内容修改，覆盖关系不变 → 不动片
  }
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  for (const p of untracked.split(/\r?\n/)) {
    if (p.trim() !== '' && isTs(p)) added.add(norm(p))
  }
  return { added: [...added].sort(), deleted: [...deleted].sort() }
}

/** `--files a,b` / `--files=a,b`（重复 flag 叠加；trim + 正斜杠归一）。 */
function parseFilesFlag(argv: readonly string[]): string[] | null {
  const out: string[] = []
  let found = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg === '--files') {
      found = true
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) { out.push(...next.split(',')); i += 1 }
    } else if (arg.startsWith('--files=')) {
      found = true
      out.push(...arg.slice('--files='.length).split(','))
    }
  }
  if (!found) return null
  const rootPosix = root.replace(/\\/g, '/')
  const normalize = (p: string): string => {
    const posix = p.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    return posix.startsWith(`${rootPosix}/`) ? posix.slice(rootPosix.length + 1) : posix
  }
  return [...new Set(out.map(normalize).filter(p => p !== ''))]
}

/** 从 driver 源文件现读两表（改表后本进程的真值；格式 = 一行一条字面）。 */
function driverTablesFromSource(): { host: string[]; client: string[] } {
  const src = readFileSync(resolve(root, 'scripts/typecheck-split.ts'), 'utf8')
  const grab = (arrayName: string): string[] => {
    const start = src.indexOf(`export const ${arrayName} = [`)
    if (start < 0) throw new Error(`driver 表未找到 ${arrayName}`)
    const end = src.indexOf('] as const', start)
    if (end < 0) throw new Error(`driver 表 ${arrayName} 收口未找到`)
    return [...src.slice(start, end).matchAll(/'([^']+)'/g)].map(matched => matched[1] ?? '')
  }
  return { host: grab('HOST_SLICE_CONFIGS'), client: grab('CLIENT_SLICE_CONFIGS') }
}

/** 不变量核对（机检③读数）：并集无洞 / 车引 / seeds / 预算（报告行） / 盘面==导出。 */
function verifyInvariants(): boolean {
  let ok = true
  const disk = onDiskSlices()
  const hostSlices = disk.filter(config => sliceFamily(config) !== 'client')
  const clientSlices = disk.filter(config => sliceFamily(config) === 'client')

  const hostAgg = new Set<string>()
  for (const entry of host.include) for (const file of filesOf(host, entry)) hostAgg.add(file)
  const hostUnion = new Set<string>()
  for (const config of hostSlices) for (const file of resolvedOf(config)) hostUnion.add(file)
  const hostHoles = [...hostAgg].filter(file => !hostUnion.has(file))

  const clientAgg = new Set<string>()
  for (const entry of client.include) for (const file of filesOf(client, entry)) clientAgg.add(file)
  const clientUnion = new Set<string>()
  for (const config of clientSlices) for (const file of resolvedOf(config)) clientUnion.add(file)
  const clientHoles = [...clientAgg].filter(file => !clientUnion.has(file))

  const vehMissingHost = hostSlices.filter(config => !includeOf(config).includes(VEHICLE))
  const vehInClient = clientSlices.filter(config => includeOf(config).includes(VEHICLE))

  const seedMissing: string[] = []
  const seedDeadKeys: string[] = []
  for (const [config, seeds] of Object.entries(AUGMENTATION_SEEDS)) {
    if (!disk.includes(config)) { seedDeadKeys.push(config); continue }
    const include = includeOf(config)
    for (const seed of seeds) if (!include.includes(seed)) seedMissing.push(`${config} ← ${seed}`)
  }

  const sizes = disk.map(config => ({ config, n: resolvedOf(config).size }))
  const over = sizes.filter(item => item.n > HARD_BUDGET)
  const soft = sizes.filter(item => item.n > BUDGET && item.n <= HARD_BUDGET)
  const max = sizes.reduce((a, b) => (b.n > a.n ? b : a), { config: '-', n: -1 })

  const tables = driverTablesFromSource()
  const exported = [...tables.host, ...tables.client]
  const expSet = new Set(exported)
  const diskSet = new Set(disk)
  const orphans = disk.filter(config => !expSet.has(config))
  const missingExported = exported.filter(config => !diskSet.has(config))

  console.log(`  host 并集: 聚合 ${String(hostAgg.size)} / 片并集 ${String(hostUnion.size)} / 漏 ${String(hostHoles.length)}${hostHoles.length === 0 ? ' ✓' : ` ✗（${hostHoles.slice(0, 5).join(', ')}）`}`)
  console.log(`  client 并集: 聚合 ${String(clientAgg.size)} / 片并集 ${String(clientUnion.size)} / 漏 ${String(clientHoles.length)}${clientHoles.length === 0 ? ' ✓' : ` ✗（${clientHoles.slice(0, 5).join(', ')}）`}`)
  console.log(`  车引: host 片含 ${String(hostSlices.length - vehMissingHost.length)}/${String(hostSlices.length)}${vehMissingHost.length === 0 ? ' ✓' : ` ✗ 缺 ${vehMissingHost.join(', ')}`} · client 片含 ${String(vehInClient.length)}/${String(clientSlices.length)}（应 0）${vehInClient.length === 0 ? ' ✓' : ` ✗ ${vehInClient.join(', ')}`}`)
  console.log(`  seeds: 表 ${String(Object.keys(AUGMENTATION_SEEDS).length)} 键（盘面在位 ${String(Object.keys(AUGMENTATION_SEEDS).length - seedDeadKeys.length)}）· 缺 ${String(seedMissing.length)}${seedMissing.length === 0 ? ' ✓' : ` ✗ ${seedMissing.join('; ')}`}${seedDeadKeys.length > 0 ? ` · 无盘面片（全量 regen 装箱决定）: ${seedDeadKeys.join(', ')}` : ''}`)
  console.log(`  预算（报告行，不判停）: max ${String(max.n)} (${max.config}) · >${String(HARD_BUDGET)}: ${String(over.length)} [${over.map(item => `${item.config.replace('tsconfig.split.', '')}=${String(item.n)}`).join(', ')}] · ${String(BUDGET)}<≤${String(HARD_BUDGET)}: ${String(soft.length)}`)
  console.log(`  盘面==导出: ${String(disk.length)} == ${String(exported.length)}${orphans.length === 0 && missingExported.length === 0 ? ' ✓' : ` ✗ 孤儿[${orphans.join(', ')}] 缺[${missingExported.join(', ')}]`}`)

  if (hostHoles.length > 0 || clientHoles.length > 0) ok = false
  if (vehMissingHost.length > 0 || vehInClient.length > 0) ok = false
  if (seedMissing.length > 0) ok = false
  if (orphans.length > 0 || missingExported.length > 0) ok = false
  console.log(ok ? 'VERIFY_OK' : 'VERIFY_FAIL')
  return ok
}

/** `--verify-only`：只读核对（机检③ / 机检⑤对齐读数同源）。 */
function verifyOnlyMain(): void {
  console.log('== gen-slices --verify-only：不变量核对（并集/车引/seeds/预算/盘面==导出）==')
  if (!verifyInvariants()) process.exitCode = 1
}

/** `--incremental` 主流程：定家 → 追加 → 超线局部再拆 → 不变量核对 → 打印尾步。 */
function incrementalMain(argv: readonly string[]): void {
  const dry = argv.includes('--dry-run')
  const explicit = parseFilesFlag(argv)
  const changed = explicit !== null ? { added: explicit, deleted: [] as string[] } : gitChanged()
  console.log(`== gen-slices 增量模式（${dry ? 'dry-run 不落盘' : '落盘'}）：新增候选 ${String(changed.added.length)} / 删除 ${String(changed.deleted.length)} ==`)
  let failed = false
  const touched: string[] = []

  for (const f of changed.added) {
    const { hits, patternOnly } = coveringEntries(f)
    if (hits.length === 0) {
      if (patternOnly.length > 0) {
        console.log(`  ${f}: 命中聚合条目但被 exclude 面挡住（${patternOnly.join(' / ')}）→ 不在 typecheck 面，零改动`)
      } else {
        console.error(`  !! ${f} 不被 tsconfig.host.json / tsconfig.client.json 任一 include 覆盖 —— 先补聚合条目（spec 并集断言会红）`)
        failed = true
      }
      continue
    }
    const seenFamily = new Set<string>()
    for (const hit of hits) {
      const family: SliceFamily = hit.aggregateName === 'client' ? 'client' : hostSliceFamily(hit.entry)
      if (seenFamily.has(family)) continue
      seenFamily.add(family)
      const plan = planHome(family, f)
      if (plan.kind === 'covered') {
        console.log(`  ${f} ← ${plan.by} 已覆盖（族 ${family}）零改动`)
        continue
      }
      console.log(`  ${f} → 锚定 ${plan.home}（族 ${family}；聚合条目 ${hit.aggregateName}:${hit.entry}）`)
      if (dry) continue
      if (appendEntry(plan.home, f)) touched.push(plan.home)
      const size = resolvedOf(plan.home).size
      if (size > HARD_BUDGET) {
        console.log(`  ⚠ ${plan.home} 解析 ${String(size)} > ${String(HARD_BUDGET)} 硬停线 → 局部 split-over`)
        const result = splitSlice(plan.home)
        console.log(`  ${result.line}`)
        addSliceToDriverTable(result.newName)
        touched.push(result.newName)
      }
    }
  }

  for (const f of changed.deleted) {
    let removed = 0
    for (const config of onDiskSlices()) {
      if (!includeOf(config).includes(f)) continue
      console.log(`  删除 ${f} ← ${config} 摘除字面${dry ? '（dry-run 不落盘）' : ''}`)
      removed += 1
      if (dry) continue
      const cfg = readSliceCfg(config)
      cfg.include = cfg.include.filter(entry => entry !== f)
      writeSliceJson(config, cfg)
      touched.push(config)
    }
    for (const [config, seeds] of Object.entries(AUGMENTATION_SEEDS)) {
      if (seeds.includes(f)) console.log(`  ⚠ ${f} 是 ${config} 的 AUGMENTATION_SEEDS 种子 —— 种子表需人工改表（本入口不改表）`)
    }
    if (removed === 0) console.log(`  删除 ${f}: 无片引用（零改动）`)
  }

  if (touched.length > 0) console.log(`  触片 ${String(new Set(touched).size)}：${[...new Set(touched)].join(', ')}`)
  console.log('== 不变量核对 ==')
  if (!verifyInvariants()) failed = true
  if (failed) process.exitCode = 1
  console.log('\n下一步（设计尾步，按序）：')
  console.log('  1) pnpm exec tsx scripts/absorb.ts # 只收新红（重活；冻结期按闸规程带豁免 env）')
  console.log('  2) pnpm exec tsx scripts/heavy-io-gate.ts "vitest run scripts/typecheck-split.spec.ts"   # spec 对账 7/7')
}

// ---- 入口分发：默认全量；--incremental 增量、--verify-only 不变量核对 ----
const cliArgs = process.argv.slice(2)
if (cliArgs.includes('--verify-only')) verifyOnlyMain()
else if (cliArgs.includes('--incremental')) incrementalMain(cliArgs)
else fullRegen()

# gen-slices 全量 regen 前置毕业表（gen-slices-incremental-1204）

> 实测日期 2026-12-05。全量 regen = `gen-slices.ts` → `split-over.ts` → `absorb.ts`
> 三步管线，会**重写整盘 96 片**。一次性修正面若未「毕业」，regen 即丢 → 红。
> **全量重置前先过本表**；日常新 case 走增量入口（`gen-slices.ts --incremental`，
> 只动 1–2 片、不重装箱、天然保护手工面），不需过表。

## 毕业判据

一个修正面 = 已毕业 iff **全量管线重跑能复现它**（gen 装箱复现 / absorb 6307 回补 /
seeds 表写入）。不能复现的，必须先入 gen 的表（`AUGMENTATION_SEEDS` 或 exclude 特例）
再 regen；**禁手改 `tsconfig.split.*.json` 当作长期方案**（下次 regen 必丢）。

## 毕业清单

| 修正面 | 现状 | 全量 regen 后 | 毕业去向 |
|---|---|---|---|
| `web-e2e.4` exclude 手改（host 14 条单减 `packages/client/*/src/**` 与车引行 → 12 条） | **未毕业** | gen 按 host exclude 原样拷回 → `packages/client/*/src/**` 打回 → 该片红 | 需 gen 增 per-slice exclude 覆盖表（本单未做）；增量入口不碰该面 = 保护，机检④钉住 |
| `pkg-tests.45/52` absorb 补种（6307 驱动的 include 追加） | absorb 可复现 | gen 丢 → absorb 重跑回补 | 已由 absorb 通道毕业（**全量后必跑 absorb**） |
| 其余各片 absorb 追加面（`added` / `excludedSkipped` / `exblocked`，源 = mainline-split-1130 worktree `.tmp/absorb-report.json`） | absorb 可复现 | 同上 | 同上 |
| `AUGMENTATION_SEEDS` 表（23 键，源 = `gen-slices.ts` 表头注） | gen 写入 | 复现 | **已毕业**；唯一权威 = 该表，红了改表重跑 |
| 另两任务后落 master 的 2 个新测试（`session-send-park-visibility-1201` / `toolcall-error-recover-1202`）未同步分片 → 基线 spec③ 红 5/7 | **已由本单增量同步**（`pkg-tests.27/28` 各 +1 行） | glob 覆盖自动复现 | 无需毕业（gen 可复现）；登记常驻风险 = **新 case 落 master 后须跑一次 `--incremental` 同步** |

## 全量 regen 前置须知（2026-12-05 实测读数）

1. **gen 自产出 = 47 片态**（web-e2e×3 / pkg-tests×25 / scripts-misc×5 / client×14）。
   其自校验报 `client.1 解析 178 > 155 硬停线` → exit 1 —— **基线既有**（B 案二轮
   种子所致；增量态盘面为 absorb 后 195），非本单引入。
2. **split-over 从 47 片态直跑不抛错、但会错位**：`nextNumber` 把四轮 TARGETS 的
   目标名（`pkg.26-35` / `misc.6-8`）套到「前序目标刚拆出的新半片」上再拆一次
   （级联误拆）→ 产出 **82 片 ≠ driver 96 → spec ⑥ 红**（实测：`SPLIT_DONE 35
   targets`、盘面 82）。四轮 TARGETS 钉在 61 片态（三轮产物）——**全量重置的
   split 层须按当前峰值重算 TARGETS**（或先补三轮目标清单）；本单不修，记录在案。
3. driver 两表须贴回：gen 末尾打印片名清单，split-over 打印 `-> 新片` 行
   （spec ⑥ = 盘面 == 导出列表）。
4. absorb = 重活（96 片 × ≤5 轮子 tsc）；冻结期经闸带豁免 token 走
   `pnpm exec tsx scripts/heavy-io-gate.ts "<原命令>"`。
5. 顺序：`gen → split-over（TARGETS 就位）→ absorb → vitest typecheck-split.spec`；
   任一步后可跑 `gen-slices.ts --verify-only` 取不变量读数（并集/车引/seeds/预算/
   盘面==导出，只读不写）。
6. **gen-slices.ts ↔ split-over.ts 同片耦合（2026-12-05 TS6307 实测在案）**：
   增量入口 import `split-over.splitSlice` → 两文件必须落在同一片（现 = `misc.10`
   已补 `"scripts/split-over.ts"` 一行；spec 允许跨片重复——「重复 = 合法吸收产物」，
   与 `typecheck-split.ts` 同片先例一致）。全量 regen 装箱若把两文件拆散 →
   `misc.10` 报 `TS6307 File ... is not listed within the file list of project`
   → 处置 = 把 `split-over.ts` 加回 `gen-slices.ts` 所在片，勿改断言。

## 分工速查

| 场景 | 走哪条 | 盘面影响 |
|---|---|---|
| 新增/删除 test case（含后落 master 的漂移） | `gen-slices.ts --incremental [--files a,b]` | 1–2 片 ±1 行；手工面零触碰 |
| 片超 155 硬停线 | 增量入口自动调 `split-over.splitSlice` 局部再拆 + 自动贴 driver 表 | 原片 + 新片 + 表 1 行 |
| 深度重置 / 装箱重排 | 全量 regen 三步管线（先过本表） | 整盘重写 |

机检读数（机检①–⑤）贴板行 `content/tech/ai/dsh/tasks.md#gen-slices-incremental-1204`。

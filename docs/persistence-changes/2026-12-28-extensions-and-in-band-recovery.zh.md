---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-28-extensions-and-in-band-recovery

[English](2026-12-28-extensions-and-in-band-recovery.md) | 中文

## 概述

自 2026-11-30 承认记录以来累积的四项增量持久化类型变更：(1) SessionHeader 与物理 JsonlHeaderLine 上新增可选的字符串映射 `extensions` 载体；(2) 新增普通非 surface 事件根 `session/extensions`；(3) `in-band-recovery` 生产者 kind 加入可合并扩展的消息 source 映射，使 event:user/message、event:developer/message、event:agent/claim-deferred、event:agent/inbox/spliced 以及 event:session/title-llm-request 的 messages[] 中 source 联合加宽；(4) `interrupted` turn/end 原因新增可选墙钟 `closedAt`。SessionHeader.version 未变，因此 same-version 是唯一可选决定；九个根全部记录 decision: same-version。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-28-extensions-and-in-band-recovery
baseline: false
changes:
  - root: "JsonlHeaderLine"
    previous: "2026-09-11-initial"
    after: "19ff3e974a7b4274a1c3baf6b64c6cfb145a61055874c7163fbe419a576e1b04"
    decision: same-version
  - root: "SessionHeader"
    previous: "2026-09-16-session-format-v4"
    after: "de281fd2e44f39991a2573685a1f56b11c31f3368477f845a522c498aba2824b"
    decision: same-version
  - root: "event:agent/claim-deferred"
    previous: "2026-11-30-blocked-gate"
    after: "06bba9fec9cfcab0a4333dee892ac8587b212957ba0dd6d6e358dd6eed5c9a54"
    decision: same-version
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-30-blocked-gate"
    after: "43118f32f246ddc10a95242de731339e4ebb8e4512edc19318400acf19270518"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-30-blocked-gate"
    after: "7620be53570ca0e5276c47cb3df13a15c04adeaef9f4b9f8e24eb67bfcd79c1c"
    decision: same-version
  - root: "event:session/extensions"
    previous: null
    after: "355a1007eb5764d77b430b701672e428ca2a1e86589ca63d664f1f021b7444b2"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-30-blocked-gate"
    after: "a48274f265e95cd62f1a7d992730afbc4ce13a4948789e5c5fbe9d547e43722a"
    decision: same-version
  - root: "event:turn/end"
    previous: "2026-11-30-blocked-gate"
    after: "c87c04f9bd5930b675c40521d8a35076f527c05bc90a9ce941f2f852649181d0"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-30-blocked-gate"
    after: "66851591bcb6167e05d67d2e1ccd6c23c3847afaeaeed7124ffb07ec44e35356"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

全部为增量变更：没有属性或事件被删除、改名或变为必填，也没有既有联合分支改变形状。(1) 头部 extensions：新读取方用 assertV4ExtensionsRecord 校验该载体（对象、非空字符串键、字符串值），键缺失即保持原形状，因此未写扩展区的头部逐字节不变；旧读取方经 exactKeys 解码物理头部，会在头部解码阶段拒绝未知的 `extensions` 键——发生在任何执行、变更或恢复截断之前，不会落下半截状态，且 SessionHeader.version 保持 4，不宣称这些读取方可接受的格式。(2) session/extensions：普通非 surface 事件，以 ignorable: true 追加；旧日志从不含它，读取方跳过 ignorable 的未知事件类型（restoreReleasedV4Artifact 只拒绝非 ignorable 的未知类型），客户端对未知事件类型的既定默认是忽略，因此扩展折叠找不到该事件、行为与之前一致。(3) in-band-recovery：source 准入是结构性的——只拒绝缺失、空或 `plugin` 的 kind——所以旧读取方原样接纳新行并保留消息内容；生产者只会加宽可合并扩展的 MessageSourceMap，消费方按该契约对未知 kind 走默认分支，与 2026-11-30-blocked-gate 已为 tool-degradation kind 承认的同一契约一致；旧日志从不含该 kind。(4) turn/end 原因 closedAt：可选数字；旧记录没有它，读取方按 `kind` 判别式寻址原因并忽略未知可选字段，缺失即保持原形状——内存中的收尾器从不携带它，因此出现 `closedAt` 意味着持久写入方追加了该收尾（packages/core/session/src/repair.ts）。新读取方保持历史语义：每项新增都按可选读取，缺失时保留既有形状。

<a id="verification"></a>
## 验证

2026-12-28 读数。受影响面的定向 vitest 全绿：pnpm exec vitest run packages/core/session/tests/repair.spec.ts packages/api/session-controller/tests/session-update-extensions.host.spec.ts packages/session/session-format-v3-to-v4/tests/codec.spec.ts packages/core/agent-loop/tests/in-band-selfheal.spec.ts → 4 个文件、89 个测试通过（repair 33、codec 36、session-update-extensions 14、in-band-selfheal 6）——覆盖 closedAt 盖章规则、V4 头部 extensions 形状校验、ignorable session/extensions 折叠、in-band-recovery 生产者。pnpm run gen-persistence-catalog → 各产物均为最新；pnpm --silent run verify-persistence-changes --json → ok:true，本记录九个根与已承认历史一致。基线/头部结构事实取自 docs/persistence-changes/2026-11-30-blocked-gate.schema.json（两个头部根另取 2026-09-16-session-format-v4 与 2026-09-11-initial）与重新生成的 docs/persistence-schema.json 对比；SessionHeader.version 字面量不在该差异中。

<a id="dev-note"></a>
## 开发备注

无。

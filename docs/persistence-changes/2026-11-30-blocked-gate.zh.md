---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-30-blocked-gate

[English](2026-11-30-blocked-gate.md) | 中文

## 概述

主变更：为 blocked 轮次结束原因（TurnEndReasonMap.blocked）增加可选 gate 字段，记录在模型运行前拦截该轮的前置闸门名（user-question、archived-session、goal-round、subagent-archive-admission、liveshare）。本记录同时清掉主线积压的持久化欠账：新增事件根 event:deliverables/receipt（回执亮灯功能，9692b4590a）；落在 event:user/message、event:developer/message、event:agent/inbox/spliced 上的可扩展 source-map 增长（tool-degradation 源类型——2026-10-29 的陈旧 fork 声明只在其平行支上认过账，本记录将其锚回线性主线链）；event:agent/claim-deferred 累积的 message-source 增长（101f26de4e 的 system-prompt complete/reset/sections 可选字段，加上已在各自功能记录中评审过的源类型）；以及随之而来的 event:session/title-llm-request messages[] 联合扩展。SessionHeader.version 未变，同版本是结构上唯一可行决策；全部根均记录 decision: same-version。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-30-blocked-gate
baseline: false
changes:
  - root: "event:agent/claim-deferred"
    previous: "2026-10-29-persistence-debt-catchup"
    after: "4ff8010841044248b94407fb1720eb58ffcf4e141bd7933d60c52d1791822fd1"
    decision: same-version
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-19-cua-input-notices"
    after: "b67689654f901b4bf76de30bb0663746dbb925227bdd15120f8b3f2b979bf1de"
    decision: same-version
  - root: "event:deliverables/receipt"
    previous: null
    after: "5ac9f5759affdb392a074259a20c70ff1cb0da6134fd14948b108a885da65f93"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-19-cua-input-notices"
    after: "b58e845c40878daf66f71cea6989a055634a126d3c82a98d8ddce02c94d23203"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-19-cua-input-notices"
    after: "e091e5c9d2b12ac2e7be8b9051ce02727265835130d3c655fd569323b3281716"
    decision: same-version
  - root: "event:turn/end"
    previous: "2026-10-29-persistence-debt-catchup"
    after: "5bac3ede8965802e4fdef7675e2102734885d1ca0ed61f1f1d75b331c650aba2"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-19-cua-input-notices"
    after: "c660e0615320ad01f5531eb4644b9a9540e937a4dba1e826b83f70f1b9e7935a"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

Session 格式维持 V4，所有变更均为加性。(1) turn/end.reason.gate 与 system-prompt 的 complete/reset/sections 均为可选属性：旧记录不含这些字段，旧读取器按字段名寻址并忽略未知可选字段，字段缺失时旧形态逐字节不变。(2) event:deliverables/receipt 是新增普通可忽略事件根：旧日志永不含它，可忽略事件的未知事件处理在本历史中已是既定同版本案例。(3) MessageSourceMap 类型增广（user/developer/inbox-spliced 上的 tool-degradation，以及 claim-deferred 内嵌消息里的新增类型）：可扩展 source 契约成立——生产者只增不减，未知类型及其元数据在解码中存活，消费者按契约对未知类型回退，旧读取器仅凭消息内容即可保留通知，而旧日志本就不含新类型。每项底层功能都已在各自记录中评审（2026-10-29 欠账记录在其分支上；timeline/sdk/action-card/cua 各类见 2026-11-05/09/17/18/19）；在 2026-10-29 的四条平行支声明被摘除后，本记录将其重新锚定到主线链，且有摘要取证：每个分叉根的主线末端摘要等于现行 inventory。(4) title-llm-request messages[] 报变仅因消息载荷内嵌了同一扩展后的 source 联合：消息角色未变（llm message.ts 在该窗口两侧逐字节一致 fb3dc66e），辅助请求形态未变，读取器按字段名寻址。

<a id="verification"></a>
## 验证

2026-11-30 读数。历史修复：loadPersistenceHistory 全链绿（32 entries、69 tips、零分叉），此前完成 (a) 删除 merge 8097571080 扫入的 schedule src/types.d.ts 构建残骸重复声明（零消费方；tsdown 只消费 lib/types）与 (b) 修复 2026-10-29-persistence-debt-catchup：用仓内编码器把其 1edcd49192 之前的内联 schema 快照迁到现行摘要键控规范布局（362KB→48.9KB，parse round-trip 绿），并摘除其四条以 previous 2026-10-13-user-rpc-principal 对 2026-10-22-action-card-status 分叉的陈旧平行支声明；其 claim-deferred 与 turn/end 声明未动，verify-translation-pairing 保持绿。persistence-changes --check 枚举出本记录的 7 根 18 条分类变更，逐条溯源（9692b4590a receipt、101f26de4e system-prompt sections、8097571080 上游 0.2.3-alpha.2 于 2026-11-28 合入、eaac7df16f 经 c5279ee0e3 的 tool-degradation fork、以及本批 Phase B 的 gate 字段）。受影响面定向 vitest 绿：session-controller 闸门规格、subagent archive-admission、agent-loop interception、ui-chat 套件（Phase B 批测 399 过，goal-round-driver 7 红经 stash A/B 证存量）；Phase A 已提交 15d7feb069、301 过；liveshare relay 批 36/37，唯一 fork-unknown-child 对 policy-failed 一例在未改动基线上以同一断言同样失败（stash A/B），判为存量排除。verify-client-ui-i18n 仅 5 条存量硬编码、0 新增红。全仓 typecheck 本批经派发方授权豁免（2026-11-30 裁定，内存地板饥饿），本记录以上述定向套件与 A/B 取证为证。

<a id="dev-note"></a>
## 开发备注

无。

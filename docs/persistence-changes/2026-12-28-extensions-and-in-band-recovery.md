---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-28-extensions-and-in-band-recovery

English | [中文](2026-12-28-extensions-and-in-band-recovery.zh.md)

## Summary

Four additive persistence-type changes accumulated since the 2026-11-30 acknowledgement: (1) an optional string-map `extensions` carrier on SessionHeader and on the physical JsonlHeaderLine; (2) the new ordinary non-surface `session/extensions` event root; (3) the `in-band-recovery` producer kind added to the merge-extensible message source map, widening the source union on event:user/message, event:developer/message, event:agent/claim-deferred, event:agent/inbox/spliced and inside event:session/title-llm-request messages[]; (4) the optional `closedAt` wall clock on the `interrupted` turn/end reason. SessionHeader.version is unchanged, so same-version is the only available decision; all nine roots record decision: same-version.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Every change is additive: no property or event was removed, renamed, or made required, and no existing union alternative changed shape. (1) Header extensions: new readers validate the carrier with assertV4ExtensionsRecord (object, non-empty string keys, string values) and treat an absent key as the previous shape, so a header written without an extension area stays byte-identical; older readers decode the physical header through exactKeys and refuse the unknown `extensions` key during header decode — before any execution, mutation, or recovery truncation — so no partial state is applied, and SessionHeader.version stays 4 rather than claiming a format those readers accept. (2) session/extensions: an ordinary non-surface event appended with ignorable: true; old logs never contain it, readers skip ignorable unknown event types (restoreReleasedV4Artifact refuses only unknown types that are not ignorable) and the client's documented default for an unknown event type is ignore, so the extension fold finds no event and keeps the previous behaviour. (3) in-band-recovery: source admission is structural — it refuses only a missing, empty, or `plugin` kind — so an older reader admits the new rows unchanged and preserves the message content; producers only widen the merge-extensible MessageSourceMap and consumers fall through an unknown kind by that contract, the same contract already acknowledged for the tool-degradation kind in 2026-11-30-blocked-gate; older logs never contain the kind. (4) turn/end reason closedAt: an optional number; old records omit it, readers address the reason by its `kind` discriminator and ignore the unknown optional field, and absence keeps the previous shape — in-memory closers never carry it, so `closedAt` present means a durable repair appended the closer (packages/core/session/src/repair.ts). New readers preserve historical meaning: every addition reads as optional and the pre-existing shape is retained when it is absent.

<a id="verification"></a>
## Verification

2026-12-28 readings. Focused vitest green on the affected surfaces: pnpm exec vitest run packages/core/session/tests/repair.spec.ts packages/api/session-controller/tests/session-update-extensions.host.spec.ts packages/session/session-format-v3-to-v4/tests/codec.spec.ts packages/core/agent-loop/tests/in-band-selfheal.spec.ts → 4 files, 89 tests passed (repair 33, codec 36, session-update-extensions 14, in-band-selfheal 6) — covering the closedAt stamp rule, the V4 header extensions shape check, the ignorable session/extensions fold, and the in-band-recovery producer. pnpm run gen-persistence-catalog → every artifact up to date; pnpm --silent run verify-persistence-changes --json → ok:true with this record's nine roots matching the acknowledged history. Base/head structural facts were read from docs/persistence-changes/2026-11-30-blocked-gate.schema.json (and 2026-09-16-session-format-v4 / 2026-09-11-initial for the two header roots) against the regenerated docs/persistence-schema.json; the SessionHeader.version literal is absent from that diff.

<a id="dev-note"></a>
## Dev Note

None.

---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-30-blocked-gate

English | [中文](2026-11-30-blocked-gate.zh.md)

## Summary

Primary change: an optional gate field on the blocked turn-end reason (TurnEndReasonMap.blocked), naming the pre-step gate that rejected the round before the model ran (user-question, archived-session, goal-round, subagent-archive-admission, liveshare). The record also clears the persistence backlog pending on the mainline: the new event:deliverables/receipt root (receipt-lamp feature, 9692b4590a); the merge-extensible source-map growth landing on event:user/message, event:developer/message and event:agent/inbox/spliced (the tool-degradation source kind, which the retired stale-fork declarations of 2026-10-29 acknowledged only on their parallel branch and which this record now anchors on the linear mainline chain); event:agent/claim-deferred's accumulated message-source growth (system-prompt complete/reset/sections optional fields from 101f26de4e plus source kinds already reviewed in their own feature records); and the consequent union widening inside event:session/title-llm-request messages[]. SessionHeader.version is unchanged, so same-version is the only available decision; all roots record decision: same-version.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Session format stays V4 and every change is additive. (1) turn/end.reason.gate and the system-prompt complete/reset/sections fields are optional properties: old records omit them, old readers address fields by name and ignore unknown optional fields, and absence leaves the previous shape byte-identical. (2) event:deliverables/receipt is a new ordinary ignorable event root: old logs never contain it, and unknown ignorable events are established same-version cases in this history. (3) MessageSourceMap kind additions and widening (tool-degradation on user/developer/inbox-spliced, plus the additional kinds embedded in claim-deferred messages): the merge-extensible source contract holds — producers only widen, unknown kinds and their metadata survive decoding, and consumers fall through unknown kinds by contract, so an older reader keeps each notice through its message content alone while older logs simply never contain the newer kinds. Each underlying feature was already reviewed in its own record (2026-10-29 debt-catchup on its branch; 2026-11-05/09/17/18/19 for timeline/sdk/action-card/cua kinds); this record re-anchors them onto the mainline chain after the four parallel-branch declarations of 2026-10-29 were retired, with digest proof that each forked root's mainline tip equals the current inventory. (4) title-llm-request messages[] fires only because message payloads embed the same widened source map: message roles are unchanged (llm message.ts byte-identical fb3dc66e across the window), the auxiliary request shape is unchanged, and readers address fields by name.

<a id="verification"></a>
## Verification

2026-11-30 readings. History repair: loadPersistenceHistory validates green (32 entries, 69 tips, no forks) after (a) removing the schedule src/types.d.ts build-artifact duplicate declaration swept in by merge 8097571080 (zero consumers; tsdown consumes lib/types only) and (b) repairing 2026-10-29-persistence-debt-catchup: migrating its pre-1edcd49192 inline-schema snapshot to the canonical digest-keyed layout with the repository's own encoder (362KB to 48.9KB, parse round-trip green) and retiring its four stale-fork parallel declarations that forked against 2026-10-22-action-card-status at previous 2026-10-13-user-rpc-principal; its claim-deferred and turn/end declarations are untouched and verify-translation-pairing stays green. persistence-changes --check enumerates this record's 7 roots and 18 classified changes, every origin traced (9692b4590a receipt, 101f26de4e system-prompt sections, 8097571080 upstream 0.2.3-alpha.2 merged 2026-11-28, eaac7df16f via c5279ee0e3 tool-degradation fork, and this batch's Phase B gate field). Targeted vitest green for the affected surfaces: session-controller gate specs, subagent archive-admission, agent-loop interception, ui-chat suites (Phase B batch 399 passed with the goal-round-driver 7 failures proven pre-existing by stash A/B), Phase A committed at 15d7feb069 with 301 passed, and the liveshare relay batch at 36/37 where the single fork-unknown-child versus policy-failed case fails identically on the unmodified baseline (stash A/B, same assertion) and is excluded as pre-existing. verify-client-ui-i18n reports only its 5 pre-existing hard-coded strings, zero new reds. Full-repo typecheck was waived by the dispatcher for this batch (2026-11-30 ruling, memory-floor starvation), so this record relies on the targeted suites and the A/B proofs above.

<a id="dev-note"></a>
## Dev Note

None.

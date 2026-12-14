---
description: "Event-loop state probe: a thin shell that serves the external sampler's state file — the loopback-fenced GET /api/event-loop/state serves a fresh <dsh-home>/event-loop-state.json (200), overlaying the seven display fields (at/p50/p99/max/mean/light/dataMs) of a fresh <dsh-home>/event-loop-roll.json rolling readout when one is present and passing the state bytes through verbatim otherwise, and answers 503 stale when the state file is missing, malformed or older than twice its window; the in-process histogram/ELU watch, slice-overshoot attribution and loop-report output scheme are retired with internal sampling."
kind: "package-reference"
---

# @deepseek-ai/dsh-event-loop-monitor

## Summary

Use this package to keep answering "is the main thread stuck" after the watch moved out of process (m-note design `event-loop-monitor-offproc-design-1123.md`, ruling 2026-11-24): the loopback-fenced `GET /api/event-loop/state` probe reads the external sampler's one small file, `<dsh-home>/event-loop-state.json`, and serves a fresh file (200) — overlaying the seven display fields of the sampler's rolling readout `<dsh-home>/event-loop-roll.json` when that second file is fresh, and passing the state bytes through verbatim when it is absent or stale; a missing, malformed or stale state file answers 503 `stale`, which the health card and frame pill already render as a quiet absence. The `dsh` base bundle mounts the shell next to the unit-scheduler gate.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Nothing to mount by hand: the `dsh` base bundle already enables the probe, so the endpoint is live in every stock composition. This section reads what the shell does with one config, and when its knobs are worth touching.

### When to choose it

The shell decides nothing: the external sampler owns the window, the thresholds (design §二 60 s / 250 ms / 2000 ms, judgment values unchanged) and the capture legs. Keep the defaults on a normal machine, and reach for `disable` when a composition must not carry the probe at all — a disabled component is a quiet absence (the probe 404s through the webserver's unmatched path), never a broken face.

### Setting it up

Mount the plugin with no configuration:

```yaml
- name: '@deepseek-ai/dsh-event-loop-monitor'
```

A profile that needs different numbers overrides only the fields it cares about:

| Field | Default | Meaning |
| --- | --- | --- |
| `disable` | `false` | Turn the probe off entirely: no route registers (a quiet absence — the probe 404s). The yml-level `disabled: true` key skips the plugin entirely. |
| `windowSec` | `60` | Retired with internal sampling (held by the external sampler): accepted for profile compatibility, no effect here; the default still sizes the freshness fallback. |
| `p99WarnMs` | `250` | Retired with internal sampling (held by the external sampler): accepted for profile compatibility, no effect here. |
| `maxBadMs` | `2000` | Retired with internal sampling (held by the external sampler): accepted for profile compatibility, no effect here. |

### What you get

- **A fresh-state answer** — a fresh `<dsh-home>/event-loop-state.json` is served as-is (200): byte-for-byte verbatim whenever no rolling readout applies, so the settings health card and the gear-adjacent frame pill keep their exact response shape and their exact numbers.
- **A rolling-readout overlay** — `<dsh-home>/event-loop-roll.json` (rewritten every second by the sampler, `event-loop-roll-1213`) contributes only its seven display fields `at` / `p50` / `p99` / `max` / `mean` / `light` / `dataMs`, written onto the state's own keys: the 16-key shape, the key order and the 60 s window accounting are untouched. The overlay applies only when the roll file exists, parses as a plain object, is no older than `ROLL_FRESH_MS` (5 000 ms) by mtime, and carries a numeric `at` plus one of the four lamp values; every other roll outcome serves the state bytes verbatim.
- **Fail-soft by construction** — a missing / unreadable / unparseable / stale **state** file answers 503 `{"ok":false,"error":"stale"}`; the client pull chain (`pullOne` → `null`) already renders that as the card's unavailable line and no pill face, so a dead sampler is a quiet absence (availability Q4: 面消失 ≠ 面变坏). A missing / stale / malformed **roll** file never reaches the 503 path — it degrades to the verbatim 200 above, so the roll leg can only add freshness, never remove availability.
- **A loopback-only probe** — non-loopback callers get 403 before any state is read, non-GET gets 405 with `allow: GET`, and every answer carries `cache-control: no-store` (unchanged fence semantics from the unit-scheduler precedent).
- **Nothing else** — no timers, no sampling, no writes: one small-file read per poll (a second one only while a roll file is present; availability gate §二 first choice, duty-inventory「one small file, never a per-tick schedule query」先例).

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Freshness gate (design `event-loop-monitor-offproc-design-1123.md` §六 stage 2)

The handler reads the state file, parses it, takes the payload's own `windowSec` (60 when absent or unusable) as the window, and compares the file's mtime against twice that window (`FRESHNESS_WINDOWS = 2`). Fresh → the handler answers 200, first applying the roll overlay below and otherwise sending the file's bytes verbatim; anything the gate cannot prove fresh — missing, unreadable, not a JSON object, or too old — returns `undefined` and the handler answers 503 stale. Every failure path is a caught `undefined`: the gate never throws into a request.

### Rolling-readout overlay (`event-loop-roll-1213`)

Only after the state file passed its freshness gate does the handler look at `<dsh-home>/event-loop-roll.json`, the sampler's independent micro file rewritten every second with the previous **1 s staircase bucket** (non-overlapping, no trailing re-compute — an extreme sticks for at most one write; eventloop-display-1s-1214) values of the seven display fields. The overlay copies `at` / `p50` / `p99` / `max` / `mean` / `light` / `dataMs` onto keys the state payload already has (so the 16-key shape and its key order survive), sets `windowSec` to `DISPLAY_WINDOW_SEC` (1 — the label names the window the shown numbers come from; every stale path falls through earlier and keeps the state's own 60), and re-serializes; it applies only when all four checks pass — plain JSON object, mtime within `ROLL_FRESH_MS` (5 000 ms), numeric `at`, `light` ∈ {`green`,`yellow`,`red`,`gray`}. Any other outcome (missing, unreadable, unparseable, stale, malformed) returns the state bytes unchanged, and the whole leg sits inside one `try`/`catch` — no roll failure can produce a 5xx or a thrown request. The state file's own 60 s window accounting and its `history` / `attribution` / `events` blocks are never touched by the overlay: only the seven display fields and the `windowSec` label move, which is what lets the pill and the card show a ≤5 s-old reading while the design §二 judgment values stay pinned to their 250 / 2000 thresholds and the accounting window stays 60 s.

### Response shape contract

`EventLoopState` (exported types) documents the payload byte-for-byte what the external sampler writes: `at`, `windowSec`, `p50`, `p99`, `max`, `mean`, `elu`, `light`, `dataMs`, `consecutiveOver`, `consecutiveNormal`, `overWindows`, `history`, `attribution`, `unattributed`, `events`. When a fresh roll applies, the seven display keys (`at`, `p50`, `p99`, `max`, `mean`, `light`, `dataMs`) carry the rolling values instead of the last completed window's — same keys, same types, key order intact, everything else still the state file's own. The no-data face (`eventloop-nodata-lamp-1129`) carries `dataMs: null` + `light: 'gray'` with null `p50`/`p99`/`max`/`mean` for that window — 读不到数 is its own state, never folded into a fake delay. The client's `parseEventLoop` guards the load-bearing keys and drops anything malformed to `null`; an empty `attribution` array renders the health card's table with only its gray unattributed row, and `elu` carries the external CPU% proxy (labeled「进程外代理」in all eight locales, ruling 2026-11-24).

### Source map

| File | Role |
| --- | --- |
| `src/index.ts` | The whole shell: config schema (historical keys retained, only `disable` effective), the freshness gate, and the fenced probe route. |
| `tests/` | Thin-shell contract: fresh 200 with the full shape (verbatim when no roll applies, the seven display fields overlaid from a fresh roll while the state-only fields and the key order stay put), stale/missing/malformed state 503, missing/stale/malformed roll → verbatim 200, fence 403, method 405, `disable` quiet absence, judgment-value zero-change pins. |

`src/overshoot.ts` (slice-overshoot registry) and `src/signature.ts` (loop-report-sign-1123 output scheme) were deleted with the internal watch; all four slice points — the three cooperative-yield checks (`list` / `migration` / `zstd`) and the 15 s heartbeat sweep (`sweep`, added by stall-rootcause-1123) — keep their host logic and no longer book overshoot, so `SESSION_SWEEP_ATTRIBUTION_BUDGET_MS` survives in session-controller only as the documented scale marker.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Unit-scheduler observation layer](../unit-scheduler/README.md) — the P0.5 precedent the fence and route registration still copy, and the queue card that keeps its numbers from being misread.
- [Guard group map](../README.md) — the other packages in this group.
- Implementation basis (m-note 主树, plain paths because the design corpus lives outside this repository): `content/tech/ai/dsh/event-loop-monitor-offproc-design-1123.md` — sampling options, state-face wiring, deprecation route; the in-process watch it replaces is `content/tech/ai/dsh/event-loop-monitor-design-1108.md` (three layers, three channels, light table, UI five blocks); the availability argument is `rule/dsh-availability-gate.md` §二 first choice「外移出宿主」.

-----

<a id="model-experience"></a>
## Model Experience

None, as observation policy only: it reads one small file and answers an HTTP probe; it registers no prompt, schema, or result text.

#### KV Cache effect

No direct invalidation: the package contributes no request tokens and never mutates a request prefix, so provider cache reuse is unaffected.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define where the shell stops answering. They are current package constraints, not a backlog.

- **The probe answers 503 until the external sampler starts writing the state file** — after this shell lands and dsh web restarts (restart is always a human step), the settings card shows its unavailable line and the frame pill shows no face until the sampler ships its first fresh file; that transition window is the design's quiet absence, not a regression of the face logic.
- **The shell computes nothing** — `p50`/`p99`/`max`/`elu`/`light`/`history`/`attribution`/`events` are exactly what the files carry (the state file, plus the roll's seven display fields when it is fresh); a well-formed JSON object with wrong field values passes through (the client's shape guard is the second line of defense, dropping it to an absent face).
- **Freshness is two-tier** — the state file's mtime is still the writer's liveness signal, so the *accounting* blocks (`history` / `attribution` / `events` / streak counters) keep the design's 60 s window granularity by construction; the seven *display* fields ride the roll file instead, so a fresh roll means the pill and card read at most `ROLL_FRESH_MS` (5 s) old. With no roll file (older sampler, roll writer dead) the answer degrades to the plain state file and its 60 s lag — a freshness loss, never a broken face.
- **`windowSec` / `p99WarnMs` / `maxBadMs` are inert here** — profiles may keep setting them without error, but only the external sampler reads them; changing them in a profile changes nothing until the sampler is configured to match.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The shell is deliberately read-only: nothing it reads feeds back into scheduling or request handling. Freshness uses `statSync(...).mtimeMs`, not the payload's `at` field — mtime is the writer's liveness signal and cannot be forged by a stalled payload clock. Tests point `DSH_HOME` at a throwaway temp directory (`resolveDshHome` reads `process.env.DSH_HOME` at call time, ahead of `data-root.json`), so no test can stamp the real `~/.dsh/event-loop-state.json`; the old throwaway-cwd discipline for `.tmp/loop-report/` retired with `src/signature.ts`. The judgment values stay pinned by test: 60 s window, 250 ms p99 warn, 2000 ms single-block bad (design §二, zero change per the task boundary).

</details>

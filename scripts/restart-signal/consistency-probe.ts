/**
 * Same-moment consistency probe: the watchdog's `skip state=X` line and the
 * collector's judgment must agree for the same moment
 * (restart-lamp-building-init-1129, 施工3; per-face update
 * prod-version-mgmt-1211 P1). The watchdog judges BUILDING first; the
 * collector used to answer INIT for the same instant whenever the baseline
 * manifest was missing — this probe pins the two state machines against each
 * other mechanically instead of by memory. Since the 7→5 per-face judgment
 * the watchdog stays face-blind (its skip keys on the start marker), so the
 * pair matches when EITHER axis of the collector holds the skipped state —
 * a client-only build answers BUILDING on the client axis alone.
 *
 * One invocation = one round. Run it repeatedly (≥3 rounds, spaced wider
 * than the collector's 60s cadence) and paste the readings.
 *
 * Verdicts:
 * - `LIVE-EQUAL` / `MISMATCH` — a build is in flight (start marker present)
 *   and the tail skip line is fresh: the live state file must say the same
 *   state as the watchdog on at least one axis. Mismatch exits 1.
 * - `SAME-MOMENT-EQUAL` — no live build; the tail skip belongs to an ended
 *   build, so the pair is taken historically: the collect-journal entry whose
 *   `collectedAt` sits nearest the skip instant must carry the same state on
 *   at least one axis.
 * - `KNOWN-PRE-FIX` — that historical pair disagrees but was collected
 *   before `--since`: the divergence this task exists to fix, kept visible
 *   as evidence rather than as a failure.
 * - `NO-PAIR` / `STALE-SKIP` — nothing to compare (explained, exit 0).
 *
 * Usage: pnpm exec tsx scripts/restart-signal/consistency-probe.ts [--since <ISO>]
 * Default `--since` = 2026-11-29T02:00:00Z (after the last observed
 * INIT/BUILDING divergence instance at 01:31Z). Standalone on purpose: node
 * builtins only, so it runs even before `pnpm install` has filled this tree.
 * @module scripts/restart-signal/consistency-probe
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** After the last observed INIT/BUILDING divergence (2026-11-29T01:31Z). */
const DEFAULT_SINCE = '2026-11-29T02:00:00Z'
/** A tail skip this old (with the marker gone) belongs to an ended build. */
const FRESH_SKIP_MS = 10 * 60 * 1000
/** Pairing window between a skip instant and a collect `collectedAt`. */
const PAIR_WINDOW_MS = 180 * 1000
/** How many recent pairs to print as context. */
const CONTEXT_PAIRS = 3

/** One `skip state=X` journal line: its instant and the state the watchdog held. */
interface SkipLine {
  readonly atMs: number
  readonly state: string
}

/** One collect-journal line: what the collector judged at `collectedAt`.
 * `client` is absent on pre-1211 lines (the old single-state format). */
interface CollectLine {
  readonly collectedAtMs: number
  readonly state: string
  readonly client: string | undefined
}

function readTail(path: string, bytes = 256 * 1024): string {
  const size = statSync(path).size
  const start = Math.max(0, size - bytes)
  const text = readFileSync(path, 'utf8')
  return start === 0 ? text : text.slice(text.indexOf('\n', start - 1) + 1)
}

function parseSkips(journalText: string): readonly SkipLine[] {
  const out: SkipLine[] = []
  for (const line of journalText.split('\n')) {
    const match = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) \[watchdog\] skip state=(\w+)/.exec(line)
    if (match === null) continue
    const at = match[1]
    const state = match[2]
    const atMs = at === undefined ? Number.NaN : Date.parse(at)
    if (state !== undefined && Number.isFinite(atMs)) out.push({ atMs, state })
  }
  return out
}

function parseCollects(logText: string): readonly CollectLine[] {
  const out: CollectLine[] = []
  for (const line of logText.split('\n')) {
    const match = / ok state=(\w+)(?: client=(\w+))? tree=.* collectedAt=(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(line)
    if (match === null) continue
    const state = match[1]
    const client = match[2]
    const collectedAt = match[3]
    const collectedAtMs = collectedAt === undefined ? Number.NaN : Date.parse(collectedAt)
    if (state !== undefined && Number.isFinite(collectedAtMs)) out.push({ collectedAtMs, state, client })
  }
  return out
}

function nearest(collects: readonly CollectLine[], atMs: number): CollectLine | undefined {
  let best: CollectLine | undefined
  let bestDelta = Number.POSITIVE_INFINITY
  for (const collect of collects) {
    const delta = Math.abs(collect.collectedAtMs - atMs)
    if (delta < bestDelta) {
      best = collect
      bestDelta = delta
    }
  }
  return best !== undefined && bestDelta <= PAIR_WINDOW_MS ? best : undefined
}

function main(): number {
  const argv = process.argv.slice(2)
  const sinceIndex = argv.indexOf('--since')
  const sinceMs = Date.parse(sinceIndex >= 0 ? argv[sinceIndex + 1] ?? DEFAULT_SINCE : DEFAULT_SINCE)
  const dataHome = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')

  const statePath = join(dataHome, 'restart-signal-state.json')
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
    collectedAt?: unknown
    repositoryRoot?: unknown
    judgment?: { host?: { state?: unknown }; client?: { state?: unknown } }
  }
  const hostState = typeof state.judgment?.host?.state === 'string' ? state.judgment.host.state : 'UNPARSEABLE'
  const clientState = typeof state.judgment?.client?.state === 'string' ? state.judgment.client.state : 'UNPARSEABLE'
  const repositoryRoot = typeof state.repositoryRoot === 'string' ? state.repositoryRoot : ''
  const collectedAt = typeof state.collectedAt === 'string' ? state.collectedAt : 'unknown'

  const stampDir = join(repositoryRoot, '.dsh-build')
  const markerPresent = existsSync(join(stampDir, 'restart-stamp.start.json'))
  const skips = existsSync(join(stampDir, 'auto-build.log'))
    ? parseSkips(readTail(join(stampDir, 'auto-build.log')))
    : []
  const tailSkip = skips.at(-1)
  const collects = parseCollects(readFileSync(join(dataHome, 'restart-signal-collect.log'), 'utf8'))

  const nowMs = Date.now()
  console.log(`[round ${new Date().toISOString()}] tree=${repositoryRoot}`)
  console.log(`  state file : collectedAt=${collectedAt} host=${hostState} client=${clientState}`)
  console.log(`  marker     : ${markerPresent ? 'present (build in flight)' : 'absent (no build in flight)'}`)
  if (tailSkip === undefined) {
    console.log('  verdict    : NO-PAIR (no skip state= line in the journal tail)')
    return 0
  }
  const skipAt = new Date(tailSkip.atMs).toISOString()
  console.log(`  tail skip  : ${skipAt} state=${tailSkip.state}`)

  const fresh = markerPresent && nowMs - tailSkip.atMs <= FRESH_SKIP_MS
  if (fresh) {
    // Either axis may hold the skipped state (per-face BUILDING: a client-only
    // build answers BUILDING on the client axis while the host axis judges on).
    if (hostState === tailSkip.state || clientState === tailSkip.state) {
      console.log('  verdict    : LIVE-EQUAL (watchdog and collector agree while the build runs)')
      return 0
    }
    console.log(`  verdict    : MISMATCH (live: watchdog says ${tailSkip.state}, collector says host=${hostState} client=${clientState})`)
    return 1
  }

  const pair = nearest(collects, tailSkip.atMs)
  if (pair === undefined) {
    console.log(`  verdict    : STALE-SKIP (build ended, marker ${markerPresent ? 'still present' : 'absent'}; no collect entry within 180s of the skip)`)
    return 0
  }
  const pairAt = new Date(pair.collectedAtMs).toISOString()
  const context = skips.slice(-CONTEXT_PAIRS - 1, -1)
  for (const old of context) {
    const oldPair = nearest(collects, old.atMs)
    if (oldPair !== undefined) {
      const mark = oldPair.state === old.state || oldPair.client === old.state ? 'equal' : 'DIVERGED'
      console.log(`  context    : ${new Date(old.atMs).toISOString()} skip=${old.state} vs collectedAt=${new Date(oldPair.collectedAtMs).toISOString()} collect=${oldPair.state}${oldPair.client === undefined ? '' : `/${oldPair.client}`} (${mark})`)
    }
  }
  if (pair.state === tailSkip.state || pair.client === tailSkip.state) {
    console.log(`  pair       : skip@${skipAt}=${tailSkip.state} vs collectedAt=${pairAt}=${pair.state}${pair.client === undefined ? '' : `/${pair.client}`}`)
    console.log('  verdict    : SAME-MOMENT-EQUAL (historical pair for the ended build agrees)')
    return 0
  }
  if (pair.collectedAtMs >= sinceMs) {
    console.log(`  pair       : skip@${skipAt}=${tailSkip.state} vs collectedAt=${pairAt}=${pair.state}${pair.client === undefined ? '' : `/${pair.client}`}`)
    console.log(`  verdict    : MISMATCH (same-moment pair disagrees after --since ${new Date(sinceMs).toISOString()})`)
    return 1
  }
  console.log(`  pair       : skip@${skipAt}=${tailSkip.state} vs collectedAt=${pairAt}=${pair.state}${pair.client === undefined ? '' : `/${pair.client}`}`)
  console.log(`  verdict    : KNOWN-PRE-FIX (pair collected before --since ${new Date(sinceMs).toISOString()}; the divergence this task fixes)`)
  return 0
}

process.exitCode = main()

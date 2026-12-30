/**
 * Build-stamp opening/closing steps over a throwaway git repository: the
 * manifest advances only the rebuilt face, `midBuildDirty` fires when a built
 * face's source moves between the two steps, a failed window never reaches
 * the closing step's manifest, the runner records a failure over the start
 * capture, and a face absent from the invocation carries
 * its previous baseline forward.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { beginBuild, endBuild } from './build-stamp.ts'
import { readFailedStamp, readHarnessManifest, readStartStamp, writeFailedStamp } from './manifest.ts'
import { combineVersionHash } from './version-label.ts'

const temporary: string[] = []
const originalLabelHome = process.env.DSH_BUILD_STAMP_DSH_HOME
// heavy-bareface-gate-1202: the runner now takes the heavy-IO lock around each
// raw segment — isolate lock / history / die-log per test so a stamp case never
// contends with a real holder or writes this machine's gate account.
const originalGateEnv = {
  DSH_HEAVY_IO_LOCK_DIR: process.env.DSH_HEAVY_IO_LOCK_DIR,
  DSH_HEAVY_IO_HISTORY: process.env.DSH_HEAVY_IO_HISTORY,
  DSH_HEAVY_IO_DIELOG: process.env.DSH_HEAVY_IO_DIELOG,
}

// E案生效版本: the opening step's label capture scans the linked cohort in the
// pinned data home — isolate it per test (the seam build-stamp documents), so
// a fixture never scans the real home's linked repos (and stays under the 5s
// test clock). An empty home has no `profiles/` → no linked components.
beforeEach(() => {
  process.env.DSH_BUILD_STAMP_DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-build-stamp-home-'))
  temporary.push(process.env.DSH_BUILD_STAMP_DSH_HOME)
  const gateHome = mkdtempSync(join(tmpdir(), 'dsh-build-stamp-gate-'))
  temporary.push(gateHome)
  process.env.DSH_HEAVY_IO_LOCK_DIR = gateHome
  process.env.DSH_HEAVY_IO_HISTORY = join(gateHome, 'history.log')
  process.env.DSH_HEAVY_IO_DIELOG = join(gateHome, 'die.log')
})

afterEach(() => {
  if (originalLabelHome === undefined) Reflect.deleteProperty(process.env, 'DSH_BUILD_STAMP_DSH_HOME')
  else process.env.DSH_BUILD_STAMP_DSH_HOME = originalLabelHome
  for (const [key, value] of Object.entries(originalGateEnv)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true })
})

function git(root: string, args: readonly string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' })
}

function fixtureRepository(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-build-stamp-'))
  temporary.push(root)
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []\n')
  writeFileSync(join(root, '.gitignore'), '.dsh-build/\n')
  mkdirSync(join(root, 'src', 'host'), { recursive: true })
  mkdirSync(join(root, 'src', 'client'), { recursive: true })
  writeFileSync(join(root, 'tsconfig.host.json'), '{"include":["src/host/**/*.ts"]}\n')
  writeFileSync(join(root, 'tsconfig.client.json'), '{"include":["src/client/**/*.ts"]}\n')
  writeFileSync(join(root, 'src', 'host', 'a.ts'), 'export const a = 1\n')
  writeFileSync(join(root, 'src', 'client', 'b.ts'), 'export const b = 2\n')
  git(root, ['init'])
  git(root, ['add', '.'])
  git(root, ['-c', 'user.name=stamp-fixture', '-c', 'user.email=stamp@fixture.invalid', 'commit', '-m', 'fixture'])
  return root
}

describe('build stamp closing step', () => {
  it('writes the manifest for the rebuilt face and flags a mid-build edit', () => {
    const root = fixtureRepository()
    beginBuild(root, ['host'])
    expect(readStartStamp(root)?.faces).toEqual(['host'])
    // O-1103: the opening step tags the capture with this process's pid, the
    // field every reader's liveness probe keys on.
    expect(readStartStamp(root)?.pid).toBe(process.pid)
    appendFileSync(join(root, 'src', 'host', 'a.ts'), '// edited during the build\n')
    endBuild(root)

    const manifest = readHarnessManifest(root)
    expect(manifest).toBeDefined()
    expect(manifest?.builtFaces).toEqual(['host'])
    expect(manifest?.midBuildDirty).toBe(true)
    expect(manifest?.hostFaceHash).toBe(manifest?.sStart.host)
    expect(manifest?.hostFaceHash).not.toBe(manifest?.sEnd.host)
    expect(manifest?.clientFaceHash).toBeNull()
    expect(readStartStamp(root)).toBeUndefined()
    // Explicit clock: each begin/end cycle does real git + face hashing
    // (measured 1.4–1.9s per cycle on this machine), so the default 5s is
    // load-bound, not logic-bound — assertions unchanged.
  }, 30_000)

  it('refuses a start capture that carries no pid (O-1103 marker schema, loud on drift)', () => {
    const root = fixtureRepository()
    beginBuild(root, ['host'])
    const path = join(root, '.dsh-build', 'restart-stamp.start.json')
    const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    delete record.pid
    writeFileSync(path, JSON.stringify(record))
    expect(readStartStamp(root)).toBeUndefined()
  }, 30_000)

  it('keeps the baseline untouched when the closing step never runs', () => {
    const root = fixtureRepository()
    beginBuild(root, ['host'])
    endBuild(root)
    const built = readHarnessManifest(root)

    beginBuild(root, ['host'])
    // A failed build simulates a vanished closing step: no manifest rewrite.
    expect(readStartStamp(root)).toBeDefined()
    expect(readHarnessManifest(root)).toEqual(built)
  }, 30_000)

  it('carries a previously built face forward and refreshes only the rebuilt one', () => {
    const root = fixtureRepository()
    beginBuild(root, ['client'])
    endBuild(root)
    const clientBuilt = readHarnessManifest(root)
    expect(clientBuilt?.clientFaceHash).toBe(clientBuilt?.sStart.client)
    expect(clientBuilt?.hostFaceHash).toBeNull()

    appendFileSync(join(root, 'src', 'host', 'a.ts'), '// host-only change\n')
    beginBuild(root, ['host'])
    endBuild(root)
    const hostBuilt = readHarnessManifest(root)
    expect(hostBuilt).toBeDefined()
    expect(hostBuilt?.hostFaceHash).toBe(hostBuilt?.sStart.host)
    expect(hostBuilt?.clientFaceHash).toBe(clientBuilt?.clientFaceHash)
    expect(hostBuilt?.midBuildDirty).toBe(false)
  }, 30_000)
})

describe('build failure record', () => {
  it('records the failure over the start capture and clears it on the next opening step', () => {
    const root = fixtureRepository()
    beginBuild(root, ['host'])
    const start = readStartStamp(root)
    expect(start).toBeDefined()
    writeFailedStamp(root, {
      version: 1,
      kind: 'harness-failed',
      time: new Date().toISOString(),
      faces: start?.faces ?? [],
      sStart: start?.sStart ?? { repo: 'r', host: 'h', client: 'c' },
      exitCode: 7,
    })
    expect(readStartStamp(root)).toBeUndefined()
    expect(readFailedStamp(root)?.exitCode).toBe(7)
    expect(readHarnessManifest(root)).toBeUndefined()

    beginBuild(root, ['host'])
    expect(readFailedStamp(root)).toBeUndefined()
    expect(readStartStamp(root)).toBeDefined()
  }, 30_000)

  it('leaves a failure record and no manifest when the wrapped command exits non-zero', () => {
    const root = fixtureRepository()
    const runner = resolve(import.meta.dirname, 'build-stamp.ts')
    const result = spawnSync(process.execPath, [runner, 'run', '--faces', 'host', '--root', root, '--', 'exit 3'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    })
    expect(result.status).toBe(3)
    expect(readStartStamp(root)).toBeUndefined()
    expect(readFailedStamp(root)?.exitCode).toBe(3)
    expect(readHarnessManifest(root)).toBeUndefined()
  }, 30_000)
})

describe('build-frozen version label (E案生效版本)', () => {
  it('freezes the label at the opening step, returns it for the bake, and carries it into the manifest', () => {
    const root = fixtureRepository()
    const label = beginBuild(root, ['host'])
    expect(label).toBeDefined()
    // The start stamp carries the same block the runner hands the children.
    const start = readStartStamp(root)
    expect(start?.versionLabel).toEqual(label)
    // git seats keep the SOURCE label's semantics: own HEAD branch, HEAD
    // committer instant, the runtime-data-filtered dirty marker.
    const branch = execFileSync('git', ['-C', root, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
    const commitTime = Number(execFileSync('git', ['-C', root, 'log', '-1', '--format=%ct'], { encoding: 'utf8' }).trim())
    expect(label?.branch).toBe(branch)
    expect(label?.time).toBe(new Date(commitTime * 1000).toISOString())
    expect(label?.dirty).toBe(false)
    // hash = combineVersionHash over THIS build's composed faces: the built
    // face from sStart, the never-built face absent (null → ABSENT) — the
    // exact component set the closing step writes into the manifest.
    const sStart = start?.sStart
    expect(sStart).toBeDefined()
    expect(label?.hash).toBe(combineVersionHash([{
      repository: root, hostFaceHash: sStart?.host ?? null, clientFaceHash: null,
    }]))
    // The closing step carries the block verbatim — the seat the host freezes
    // into R at process start (the host-effective number's source).
    endBuild(root)
    expect(readHarnessManifest(root)?.versionLabel).toEqual(label)
  }, 30_000)

  it('drops an unreadable label at the read — start stamp and manifest both fail soft', () => {
    const root = fixtureRepository()
    beginBuild(root, ['host'])
    const startPath = join(root, '.dsh-build', 'restart-stamp.start.json')
    const startRecord = JSON.parse(readFileSync(startPath, 'utf8')) as Record<string, unknown>
    expect(startRecord.versionLabel).toBeDefined()
    // 坏块 → 缺省: the stamp itself stays readable (faces, pid intact), only
    // the display seat drops — a label never fails the build (不撒谎).
    startRecord.versionLabel = { branch: '', time: 'not-a-date', hash: 'zz', dirty: 'x' }
    writeFileSync(startPath, JSON.stringify(startRecord))
    const degraded = readStartStamp(root)
    expect(degraded).toBeDefined()
    expect(degraded?.faces).toEqual(['host'])
    expect(degraded?.pid).toBe(process.pid)
    expect(degraded?.versionLabel).toBeUndefined()
    // 旧形状（无该字段）→ 缺省: a pre-E start stamp reads exactly the same way.
    delete startRecord.versionLabel
    writeFileSync(startPath, JSON.stringify(startRecord))
    expect(readStartStamp(root)?.versionLabel).toBeUndefined()
    // The manifest side (the seat R reads) fails the same way.
    endBuild(root)
    const manifestPath = join(root, '.dsh-build', 'restart-stamp.json')
    const manifestRecord = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    const baseline = manifestRecord.hostFaceHash
    manifestRecord.versionLabel = 42
    writeFileSync(manifestPath, JSON.stringify(manifestRecord))
    const degradedManifest = readHarnessManifest(root)
    expect(degradedManifest).toBeDefined()
    expect(degradedManifest?.hostFaceHash).toBe(baseline)
    expect(degradedManifest?.versionLabel).toBeUndefined()
    delete manifestRecord.versionLabel
    writeFileSync(manifestPath, JSON.stringify(manifestRecord))
    expect(readHarnessManifest(root)?.versionLabel).toBeUndefined()
  }, 30_000)

  it('hands the frozen label to the build children as DSH_CLIENT_VERSION_LABEL (the bake seam)', () => {
    const root = fixtureRepository()
    const runner = resolve(import.meta.dirname, 'build-stamp.ts')
    const probe = `${process.execPath} -e "process.stdout.write(process.env.DSH_CLIENT_VERSION_LABEL ?? 'ABSENT')"`
    const result = spawnSync(process.execPath, [runner, 'run', '--faces', 'host', '--root', root, '--', probe], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    })
    expect(result.stderr).toContain('manifest written')
    expect(result.status).toBe(0)
    // Already formatted by the ONE formatter: <branch><YYMMDD.HHMMSS>-<hash8>[*] —
    // the exact string the bundlers inline as the page's `page …` seat.
    expect(result.stdout).toMatch(/^\S+-\d{6}\.\d{6}-[0-9a-f]{8}\*?$/)
    expect(readHarnessManifest(root)?.versionLabel).toBeDefined()
  }, 30_000)
})

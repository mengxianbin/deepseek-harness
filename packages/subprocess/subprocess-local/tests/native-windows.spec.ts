import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { LedgerEvent, LedgerSettleEvent } from '../src/ledger.ts'
import { targetEnvironment } from '../src/runner-launch.ts'
import { bindManagedProcess } from '../src/spawn.ts'
import { launchWindowsJob, probeWindowsJob } from '../src/windows-job.ts'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-native-windows-'))
afterAll(() => { rmSync(scratch, { recursive: true, force: true }) })

function spec(argv: string[], graceMs = 100, env?: NodeJS.ProcessEnv): SubprocessSpawnSpec {
  return {
    argv,
    cwd: scratch,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 64_000 },
      stderr: { maxBytes: 64_000 },
    },
    graceMs,
    env,
  }
}

async function waitForPid(path: string): Promise<number> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    let pid = Number.NaN
    try {
      pid = Number(readFileSync(path, 'utf8').trim())
    } catch (_pidFileMissing) {
      // Target has not written its descendant pid yet.
    }
    if (Number.isSafeInteger(pid) && pid > 0) return pid
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`pid file ${path} was not written`)
}

async function waitGone(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`pid ${pid} remained alive`)
}

type SpawnFailure = NodeJS.ErrnoException & { path?: string }

function expectedSpawnFailure(error: SpawnFailure): Record<string, unknown> {
  const expected: Record<string, unknown> = {
    name: error.name,
    message: error.message,
    code: error.code,
    syscall: error.syscall,
  }
  if (Object.hasOwn(error, 'path')) expected.path = error.path
  return expected
}

function directSpawnFailure(argv: readonly string[], cwd = scratch): Promise<SpawnFailure> {
  return new Promise((resolve, reject) => {
    try {
      const child = spawn(argv[0] as string, argv.slice(1), { cwd, stdio: 'ignore' })
      child.once('error', resolve)
      child.once('spawn', () => { reject(new Error(`expected ${argv[0]} to fail before spawn`)) })
    } catch (error) {
      resolve(error as SpawnFailure)
    }
  })
}

const windowsNative = process.platform === 'win32' && probeWindowsJob()

describe.skipIf(!windowsNative)('Windows Job native containment', () => {
  it('keeps ordinary descendants free of visible console windows', async () => {
    const fixture = fileURLToPath(new URL('../../win32-process/tests/fixtures/console-state.ts', import.meta.url))
    const script = `
      const { spawnSync } = require('node:child_process')
      const child = spawnSync(process.execPath, [process.argv[1]], { stdio: 'inherit' })
      if (child.error) throw child.error
      process.exitCode = child.status ?? 1
    `
    const request = spec([process.execPath, '-e', script, fixture])
    const handle = bindManagedProcess(request, launchWindowsJob(request, targetEnvironment(request)))
    try {
      expect(await handle.done).toEqual({ exitCode: 0, signal: null })
      expect(handle.collected.stderr?.readFrom(0).text).toBe('')
      expect(JSON.parse(handle.collected.stdout?.readFrom(0).text ?? '')).toMatchObject({ visible: false })
    } finally {
      handle.terminate()
      await handle.waitForExit()
    }
  })

  it('keeps raw stdin writable while the runner starts the target', async () => {
    const output = join(scratch, `stdin-${Date.now()}.txt`)
    const script = `
      const { writeFileSync } = require('node:fs')
      let input = ''
      process.stdin.setEncoding('utf8')
      process.stdin.on('data', chunk => { input += chunk })
      process.stdin.on('end', () => { writeFileSync(${JSON.stringify(output)}, input) })
    `
    const request = {
      ...spec([process.execPath, '-e', script]),
      stdio: { stdin: 'pipe', stdout: 'inherit', stderr: 'inherit' } as const,
    }
    const handle = bindManagedProcess(request, launchWindowsJob(request, targetEnvironment(request)))
    if (handle.stdin === undefined) throw new Error('expected piped stdin')
    await new Promise<void>((resolve, reject) => {
      handle.stdin?.once('error', reject)
      handle.stdin?.end('immediate-stdin', resolve)
    })
    await expect(handle.done).resolves.toEqual({ exitCode: 0, signal: null })
    await expect(handle.waitForExit()).resolves.toBe(true)
    expect(readFileSync(output, 'utf8')).toBe('immediate-stdin')
  })

  it('preserves direct Node null-device semantics for ignored stdin', async () => {
    const script = `
      const stat = require('node:fs').fstatSync(0)
      process.stdout.write(JSON.stringify({
        file: stat.isFile(),
        directory: stat.isDirectory(),
        block: stat.isBlockDevice(),
        character: stat.isCharacterDevice(),
        fifo: stat.isFIFO(),
        socket: stat.isSocket(),
      }))
    `
    const direct = spawnSync(process.execPath, ['-e', script], {
      cwd: scratch,
      stdio: ['ignore', 'pipe', 'inherit'],
      encoding: 'utf8',
    })
    expect(direct.status).toBe(0)

    const request = spec([process.execPath, '-e', script])
    const handle = bindManagedProcess(request, launchWindowsJob(request, targetEnvironment(request)))
    await expect(handle.done).resolves.toEqual({ exitCode: 0, signal: null })
    await expect(handle.waitForExit()).resolves.toBe(true)
    expect(handle.collected.stdout?.readFrom(0).text).toBe(direct.stdout)
  })

  it('reports direct exit before terminating its default-inheritance descendant', async () => {
    const pidFile = join(scratch, `job-survivor-${Date.now()}.pid`)
    const factsFile = join(scratch, `job-facts-${Date.now()}.json`)
    const targetCwd = join(scratch, `target-cwd-${Date.now()}`)
    mkdirSync(targetCwd)
    const script = `
      const { spawn } = require('node:child_process')
      const { writeFileSync } = require('node:fs')
      const { dirname } = require('node:path')
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: dirname(process.execPath), stdio: 'ignore', detached: true })
      writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))
      writeFileSync(${JSON.stringify(factsFile)}, JSON.stringify({ cwd: process.cwd(), value: process.env.TARGET_VALUE, arg: process.argv[1] }))
      child.unref()
      process.stdout.end()
      process.stderr.end()
      process.exitCode = 42
    `
    const request = {
      ...spec([process.execPath, '-e', script, 'literal $HOME ${UNCHANGED}'], 100, { TARGET_VALUE: 'explicit' }),
      cwd: targetCwd,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } as const,
    }
    const handle = bindManagedProcess(request, launchWindowsJob(request, targetEnvironment(request)))
    try {
      if (handle.stdout === undefined) throw new Error('expected piped stdout')
      if (handle.stderr === undefined) throw new Error('expected piped stderr')
      handle.stdout.resume()
      handle.stderr.resume()
      const stdoutEnded = new Promise<void>((resolve, reject) => {
        handle.stdout?.once('end', resolve)
        handle.stdout?.once('error', reject)
      })
      const stderrEnded = new Promise<void>((resolve, reject) => {
        handle.stderr?.once('end', resolve)
        handle.stderr?.once('error', reject)
      })
      const descendant = await waitForPid(pidFile)
      await expect(handle.done).resolves.toEqual({ exitCode: 42, signal: null })
      await expect(Promise.race([
        Promise.all([stdoutEnded, stderrEnded]).then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => { resolve(false) }, 5_000)),
      ])).resolves.toBe(true)
      expect(readFileSync(factsFile, 'utf8')).toBe(JSON.stringify({
        cwd: targetCwd,
        value: 'explicit',
        arg: 'literal $HOME ${UNCHANGED}',
      }))
      await expect(handle.waitForExit(AbortSignal.timeout(30))).resolves.toBe(false)
      handle.terminate()
      await expect(handle.waitForExit()).resolves.toBe(true)
      await waitGone(descendant)
    } finally {
      // The Job owns cleanup; a descendant PID may already identify an unrelated process after exit.
      handle.terminate()
      await Promise.allSettled([handle.done, handle.waitForExit()])
      rmSync(targetCwd, { recursive: true, force: true })
    }
  })

  it('preserves missing-target and invalid-executable rejection errors', async () => {
    const relativeExecutable = `relative-node-${String(Date.now())}.exe`
    copyFileSync(process.execPath, join(scratch, relativeExecutable))
    const relative = spec([relativeExecutable, '-e', 'process.exit(17)'])
    const relativeHandle = bindManagedProcess(relative, launchWindowsJob(relative, targetEnvironment(relative)))
    await expect(relativeHandle.done).resolves.toEqual({ exitCode: 17, signal: null })
    await expect(relativeHandle.waitForExit()).resolves.toBe(true)

    const missing = spec([`missing-native-target-${Date.now()}.exe`])
    const expectedMissing = await directSpawnFailure(missing.argv)
    const missingHandle = bindManagedProcess(missing, launchWindowsJob(missing, targetEnvironment(missing)))
    await expect(missingHandle.done).rejects.toMatchObject(expectedSpawnFailure(expectedMissing))
    await expect(missingHandle.waitForExit()).resolves.toBe(true)

    const expectedAccessDenied = await directSpawnFailure([scratch])
    const accessDenied = spec([scratch])
    const accessDeniedHandle = bindManagedProcess(accessDenied, launchWindowsJob(accessDenied, targetEnvironment(accessDenied)))
    await expect(accessDeniedHandle.done).rejects.toMatchObject(expectedSpawnFailure(expectedAccessDenied))
    await expect(accessDeniedHandle.waitForExit()).resolves.toBe(true)

    const missingCwd = join(scratch, `missing-cwd-${Date.now()}`)
    const cwdArgv = [process.execPath, '-e', 'process.exit(0)']
    const expectedCwd = await directSpawnFailure(cwdArgv, missingCwd)
    const invalidCwd = { ...spec(cwdArgv), cwd: missingCwd }
    const invalidCwdHandle = bindManagedProcess(invalidCwd, launchWindowsJob(invalidCwd, targetEnvironment(invalidCwd)))
    await expect(invalidCwdHandle.done).rejects.toMatchObject(expectedSpawnFailure(expectedCwd))
    await expect(invalidCwdHandle.waitForExit()).resolves.toBe(true)

    const invalidExecutable = join(scratch, `direct-${Date.now()}.exe`)
    writeFileSync(invalidExecutable, 'not a Windows executable\r\n')
    const directError = await directSpawnFailure([invalidExecutable])
    const invalid = spec([invalidExecutable])
    const invalidHandle = bindManagedProcess(invalid, launchWindowsJob(invalid, targetEnvironment(invalid)))
    await expect(invalidHandle.done).rejects.toMatchObject(expectedSpawnFailure(directError))
    await expect(invalidHandle.waitForExit()).resolves.toBe(true)
  })
})

/**
 * 层2/层3 读数腿：① job 内子进程尝试 CREATE_BREAKAWAY_FROM_JOB 必被 OS 拒
 * （生产 flags 从不写 breakaway 位，见 win32-process job-memory-ceiling.spec）；
 * ② 默认 2048 MB 物理顶带电——吃内存子进程分配到顶被 OS 顶住，且 runner 把
 * 「停轮等人裁定」文案写进该命令自己的 stderr（report-only，不杀不冻）。
 */
describe.skipIf(!windowsNative)('Windows Job memory ceiling and breakaway refusal', () => {
  const koffiPath = createRequire(import.meta.url).resolve('koffi')

  it('refuses CREATE_BREAKAWAY_FROM_JOB from inside the Job (escape denied by the OS)', async () => {
    const script = `
      const koffi = require(${JSON.stringify(koffiPath)})
      const kernel32 = koffi.load('kernel32.dll')
      const PVOID = koffi.pointer('void')
      const SUI = koffi.struct('DSH_BREAK_SUI', {
        cb: 'uint32', lpReserved: 'str16', lpDesktop: 'str16', lpTitle: 'str16',
        dwX: 'uint32', dwY: 'uint32', dwXSize: 'uint32', dwYSize: 'uint32',
        dwXCountChars: 'uint32', dwYCountChars: 'uint32', dwFillAttribute: 'uint32',
        dwFlags: 'uint32', wShowWindow: 'uint16', cbReserved2: 'uint16',
        lpReserved2: koffi.pointer('uint8'), hStdInput: PVOID, hStdOutput: PVOID, hStdError: PVOID,
      })
      const PI = koffi.struct('DSH_BREAK_PI', { hProcess: PVOID, hThread: PVOID, dwProcessId: 'uint32', dwThreadId: 'uint32' })
      const GetCurrentProcess = kernel32.func('__stdcall', 'GetCurrentProcess', PVOID, [])
      const IsProcessInJob = kernel32.func('__stdcall', 'IsProcessInJob', 'int', [PVOID, PVOID, koffi.pointer('int')])
      const GetLastError = kernel32.func('__stdcall', 'GetLastError', 'uint32', [])
      const CloseHandle = kernel32.func('__stdcall', 'CloseHandle', 'int', [PVOID])
      const CreateProcessW = kernel32.func('__stdcall', 'CreateProcessW', 'int', [
        'str16', 'str16', PVOID, PVOID, 'int', 'uint32', PVOID, 'str16',
        koffi.pointer(SUI), koffi.pointer(PI),
      ])
      const inJobSlot = koffi.alloc('int', 1)
      IsProcessInJob(GetCurrentProcess(), null, inJobSlot)
      const inJob = koffi.decode(inJobSlot, 'int') !== 0
      const sui = koffi.alloc(SUI, 1)
      koffi.encode(sui, 'uint32', 104)
      const cmd = process.env.ComSpec || 'C:\\\\Windows\\\\System32\\\\cmd.exe'
      const attempt = (flags) => {
        const pi = koffi.alloc(PI, 1)
        const ok = CreateProcessW(cmd, 'cmd.exe /c exit 0', null, null, 0, flags, null, null, sui, pi) !== 0
        let error = 0
        if (ok) {
          const handles = koffi.decode(pi, PI)
          CloseHandle(handles.hProcess)
          CloseHandle(handles.hThread)
        } else {
          error = GetLastError()
        }
        koffi.free(pi)
        return { ok, error }
      }
      const control = attempt(0)
      const breakaway = attempt(0x01000000)
      process.stdout.write(JSON.stringify({ inJob, control, breakaway }))
    `
    const request = spec([process.execPath, '-e', script])
    const handle = bindManagedProcess(request, launchWindowsJob(request, targetEnvironment(request)))
    try {
      await expect(handle.done).resolves.toEqual({ exitCode: 0, signal: null })
      const report = JSON.parse(handle.collected.stdout?.readFrom(0).text ?? '')
      expect(report.inJob).toBe(true)
      expect(report.control).toEqual({ ok: true, error: 0 })
      // ERROR_ACCESS_DENIED: the Job never grants JOB_OBJECT_LIMIT_BREAKAWAY_OK.
      expect(report.breakaway).toEqual({ ok: false, error: 5 })
      console.log('[读数 breakaway]', JSON.stringify(report))
    } finally {
      handle.terminate()
      await Promise.allSettled([handle.done, handle.waitForExit()])
    }
  }, 120_000)

  it('enforces the 2048 MB ceiling and reports 停轮等人裁定 on the command stderr', async () => {
    const script = `
      const chunks = []
      let total = 0
      const step = 16 * 1024 * 1024
      let failure = null
      try {
        for (;;) {
          const chunk = Buffer.alloc(step)
          chunk.fill(1)
          chunks.push(chunk)
          total += step
          if (total >= 4 * 1024 * 1024 * 1024) { failure = 'NO_REFUSAL'; break }
        }
      } catch (error) {
        failure = String((error && error.message) || error)
      }
      process.stdout.write(JSON.stringify({
        allocatedMB: Math.floor(total / 1048576),
        heldChunks: chunks.length,
        failure,
      }))
    `
    const request = spec([process.execPath, '-e', script])
    const handle = bindManagedProcess(request, launchWindowsJob(request, targetEnvironment(request)))
    try {
      await expect(handle.done).resolves.toEqual({ exitCode: 0, signal: null })
      const hog = JSON.parse(handle.collected.stdout?.readFrom(0).text ?? '')
      const stderrText = handle.collected.stderr?.readFrom(0).text ?? ''
      expect(hog.failure).not.toBe('NO_REFUSAL')
      expect(hog.failure).toMatch(/allocat|out of memory/i)
      expect(hog.allocatedMB).toBeGreaterThan(1500)
      expect(hog.allocatedMB).toBeLessThan(2048)
      expect(stderrText).toContain('已达 Job 物理顶 2048 MB')
      expect(stderrText).toContain('停轮')
      expect(stderrText).toContain('降规模 / 提顶 / 冻结')
      expect(stderrText).toContain('不自动杀')
      console.log('[读数 超顶]', JSON.stringify(hog))
      console.log('[读数 裁定文案]', stderrText.trim())
    } finally {
      handle.terminate()
      await Promise.allSettled([handle.done, handle.waitForExit()])
    }
  }, 180_000)
})

/**
 * The escape class the Job can never hold: a WindowsApps AppExecutionAlias
 * (Store/MSIX pwsh) is created under the package runtime's own Job, not the
 * caller's, so TerminateJobObject and kill-on-close both sail past it. On a
 * machine whose `pwsh` is not packaged the descendant joins the Job normally,
 * the case is skipped rather than faked green.
 */
function findPackagedPwsh(): string | undefined {
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData === undefined) return undefined
  try {
    const names = readdirSync(join(localAppData, 'Microsoft', 'WindowsApps'))
    const familyAlias = names.find(name => /^Microsoft\.PowerShell_[^.]+\.pwsh\.exe$/i.test(name))
    const plainAlias = names.find(name => name.toLowerCase() === 'pwsh.exe')
    const chosen = familyAlias ?? plainAlias
    return chosen === undefined ? undefined : join(localAppData, 'Microsoft', 'WindowsApps', chosen)
  } catch {
    return undefined
  }
}

const packagedPwsh = findPackagedPwsh()

describe.skipIf(!windowsNative)('Windows Job survivor sweep (foreign-Job escape class)', () => {
  it.skipIf(packagedPwsh === undefined)('terminates a packaged-app descendant the Job never contained', async () => {
    const pidFile = join(scratch, `sweep-escape-${Date.now()}.pid`)
    const events: LedgerEvent[] = []
    const script = `
      const { spawn } = require('node:child_process')
      const { writeFileSync } = require('node:fs')
      const child = spawn(process.argv[1], ['-NoProfile', '-Command', 'Start-Sleep 600'], { stdio: 'ignore' })
      writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))
      setInterval(() => {}, 1000)
    `
    const request = spec([process.execPath, '-e', script, packagedPwsh as string], 1000)
    const handle = bindManagedProcess(request, launchWindowsJob(request, targetEnvironment(request), {
      recordLedger: (event: LedgerEvent) => { events.push(event) },
    }))
    try {
      const descendant = await waitForPid(pidFile)
      expect(() => process.kill(descendant, 0)).not.toThrow()
      handle.terminate()
      await expect(handle.waitForExit()).resolves.toBe(true)
      await waitGone(descendant)
      expect(events.some(event => event.event === 'spawn')).toBe(true)
      const settle = events.find((event): event is LedgerSettleEvent => event.event === 'settle')
      expect(settle).toBeDefined()
      expect(settle?.signalled).toBe(true)
      expect(settle?.captured).toBeGreaterThanOrEqual(1)
      const record = settle?.swept.find(one => one.pid === descendant)
      expect(record).toBeDefined()
      // `killed` = the handle sweep did it (the escape actually exercised on
      // this machine); `absent` = it was a Job member and died with the Job.
      expect(['killed', 'absent']).toContain(record?.status)
    } finally {
      handle.terminate()
      await Promise.allSettled([handle.done, handle.waitForExit()])
      rmSync(pidFile, { force: true })
    }
  })
})

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import koffi from 'koffi'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_JOB_MEMORY_LIMIT_MB,
  jobMemoryCeilingNotice,
  probeCurrentTokenJobSupport,
  queryPressedJobMemoryCeiling,
  resolveJobMemoryCeilingMB,
  setJobMemoryCeilingConfigRoot,
  spawnCurrentTokenJobProcess,
  Win32Error,
} from '../src/index.ts'
import {
  JOB_OBJECT_LIMIT_BREAKAWAY_OK,
  JOB_OBJECT_LIMIT_JOB_MEMORY,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  JOB_OBJECT_LIMIT_PROCESS_MEMORY,
  JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
  JobObjectExtendedLimitInformation,
} from '../src/abi.ts'
import { processInformationType } from '../src/ffi.ts'
import type {
  CurrentTokenProcessSpawnOptions,
  CurrentTokenProcessBindings,
  NativePtr,
} from '../src/index.ts'

const MB = 1024n * 1024n
const FLAGS_OFFSET = 16
const PROCESS_MEMORY_OFFSET = 112
const JOB_MEMORY_OFFSET = 120
const PEAK_JOB_MEMORY_OFFSET = 136
const BREAKAWAY_FLAGS = JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK
const KILL_ON_CLOSE_FLAGS = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE

function spawnOptions(): CurrentTokenProcessSpawnOptions {
  return {
    command: 'probe.exe',
    applicationName: 'C:\\resolved\\probe.exe',
    args: [],
    cwd: 'C:\\work',
    env: {},
    stdio: { stdin: 4, stdout: 5, stderr: 6 },
  }
}

/** Mock Win32 table capturing every SetInformationJobObject payload verbatim. */
function ceilingApi(
  setImpl: (call: number, payload: Buffer) => number = () => 1,
): {
  api: CurrentTokenProcessBindings
  setCalls: Buffer[]
  setInformationJobObject: ReturnType<typeof vi.fn>
} {
  const setCalls: Buffer[] = []
  const setInformationJobObject = vi.fn((_job: NativePtr, cls: number, information: Buffer) => {
    expect(cls).toBe(JobObjectExtendedLimitInformation)
    const recorded = Buffer.from(information)
    setCalls.push(recorded)
    return setImpl(setCalls.length - 1, recorded)
  })
  const api = {
    createJobObjectW: vi.fn(() => 50n),
    setInformationJobObject,
    queryInformationJobObject: vi.fn(() => 1),
    getStdHandle: vi.fn((selector: number) => BigInt(100 - selector)),
    uvGetOsfhandle: vi.fn((fileDescriptor: number) => BigInt(100 + fileDescriptor)),
    setHandleInformation: vi.fn(() => 1),
    createProcessW: vi.fn((_app, _line, _pa, _ta, _inherit, _flags, _env, _cwd, _startup, info) => {
      koffi.encode(info, processInformationType(), {
        hProcess: 60n,
        hThread: 61n,
        dwProcessId: 1234,
        dwThreadId: 5678,
      })
      return 1
    }),
    assignProcessToJobObject: vi.fn(() => 1),
    resumeThread: vi.fn(() => 0),
    terminateProcess: vi.fn(() => 1),
    terminateJobObject: vi.fn(() => 1),
    waitForSingleObject: vi.fn(() => 0),
    getExitCodeProcess: vi.fn(() => 1),
    closeHandle: vi.fn(() => 1),
    getLastError: vi.fn(() => 5),
    formatMessageW: vi.fn(() => 0),
  } as unknown as CurrentTokenProcessBindings
  return { api, setCalls, setInformationJobObject }
}

const tempDirs: string[] = []

/** Feed the config read from an isolated temp dir（机器本机 job-ceiling*.json 不得翻转断言）. */
function configDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-job-ceiling-spec-'))
  tempDirs.push(dir)
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body)
  return dir
}

beforeEach(() => {
  setJobMemoryCeilingConfigRoot(configDir({}))
})

afterEach(() => {
  vi.restoreAllMocks()
  delete process.env.DSH_JOB_MEM_LIMIT_MB
  setJobMemoryCeilingConfigRoot(undefined)
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Job memory ceiling (层3 2G 物理顶)', () => {
  it('writes the default 2048 MB ceiling in a second step without ever setting breakaway flags', () => {
    const { api, setCalls } = ceilingApi()
    expect(spawnCurrentTokenJobProcess(api, spawnOptions())).toEqual({ pid: 1234, process: 60n, job: 50n })
    expect(setCalls).toHaveLength(2)

    const [killOnly, ceiling] = setCalls as [Buffer, Buffer]
    // Step 1 keeps the pre-existing semantics byte-for-byte: kill-on-close only.
    expect(killOnly.readUInt32LE(FLAGS_OFFSET)).toBe(KILL_ON_CLOSE_FLAGS)
    expect(killOnly.readBigUInt64LE(PROCESS_MEMORY_OFFSET)).toBe(0n)
    expect(killOnly.readBigUInt64LE(JOB_MEMORY_OFFSET)).toBe(0n)

    // Step 2 re-asserts kill-on-close and adds both SIZE_T ceilings at 2048 MB.
    const expectedFlags = KILL_ON_CLOSE_FLAGS | JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY
    expect(ceiling.readUInt32LE(FLAGS_OFFSET)).toBe(expectedFlags)
    expect(expectedFlags).toBe(0x2300)
    expect(ceiling.readBigUInt64LE(PROCESS_MEMORY_OFFSET)).toBe(2048n * MB)
    expect(ceiling.readBigUInt64LE(JOB_MEMORY_OFFSET)).toBe(2048n * MB)

    // 显式断言：breakaway 两个 flag 从未写入 → OS 语义上子进程逃逸被拒。
    for (const payload of setCalls) {
      expect(payload.readUInt32LE(FLAGS_OFFSET) & BREAKAWAY_FLAGS).toBe(0)
    }
  })

  it('honors DSH_JOB_MEM_LIMIT_MB as the ceiling override', () => {
    process.env.DSH_JOB_MEM_LIMIT_MB = '512'
    const { api, setCalls } = ceilingApi()
    spawnCurrentTokenJobProcess(api, spawnOptions())
    const ceiling = setCalls[1] as Buffer
    expect(ceiling.readBigUInt64LE(PROCESS_MEMORY_OFFSET)).toBe(512n * MB)
    expect(ceiling.readBigUInt64LE(JOB_MEMORY_OFFSET)).toBe(512n * MB)
  })

  it('warns loudly and falls back to the default on an invalid override', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.DSH_JOB_MEM_LIMIT_MB = 'not-a-number'
    const { api, setCalls } = ceilingApi()
    spawnCurrentTokenJobProcess(api, spawnOptions())
    const ceiling = setCalls[1] as Buffer
    expect(ceiling.readBigUInt64LE(JOB_MEMORY_OFFSET)).toBe(2048n * MB)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('DSH_JOB_MEM_LIMIT_MB=not-a-number'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('default 2048 MB'))
  })

  it('treats a refused ceiling as warn-only: the probe and the spawn stay green', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // First call (kill-on-close) succeeds; the second call (ceiling) is refused.
    const { api } = ceilingApi(
      (_call, payload) =>
        (payload.readUInt32LE(FLAGS_OFFSET) & JOB_OBJECT_LIMIT_JOB_MEMORY) === 0 ? 1 : 0,
    )
    expect(() => probeCurrentTokenJobSupport(api)).not.toThrow()
    expect(spawnCurrentTokenJobProcess(api, spawnOptions())).toEqual({ pid: 1234, process: 60n, job: 50n })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('memory ceiling 2048 MB failed'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('WITHOUT a memory ceiling'))
  })

  it('keeps the pre-existing throw semantics when kill-on-close itself is refused', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { api, setCalls } = ceilingApi(() => 0)
    expect(() => spawnCurrentTokenJobProcess(api, spawnOptions())).toThrow(Win32Error)
    // The ceiling step never runs when step 1 throws.
    // Counted before the probe: probe makes its own kill-on-close call too.
    expect(setCalls).toHaveLength(1)
    expect(() => probeCurrentTokenJobSupport(api)).toThrow(Win32Error)
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('pressed-ceiling readout and ruling notice', () => {
  function queryApi(limitBytes: bigint, peakBytes: bigint) {
    return {
      queryInformationJobObject: vi.fn((_job: NativePtr, cls: number, information: Buffer) => {
        expect(cls).toBe(JobObjectExtendedLimitInformation)
        // Literal x64 offsets: a wrong constant in abi.ts fails this read.
        information.writeBigUInt64LE(limitBytes, JOB_MEMORY_OFFSET)
        information.writeBigUInt64LE(peakBytes, PEAK_JOB_MEMORY_OFFSET)
        return 1
      }),
    } as unknown as CurrentTokenProcessBindings
  }

  it('reports a pressed ceiling from the x64 JobMemoryLimit/PeakJobMemoryUsed slots', () => {
    const pressed = queryPressedJobMemoryCeiling(queryApi(2048n * MB, 2040n * MB), 50n as NativePtr)
    expect(pressed).toEqual({ limitBytes: 2048n * MB, peakBytes: 2040n * MB })
    // Below 90% of the ceiling = allocations were never pressed against the cap.
    expect(queryPressedJobMemoryCeiling(queryApi(2048n * MB, 1000n * MB), 50n as NativePtr)).toBeUndefined()
    // No ceiling configured = nothing to report.
    expect(queryPressedJobMemoryCeiling(queryApi(0n, 4096n * MB), 50n as NativePtr)).toBeUndefined()
  })

  it('formats the over-ceiling notice as 停轮等人裁定, report-only', () => {
    const notice = jobMemoryCeilingNotice(2048n * MB, 2041n * MB)
    expect(notice).toContain('已达 Job 物理顶 2048 MB')
    expect(notice).toContain('实测峰值 2041 MB')
    expect(notice).toContain('停轮')
    expect(notice).toContain('请用户裁定：降规模 / 提顶 / 冻结')
    expect(notice).toContain('不自动杀')
    expect(notice.endsWith('\n')).toBe(true)
  })
})

describe('Job ceiling config file (F\' 配置插层, ceiling-knob-1230)', () => {
  it('reads job-ceiling.local.json over job-ceiling.json (本机覆盖先于入仓模板)', () => {
    const dir = configDir({
      'job-ceiling.json': JSON.stringify({ jobMemoryCeilingMB: 2048 }),
      'job-ceiling.local.json': JSON.stringify({ jobMemoryCeilingMB: 2560 }),
    })
    expect(resolveJobMemoryCeilingMB({}, dir)).toBe(2560)
  })

  it('falls back to job-ceiling.json when the local layer is absent', () => {
    const dir = configDir({ 'job-ceiling.json': JSON.stringify({ jobMemoryCeilingMB: 3072 }) })
    expect(resolveJobMemoryCeilingMB({}, dir)).toBe(3072)
  })

  it('falls back to the default 2048 MB when no config file exists (响亮 warn)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const dir = configDir({})
    expect(resolveJobMemoryCeilingMB({}, dir)).toBe(DEFAULT_JOB_MEMORY_LIMIT_MB)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('using the default 2048 MB'))
  })

  it('lets a valid env override the config file (env > 配置)', () => {
    const dir = configDir({ 'job-ceiling.local.json': JSON.stringify({ jobMemoryCeilingMB: 2560 }) })
    expect(resolveJobMemoryCeilingMB({ DSH_JOB_MEM_LIMIT_MB: '512' }, dir)).toBe(512)
  })

  it('falls back to the configured value (not the hardcoded default) on an invalid env', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const dir = configDir({ 'job-ceiling.local.json': JSON.stringify({ jobMemoryCeilingMB: 2560 }) })
    expect(resolveJobMemoryCeilingMB({ DSH_JOB_MEM_LIMIT_MB: 'not-a-number' }, dir)).toBe(2560)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('DSH_JOB_MEM_LIMIT_MB=not-a-number'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('the configured 2560'))
  })

  it('warns loudly and falls back to the default on broken JSON (坏 JSON 不抛)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const dir = configDir({ 'job-ceiling.local.json': '{ not json' })
    expect(resolveJobMemoryCeilingMB({}, dir)).toBe(DEFAULT_JOB_MEMORY_LIMIT_MB)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ignoring this Job memory ceiling config layer'))
  })

  it('warns loudly and falls back on a non-integer config value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const dir = configDir({ 'job-ceiling.local.json': JSON.stringify({ jobMemoryCeilingMB: '2560' }) })
    expect(resolveJobMemoryCeilingMB({}, dir)).toBe(DEFAULT_JOB_MEMORY_LIMIT_MB)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('jobMemoryCeilingMB=2560 is not a positive integer'))
  })

  it('spawn path applies the pinned config root to the real Job ceiling (穿 spawn 读径)', () => {
    const dir = configDir({ 'job-ceiling.local.json': JSON.stringify({ jobMemoryCeilingMB: 2560 }) })
    setJobMemoryCeilingConfigRoot(dir)
    const { api, setCalls } = ceilingApi()
    spawnCurrentTokenJobProcess(api, spawnOptions())
    const ceiling = setCalls[1] as Buffer
    expect(ceiling.readBigUInt64LE(PROCESS_MEMORY_OFFSET)).toBe(2560n * MB)
    expect(ceiling.readBigUInt64LE(JOB_MEMORY_OFFSET)).toBe(2560n * MB)
  })
})

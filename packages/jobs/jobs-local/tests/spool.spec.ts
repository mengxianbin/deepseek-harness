/**
 * The disk spool contract: batched appends (never per line), settlement
 * cleanup, the TTL sweep, bounded compaction — and the restart contract this
 * ticket exists for: a SIGKILLed host leaves the flushed tail on disk for the
 * next process to read back.
 */
import { spawn } from 'node:child_process'
import { existsSync, promises as fs, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { jobSpoolPath, type JobHandle, type JobOutcome } from '@deepseek-ai/dsh-jobs'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { SpoolHub, type SpoolIo, type SpoolOptions } from '../src/spool.ts'

const hubs: SpoolHub[] = []
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.dispose()
})

/** Every hub is tracked so a failing test cannot leave a cadence timer armed. */
function testHub(
  overrides: Partial<SpoolOptions> & { dir: string },
  io?: SpoolIo,
  warn: (message: string) => void = () => {},
): SpoolHub {
  const hub = new SpoolHub(
    { ttlMs: 60_000, flushIntervalMs: 10, flushBytes: 64 * 1024, maxBytes: 1_048_576, ...overrides },
    io,
    warn,
  )
  hubs.push(hub)
  return hub
}

interface FakeIo {
  io: SpoolIo
  appends: { path: string; text: string }[]
  failures: { append: boolean }
}

/** An io that records appends and can be told to fail every write. */
function fakeIo(): FakeIo {
  const appends: { path: string; text: string }[] = []
  const failures = { append: false }
  const io: SpoolIo = {
    mkdir: async () => {},
    append: async (path, text) => {
      if (failures.append) throw new Error('simulated disk failure')
      appends.push({ path, text })
    },
    read: async () => '',
    replace: async () => {},
    remove: async () => {},
    list: async () => [],
  }
  return { io, appends, failures }
}

describe('spool restart recovery', () => {
  it('进程终止后 spool 文件可读出末段输出 (SIGKILL keeps the flushed tail)', async () => {
    const scratch = await fs.mkdtemp(join(tmpdir(), 'dsh-spool-kill-'))
    const spoolUrl = new URL('../src/spool.ts', import.meta.url).href
    const childScript = join(scratch, 'spool-child.ts')
    // The child runs under Node's native TypeScript stripping (no build step):
    // it opens a spool, flushes one marker, announces READY, then idles until
    // the parent kills it — the exact shape of a host dying mid-run.
    await fs.writeFile(
      childScript,
      [
        `import { SpoolHub } from ${JSON.stringify(spoolUrl)}`,
        'const dir = process.argv[2] ?? ""',
        'const hub = new SpoolHub({ dir, ttlMs: 60_000, flushIntervalMs: 5_000, flushBytes: 8, maxBytes: 1_048_576 })',
        "const writer = hub.open('bash-childkill')",
        "writer.append('tail-marker-before-kill\\n')",
        'await writer.flush()',
        "process.stdout.write('READY\\n')",
        'setInterval(() => {}, 1_000)',
        '',
      ].join('\n'),
    )
    const spoolDir = join(scratch, 'spool')
    const child = spawn(process.execPath, [childScript, spoolDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Vitest's own exec flags are for its workers, not for this grandchild.
      env: { ...process.env, NODE_OPTIONS: '' },
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += String(chunk) })
    const stdout = child.stdout
    if (stdout === null) throw new Error('child stdout was not piped')
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error(`child never reached READY; stderr=${stderr}`)) }, 15_000)
      child.once('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`child exited (${String(code)}) before READY; stderr=${stderr}`))
      })
      stdout.once('data', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    child.kill('SIGKILL')
    await new Promise<void>((resolve) => { child.once('exit', () => { resolve() }) })
    const content = await fs.readFile(join(spoolDir, 'bash-childkill.log'), 'utf8')
    expect(content).toContain('tail-marker-before-kill')
    await fs.rm(scratch, { recursive: true, force: true })
  }, 30_000)
})

describe('spool registry wiring', () => {
  it('settle 收尾即删 spool 文件 (settle → cleanup 接线)', async () => {
    const ctx = new Context()
    await ctx.plugin(LocalJobRegistry, { spoolFlushBytes: 1 })
    ctx.jobs.attachController('spool-test')
    let settle!: (outcome: JobOutcome) => void
    let handle!: JobHandle
    const id = ctx.jobs.start({
      kind: 'bash',
      label: 'spool settle',
      run: (job) => {
        handle = job
        return {
          done: new Promise<JobOutcome>((resolve) => { settle = resolve }),
          cancel() {},
        }
      },
    })
    const path = jobSpoolPath(id)
    handle.append('settle-registry-marker\n')
    await vi.waitFor(() => {
      expect(readFileSync(path, 'utf8')).toContain('settle-registry-marker')
    })
    settle({ status: 'completed' })
    await vi.waitFor(() => {
      expect(existsSync(path)).toBe(false)
    })
  })

  it('未收尾（等价于宿主被杀）的 spool 文件留盘可读', async () => {
    const ctx = new Context()
    await ctx.plugin(LocalJobRegistry, { spoolFlushBytes: 1 })
    ctx.jobs.attachController('spool-test')
    let handle!: JobHandle
    const id = ctx.jobs.start({
      kind: 'bash',
      label: 'spool abandoned',
      run: (job) => {
        handle = job
        return {
          done: new Promise<JobOutcome>(() => {}),
          cancel() {},
        }
      },
    })
    const path = jobSpoolPath(id)
    handle.append('abandoned-tail-marker\n')
    await vi.waitFor(() => {
      expect(readFileSync(path, 'utf8')).toContain('abandoned-tail-marker')
    })
    // No settlement happens: the file must survive — that is the whole point.
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(existsSync(path)).toBe(true)
    await fs.rm(path, { force: true })
  })
})

describe('spool batching', () => {
  it('批写有界：一次 cadence 内任意多事件只落一次 appendFile', async () => {
    const { io, appends } = fakeIo()
    const hub = testHub({ dir: '/spool' }, io)
    const writer = hub.open('bash-batch')
    for (let i = 0; i < 100; i++) writer.append(`line ${i}\n`)
    // Below the byte threshold and still inside the synchronous append burst:
    // nothing has hit the disk yet.
    expect(appends).toHaveLength(0)
    await writer.flush()
    expect(appends).toHaveLength(1)
    expect(appends[0]?.path).toBe(join('/spool', 'bash-batch.log'))
    expect(appends[0]?.text).toContain('line 99')
  })

  it('阈值触发：累计达到 flushBytes 即刻落盘，不等 cadence', async () => {
    const { io, appends } = fakeIo()
    const hub = testHub({ dir: '/spool', flushBytes: 16 }, io)
    const writer = hub.open('bash-threshold')
    writer.append('x'.repeat(16))
    await vi.waitFor(() => {
      expect(appends).toHaveLength(1)
    })
  })

  it('cadence 兜底：低于阈值的脏缓冲按定时器落盘', async () => {
    const { io, appends } = fakeIo()
    const hub = testHub({ dir: '/spool', flushIntervalMs: 10 }, io)
    const writer = hub.open('bash-cadence')
    writer.append('small\n')
    expect(appends).toHaveLength(0)
    await vi.waitFor(() => {
      expect(appends).toHaveLength(1)
    })
  })

  it('共享单定时器：一个 cadence 内两个脏 writer 都落盘', async () => {
    const { io, appends } = fakeIo()
    const hub = testHub({ dir: '/spool', flushIntervalMs: 10 }, io)
    hub.open('bash-writer-a').append('a\n')
    hub.open('bash-writer-b').append('b\n')
    await vi.waitFor(() => {
      expect(appends).toHaveLength(2)
    })
    expect(appends.map(entry => entry.path).sort()).toEqual([
      join('/spool', 'bash-writer-a.log'),
      join('/spool', 'bash-writer-b.log'),
    ])
  })

  it('fail-open：磁盘写失败不炸任务，每 job 只警告一次', async () => {
    const { io, failures } = fakeIo()
    failures.append = true
    const warnings: string[] = []
    const hub = testHub({ dir: '/spool', flushBytes: 4 }, io, (message) => { warnings.push(message) })
    const writer = hub.open('bash-doomed')
    expect(() => { writer.append('boom\n') }).not.toThrow()
    await expect(writer.flush()).resolves.toBeUndefined()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('bash-doomed')
    // Later batches keep failing but stay silent: one warning per job.
    writer.append('boom again\n')
    await expect(writer.flush()).resolves.toBeUndefined()
    expect(warnings).toHaveLength(1)
  })
})

describe('spool file lifecycle', () => {
  it('cleanup：settle 清理删档、幂等、关闭后丢弃追加', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-spool-clean-'))
    const hub = testHub({ dir, flushBytes: 1 })
    const writer = hub.open('bash-clean')
    writer.append('settle-cleanup-marker\n')
    await writer.flush()
    expect(existsSync(writer.path)).toBe(true)
    await writer.cleanup()
    expect(existsSync(writer.path)).toBe(false)
    await writer.cleanup()
    writer.append('dropped-after-close\n')
    await writer.flush()
    expect(existsSync(writer.path)).toBe(false)
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('sweep：TTL 过期孤儿删除，新文件与在册 job 保留', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-spool-sweep-'))
    await fs.writeFile(join(dir, 'orphan.log'), 'orphan')
    await fs.writeFile(join(dir, 'fresh.log'), 'fresh')
    await fs.writeFile(join(dir, 'livetest.log'), 'live')
    const longAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    await fs.utimes(join(dir, 'orphan.log'), longAgo, longAgo)
    await fs.utimes(join(dir, 'livetest.log'), longAgo, longAgo)
    const hub = testHub({ dir, ttlMs: 7 * 24 * 60 * 60 * 1000 })
    await hub.sweep(id => id === 'livetest')
    expect(existsSync(join(dir, 'orphan.log'))).toBe(false)
    expect(existsSync(join(dir, 'fresh.log'))).toBe(true)
    expect(existsSync(join(dir, 'livetest.log'))).toBe(true)
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('compaction：超 maxBytes 尾压 + 截断标记，最新输出保留', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-spool-cap-'))
    const hub = testHub({ dir, flushBytes: 1, maxBytes: 500 })
    const writer = hub.open('bash-cap')
    for (let i = 0; i < 10; i++) {
      writer.append('x'.repeat(100))
      await writer.flush()
    }
    const raw = await fs.readFile(writer.path)
    expect(raw.length).toBeLessThanOrEqual(500)
    const content = raw.toString('utf8')
    expect(content).toContain('[spool truncated')
    expect(content.endsWith('x'.repeat(100))).toBe(true)
    await fs.rm(dir, { recursive: true, force: true })
  })
})

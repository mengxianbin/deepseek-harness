/**
 * The registry-owned disk spool: a best-effort durable copy of a job's output
 * that outlives the host process. `appendRing` feeds it every byte the ring
 * takes, appends are batched (never per line, never synchronous), every
 * filesystem failure is contained (fail-open — the spool is a recovery aid,
 * not a precondition of the job), and settlement removes the file so a clean
 * run leaves nothing behind while a killed host leaves the tail on disk for
 * the restart to read back. Pure utility — no cordis; the hub holds one timer
 * only while a writer is dirty, and settlement clears it.
 * @module @deepseek-ai/dsh-jobs-local/spool
 */
import { promises as fs } from 'node:fs'
import { join } from 'node:path'

/** Tuning for one registry's spool; values come from the service config. */
export interface SpoolOptions {
  /** Directory receiving one `<jobId>.log` file per job. */
  dir: string
  /** Maximum file age before the boot sweep removes an orphan, in milliseconds. */
  ttlMs: number
  /** Flush cadence for a dirty buffer, in milliseconds. */
  flushIntervalMs: number
  /** Pending bytes that trigger an immediate flush instead of waiting for the cadence. */
  flushBytes: number
  /** Per-file byte cap; crossing it compacts the head away and keeps the tail. */
  maxBytes: number
}

/** The filesystem operations the spool needs; tests inject their own. */
export interface SpoolIo {
  /** Create the spool directory (recursive, idempotent). */
  mkdir(dir: string): Promise<void>
  /** Append one batch to an existing-or-new file. */
  append(path: string, text: string): Promise<void>
  /** Read a whole file (bounded in practice by {@link SpoolOptions.maxBytes}). */
  read(path: string): Promise<string>
  /** Overwrite a file with `text` (create or truncate). */
  replace(path: string, text: string): Promise<void>
  /** Delete a file; a missing file is not an error for the caller to surface. */
  remove(path: string): Promise<void>
  /**
   * Regular files directly in `dir` with their mtimes; an absent or unreadable
   * directory resolves to an empty list (the sweep is best-effort).
   */
  list(dir: string): Promise<{ name: string; mtimeMs: number }[]>
}

/** The `node:fs` implementation used in production. */
export const fsSpoolIo: SpoolIo = {
  async mkdir(dir: string): Promise<void> {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  },
  async append(path: string, text: string): Promise<void> {
    await fs.appendFile(path, text, { mode: 0o600 })
  },
  async read(path: string): Promise<string> {
    return await fs.readFile(path, 'utf8')
  },
  async replace(path: string, text: string): Promise<void> {
    const handle = await fs.open(path, 'w', 0o600)
    try {
      await handle.writeFile(text)
    } finally {
      await handle.close()
    }
  },
  async remove(path: string): Promise<void> {
    await fs.unlink(path)
  },
  async list(dir: string): Promise<{ name: string; mtimeMs: number }[]> {
    let names: string[]
    try {
      names = await fs.readdir(dir)
    } catch {
      return []
    }
    const entries: { name: string; mtimeMs: number }[] = []
    for (const name of names) {
      try {
        const stat = await fs.stat(join(dir, name))
        if (stat.isFile()) entries.push({ name, mtimeMs: stat.mtimeMs })
      } catch {
        // A file that vanished or cannot be stat'ed is simply not sweepable.
      }
    }
    return entries
  },
}

/**
 * The UTF-8-safe tail of `text` no longer than `maxBytes`: the byte cut
 * advances past continuation bytes so the surviving text never starts inside
 * a code point (same cut as `OutputRing`'s single-chunk trim).
 * @param text - the oversized text.
 * @param maxBytes - positive byte budget for the surviving tail.
 * @returns the surviving tail and its exact byte length.
 */
function utf8Tail(text: string, maxBytes: number): { text: string; bytes: number } {
  const raw = Buffer.from(text, 'utf8')
  if (raw.length <= maxBytes) return { text, bytes: raw.length }
  let start = raw.length - maxBytes
  // The loop bound proves the index is in range; the assertion only
  // discharges noUncheckedIndexedAccess.
  while (start < raw.length && ((raw[start] as number) & 0xC0) === 0x80) start += 1
  const tail = raw.subarray(start)
  return { text: tail.toString('utf8'), bytes: tail.length }
}

/** Written into a compacted file so the dropped head stays visible to a reader. */
const TRUNCATION_MARKER = '\n[spool truncated: earlier output dropped to stay within the size cap]\n'

/**
 * One job's spool file. Bytes are buffered and flushed in batches: a flush
 * runs as a single loop with at most one write in flight, so any number of
 * output events inside one cadence costs at most one file write. Every public
 * member is safe to call from the synchronous hot path — `append` never
 * throws, and a failed batch is dropped with one warning instead of touching
 * the job.
 */
export class SpoolWriter {
  /** Buffered text not yet written. */
  private pending = ''
  /** UTF-8 length of {@link pending}. */
  private pendingBytes = 0
  /** Bytes currently in the file; never exceeds `maxBytes` (compaction keeps it there). */
  private written = 0
  /** The active flush loop, while one runs. */
  private loop: Promise<void> | undefined
  /** Set once the directory exists for this writer. */
  private dirReady = false
  /** Set by {@link cleanup}; closed writers drop further appends and flushes. */
  private closed = false
  /** Whether a write failure has already been reported (one warning per job). */
  private warned = false
  /** The absolute file path this writer owns. */
  readonly path: string
  private readonly opts: SpoolOptions
  private readonly io: SpoolIo
  private readonly hub: SpoolHub
  private readonly warn: (message: string) => void

  // Explicit fields instead of constructor parameter properties: the restart
  // recovery test runs this module under Node's native TypeScript stripping,
  // which does not accept parameter properties.
  constructor(
    path: string,
    opts: SpoolOptions,
    io: SpoolIo,
    hub: SpoolHub,
    warn: (message: string) => void,
  ) {
    this.path = path
    this.opts = opts
    this.io = io
    this.hub = hub
    this.warn = warn
  }

  /**
   * Buffer one output chunk. Synchronous, bounded by the batch thresholds,
   * and never throws: the ring already accepted the byte, and a spool that
   * cannot write must not fail the job.
   * @param text - the chunk text, exactly as appended to the ring.
   */
  append(text: string): void {
    if (this.closed || text.length === 0) return
    this.pending += text
    this.pendingBytes += Buffer.byteLength(text, 'utf8')
    if (this.pendingBytes >= this.opts.flushBytes) void this.flush()
    else this.hub.schedule(this)
  }

  /**
   * Write the pending buffer; at most one flush loop runs at a time, and a
   * second call joins the running loop (which drains whatever arrived meanwhile).
   * @returns a promise that resolves once the buffer is written or dropped.
   */
  flush(): Promise<void> {
    if (this.closed) return Promise.resolve()
    this.loop ??= this.run().finally(() => { this.loop = undefined })
    return this.loop
  }

  /** The flush loop: drain pending batches until empty or closed. */
  private async run(): Promise<void> {
    try {
      while (this.pendingBytes > 0 && !this.closed) {
        const batch = this.pending
        const bytes = this.pendingBytes
        this.pending = ''
        this.pendingBytes = 0
        try {
          if (!this.dirReady) {
            await this.io.mkdir(this.opts.dir)
            this.dirReady = true
          }
          if (this.written + bytes > this.opts.maxBytes) await this.compact(batch)
          else {
            await this.io.append(this.path, batch)
            this.written += bytes
          }
        } catch (error: unknown) {
          // Fail-open: this batch is lost from the spool (the ring still holds
          // it while the process lives), the job is untouched, and one warning
          // per job keeps a dead disk from flooding the log.
          if (!this.warned) {
            this.warned = true
            this.warn(`jobs: spool write for ${this.path} failed; batch dropped: ${String(error)}`)
          }
        }
      }
    } catch (error: unknown) {
      // Belt and braces: nothing above should escape, but a throwing spool
      // must never become an unhandled rejection on the hot path.
      if (!this.warned) {
        this.warned = true
        this.warn(`jobs: spool flush for ${this.path} failed: ${String(error)}`)
      }
    }
  }

  /**
   * Keep the tail when a batch would cross the cap: read the bounded file,
   * append the batch, and rewrite marker + surviving tail. One rewrite costs
   * O(maxBytes) and can only repeat once another maxBytes has arrived, so the
   * amortized write volume stays proportional to the output.
   * @param batch - the pending batch about to be written.
   */
  private async compact(batch: string): Promise<void> {
    const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, 'utf8')
    const room = this.opts.maxBytes - markerBytes
    if (room <= 0) {
      // Degenerate cap (config floor prevents it): keep only the newest tail.
      const tail = utf8Tail(batch, this.opts.maxBytes)
      await this.io.replace(this.path, tail.text)
      this.written = tail.bytes
      return
    }
    const existing = this.dirReady ? await this.io.read(this.path) : ''
    const tail = utf8Tail(existing + batch, room)
    await this.io.replace(this.path, TRUNCATION_MARKER + tail.text)
    this.written = markerBytes + tail.bytes
  }

  /**
   * Settlement cleanup: stop buffering, let the in-flight write land, and
   * remove the file. Called (fire-and-forget) from the registry's single
   * settlement choke point; a failure here leaves the file for the boot TTL
   * sweep, so it warns but never throws.
   */
  async cleanup(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.pending = ''
    this.pendingBytes = 0
    await this.loop
    this.hub.drop(this)
    try {
      await this.io.remove(this.path)
    } catch (error: unknown) {
      if ((error as { code?: string }).code !== 'ENOENT') {
        this.warn(`jobs: spool cleanup for ${this.path} failed; the TTL sweep will retry: ${String(error)}`)
      }
    }
  }
}

/**
 * One registry's spool scheduler: owns the writers, arms the single shared
 * cadence timer (only while some writer is dirty), and runs the boot sweep
 * that removes crash orphans older than the TTL.
 */
export class SpoolHub {
  private readonly writers = new Set<SpoolWriter>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly opts: SpoolOptions
  private readonly io: SpoolIo
  private readonly warn: (message: string) => void

  // Explicit fields instead of constructor parameter properties (see SpoolWriter).
  constructor(opts: SpoolOptions, io: SpoolIo = fsSpoolIo, warn: (message: string) => void = () => {}) {
    this.opts = opts
    this.io = io
    this.warn = warn
  }

  /** Register a writer for one job's spool file (no I/O until its first flush). */
  open(id: string): SpoolWriter {
    const writer = new SpoolWriter(join(this.opts.dir, `${id}.log`), this.opts, this.io, this, this.warn)
    this.writers.add(writer)
    return writer
  }

  /** Arm the shared cadence timer unless one is already pending. */
  schedule(_writer: SpoolWriter): void {
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flushAll()
    }, this.opts.flushIntervalMs)
  }

  /** Remove a closed writer; its pending buffer was already dropped. */
  drop(writer: SpoolWriter): void {
    this.writers.delete(writer)
    if (this.writers.size === 0 && this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  /** Flush every dirty writer once; appends arriving mid-flush re-arm the timer themselves. */
  private async flushAll(): Promise<void> {
    await Promise.all([...this.writers].map(writer => writer.flush()))
  }

  /**
   * The boot sweep: remove `.log` files this process does not own (or no
   * longer owns) once they outlive the TTL. Best-effort by construction —
   * `list` swallows an absent directory, and each removal is contained.
   * @param isLive - whether a job id still belongs to this registry (skip its file).
   */
  async sweep(isLive: (id: string) => boolean): Promise<void> {
    const entries = await this.io.list(this.opts.dir)
    const now = Date.now()
    for (const entry of entries) {
      if (!entry.name.endsWith('.log')) continue
      if (isLive(entry.name.slice(0, -'.log'.length))) continue
      if (now - entry.mtimeMs < this.opts.ttlMs) continue
      try {
        await this.io.remove(join(this.opts.dir, entry.name))
      } catch (error: unknown) {
        this.warn(`jobs: spool sweep could not remove ${entry.name}: ${String(error)}`)
      }
    }
  }

  /** Clear the cadence timer at service teardown; dirty buffers die with their writers. */
  dispose(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }
}

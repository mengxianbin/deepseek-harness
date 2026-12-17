/**
 * The durable spool file convention: one file per job under the user's `.dsh`
 * home, named by job id. It is the contract between the registry that writes a
 * job's output to disk (`@deepseek-ai/dsh-jobs-local`) and the tools that read
 * it back after a host restart (`@deepseek-ai/dsh-tool-jobs`) — both sides
 * derive the same path from this module, never from their own literals.
 * Host-side only: the client never touches spool files.
 * @module @deepseek-ai/dsh-jobs/spool
 */
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The directory holding one spool file per job (created lazily on first write).
 *
 * Test runs never touch the real home directory: vitest workers — and the child
 * processes they spawn — inherit `VITEST` and land in a scratch directory under
 * the OS tmpdir, which the machine reaps with the rest of tmp. Production reads
 * the user's `.dsh` home, so the writer and the reader always derive the same
 * path from this one function.
 */
export function jobSpoolDir(): string {
  if (process.env.VITEST !== undefined) return join(tmpdir(), 'dsh-job-spool-vitest')
  return join(homedir(), '.dsh', 'job-output')
}

/**
 * The spool file path for one job id. Job ids are `kind-uuidhex` brands — no
 * path separators, no traversal surface — so the id embeds safely in a name.
 * @param id - the job id the file belongs to.
 * @returns the absolute path of the job's spool file.
 */
export function jobSpoolPath(id: string): string {
  return join(jobSpoolDir(), `${id}.log`)
}

/**
 * Run serial browser owners before one bounded snapshot pool of the other projects
 * (scripts/web-snapshot-projects.ts).
 * `DSH_WEB_SNAPSHOT_SHARD=<index>/<count>` runs one weighted shard of the pool
 * (scripts/web-snapshot-sequencer.ts); the serial files, which rewrite the shared
 * build output, run only in the last shard so no other shard needs to wait for them.
 */
import { spawn } from 'node:child_process'
import { pnpmInvocation } from './pnpm-invocation.ts'
import {
  WEB_SNAPSHOT_POOL_PROJECTS,
  WEB_SNAPSHOT_SERIAL_FILES,
  WEB_SNAPSHOT_SERIAL_PROJECT,
  ownsWebSnapshotSerialFiles,
  parseWebSnapshotShard,
} from './web-snapshot-projects.ts'
import { PREBUILD_HINT, checkWebPrebuild, prebuildRoot } from './web-prebuild-check.ts'

/**
 * Pool size used when nothing asked for one.
 *
 * `run-gates` sets `DSH_WEB_SNAPSHOT_WORKERS` before it routes anything here,
 * so CI always arrives with an explicit count; a direct `pnpm run test:web:ci`
 * did not, and died at the validation below with `got undefined` — a missing
 * knob rather than a wrong one (test-key-builtin-red-1210 h12). A *present*
 * value is still validated as strictly as before: only the absent case falls
 * back, and the count stays small because a local run shares the workstation.
 */
const DEFAULT_WEB_SNAPSHOT_WORKERS = 4

const workerRaw = process.env.DSH_WEB_SNAPSHOT_WORKERS
const workers = workerRaw === undefined || workerRaw === ''
  ? DEFAULT_WEB_SNAPSHOT_WORKERS
  : Number.parseInt(workerRaw, 10)
if (!Number.isSafeInteger(workers) || workers < 1 || (workerRaw !== undefined && workerRaw !== '' && String(workers) !== workerRaw)) {
  throw new Error(`DSH_WEB_SNAPSHOT_WORKERS must be a positive integer, got ${JSON.stringify(workerRaw)}.`)
}
const shard = parseWebSnapshotShard(process.env.DSH_WEB_SNAPSHOT_SHARD)
const shardArgs = shard === undefined ? [] : [`--shard=${String(shard.index)}/${String(shard.count)}`]
// e2e-prebuild-check-1231：起跑前构建元数据核验（fail-loud，判据源 = q-ci-build-contract 甲）。
// 缺/旧 dist 元数据时设置版本行会被静默省略（settings-chrome 4 红同源）→ 报「先跑 pnpm run build」。
const prebuild = checkWebPrebuild(prebuildRoot())
if (!prebuild.ok) {
  console.error(`web prebuild check FAILED: ${prebuild.reason}`)
  console.error(`  → ${PREBUILD_HINT}`)
  process.exit(1)
}
const ownsSerialFiles = ownsWebSnapshotSerialFiles(shard)
const invocation = pnpmInvocation(['exec', 'vitest', 'run', '--config', 'vitest.web.config.ts'])
let serialStatus = 0
for (const file of ownsSerialFiles ? WEB_SNAPSHOT_SERIAL_FILES : []) {
  serialStatus = await run(invocation.command, [...invocation.args, `--project=${WEB_SNAPSHOT_SERIAL_PROJECT}`, file])
  if (serialStatus !== 0) break
}
if (serialStatus === 0) {
  process.exitCode = await run(invocation.command, [
    ...invocation.args,
    ...WEB_SNAPSHOT_POOL_PROJECTS.map(project => `--project=${project}`),
    '--fileParallelism',
    `--maxWorkers=${String(workers)}`,
    ...shardArgs,
  ])
} else {
  process.exitCode = serialStatus
}

function run(command: string, args: string[]): Promise<number> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', (exitCode, signalCode) => {
      if (signalCode !== null) {
        console.error(`web snapshots terminated by ${signalCode}`)
        resolveRun(1)
        return
      }
      resolveRun(exitCode ?? 1)
    })
  })
}

/** Compile the fixed npm DevTools sources locally and publish the complete static frontend. */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildFrontend } from './devtools/vite.ts'
import { DEVTOOLS_NPM_VERSION, DEVTOOLS_SOURCE_REVISION } from './devtools/source.ts'

let pending: Promise<{ files: number; bytes: number }> | undefined

/** Published-output freshness stamp next to `lib/devtools/` (artifacts-tsdown-split-1202). */
interface DevtoolsStamp {
  /** Digest over every local build input; a match keeps the published frontend. */
  readonly inputs: string
  readonly files: number
  readonly bytes: number
}

/**
 * Build lib/devtools without network access, retaining relative Worker and asset URLs.
 * When the input digest matches the freshness stamp beside a complete published
 * frontend, the rebuild is skipped: the frontend build is an immutable function of
 * the pinned npm sources plus the local integration scripts, so re-running it on
 * every artifacts build only re-derives identical bytes at a ~1.2 GB memory cost.
 * @returns Published file count and bytes, excluding the distribution manifest.
 */
export function buildDevtools(): Promise<{ files: number; bytes: number }> {
  pending ??= compile().finally(() => { pending = undefined })
  return pending
}

/** @returns True when the error is a missing file or directory. */
function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

/** @returns Every file below `prefix`, as repository-relative paths sorted by label. */
async function collectUnder(packageRoot: string, prefix: string): Promise<Array<[label: string, path: string]>> {
  const collected: Array<[label: string, path: string]> = []
  const walk = async (relative: string): Promise<void> => {
    for (const entry of await readdir(join(packageRoot, relative), { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`
      if (entry.isDirectory()) await walk(child)
      else collected.push([child, join(packageRoot, child)])
    }
  }
  await walk(prefix)
  return collected
}

/**
 * Digest every input that can change the published frontend: this script, the
 * DevTools integration scripts and assets, the package manifest pinning the npm
 * source package, and the workspace manifest pinning the build toolchain.
 * @returns Hex digest stable across machines and checkout locations.
 */
async function inputDigest(): Promise<string> {
  const packageRoot = fileURLToPath(new URL('../', import.meta.url))
  const inputs: Array<[label: string, path: string]> = [
    ['scripts/build-devtools.ts', join(packageRoot, 'scripts/build-devtools.ts')],
    ['package.json', join(packageRoot, 'package.json')],
    ['workspace-package.json', resolve(packageRoot, '../../../package.json')],
    ...await collectUnder(packageRoot, 'scripts/devtools'),
    ...await collectUnder(packageRoot, 'assets/devtools'),
  ]
  const hash = createHash('sha256')
  for (const [label, path] of inputs.sort(([left], [right]) => left.localeCompare(right))) {
    hash.update(label).update('\0').update(await readFile(path)).update('\0')
  }
  return hash.digest('hex')
}

/** @returns The stored stamp, or undefined when absent or malformed (both rebuild). */
async function readStamp(path: string): Promise<DevtoolsStamp | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<DevtoolsStamp>
    if (typeof parsed.inputs === 'string' && typeof parsed.files === 'number' && typeof parsed.bytes === 'number') {
      return { inputs: parsed.inputs, files: parsed.files, bytes: parsed.bytes }
    }
    return undefined
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

/** @returns Whether a complete published frontend (directory plus manifest) exists. */
async function isPublished(output: string): Promise<boolean> {
  try {
    return (await stat(output)).isDirectory() && (await stat(join(output, 'resource-manifest.json'))).isFile()
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

async function compile(): Promise<{ files: number; bytes: number }> {
  const lib = fileURLToPath(new URL('../lib/', import.meta.url))
  await mkdir(lib, { recursive: true })
  const stampPath = join(lib, 'devtools.stamp.json')
  const output = join(lib, 'devtools')
  const inputs = await inputDigest()
  const previous = await readStamp(stampPath)
  if (previous !== undefined && previous.inputs === inputs && await isPublished(output)) {
    console.log(`DevTools npm ${DEVTOOLS_NPM_VERSION}: inputs unchanged, kept ${previous.files} published files`)
    return { files: previous.files, bytes: previous.bytes }
  }
  const temporary = await mkdtemp(join(lib, 'devtools.build-'))
  try {
    await buildFrontend(temporary)
    const files: Array<{ path: string; bytes: number; sha256: string }> = []
    const walk = async (directory: string): Promise<void> => {
      for (const entry of await readdir(join(temporary, directory), { withFileTypes: true })) {
        const path = directory ? `${directory}/${entry.name}` : entry.name
        if (entry.isDirectory()) await walk(path)
        else {
          const bytes = await readFile(join(temporary, path))
          files.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
        }
      }
    }
    await walk('')
    const bytes = files.reduce((total, file) => total + file.bytes, 0)
    await writeFile(join(temporary, 'resource-manifest.json'), `${JSON.stringify({
      source: 'chrome-devtools-frontend', version: DEVTOOLS_NPM_VERSION, revision: DEVTOOLS_SOURCE_REVISION,
      builder: 'vite',
      files: files.sort((left, right) => left.path.localeCompare(right.path)),
    }, null, 2)}\n`)
    await rm(output, { recursive: true, force: true })
    await rename(temporary, output)
    // Written only after the rename: a crash in between leaves no stamp, and the
    // next build rebuilds instead of trusting a half-published frontend.
    await writeFile(stampPath, `${JSON.stringify({ inputs, files: files.length, bytes })}\n`)
    console.log(`DevTools npm ${DEVTOOLS_NPM_VERSION}: ${files.length} files, ${bytes} bytes`)
    return { files: files.length, bytes }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildDevtools()

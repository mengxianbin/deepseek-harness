import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { Rolldown, type UserConfig } from 'tsdown'
import { clientBundle } from '../tsdown.client.ts'

const bundle = clientBundle(import.meta.dirname, ['lib/types/index.js'], {
  clientBanner: fileName => fileName.endsWith('client.pdf.js') ? pdfLicenseBanner()
    : fileName.endsWith('client.excel.js') ? excelLicenseBanner() : undefined,
})
const require = createRequire(import.meta.url)
const workerSpecifier = 'pdfjs-dist/build/pdf.worker.min.mjs?raw'
const workerModule = '\0dsh-pdf-worker.mjs'

/**
 * Freshness stamp for a nested prebuild whose bytes are cached in the runtime
 * build cache (artifacts-treepeak-1219 二期; DevTools-stamp同型): the nested
 * excel/pdf bundling re-derives identical bytes on every client build at a
 * ~330 MB memory cost, so a matching input digest keeps the cached module text.
 */
interface NestedBuildStamp {
  /** Digest over every input that can change the cached bytes; a match keeps them. */
  readonly inputs: string
  readonly bytes: number
  /** The cached module text, returned verbatim on a stamp hit. */
  readonly code: string
}

/** Runtime build cache beside the workspace root, next to `.dsh-build/restart-stamp.json`. */
const buildCacheDir = resolve(import.meta.dirname, '../../../.dsh-build')

/** @returns True when the error is a missing file or directory. */
function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

/** @returns Every file below `prefix` as package-relative paths, sorted by label. */
function collectUnder(prefix: string): Array<[label: string, path: string]> {
  const collected: Array<[label: string, path: string]> = []
  const walk = (relative: string): void => {
    for (const entry of readdirSync(join(import.meta.dirname, relative), { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`
      if (entry.isDirectory()) walk(child)
      else collected.push([child, join(import.meta.dirname, child)])
    }
  }
  walk(prefix)
  return collected
}

/** @returns Hex digest over sorted label+content pairs, stable across checkout locations. */
function digestFiles(inputs: ReadonlyArray<readonly [label: string, path: string]>): string {
  const hash = createHash('sha256')
  for (const [label, path] of [...inputs].sort(([left], [right]) => left.localeCompare(right))) {
    hash.update(label).update('\0').update(readFileSync(path)).update('\0')
  }
  return hash.digest('hex')
}

/** @returns The stored stamp, or undefined when absent or malformed (both rebuild). */
function readStamp(path: string): NestedBuildStamp | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<NestedBuildStamp>
    if (typeof parsed.inputs === 'string' && typeof parsed.bytes === 'number' && typeof parsed.code === 'string') {
      return { inputs: parsed.inputs, bytes: parsed.bytes, code: parsed.code }
    }
    return undefined
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

/** Write the stamp only after the cached bytes are complete: a crash in between leaves no stamp and the next build rebuilds. */
function writeStamp(path: string, stamp: NestedBuildStamp): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(stamp)}\n`)
}

/** FortuneSheet omits its repository license from the npm payload. */
function excelLicenseBanner(): string {
  const fortune = readFileSync(join(import.meta.dirname, 'licenses/FortuneSheet.txt'), 'utf8')
  const excel = readFileSync(join(dirname(require.resolve('exceljs/package.json')), 'LICENSE'), 'utf8')
  const xml = readFileSync(join(dirname(dirname(require.resolve('fast-xml-parser'))), 'LICENSE'), 'utf8')
  const csv = readFileSync(join(dirname(require.resolve('papaparse/package.json')), 'LICENSE'), 'utf8')
  const zip = readFileSync(join(dirname(require.resolve('fflate/package.json')), 'LICENSE'), 'utf8')
  const xlsRoot = dirname(require.resolve('xlsx'))
  const xls = readdirSync(xlsRoot).filter(name => /^(LICENSE|NOTICE)(\.|$)/u.test(name)).sort()
    .map(name => readFileSync(join(xlsRoot, name), 'utf8')).join('\n')
  return ['//! Bundled spreadsheet license notices', ...`${fortune}\n${excel}\n${xml}\n${csv}\n${zip}\n${xls}`.trimEnd().split('\n').map(line => `// ${line}`)].join('\n')
}

/** License files for PDF.js and the data embedded beside its runtime. */
function pdfLicenseFiles(root: string): string[] {
  return ['LICENSE', ...['cmaps', 'standard_fonts', 'wasm'].flatMap(directory =>
    readdirSync(join(root, directory)).filter(name => name.startsWith('LICENSE')).sort()
      .map(name => `${directory}/${name}`),
  )]
}

/** Keep every bundled PDF.js license visible in the published client artifact. */
function pdfLicenseBanner(): string {
  const root = dirname(require.resolve('pdfjs-dist/package.json'))
  const notice = pdfLicenseFiles(root).map(name =>
    `${name}\n\n${readFileSync(join(root, name), 'utf8').trimEnd()}`,
  ).join('\n\n')
  return ['//! Bundled PDF.js license notices', ...notice.split('\n').map(line => `// ${line}`)].join('\n')
}

/** Keep font mappings and image decoders in the same artifact as their PDF.js runtime. */
function pdfAssets(): string {
  const root = dirname(require.resolve('pdfjs-dist/package.json'))
  const stampPath = join(buildCacheDir, 'pdf-assets-stamp.json')
  const inputs: Array<[label: string, path: string]> = [
    ['pdfjs-package.json', join(root, 'package.json')],
    ...['cmaps', 'standard_fonts', 'wasm'].flatMap(directory =>
      readdirSync(join(root, directory)).filter(name => !name.startsWith('LICENSE')).sort()
        .map(name => [`${directory}/${name}`, join(root, directory, name)] as [label: string, path: string])),
  ]
  const inputsDigest = digestFiles(inputs)
  const previous = readStamp(stampPath)
  if (previous !== undefined && previous.inputs === inputsDigest) {
    console.log(`document-preview pdf assets: inputs unchanged, kept ${previous.bytes} cached bytes`)
    return previous.code
  }
  const json = JSON.stringify(Object.fromEntries([
    ['cMapUrl', 'cmaps'], ['standardFontDataUrl', 'standard_fonts'], ['wasmUrl', 'wasm'],
  ].map(([kind, directory]) => [kind, Object.fromEntries(
    readdirSync(join(root, directory!)).filter(name => !name.startsWith('LICENSE')).sort()
      .map(name => [name, readFileSync(join(root, directory!, name)).toString('base64')]),
  )])))
  writeStamp(stampPath, { inputs: inputsDigest, bytes: json.length, code: json })
  return json
}

/** The dynamic client factory has no module URL from which to resolve a Worker file. */
const pdfWorker: NonNullable<UserConfig['plugins']> = [{
  name: 'dsh-pdf-worker-source',
  resolveId(source) {
    return source === workerSpecifier ? workerModule : null
  },
  load(id) {
    if (id !== workerModule) return null
    const path = require.resolve('pdfjs-dist/build/pdf.worker.min.mjs')
    this.addWatchFile(path)
    return `export default ${JSON.stringify(readFileSync(path, 'utf8'))};`
  },
}]

/** Embed a self-contained browser parser without giving it a loader-module dependency. */
const excelWorker: NonNullable<UserConfig['plugins']> = [{
  name: 'dsh-excel-worker-source',
  resolveId(source) { return source === './worker.ts?raw' ? '\0dsh-excel-worker-source' : null },
  async load(id) {
    if (id !== '\0dsh-excel-worker-source') return null
    const parent = this
    // Every input that can change the worker bytes: the plugin itself, the
    // manifests pinning the toolchain and dependency versions, and the whole
    // package source tree the worker imports from (over-approximate on purpose:
    // a stale cache would embed outdated parser code, an over-eager rebuild
    // only re-derives identical bytes).
    const inputList: Array<[label: string, path: string]> = [
      ['tsdown.config.ts', join(import.meta.dirname, 'tsdown.config.ts')],
      ['package.json', join(import.meta.dirname, 'package.json')],
      ['workspace-package.json', resolve(import.meta.dirname, '../../../package.json')],
      ['pnpm-lock.yaml', resolve(import.meta.dirname, '../../../pnpm-lock.yaml')],
      ...collectUnder('src'),
    ]
    for (const [, path] of inputList) this.addWatchFile(path)
    const inputs = digestFiles(inputList)
    const stampPath = join(buildCacheDir, 'excel-worker-stamp.json')
    const previous = readStamp(stampPath)
    if (previous !== undefined && previous.inputs === inputs) {
      console.log(`document-preview excel worker: inputs unchanged, kept ${previous.bytes} cached bytes`)
      this.addWatchFile(stampPath)
      return previous.code
    }
    const worker = await Rolldown.rolldown({
      input: join(import.meta.dirname, 'src/client/excel/worker.ts'), platform: 'browser',
      resolve: { mainFields: ['browser', 'module', 'main'], aliasFields: [['browser']] },
      transform: { define: { 'process.env.NODE_ENV': JSON.stringify('production') } },
      plugins: [{
        name: 'dsh-excel-worker-dependencies',
        async resolveId(source, importer) {
          // The outer build's license analysis must also see imports embedded in Worker text.
          if (importer?.startsWith(join(import.meta.dirname, 'src')) && !source.startsWith('.')) await parent.resolve(source, importer)
          return null
        },
      }],
    })
    try {
      const result = await worker.generate({ format: 'iife', minify: true })
      const chunk = result.output[0]
      if (chunk?.type !== 'chunk') throw new Error('Excel parser did not emit a JavaScript chunk')
      for (const path of Object.keys(chunk.modules)) this.addWatchFile(path)
      const code = `export default ${JSON.stringify(chunk.code)};`
      // Written only after a complete generate: a crash in between leaves no
      // stamp and the next build rebuilds instead of trusting partial bytes.
      writeStamp(stampPath, { inputs, bytes: chunk.code.length, code })
      return code
    } finally { await worker.close() }
  },
}]

export default (options: Parameters<typeof bundle>[0]): UserConfig[] => {
  const configs = bundle(options)
  const rawUnit = options.env?.DSH_TSDOWN_UNIT
  let selected = configs
  if (rawUnit !== undefined) {
    const unit = String(rawUnit)
    if (unit !== 'lib' && unit !== 'client') {
      throw new Error(`tsdown: --env.DSH_TSDOWN_UNIT must be lib or client, received ${unit}`)
    }
    // Split batches build one config half each (artifacts-treepeak-1219): the
    // client half carries the nested excel/pdf bundling, the lib half the node
    // entry — neither batch inherits the other's peak. Filtering before the
    // mapping below keeps the lib half from evaluating client-only work.
    selected = configs.filter(config => (config.name?.endsWith('/client') === true) === (unit === 'client'))
    if (selected.length === 0) throw new Error(`tsdown: --env.DSH_TSDOWN_UNIT ${unit} matched no config of the document-preview package`)
  }
  return selected.map(config =>
    config.name?.endsWith('/client') === true ? {
      ...config,
      inputOptions: {
        ...config.inputOptions,
        resolve: { ...config.inputOptions?.resolve, mainFields: ['browser', 'module', 'main'], aliasFields: [['browser']] },
      },
      plugins: [config.plugins, pdfWorker, excelWorker],
      define: { ...config.define, __DSH_PDFJS_ASSETS__: pdfAssets() },
    } : config,
  )
}

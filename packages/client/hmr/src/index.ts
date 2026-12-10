/**
 * Host transport for Web client graph changes and rebuilt bundles. One interval
 * stat-polls every graph row's client bundle (polling by design: network mounts
 * deliver no inotify events) and reports changes through
 * `clientModules.rebuilt(id)`; the `pluginEvents` Remote stream delivers graph,
 * rebuild, and synced configuration changes to the browser half (src/client/).
 * The Web composition mounts this transport for live graph updates;
 * a development rebuild watcher also supplies bundle changes.
 */
import { promises } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
// Type import carries the clientModules Context merge.
import type { ClientArtifactBaseline } from '@deepseek-ai/dsh-client-modules'
import { PluginEvents } from './plugin-events.ts'

export type * from './types.ts'

/** Cordis plugin name. */
export const name = 'client-hmr'

/** Required service: the client graph. */
export const inject = ['clientModules']

/** Plugin config, validated by the same-named schemastery schema. */
export interface Config {
  /** Bundle stat-poll interval in milliseconds (default 500, the build-side watcher's polling default). */
  pollIntervalMs?: number
}

export const Config: z<Config> = z.object({
  pollIntervalMs: z.number().step(1).min(1).default(500),
})

type WatchedBundleStat = Omit<ClientArtifactBaseline, 'path'>

type WatchedBundle = {
  -readonly [K in keyof ClientArtifactBaseline]: ClientArtifactBaseline[K]
} & { dirty: boolean }

/** Snapshot the executable bundle metadata that drives reloads. */
async function bundleStat(path: string): Promise<WatchedBundleStat> {
  const bundle = await promises.stat(path)
  return { mtimeMs: bundle.mtimeMs, ctimeMs: bundle.ctimeMs, size: bundle.size }
}

/** Whether the executable bundle metadata is unchanged since its last publication. */
function sameBundleStat(left: WatchedBundleStat, right: WatchedBundleStat): boolean {
  return left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
    && left.size === right.size
}

/**
 * Mount bundle watches and the plugin-events Remote service.
 * @param ctx - host plugin context carrying clientModules and webServer.
 * @param config - validated {@link Config}.
 */
export function apply(ctx: Context, config: Config): void {
  // schemastery's .default() guarantees the field is set after validation.
  const pollIntervalMs = config.pollIntervalMs as number

  // --- bundle watch: one HMR-owned stat poll ------------------------------
  const watched = new Map<string, WatchedBundle>()

  const publish = (id: string, watch: WatchedBundle, current: WatchedBundleStat): void => {
    try {
      ctx.clientModules.rebuilt(id)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        watch.dirty = true
        return
      }
      ctx.logger.warn(error)
    }
    watch.mtimeMs = current.mtimeMs
    watch.ctimeMs = current.ctimeMs
    watch.size = current.size
    watch.dirty = false
  }

  const watchRow = (id: string, baseline: ClientArtifactBaseline): void => {
    const watch: WatchedBundle = { ...baseline, dirty: false }
    watched.set(id, watch)
    // The stat yields to the loop; the watch-set check after each await keeps
    // the sync installation semantics (a removal or disposal landing while the
    // read is in flight owns the entry now).
    void (async () => {
      let current: WatchedBundleStat
      try {
        current = await bundleStat(baseline.path)
      } catch (error) {
        if (watched.get(id) !== watch) return
        watch.dirty = true
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') ctx.logger.warn(error)
        return
      }
      if (watched.get(id) !== watch) return
      // The module host captured its baseline before reading the bytes in the
      // startup batch. Only a mismatch crosses into generation publication.
      if (!sameBundleStat(current, watch)) publish(id, watch, current)
    })().catch((error: unknown) => { ctx.logger.warn(error) })
  }

  // The sync poll serialized itself by blocking the loop, so one round never
  // interleaved with another or with syncWatches. The async poll keeps that
  // serialization explicitly: a tick arriving mid-round only arms a trailing
  // rerun, and the watch-set check after each await drops reads whose row was
  // removed, replaced, or disposed while the stat was in flight.
  let pollRunning = false
  let pollPending = false
  const pollWatches = async (): Promise<void> => {
    if (pollRunning) {
      pollPending = true
      return
    }
    pollRunning = true
    try {
      for (const [id, watch] of watched) {
        let current: WatchedBundleStat
        try {
          current = await bundleStat(watch.path)
        } catch (error) {
          if (watched.get(id) !== watch) continue
          watch.dirty = true
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') ctx.logger.warn(error)
          continue
        }
        if (watched.get(id) !== watch) continue
        if (!watch.dirty && sameBundleStat(current, watch)) continue
        // Stat-before-publication preserves a detectable older baseline for
        // writes that land during the read. The preset stamps the entry after
        // sibling chunks, so a completed build supplies the final stat change.
        publish(id, watch, current)
      }
    } finally {
      pollRunning = false
      if (pollPending) {
        pollPending = false
        void pollWatches().catch((error: unknown) => { ctx.logger.warn(error) })
      }
    }
  }

  // Diff the watch set against the current graph: drop watches for removed
  // rows (or rows whose bundle path moved), add watches for new rows.
  const syncWatches = (): void => {
    const rows = new Map<string, ClientArtifactBaseline>()
    for (const row of ctx.clientModules.graph().entries) {
      const watch = ctx.clientModules.artifactBaseline(row.id)
      if (watch !== undefined) rows.set(row.id, watch)
    }
    for (const [id, watch] of watched) {
      if (rows.get(id)?.path === watch.path) continue
      watched.delete(id)
    }
    for (const [id, watch] of rows) {
      if (!watched.has(id)) watchRow(id, watch)
    }
  }

  ctx.effect(() => {
    // Initial sync covers rows already in the graph; the subscription covers
    // rows arriving later (boot-window activations, including this plugin's
    // own row; bootstrap revisions also reach page diagnostics).
    syncWatches()
    const unsubscribe = ctx.clientModules.onGraphChanged(syncWatches)
    const timer = setInterval(() => {
      void pollWatches().catch((error: unknown) => { ctx.logger.warn(error) })
    }, pollIntervalMs)
    timer.unref()
    return () => {
      unsubscribe()
      clearInterval(timer)
      watched.clear()
    }
  }, 'client-hmr: bundle watches')

  ctx.plugin(PluginEvents)
}

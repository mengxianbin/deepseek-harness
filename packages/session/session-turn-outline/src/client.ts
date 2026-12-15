/**
 * Client-namespace projection of the turn-outline domain: the package's types
 * outlet plus the one pure reader a browser view needs to number an ask card.
 * Client code imports ONLY the client namespace (repo discipline), so
 * `./client` projects the same single-source content `./types` serves to
 * host consumers — zero duplication.
 *
 * @module @deepseek-ai/dsh-session-turn-outline/client
 */

import type { TurnOutlineEntry } from './types.ts'

export type * from './types.ts'

/** Where an ask card's printed number comes from: its Turn, and its place in it. */
export interface AskCardOrdinal {
  /** The Turn that issued the ask (the `turn/start` number). */
  readonly turn: number
  /** 1-based position of that call among the Turn's issued asks. */
  readonly ordinal: number
}

/**
 * The number an ask card prints, or `undefined` when the outline holds no
 * record of the call (a log older than this field, a turn never started, or a
 * cap that stopped the ladder). Looked up by `callId`, so the number follows
 * the card through compaction: the surface is replaced, the log — the
 * projection's single source — is not.
 *
 * @param entries - served `turnOutline` entries, any order.
 * @param callId - the ask's own tool call id.
 * @returns the within-Turn ordinal, or `undefined` when it cannot be derived.
 */
export function askCardOrdinal(
  entries: readonly TurnOutlineEntry[],
  callId: string,
): AskCardOrdinal | undefined {
  for (let at = entries.length - 1; at >= 0; at -= 1) {
    const entry = entries[at]
    if (entry === undefined) continue
    // A host still serving a pre-5 projection hands over entries without this
    // field (the reader and the fold ship in different processes, so the two
    // sides can be one build apart). The number is then underivable — the
    // documented "no record of the call" case — and the row that prints it
    // must degrade to no number rather than crash out of the transcript.
    const issued = (entry as Partial<TurnOutlineEntry>).issuedAsks ?? []
    const index = issued.findIndex(issuedAsk => issuedAsk.callId === callId)
    if (index >= 0) return { turn: entry.turn, ordinal: index + 1 }
  }
  return undefined
}

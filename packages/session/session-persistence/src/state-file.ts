/**
 * Per-session overwritable sidecar state — `<sessionDir>/state.json`.
 *
 * The event-sourced log stays append-only; mutable session state lives in
 * this file instead: one whole-file atomic replacement per write, never a
 * second copy beside the log. The session directory is the file's home, so
 * the directory's lifecycle carries the state file with it.
 *
 * Absence is a normal read result: a session written before this file
 * existed reads as `undefined` and its state comes from the transcript
 * fold. The schema is strict: this build reads and writes
 * {@link SESSION_STATE_VERSION}, refuses an unknown version fail-closed,
 * and refuses unknown fields so any field change bumps the version instead
 * of silently diverging. Writers serialize per session themselves; each
 * write replaces the whole file, so interleaved writers lose updates —
 * atomicity is per file, not per field.
 *
 * @module @deepseek-ai/dsh-session-persistence/state-file
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import {
  SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
} from './errors.ts'

/** Filesystem name of the state file inside one session directory. */
export const SESSION_STATE_FILENAME = 'state.json'

/** State-file schema version this build reads and writes. */
export const SESSION_STATE_VERSION = 1

/** One session's sidecar state: a versioned envelope carrying session fields. */
export interface SessionStateFile {
  /** Schema version of this record; {@link SESSION_STATE_VERSION} for this build. */
  readonly version: number
  /** Session extensions in the `SessionHeader.extensions` value shape. */
  readonly extensions?: Readonly<Record<string, string>>
  /**
   * Write-position token for the RPC answer (ext-migration-audit-1226 B).
   * Sidecar writes no longer append a `session/extensions` event, so `rev`
   * continues the transcript's event-seq line: the first sidecar write takes
   * the session's next event position and each later write adds one, keeping
   * `session/updateExtensions`' `seq` answer monotonic across the carrier
   * change. Absent until the first write.
   */
  readonly rev?: number
}

/**
 * Whether a value is a plain object whose values are all strings.
 * @param value - the parsed or supplied value.
 * @returns true when every own enumerable value is a string.
 */
function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.values(value).every(item => typeof item === 'string')
}

/**
 * Whether a value is a non-null, non-array object.
 * @param value - the parsed value.
 * @returns true for JSON objects.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The state record's fields outside the declared envelope.
 * @param record - the state record's own fields.
 * @returns every key this schema does not declare, in key order.
 */
function unknownStateFields(record: Record<string, unknown>): string[] {
  return Object.keys(record).filter(key => key !== 'version' && key !== 'extensions' && key !== 'rev')
}

/**
 * Absolute path of the state file inside one session directory.
 * @param sessionDirectory - the session's directory (its `sessionDir`).
 * @returns the state file path.
 */
export function sessionStatePath(sessionDirectory: string): string {
  return join(sessionDirectory, SESSION_STATE_FILENAME)
}

/**
 * Read one session directory's state file without creating anything.
 * @param sessionDirectory - the session's directory (its `sessionDir`).
 * @returns the parsed and frozen state, or `undefined` when no state file exists.
 * @throws {SessionFormatUnsupportedError} when the file carries a state version this build does not read.
 * @throws {SessionPersistenceCorruptionError} when the file is not valid JSON or fails the schema.
 */
export async function readSessionState(sessionDirectory: string): Promise<SessionStateFile | undefined> {
  const path = sessionStatePath(sessionDirectory)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error: unknown) {
    throw new SessionPersistenceCorruptionError(`session state file "${path}" is not valid JSON`, { cause: error })
  }
  if (!isRecord(parsed)) {
    throw new SessionPersistenceCorruptionError(`session state file "${path}" is not a JSON object`, {})
  }
  if (parsed.version !== SESSION_STATE_VERSION) {
    if (typeof parsed.version !== 'number') {
      throw new SessionPersistenceCorruptionError(
        `session state file "${path}" has a non-numeric state version`,
        {},
      )
    }
    throw new SessionFormatUnsupportedError(
      parsed.version > SESSION_STATE_VERSION
        ? `session state file "${path}" uses state version v${parsed.version}, but this harness reads only v${SESSION_STATE_VERSION}: it was written by a newer harness — upgrade the harness to read it`
        : `session state file "${path}" uses state version v${parsed.version}, older than the supported v${SESSION_STATE_VERSION}, and this build ships no upgrade path for it`,
      { kind: 'state', path },
    )
  }
  const unknown = unknownStateFields(parsed)
  if (unknown.length > 0) {
    throw new SessionPersistenceCorruptionError(
      `session state file "${path}" has unknown field(s): ${unknown.join(', ')}`,
      {},
    )
  }
  let extensions: Record<string, string> | undefined
  if (Object.hasOwn(parsed, 'extensions')) {
    const value: unknown = parsed.extensions
    if (!isStringRecord(value)) {
      throw new SessionPersistenceCorruptionError(
        `session state file "${path}" has an extensions field that is not a string record`,
        {},
      )
    }
    extensions = Object.freeze({ ...value })
  }
  let rev: number | undefined
  if (Object.hasOwn(parsed, 'rev')) {
    const value: unknown = parsed.rev
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new SessionPersistenceCorruptionError(
        `session state file "${path}" has a rev field that is not a non-negative safe integer`,
        {},
      )
    }
    rev = value
  }
  const result: {
    version: number
    extensions?: Readonly<Record<string, string>>
    rev?: number
  } = { version: SESSION_STATE_VERSION }
  if (extensions !== undefined) result.extensions = extensions
  if (rev !== undefined) result.rev = rev
  return Object.freeze(result)
}

/**
 * Replace one session directory's state file in one atomic step, creating
 * the session directory when it is absent.
 * @param sessionDirectory - the session's directory (its `sessionDir`).
 * @param state - the complete next state; it must carry {@link SESSION_STATE_VERSION}.
 * @throws {TypeError} when `state` fails the schema or is not losslessly JSON-serializable.
 */
export async function writeSessionState(sessionDirectory: string, state: SessionStateFile): Promise<void> {
  // Detach first: the schema checks and the serialized bytes must read the
  // same record, or a state whose accessors change between reads could pass
  // validation and persist different content (materializeAppendBatch's rule).
  const snapshot = snapshotJsonValue(state)
  if (snapshot === undefined) {
    throw new TypeError('session state must be losslessly JSON-serializable')
  }
  const record: Record<string, unknown> = { ...snapshot }
  if (record.version !== SESSION_STATE_VERSION) {
    throw new TypeError(
      `session state has state version ${String(record.version)} (this build writes v${SESSION_STATE_VERSION})`,
    )
  }
  const unknown = unknownStateFields(record)
  if (unknown.length > 0) {
    throw new TypeError(`session state has unknown field(s): ${unknown.join(', ')}`)
  }
  if (Object.hasOwn(record, 'extensions') && !isStringRecord(record.extensions)) {
    throw new TypeError('session state has an extensions field that is not a string record')
  }
  if (Object.hasOwn(record, 'rev')) {
    const value: unknown = record.rev
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new TypeError('session state has a rev field that is not a non-negative safe integer')
    }
  }
  const text = JSON.stringify(snapshot, undefined, 2) + '\n'
  await writeFileAtomic(sessionStatePath(sessionDirectory), text, { mode: 0o600, dirMode: 0o700 })
}

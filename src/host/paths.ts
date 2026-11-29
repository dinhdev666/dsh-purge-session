/**
 * DSH Purge Session — the on-disk contract.
 *
 * Every path the purge touches is derived here, and nowhere else: the Harness
 * home, the project directory of a working directory, the session directory of
 * one identity, and the projection-cache directory. Keeping the derivation in
 * one module is what makes the two rules below checkable at a glance.
 *
 * ## The encoding is the shipped backend's, copied on purpose
 *
 * A profile-installed bundle cannot resolve `@deepseek-ai/*`, so
 * `dsh-session-persistence-jsonl`'s `projectKey` and `encodeSegment` cannot be
 * imported — they are reproduced here. If the backend's encoding ever changes,
 * this file must change with it.
 *
 * ## A path is a candidate, never the answer
 *
 * A session directory is named after the `cwd` its log recorded, and that
 * recorded `cwd` can differ from the project directory the artifact actually
 * sits in (a session that moved, a project key that changed). So the purge
 * scans the sessions root for every directory named after the id instead of
 * trusting one derived path: an `rm` on the wrong path succeeds silently and
 * the purge would report success while the log survives.
 */

import { readdir, stat } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Expand a leading `~` against the operating-system home, exactly like the
 * shipped `dsh-home-paths` (`expandHomePath`): macOS and Linux users commonly
 * configure `DSH_HOME=~/somewhere`, which must not become a path relative to
 * the process working directory.
 */
function expandHomePath(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/**
 * Harness home directory, honouring `DSH_HOME` exactly like the shipped
 * `dsh-home-paths` package: the environment override wins, otherwise
 * `<os home>/.dsh`. `homedir()` is used rather than a per-platform environment
 * variable so the derivation is identical on macOS, Linux and Windows.
 */
export function dshHome(...segments: string[]): string {
  const configured = process.env.DSH_HOME
  const home = configured === undefined || configured === ''
    ? join(homedir(), '.dsh')
    : resolve(expandHomePath(configured))
  return join(home, ...segments)
}

/**
 * Whether one code unit survives both encodings unchanged.
 *
 * `encodeSegment` and `projectKey` are the two halves of the shipped backend's
 * naming, and they agree on the readable set: `[A-Za-z0-9._-]`, plus the rule
 * that `~` itself is never readable (it introduces an escape). Holding the
 * predicate once is what keeps the two derivations from drifting apart.
 */
function isReadable(ch: string): boolean {
  return ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)
}

/**
 * Encode one path segment the way the shipped JSONL backend does: every code
 * unit outside `[A-Za-z0-9._-]` becomes `~XXXX` (uppercase hex, four digits).
 * The escape is injective, so the mapping round-trips; `.` and `..` are
 * escaped explicitly so the segment can never traverse.
 */
export function encodeSegment(raw: string): string {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string
    if (isReadable(ch)) {
      out += ch
      continue
    }
    out += '~' + raw.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/**
 * Decode one on-disk session segment back to its raw identity.
 *
 * The inverse of {@link encodeSegment}: `~XXXX` returns to the code unit it
 * escaped. Anything else is literal, so an unescaped name round-trips.
 */
export function decodeSegment(encoded: string): string {
  if (encoded === '~002E') return '.'
  if (encoded === '~002E~002E') return '..'
  return encoded.replace(/~([0-9A-Fa-f]{4})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
}

/**
 * The project directory name for one working directory, matching the shipped
 * `projectKey`: readable characters are kept, separators collapse to one dash,
 * and other code units become `~XXXX`.
 */
export function projectKey(cwd: string): string {
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const ch = cwd[i] as string
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (isReadable(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + cwd.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/** The directory holding one session's log files. */
export function sessionDir(root: string, cwd: string | undefined, id: string): string {
  const project = cwd === undefined ? '_no-cwd' : projectKey(cwd)
  return join(root, project, encodeSegment(id))
}

/**
 * Every spelling one session identity may be stored under.
 *
 * DSH mints top-level sessions as `session-<uuid>` and subagent sessions as a
 * bare UUID, so the two forms never collide. Older profiles, and plugins that
 * built a path from the displayed id, wrote either spelling; the projection
 * checkpoint and the log scan are therefore tried for both. The exact
 * requested id always comes first.
 *
 * @param id - the requested session identity.
 * @returns distinct candidate identities, requested id first.
 */
export function sessionIdVariants(id: string): string[] {
  const variants = [id]
  if (id.startsWith('session-')) {
    const bare = id.slice('session-'.length)
    if (bare.length > 0) variants.push(bare)
  } else {
    variants.push(`session-${id}`)
  }
  return variants
}

/**
 * The projection-cache directory holding one checkpoint document per session.
 *
 * `@deepseek-ai/dsh-session-projection-cache` opens the `session_projcache`
 * domain with `layout: 'per-record'` and one `sessions` table, and
 * `@deepseek-ai/dsh-storage-json` writes a `per-record` unit as
 * `<root>/<table>/<key>.json`. Those two facts pin this path.
 */
export function projectionRoot(): string {
  return dshHome('storages', 'session_projcache', 'sessions')
}

/**
 * The sub-directories of one directory, as absolute paths.
 *
 * An unreadable directory answers `[]` rather than throwing: every caller uses
 * this to enumerate candidates, and a profile that never wrote the directory is
 * not a failure. The caller decides what an empty listing means.
 *
 * @param dir - absolute directory to enumerate.
 * @returns the directory entries, in directory order.
 */
export async function listDirectories(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name))
  } catch {
    return []
  }
}

/** The human-navigable project directories under the sessions root. */
export async function listProjectDirectories(root: string): Promise<string[]> {
  // An absent root means no sessions at all; every other I/O fault surfaces
  // from the deletion attempt below instead of being swallowed here.
  return listDirectories(root)
}

/** One JSON document found in a storage directory. */
export interface JsonDocument {
  /** Base name, including the `.json` extension. */
  readonly name: string
  /** Absolute path. */
  readonly file: string
  /** `stat` result, or `undefined` when the entry could not be stated. */
  readonly stats: Stats | undefined
}

/**
 * Every `.json` document directly inside one storage directory.
 *
 * Both readers of the projection cache need the same listing — the purge to
 * find one session's checkpoint, the orphan sweep to age every checkpoint — and
 * both must treat an unreadable directory as "nothing here" rather than as a
 * failure: a profile that never wrote a checkpoint is not an error.
 *
 * @param root - absolute storage directory.
 * @returns the documents, in directory order.
 */
export async function listJsonDocuments(root: string): Promise<JsonDocument[]> {
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return []
  }
  const documents: JsonDocument[] = []
  for (const name of entries) {
    if (!name.endsWith('.json')) continue
    const file = join(root, name)
    const stats = await statOrNull(file)
    documents.push({ name, file, stats })
  }
  return documents
}

/** `stat` one path, answering `undefined` instead of throwing. */
async function statOrNull(file: string): Promise<Stats | undefined> {
  try {
    return await stat(file)
  } catch {
    return undefined
  }
}
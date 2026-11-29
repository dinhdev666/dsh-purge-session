/**
 * DSH Purge Session — the on-disk artifacts of one session.
 *
 * Two things are durable per session and both must go: the log directory the
 * JSONL backend writes, and the derived projection checkpoint the cache keeps.
 * Everything here removes those for a session whose identity is already known;
 * the repair sweep for checkpoints whose session is gone lives in `sweep.ts`.
 *
 * ## A path is a candidate, never the answer
 *
 * A session directory is named after the `cwd` its log recorded, and that
 * recorded `cwd` can differ from the project directory the artifact actually
 * sits in (a session that moved, a project key that changed). So the log is
 * found by scanning the sessions root for every directory named after the id,
 * plus the header-derived candidate: an `rm` on the wrong path succeeds
 * silently, and the purge would report success while the log survives.
 *
 * ## The sweep repeats
 *
 * The store's dispose-time drain appends buffered events through the still-open
 * write handle, so a directory removed a moment too early is re-created by that
 * drain. Each pass re-checks every candidate and the loop stops as soon as a
 * pass finds nothing left, so the common case costs one pass and a late drain
 * costs one more.
 */

import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  dshHome,
  encodeSegment,
  listJsonDocuments,
  listProjectDirectories,
  projectKey,
  projectionRoot,
  sessionDir,
  sessionIdVariants,
} from './paths.js'
import { projectionCacheService } from './services.js'
import { DRAIN_SETTLE_MS, sleep } from './wait.js'
import { errorMessage } from './errors.js'

/** How many times the purge re-sweeps for a log directory a late drain re-created. */
const SWEEP_ATTEMPTS = 3

/**
 * Every on-disk directory that belongs to one session.
 *
 * The session id encodes injectively (`encodeSegment`), so a session's own
 * segment is identical in every project directory; only the project directory
 * varies with the recorded `cwd`. The scan therefore finds the log even when
 * the header cannot be read or records a `cwd` whose `projectKey` disagrees
 * with the directory the artifact was actually written under, which would make
 * a header-derived path a silent no-op (`rm` with `force` tolerates an absent
 * path). The JSONL backend discovers sessions by scanning the filesystem too,
 * so removing the directory removes the session from `list()` and `stat()`.
 *
 * @param header - resolved session header, when one could be read.
 * @param variants - candidate identities.
 * @returns the candidate directories, in discovery order.
 */
export async function sessionLogCandidates(header: DshSessionHeader | undefined, variants: string[]): Promise<string[]> {
  const root = dshHome('sessions')
  const candidates = new Set<string>()
  if (header !== undefined) {
    const headerId = typeof header.id === 'string' && header.id.length > 0 ? header.id : undefined
    for (const id of sessionIdVariants(headerId ?? (variants[0] as string))) candidates.add(sessionDir(root, header.cwd, id))
  }
  const projects = await listProjectDirectories(root)
  for (const variant of variants) {
    const segment = encodeSegment(variant)
    for (const project of projects) candidates.add(join(project, segment))
  }
  return [...candidates]
}

/** How one candidate directory removal resolved. */
type RemoveOutcome = 'removed' | 'absent' | 'failed'

/**
 * Remove one candidate session directory when it is present.
 *
 * @param dir - absolute candidate path.
 * @returns `'removed'`, `'absent'`, or `'failed'`.
 */
async function removeDirectory(dir: string): Promise<RemoveOutcome> {
  const present = await stat(dir).then((entry) => entry.isDirectory(), () => false)
  if (!present) return 'absent'
  try {
    await rm(dir, { recursive: true, force: true })
  } catch {
    return 'failed'
  }
  return 'removed'
}

/** What one pass over the candidate directories found. */
export interface LogSweep {
  /** Directories this pass removed. */
  removed: string[]
  /** Directories this pass could not remove. */
  failures: string[]
  /** Whether anything was removed, so the caller knows to sweep again. */
  found: boolean
}

/**
 * One pass over every candidate directory of one session.
 *
 * @param candidates - absolute candidate paths.
 * @returns what this pass removed, what it could not remove, and whether it removed anything.
 */
export async function sweepSessionLog(candidates: string[]): Promise<LogSweep> {
  const removed: string[] = []
  const failures: string[] = []
  let found = false
  for (const dir of candidates) {
    const outcome = await removeDirectory(dir)
    if (outcome === 'removed') {
      found = true
      if (!removed.includes(dir)) removed.push(dir)
    } else if (outcome === 'failed') {
      failures.push(dir)
    }
  }
  return { removed, failures, found }
}

/**
 * Delete every on-disk directory that belongs to one session.
 *
 * @param id - Session identity, for the failure message.
 * @param header - resolved session header, when one could be read.
 * @param variants - candidate identities.
 * @returns the removed directories, in discovery order.
 */
export async function deleteSessionLog(
  id: string,
  header: DshSessionHeader | undefined,
  variants: string[],
): Promise<string[]> {
  const candidates = await sessionLogCandidates(header, variants)
  const removed: string[] = []
  const failures: string[] = []
  for (let attempt = 0; attempt < SWEEP_ATTEMPTS; attempt++) {
    const sweep = await sweepSessionLog(candidates)
    for (const dir of sweep.removed) if (!removed.includes(dir)) removed.push(dir)
    failures.push(...sweep.failures)
    if (!sweep.found) break
    // Give the dispose-time drain a moment to land before the final check.
    if (attempt < SWEEP_ATTEMPTS - 1) await sleep(DRAIN_SETTLE_MS)
  }
  if (failures.length > 0) {
    throw new Error(`could not remove every session directory for "${id}": ${failures.join('; ')}`)
  }
  return removed
}

/**
 * Every checkpoint file in the cache directory that belongs to one session.
 *
 * The scan also catches the transitional `--<id>--` spelling an older plugin
 * generation left behind, so a purge cleans it too.
 *
 * @param variants - candidate identities.
 * @returns absolute file paths, in directory order.
 */
async function checkpointFiles(variants: string[]): Promise<string[]> {
  const segments = new Set<string>()
  for (const variant of variants) {
    segments.add(`${encodeSegment(variant)}.json`)
    segments.add(`${encodeSegment(projectKey(variant))}.json`)
  }
  const documents = await listJsonDocuments(projectionRoot())
  return documents
    .filter((document) => segments.has(document.name) && document.stats?.isFile() === true)
    .map((document) => document.file)
}

/**
 * Delete the session's derived projection-cache checkpoint.
 *
 * The cache is a fold shortcut, never an authority, so a leftover row is inert
 * — but it holds a copy of the folded conversation text, the title, and the
 * turn outline, so a complete purge removes it. The checkpoint is dropped
 * through the storage domain that owns it, which is the only way that clears
 * the in-memory table and the file together: deleting the file alone leaves
 * the row resident, and the cache re-publishes it on the next checkpoint
 * (`turn/end`, session creation, or the throttle) or on the session's disposal.
 *
 * The file path is the fallback for a profile where the domain is not
 * reachable. It is not built from the id alone: the directory is scanned for
 * every `<segment>.json` whose decoded name matches the id, because a
 * checkpoint may have been written under a different spelling of the same
 * identity (a bare UUID and its `session-`-prefixed form are the two DSH
 * mints) and a purged session must not leave either behind.
 *
 * @param ctx - Host context.
 * @param variants - candidate identities.
 * @returns whether at least one checkpoint row or file was present and removed.
 */
export async function deleteProjectionCheckpoint(ctx: DshContext, variants: string[]): Promise<boolean> {
  let removed = false
  const table = projectionCacheService(ctx)?.table
  if (table !== undefined && typeof table.delete === 'function') {
    for (const variant of variants) {
      try {
        if (await table.delete(variant) === true) removed = true
      } catch (error) {
        ctx.logger?.warn?.(`dsh-purge-session: could not drop the projection checkpoint for "${variant}": ${errorMessage(error)}`)
      }
    }
  }
  for (const file of await checkpointFiles(variants)) {
    try {
      // `rm` with `force` succeeds for an absent file, so presence was
      // established by the scan: the report distinguishes "removed" from "was
      // not there", and the caller uses that to tell a real purge from an
      // unknown id.
      await rm(file, { force: true })
      removed = true
    } catch (error) {
      ctx.logger?.warn?.(`dsh-purge-session: could not remove the projection checkpoint file "${file}": ${errorMessage(error)}`)
    }
  }
  return removed
}

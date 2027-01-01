/**
 * DSH Purge Session — the durable session log.
 *
 * The JSONL backend stores one directory per session, named after the recorded
 * working directory and the encoded session identity. Everything here finds and
 * removes those directories for a session whose identity is already known; the
 * derived projection checkpoint lives in `checkpoints.ts`, and the repair sweep
 * for checkpoints whose session is gone lives in `sweep.ts`.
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
 * drain. Each pass re-checks every candidate; success requires one complete
 * pass that neither removes nor fails on anything. A pass that removed
 * something or hit a transient error is followed by a bounded settle and
 * another pass, and a final verification pass catches a late re-creation.
 * Failures from earlier passes are not sticky: only the final state matters.
 */

import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  dshHome,
  encodeSegment,
  listDirectories,
  sessionDir,
  sessionIdVariants,
} from './paths.js'
import { errorMessage } from './errors.js'
import { drainSettleMs, sleep } from './wait.js'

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
  const projects = await listDirectories(root)
  for (const variant of variants) {
    const segment = encodeSegment(variant)
    for (const project of projects) candidates.add(join(project, segment))
  }
  return [...candidates]
}

/**
 * The candidate directories that actually exist on disk right now.
 *
 * The preview reports this list without removing anything. A missing path is
 * simply absent; any other filesystem error is rethrown so an unreadable root
 * is not reported as "no log".
 */
export async function existingSessionLogDirectories(
  header: DshSessionHeader | undefined,
  variants: string[],
): Promise<string[]> {
  const present: string[] = []
  for (const dir of await sessionLogCandidates(header, variants)) {
    try {
      if ((await stat(dir)).isDirectory()) present.push(dir)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    }
  }
  return present
}

/** How one candidate directory removal resolved. */
type RemoveOutcome = 'removed' | 'absent' | { error: string }

/**
 * Remove one candidate session directory when it is present.
 *
 * @param dir - absolute candidate path.
 * @returns `'removed'`, `'absent'`, or the failure reason.
 */
async function removeDirectory(dir: string): Promise<RemoveOutcome> {
  let present: boolean
  try {
    present = (await stat(dir)).isDirectory()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent'
    return { error: errorMessage(error) }
  }
  if (!present) return 'absent'
  try {
    await rm(dir, { recursive: true, force: true })
  } catch (error) {
    return { error: errorMessage(error) }
  }
  return 'removed'
}

/** What one pass over the candidate directories found. */
interface LogSweep {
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
  const removed = new Set<string>()
  const failures: string[] = []
  let found = false
  for (const dir of candidates) {
    const outcome = await removeDirectory(dir)
    if (outcome === 'removed') {
      found = true
      removed.add(dir)
    } else if (typeof outcome === 'object') {
      failures.push(`${dir}: ${outcome.error}`)
    }
  }
  return { removed: [...removed], failures, found }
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
  const removed = new Set<string>()
  const addRemoved = (directories: string[]): void => {
    for (const dir of directories) removed.add(dir)
  }
  // Success requires one complete pass that finds nothing left. A pass that
  // removed something, or failed to, is followed by a settle and another pass;
  // this both retries transient failures and catches a directory a late drain
  // re-created.
  for (let attempt = 0; attempt < SWEEP_ATTEMPTS; attempt++) {
    const sweep = await sweepSessionLog(candidates)
    addRemoved(sweep.removed)
    if (sweep.removed.length === 0 && sweep.failures.length === 0) return [...removed]
    // Give the dispose-time drain a moment to land before the next check.
    await sleep(drainSettleMs())
  }
  const verification = await sweepSessionLog(candidates)
  addRemoved(verification.removed)
  if (verification.failures.length > 0) {
    throw new Error(`could not remove every session directory for "${id}": ${verification.failures.join('; ')}`)
  }
  if (verification.removed.length > 0) {
    throw new Error(`session directories for "${id}" were re-created after the final sweep: ${verification.removed.join('; ')}`)
  }
  return [...removed]
}

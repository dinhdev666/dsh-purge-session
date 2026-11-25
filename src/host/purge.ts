/**
 * DSH Purge Session — the deletion itself.
 *
 * ## Why the order below is load-bearing
 *
 * A session owns more than its log directory. The shipped Session store keeps
 * it resident, and two independent services write to disk when that store
 * detaches it:
 *
 *   - `@deepseek-ai/dsh-session-persistence-jsonl` drains its buffered live
 *     events on the `session/disposed` edge (`install()`, the
 *     `session/disposed` listener), which appends to the session log and so
 *     re-creates the directory this purge removes;
 *   - `@deepseek-ai/dsh-session-projection-cache` writes a durable checkpoint
 *     on the same edge (`installWritePath()`, the `session/disposed` listener)
 *     and then marks the session clean — that checkpoint is a copy of the
 *     folded conversation, including title and turn text.
 *
 * Removing the files without detaching the session therefore leaves both
 * artifacts behind: the log comes back on the next drain, and the checkpoint
 * is rewritten after the purge deleted it. And while the session stays
 * resident, `dsh-session-query`'s `listSessions()` keeps returning it, so it
 * reappears in a reloaded window.
 *
 * So the purge stops the session's work, flushes it, detaches it from the
 * store (which is what makes the Harness announce `api-session/removed` on its
 * own), drops the derived checkpoint through its owning storage domain, and
 * only then removes the log — re-sweeping for a directory a late drain may
 * have re-created. The workspace accounting is detached last, so a failed
 * removal cannot leave a half-deleted session re-grouped under "Ungrouped".
 *
 * ## A session is the root of a tree
 *
 * The family is resolved first (see `lineage.ts`), the root's work is stopped
 * second — the shipped `workspace/session-stop` waterfall already cancels
 * running descendants — and only then is each descendant removed deepest-first,
 * each through the same single-session purge, before the root itself. Only
 * `origin === 'subagent'` counts as a child: a fork keeps its source id in
 * `parentSession` but is a conversation of its own, and deleting it would
 * remove work nobody asked to delete.
 */

import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { collectDescendants, headerOf } from './lineage.js'
import {
  decodeSegment,
  dshHome,
  encodeSegment,
  listJsonDocuments,
  listProjectDirectories,
  projectKey,
  projectionRoot,
  sessionDir,
  sessionIdVariants,
} from './paths.js'
import {
  agentsService,
  liveEntry,
  projectionCacheService,
  sessionPersistenceService,
  sessionsService,
  terminalsService,
  workspaceRegistryService,
} from './services.js'

/** How long the purge waits for a cancelled turn to go idle before deleting anyway. */
const IDLE_TIMEOUT_MS = 15_000

/** How long the purge waits for the store's dispose-time drain to settle. */
const DRAIN_SETTLE_MS = 250

/** How many times the purge re-sweeps for a log directory a late drain re-created. */
const SWEEP_ATTEMPTS = 3

/** How one descendant of the requested session resolved. */
export interface DescendantPurge {
  id: string
  /** Edge distance from the requested session; a direct child is `1`. */
  depth: number
  ok: boolean
  directories: string[]
  error?: string
}

/** What one successful purge removed. */
export interface PurgeReport {
  sessionId: string
  directories: string[]
  checkpointRemoved: boolean
  detached: boolean
  detachedAgents: number
  terminalsClosed: number
  /** The subagent sessions removed with the requested one, deepest first. */
  descendants: DescendantPurge[]
  /** True when the requested session itself had no trace left (children did). */
  alreadyAbsent: boolean
}

/** One descendant the preview would remove, before anything is touched. */
export interface DescendantPreview {
  id: string
  depth: number
}

/** What a preview found below one session. */
export interface PreviewReport {
  sessionId: string
  descendants: DescendantPreview[]
  total: number
}

/** What one orphan sweep found and removed. */
export interface OrphanSweepReport {
  orphans: string[]
  removed: string[]
  kept: string[]
  dryRun: boolean
}

/** Raised when a purge found no trace of the requested session anywhere. */
export class SessionNotFoundError extends Error {
  /** Stable marker for callers that must distinguish "already gone". */
  readonly code = 'SESSION_NOT_FOUND'

  /** @param id - the requested Session identity. */
  constructor(id: string) {
    super(`session "${id}" does not exist`)
    this.name = 'SessionNotFoundError'
  }
}

/** A promise that settles after `ms`, keeping the event loop alive until it does. */
function sleep(ms: number): Promise<void> {
  return new Promise<void>((settle) => { setTimeout(settle, ms) })
}

/**
 * Resolve `work` unless it takes longer than `ms`.
 *
 * A stuck driver, a wedged writer, or an idle callback that never fires must
 * not turn a delete into a hang: every wait in this purge is bounded and a
 * timeout only costs a re-sweep, never the deletion itself.
 *
 * The deadline timer is deliberately NOT `unref`'d: a purge may be the only
 * work the process has in flight, and an unref'd timer would let the event loop
 * drain and the process exit in the middle of a deletion that had already
 * decided to proceed.
 */
async function bounded<T>(work: Promise<T> | T, ms: number): Promise<T | undefined> {
  // The Node and DOM `setTimeout` declarations disagree on the handle type, and
  // this bundle compiles with both libraries loaded, so the handle is held
  // opaquely rather than named as either one.
  let timer: unknown
  try {
    return await Promise.race([
      Promise.resolve(work),
      new Promise<undefined>((settle) => { timer = setTimeout(settle, ms) }),
    ])
  } finally {
    clearTimeout(timer as Parameters<typeof clearTimeout>[0])
  }
}

/**
 * Resolve the session header, preferring the live session and falling back to
 * the durable log. Returns `undefined` when the session is unknown.
 */
async function readHeader(ctx: DshContext, variants: string[]): Promise<DshSessionHeader | undefined> {
  const { session } = liveEntry(ctx, variants)
  if (session?.header !== undefined) return session.header
  const persistence = sessionPersistenceService(ctx)
  if (persistence === undefined) return undefined
  for (const variant of variants) {
    try {
      const handle = await persistence.open(variant, 'read')
      try {
        if (handle.header !== undefined) return handle.header
      } finally {
        await handle.close()
      }
    } catch {
      // Try the next spelling; only a complete miss is reported as unknown.
    }
  }
  return undefined
}

/** Cancel the session's running turn, the way the shipped `workspace/session-stop` provider does. */
function cancelAgent(ctx: DshContext, id: string): DshAgent | undefined {
  const agents = agentsService(ctx)
  const agent = agents?.get(id)
  if (agent === undefined) return undefined
  try {
    if (agent.status === 'running') {
      // `disposed` is the delete-semantics cancellation: a reference plugin uses
      // it because it also suppresses the re-wake a `user` cancel can still
      // schedule. A host whose cancel only accepts the documented `user` kind
      // rejects the first call, so the documented spelling is the fallback.
      try {
        agent.cancel?.({ kind: 'disposed' })
      } catch {
        agent.cancel?.({ kind: 'user' })
      }
    }
  } catch {
    // The agent may already be settling; the delete proceeds either way.
  }
  return agent
}

/**
 * Stop the session's running work: its turn, its subagents, its background
 * jobs and its scheduled reminders.
 *
 * `workspace/session-stop` is the shipped waterfall for exactly this — every
 * provider (agent, subagent, jobs, schedule) subscribes to it. The archive
 * registry dispatches it as part of `archiveSession({ stopActivity: true })`,
 * which is the documented way to reach it, but an already-archived session
 * short-circuits that call before dispatching, so the waterfall is also
 * dispatched directly. That is what removes the session's scheduled tasks,
 * which would otherwise stay armed against a session that no longer exists.
 *
 * @param ctx - Host context.
 * @param id - Session identity whose work stops.
 * @param variants - candidate identities, for the agent lookup.
 */
async function stopSessionWork(ctx: DshContext, id: string, variants: string[]): Promise<void> {
  let agent: DshAgent | undefined
  for (const variant of variants) {
    agent = cancelAgent(ctx, variant)
    if (agent !== undefined) break
  }
  if (agent?.whenIdle !== undefined) {
    try {
      await bounded(agent.whenIdle(), IDLE_TIMEOUT_MS)
    } catch {
      // A turn that refuses to settle is deleted anyway; the log is removed
      // below regardless of what the driver was doing.
    }
  }

  const registry = workspaceRegistryService(ctx)
  if (registry !== undefined) {
    try {
      // Archiving is used only as the stop mechanism; the archive entry is
      // removed again by `clearRegistrySets` further down.
      await bounded(registry.archiveSession(id, { stopActivity: true }), IDLE_TIMEOUT_MS)
    } catch {
      // A session with nothing running refuses the archive; that is not a
      // failure of the purge itself.
    }
  }

  // An archived session short-circuits `archiveSession` before it dispatches
  // the stop waterfall, so dispatch it directly as well. Providers contain
  // their own failures; this catch only guards a rethrowing dispatcher.
  try {
    await bounded(ctx.parallel?.('workspace/session-stop', { sessionId: id }), IDLE_TIMEOUT_MS)
  } catch {
    // A provider that refuses to stop is logged by the registry, not fatal here.
  }
}

/**
 * Close every terminal the session's agent owns.
 *
 * A PTY session is owned by its Agent, not by the Session log, and the shipped
 * terminal service only reaps an owner's sessions when that owner is released.
 * A terminal left behind keeps a shell (and its scrollback) alive for a session
 * that no longer exists, so the purge closes them explicitly — before the agent
 * entry is detached, while the owner is still resolvable.
 *
 * @param ctx - Host context.
 * @param variants - candidate identities, for the agent lookup.
 * @returns the number of terminals closed.
 */
async function closeTerminals(ctx: DshContext, variants: string[]): Promise<number> {
  const terminals = terminalsService(ctx)
  if (terminals === undefined) return 0
  const agents = agentsService(ctx)
  if (agents === undefined) return 0
  let closed = 0
  for (const variant of variants) {
    const owner: unknown = agents.get(variant)
    if (owner === undefined) continue
    let snapshots: DshTerminalSnapshot[]
    try {
      snapshots = terminals.list(owner)
    } catch {
      continue
    }
    for (const snapshot of snapshots ?? []) {
      const terminalId = snapshot?.id ?? snapshot?.terminalId
      if (terminalId === undefined) continue
      try {
        await bounded(terminals.kill(owner, terminalId, 'session deleted'), IDLE_TIMEOUT_MS)
        closed += 1
      } catch (error) {
        ctx.logger?.warn?.(`dsh-purge-session: could not close terminal "${terminalId}": ${String(error)}`)
      }
    }
  }
  return closed
}

/**
 * Remove the session's live agent-registry entry.
 *
 * The agent registry is keyed by session id and outlives the Session store
 * entry: `ctx.agents.get(id)` keeps answering for a session whose log this
 * purge removed, and `dsh-api-session-controller` republishes availability from
 * `agent/created`, `agent/status` and `agent/disposed`. Its `detachEntered` is
 * the same teardown pair the Session store uses, and emitting `agent/disposed`
 * is also what closes an owner's terminals in the shipped terminal service.
 *
 * @param ctx - Host context.
 * @param variants - candidate identities.
 * @returns how many agent entries were removed.
 */
function detachLiveAgents(ctx: DshContext, variants: string[]): number {
  const agents = agentsService(ctx)
  const store = agents?.store
  if (agents === undefined || store === undefined) return 0
  let detached = 0
  for (const variant of variants) {
    const entry = store.get(variant)
    if (entry === undefined) continue
    try {
      if (typeof agents.detachEntered === 'function') agents.detachEntered(entry)
      else store.delete(variant)
      detached += 1
    } catch (error) {
      ctx.logger?.warn?.(`dsh-purge-session: could not detach the live agent "${variant}": ${String(error)}`)
    }
  }
  return detached
}

/**
 * Detach the session from the live store and flush what it had buffered.
 *
 * Flushing first drains the pending writes while the session is still alive,
 * so the dispose-time drain has nothing left to append after the log directory
 * is removed. `detachEntered` is the store's own teardown path: it removes the
 * entry, drops the attachment, and emits `session/disposed`, which is what
 * `dsh-api-session-controller` turns into the `api-session/removed` broadcast
 * every attached window applies. Without it the session stays resident,
 * `dsh-session-query`'s `listSessions()` keeps merging it into the Session
 * list, and a reload brings the purged row back.
 *
 * @param ctx - Host context.
 * @param variants - candidate identities.
 * @returns whether a live session was detached.
 */
async function detachLiveSession(ctx: DshContext, variants: string[]): Promise<boolean> {
  const { sessions, store, key, entry, session } = liveEntry(ctx, variants)
  if (sessions === undefined) return false
  if (entry === undefined && session === undefined) return false
  if (session !== undefined && typeof sessions.flush === 'function') {
    try {
      await bounded(sessions.flush(session), IDLE_TIMEOUT_MS)
    } catch {
      // The deletion removes the log either way.
    }
  }
  try {
    if (entry !== undefined && typeof sessions.detachEntered === 'function') {
      sessions.detachEntered(entry)
      return true
    }
    if (store !== undefined && key !== undefined) {
      // Fallback for a store whose teardown method was renamed: drop the entry
      // and its attachment so no flush can re-materialize the session.
      store.delete(key)
      if (entry?.session !== undefined) sessions.attachments?.delete(entry.session)
      return true
    }
  } catch (error) {
    ctx.logger?.warn?.(`dsh-purge-session: could not detach the live session: ${String(error)}`)
  }
  return false
}

/** Drop the session from every workspace that accounts for it. */
async function detachFromWorkspaces(ctx: DshContext, variants: string[]): Promise<number> {
  const registry = workspaceRegistryService(ctx)
  if (registry === undefined) return 0
  let detached = 0
  for (const workspace of registry.list()) {
    const ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
    const present = variants.filter((variant) => ids.includes(variant))
    if (present.length === 0) continue
    for (const variant of present) {
      try {
        await workspace.detachSession(variant)
        detached += 1
      } catch (error) {
        ctx.logger?.warn?.(`dsh-purge-session: could not detach session "${variant}" from workspace "${workspace.id}": ${String(error)}`)
      }
    }
  }
  return detached
}

/**
 * Remove the session from the registry-global archive and pin sets, and from
 * the registry's private header index.
 *
 * The archive set is where the purge's own stop mechanism put the id, and the
 * header index is the in-memory listing `sessionKnown()` consults. Dropping
 * the header is best-effort — those maps are not a public API — but a stale
 * header there is exactly what keeps a departed session resolvable.
 */
async function clearRegistrySets(ctx: DshContext, variants: string[]): Promise<void> {
  const registry = workspaceRegistryService(ctx)
  if (registry === undefined) return
  for (const variant of variants) {
    try {
      await registry.unarchiveSession(variant)
    } catch { /* removing an absent id is a no-op */ }
    try {
      await registry.unpinSession(variant)
    } catch { /* removing an absent id is a no-op */ }
  }
  for (const variant of variants) {
    try { registry.headers?.delete(variant) } catch { /* private index, best effort */ }
    try { registry.sessionPaths?.delete(variant) } catch { /* private index, best effort */ }
  }
}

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
async function sessionLogCandidates(header: DshSessionHeader | undefined, variants: string[]): Promise<string[]> {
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
async function sweepSessionLog(candidates: string[]): Promise<LogSweep> {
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
 * The sweep repeats: the store's dispose-time drain appends buffered events
 * through the still-open write handle, so a directory removed a moment too
 * early is re-created by that drain. Each pass re-checks every candidate and
 * the loop stops as soon as a pass finds nothing left, so the common case
 * costs one pass and a late drain costs one more.
 *
 * @param id - Session identity, for the failure message.
 * @param header - resolved session header, when one could be read.
 * @param variants - candidate identities.
 * @returns the removed directories, in discovery order.
 */
async function deleteSessionLog(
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
async function deleteProjectionCheckpoint(ctx: DshContext, variants: string[]): Promise<boolean> {
  let removed = false
  const cache = projectionCacheService(ctx)
  const table = cache?.table
  if (table !== undefined && typeof table.delete === 'function') {
    for (const variant of variants) {
      try {
        if (await table.delete(variant) === true) removed = true
      } catch (error) {
        ctx.logger?.warn?.(`dsh-purge-session: could not drop the projection checkpoint for "${variant}": ${String(error)}`)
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
      ctx.logger?.warn?.(`dsh-purge-session: could not remove the projection checkpoint file "${file}": ${String(error)}`)
    }
  }
  return removed
}

/**
 * Remove one session and nothing else.
 *
 * A session that no longer exists on disk is not an error: the caller may still
 * list it (a browser row outliving the artifact), so every durable trace is
 * removed and the purge reports success. Only a request that matched nothing at
 * all raises {@link SessionNotFoundError}.
 *
 * @param ctx - Host context carrying the Harness services.
 * @param id - Session identity to remove.
 * @returns a report describing what was removed.
 */
async function purgeOne(ctx: DshContext, id: string): Promise<PurgeReport> {
  const requested = sessionIdVariants(id)
  const header = await readHeader(ctx, requested)
  // The header is the authority on the session's own id, so its spelling is
  // added to the candidate set: a prefix mismatch between the caller's id and
  // the stored one must not leave the artifact behind.
  const variants = typeof header?.id === 'string' && header.id.length > 0
    ? [...new Set([...requested, ...sessionIdVariants(header.id)])]
    : requested

  await stopSessionWork(ctx, id, variants)
  const terminalsClosed = await closeTerminals(ctx, variants)
  const detachedAgents = detachLiveAgents(ctx, variants)
  const detached = await detachLiveSession(ctx, variants)
  let checkpointRemoved = await deleteProjectionCheckpoint(ctx, variants)
  const directories = await deleteSessionLog(id, header, variants)
  // The dispose path is asynchronous (the persistence writer drains on the
  // `session/disposed` edge), so give it one bounded settle and sweep again:
  // anything it re-created after the first pass goes now.
  if (detached) {
    await sleep(DRAIN_SETTLE_MS)
    const sweep = await sweepSessionLog(await sessionLogCandidates(header, variants))
    for (const dir of sweep.removed) if (!directories.includes(dir)) directories.push(dir)
    // The dispose-time cache checkpoint wrote its row from the live session; it
    // has just landed, so the row is dropped again after the settle.
    if (await deleteProjectionCheckpoint(ctx, variants)) checkpointRemoved = true
  }
  // Only once the log is confirmed gone is the workspace accounting touched, so
  // a failed removal cannot leave a half-deleted session detached from its
  // group and re-grouped under "Ungrouped".
  const detachedWorkspaces = await detachFromWorkspaces(ctx, variants)
  await clearRegistrySets(ctx, variants)

  if (header === undefined && directories.length === 0 && detachedWorkspaces === 0
    && !checkpointRemoved && !detached && detachedAgents === 0) {
    throw new SessionNotFoundError(id)
  }
  // A store that never held the session (an already-purged id, or one the Host
  // does not have resident) still needs the removal announced, so every window
  // drops a stale row. A detached session already announced it itself.
  if (!detached) announceRemoval(ctx, id)
  return {
    sessionId: id,
    directories,
    checkpointRemoved,
    detached,
    detachedAgents,
    terminalsClosed,
    descendants: [],
    alreadyAbsent: false,
  }
}

/**
 * Remove one session and every subagent session below it.
 *
 * A subagent is a Session of its own — its own log directory, its own live
 * entries, its own projection checkpoint — linked to its parent only by the
 * durable `parentSession` header field. Removing one id therefore leaves the
 * whole subtree behind, and because the Session list is disk ∪ memory those
 * children keep showing up under a parent that no longer exists.
 *
 * The family is resolved first ({@link collectDescendants}), the root's work is
 * stopped second — the shipped `workspace/session-stop` waterfall cancels
 * running descendants with their parent — and only then is each descendant
 * removed deepest-first through {@link purgeOne}, before the root itself. A
 * descendant that cannot be removed is reported and does not abort the root:
 * the session the user clicked is the one that must go.
 *
 * @param ctx - Host context carrying the Harness services.
 * @param id - Session identity to remove.
 * @returns a report describing what was removed, descendants included.
 */
export async function purgeSession(ctx: DshContext, id: string): Promise<PurgeReport> {
  if (typeof id !== 'string' || id.length === 0) {
    throw new TypeError('purge requires a non-empty sessionId')
  }
  const roots = sessionIdVariants(id)
  const descendants = await collectDescendants(ctx, roots)

  // Stop the root before touching its children: a running parent can spawn more
  // of them, and the shipped waterfall is what cancels the ones already running.
  if (descendants.length > 0) await stopSessionWork(ctx, id, roots)

  const removed: DescendantPurge[] = []
  for (const descendant of descendants) {
    try {
      const report = await purgeOne(ctx, descendant.id)
      removed.push({ id: descendant.id, depth: descendant.depth, ok: true, directories: report.directories })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`dsh-purge-session: could not remove the subagent session "${descendant.id}": ${message}`)
      removed.push({ id: descendant.id, depth: descendant.depth, ok: false, directories: [], error: message })
    }
  }

  let root: PurgeReport
  try {
    root = await purgeOne(ctx, id)
  } catch (error) {
    // The root may be gone while its children were not (an earlier partial
    // purge): the children were still real residue and are now removed, so the
    // request succeeded. Only a family with nothing left at all is not found.
    if (!(error instanceof SessionNotFoundError) || removed.length === 0) throw error
    return {
      sessionId: id,
      directories: [],
      checkpointRemoved: false,
      detached: false,
      detachedAgents: 0,
      terminalsClosed: 0,
      descendants: removed,
      alreadyAbsent: true,
    }
  }
  return { ...root, descendants: removed, alreadyAbsent: false }
}

/**
 * Report what a purge would remove, without removing anything.
 *
 * The browser needs this before it asks for confirmation: the dialog must say
 * that the session's subagent sessions go with it, and how many there are.
 *
 * @param ctx - Host context carrying the Harness services.
 * @param id - Session identity to inspect.
 * @returns the descendants that a purge of `id` would take.
 */
export async function previewPurge(ctx: DshContext, id: string): Promise<PreviewReport> {
  if (typeof id !== 'string' || id.length === 0) {
    throw new TypeError('preview requires a non-empty sessionId')
  }
  const descendants = await collectDescendants(ctx, sessionIdVariants(id))
  return {
    sessionId: id,
    descendants: descendants.map((entry) => ({ id: entry.id, depth: entry.depth })),
    total: descendants.length,
  }
}

/**
 * Announce the removal on the Host event bus.
 *
 * `api-session/removed` is one of the forwarded Remote events
 * (`dsh-api-remotes/src/remote-events.ts`), so every attached browser drops the
 * row through `sessions.handleSessionRemoved`. Without this the sidebar keeps a
 * departed row: the workspace detach this purge performs re-groups it under
 * "Ungrouped", and a second attempt then reports a failure because the log is
 * already gone.
 *
 * The shipped `dsh-api-session-controller` emits this itself when a session is
 * disposed, so this is only used for a session that had no live entry to
 * dispose.
 *
 * @param ctx - Host context.
 * @param id - the removed Session identity.
 */
function announceRemoval(ctx: DshContext, id: string): void {
  try {
    ctx.emit?.('api-session/removed', id)
  } catch (error) {
    ctx.logger?.warn?.(`dsh-purge-session: could not announce removal of "${id}": ${String(error)}`)
  }
}

/**
 * Every session identity that still has a log directory on disk, as encoded
 * segments, so the orphan sweep can tell a live session from a leftover.
 *
 * @param ctx - Host context, for the persistence listing when it is available.
 * @returns the encoded session segments found under the sessions root.
 */
async function knownSessionSegments(ctx: DshContext): Promise<Set<string>> {
  const found = new Set<string>()
  for (const project of await listProjectDirectories(dshHome('sessions'))) {
    let entries
    try {
      entries = await readdir(project, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) found.add(entry.name)
    }
  }
  // A persistence backend that lists without touching this layout is a second
  // witness; an unreachable one simply adds nothing.
  try {
    const persistence = sessionPersistenceService(ctx)
    for (const snapshot of await persistence?.list() ?? []) {
      const header = headerOf(snapshot)
      if (header !== undefined) found.add(encodeSegment(header.id))
    }
  } catch {
    // A failing listing must not make the sweep delete more, only less.
  }
  return found
}

/**
 * Delete every projection checkpoint whose session no longer exists.
 *
 * The purge above keeps the cache in step from now on, but checkpoints written
 * by an earlier purge — one that removed the log without dropping the row —
 * survive it, and each one still holds a copy of a deleted conversation. The
 * sweep is the repair for that already-existing residue.
 *
 * It is deliberately conservative, because the checkpoint is the only durable
 * record of a session's title and folded state and the cache is an authority
 * for nothing else:
 *
 *   - a checkpoint whose session is still live in this Host is kept, even when
 *     its log directory has not been materialized yet;
 *   - a checkpoint newer than `minAgeMs` is kept, so a session created moments
 *     ago is never mistaken for an orphan;
 *   - an id is only removed when no project directory holds its log.
 *
 * @param ctx - Host context, for the live-session and persistence lookups.
 * @param options - `minAgeMs` overrides the age guard; `dryRun` reports only.
 * @returns the orphaned checkpoint ids, and the ids that were removed.
 */
export async function sweepOrphanedCheckpoints(
  ctx: DshContext,
  options: { minAgeMs?: number; dryRun?: boolean } = {},
): Promise<OrphanSweepReport> {
  const minAgeMs = typeof options.minAgeMs === 'number' ? options.minAgeMs : 24 * 60 * 60 * 1000
  const dryRun = options.dryRun === true
  const root = projectionRoot()
  const sessions = sessionsService(ctx)
  const known = await knownSessionSegments(ctx)
  const orphans: string[] = []
  const removed: string[] = []
  const kept: string[] = []
  const now = Date.now()
  for (const { name, file, stats } of await listJsonDocuments(root)) {
    if (stats === undefined || !stats.isFile()) continue
    const id = decodeSegment(name.slice(0, -'.json'.length))
    if (now - stats.mtimeMs < minAgeMs) continue
    if (known.has(encodeSegment(id))) continue
    if (sessionIdVariants(id).some((variant) => sessions?.get(variant) !== undefined)) {
      kept.push(id)
      continue
    }
    orphans.push(id)
    if (dryRun) continue
    try {
      const cache = projectionCacheService(ctx)
      await cache?.table?.delete(id)
      await rm(file, { force: true })
      removed.push(id)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-purge-session: could not remove the orphaned checkpoint "${id}": ${String(error)}`)
    }
  }
  return { orphans, removed, kept, dryRun }
}
/**
 * DSH Purge Session — Host half.
 *
 * Permanently removes one session: its durable log, its live in-memory store
 * entries, its workspace accounting, its archive/pin registry entries, and its
 * derived projection checkpoint. The browser half calls the exact Fetch route
 * this plugin registers; an agent calls the `purge_session` tool.
 *
 * The bundle imports no DeepSeek Harness package: a profile-installed bundle
 * cannot resolve `@deepseek-ai/*` (the profile's node_modules holds only the
 * profile's own bundles), so every Harness service is reached through the
 * Cordis context this plugin is handed. The shapes of those services are
 * declared in `dsh.d.ts`.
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
 * have re-created.
 *
 * ## A session is the root of a tree
 *
 * A subagent is a Session of its own: its own log directory, its own live
 * entries, its own projection checkpoint. It is linked to its parent only by
 * the durable `SessionHeader.parentSession` field, so a purge that walks one id
 * leaves every child behind — and the Session list is disk ∪ memory, so those
 * children keep appearing in the sidebar under a parent that no longer exists.
 *
 * The purge therefore resolves the whole family first (see
 * {@link collectDescendants}), stops the root's work — the shipped
 * `workspace/session-stop` waterfall already cancels running descendants — and
 * then removes the descendants deepest-first, each through the same single
 * session purge, before it removes the root. Only `origin === 'subagent'`
 * counts as a child: a fork keeps its source id in `parentSession` but is a
 * conversation of its own, and deleting it would remove work nobody asked to
 * delete.
 */

import { readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** Exact route below `/api` that serves one purge request. */
export const PURGE_PATH = '/api/dsh-purge-session/purge'

/** Browser-relative form of {@link PURGE_PATH}; the page resolves it against its document base. */
export const PURGE_ROUTE = PURGE_PATH.slice(1)

/** Exact route below `/api` that answers what a purge would remove. */
export const PREVIEW_PATH = '/api/dsh-purge-session/preview'

/** Browser-relative form of {@link PREVIEW_PATH}. */
export const PREVIEW_ROUTE = PREVIEW_PATH.slice(1)

/** How long the purge waits for a cancelled turn to go idle before deleting anyway. */
const IDLE_TIMEOUT_MS = 15_000

/** How long the purge waits for the store's dispose-time drain to settle. */
const DRAIN_SETTLE_MS = 250

/** How many times the purge re-sweeps for a log directory a late drain re-created. */
const SWEEP_ATTEMPTS = 3

/**
 * How deep the descendant walk goes. A real delegation tree is shallow; the cap
 * only exists so a hand-edited `parentSession` chain cannot walk forever.
 */
const MAX_DESCENDANT_DEPTH = 32

/** One JSON value the route answers with. */
interface PurgeAnswer {
  ok: boolean
  sessionId?: string
  alreadyAbsent?: boolean
  error?: string
  directories?: string[]
  checkpointRemoved?: boolean
  detached?: boolean
  detachedAgents?: number
  terminalsClosed?: number
  /**
   * The subagent sessions the request covered. A purge reports one row per
   * descendant with `ok`/`directories`; a preview reports the same ids with
   * their depth and nothing else, because nothing was touched.
   */
  descendants?: { id: string; depth: number; ok?: boolean; directories?: string[]; error?: string }[]
}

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

/** The live store record for one session, once located. */
interface LiveSession {
  sessions: DshSessionsService | undefined
  store: Map<string, DshSessionEntry> | undefined
  key: string | undefined
  entry: DshSessionEntry | undefined
  session: DshSession | undefined
}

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
function dshHome(...segments: string[]): string {
  const configured = process.env.DSH_HOME
  const home = configured === undefined || configured === ''
    ? join(homedir(), '.dsh')
    : resolve(expandHomePath(configured))
  return join(home, ...segments)
}

/**
 * Encode one path segment the way the shipped JSONL backend does: every code
 * unit outside `[A-Za-z0-9._-]` becomes `~XXXX` (uppercase hex, four digits).
 * The escape is injective, so the mapping round-trips; `.` and `..` are
 * escaped explicitly so the segment can never traverse.
 */
function encodeSegment(raw: string): string {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch
      continue
    }
    out += '~' + raw.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/**
 * The project directory name for one working directory, matching the shipped
 * `projectKey`: readable characters are kept, separators collapse to one dash,
 * and other code units become `~XXXX`.
 */
function projectKey(cwd: string): string {
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const ch = cwd[i] as string
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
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
function sessionDir(root: string, cwd: string | undefined, id: string): string {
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
function sessionIdVariants(id: string): string[] {
  const variants = [id]
  if (id.startsWith('session-')) {
    const bare = id.slice('session-'.length)
    if (bare.length > 0) variants.push(bare)
  } else {
    variants.push(`session-${id}`)
  }
  return variants
}

/** One session found below the requested one, with the depth it was found at. */
interface DescendantRef {
  id: string
  depth: number
}

/**
 * Read one session header out of either shape a Host hands back.
 *
 * `SessionPersistence.list()` answers with snapshots (`{ header, revision }`)
 * while `SessionStore.list()` answers with live Sessions; a Host may also be
 * old enough to return bare headers. Accepting all three keeps the lineage walk
 * working across releases instead of silently finding no children at all.
 *
 * @param value - one listed entry, in any of those shapes.
 * @returns the header, or `undefined` when the entry carries no usable id.
 */
function headerOf(value: unknown): DshSessionHeader | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { header?: unknown }
  const candidate = (record.header ?? value) as Partial<DshSessionHeader>
  return typeof candidate.id === 'string' && candidate.id.length > 0
    ? candidate as DshSessionHeader
    : undefined
}

/**
 * Every session header the Host can see, deduplicated by id.
 *
 * Three sources are unioned because each one is blind somewhere: the
 * persistence listing sees durable sessions (including subagent children whose
 * parent is already gone), the live store sees resident sessions whose header
 * may not be flushed yet, and `sessionQuery` sees what the Session list is
 * built from. A source that is missing or throws contributes nothing — the
 * purge must not fail because one optional service is absent.
 *
 * @param ctx - Host context carrying the Harness services.
 * @returns the headers, in first-seen order.
 */
async function knownSessionHeaders(ctx: DshContext): Promise<DshSessionHeader[]> {
  const byId = new Map<string, DshSessionHeader>()
  const add = (value: unknown): void => {
    const header = headerOf(value)
    if (header !== undefined && !byId.has(header.id)) byId.set(header.id, header)
  }
  try {
    const persistence = ctx.get('sessionPersistence') as DshSessionPersistenceService | undefined
    for (const snapshot of await (persistence?.list() ?? [])) add(snapshot)
  } catch { /* an unreadable backend contributes no lineage */ }
  try {
    const sessions = sessionsService(ctx)
    for (const session of sessions?.list() ?? []) add(session)
  } catch { /* a store that cannot list contributes no lineage */ }
  try {
    const query = ctx.get('sessionQuery') as DshSessionQueryService | undefined
    for (const record of await (query?.listSessions?.() ?? [])) add(record)
  } catch { /* an absent query service contributes no lineage */ }
  return [...byId.values()]
}

/**
 * The parent → children index of every subagent session the Host can see.
 *
 * Two relations are indexed, because neither one alone is complete:
 *
 *   - the **header lineage** (`SessionHeader.parentSession` where
 *     `origin === 'subagent'`), which is durable and covers children whose
 *     parent catalog is already gone;
 *   - the **subagent catalog** (`ctx.subagents.listDescendants`), which covers
 *     a child that has no readable header of its own yet.
 *
 * `origin` is the discriminator, exactly as the shipped `dsh-session` header
 * contract and the `dsh-api-session-controller` client lineage require: a fork
 * records where it branched from but is a conversation of its own, so it is
 * never indexed as a child.
 *
 * @param ctx - Host context carrying the Harness services.
 * @param roots - identities whose catalogs are read, in caller order.
 * @returns the index, keyed by the parent id as it was stored.
 */
async function subagentIndex(ctx: DshContext, roots: string[]): Promise<Map<string, string[]>> {
  const index = new Map<string, string[]>()
  const link = (parent: string, child: string): void => {
    if (parent.length === 0 || child.length === 0 || parent === child) return
    const list = index.get(parent)
    if (list === undefined) index.set(parent, [child])
    else if (!list.includes(child)) list.push(child)
  }
  for (const header of await knownSessionHeaders(ctx)) {
    const parent = header.parentSession
    if (typeof parent !== 'string' || header.origin !== 'subagent') continue
    link(parent, header.id)
  }
  const subagents = ctx.get('subagents') as DshSubagentService | undefined
  if (subagents?.listDescendants !== undefined) {
    for (const root of roots) {
      try {
        for (const entry of await (subagents.listDescendants(root) ?? [])) {
          if (entry?.kind !== 'child') continue
          if (typeof entry.id !== 'string' || entry.id.length === 0) continue
          link(typeof entry.parentId === 'string' ? entry.parentId : root, entry.id)
        }
      } catch {
        // A root whose catalog cannot be read simply has no catalog children;
        // the header lineage above is still walked.
      }
    }
  }
  return index
}

/**
 * Every subagent session below one session, deepest first.
 *
 * The walk is breadth-first from every spelling of the requested id, so a child
 * is found regardless of which spelling its parent recorded, and a visited set
 * makes a hand-edited `parentSession` cycle terminate instead of looping. The
 * result is reversed, so a descendant is always removed before the session it
 * descends from: no child outlives its parent by more than one call.
 *
 * The family is gathered **before** anything is removed, because the catalog
 * walk reads the root's own log — deleting the root first would make its
 * descendants undiscoverable.
 *
 * @param ctx - Host context carrying the Harness services.
 * @param roots - candidate identities of the requested session.
 * @returns the descendants, deepest first.
 */
async function collectDescendants(ctx: DshContext, roots: string[]): Promise<DescendantRef[]> {
  const index = await subagentIndex(ctx, roots)
  const seen = new Set<string>(roots)
  const found: DescendantRef[] = []
  let frontier: string[] = [...roots]
  for (let depth = 1; frontier.length > 0 && depth <= MAX_DESCENDANT_DEPTH; depth += 1) {
    const next: string[] = []
    for (const parent of frontier) {
      for (const child of index.get(parent) ?? []) {
        if (seen.has(child)) continue
        seen.add(child)
        found.push({ id: child, depth })
        next.push(child)
      }
    }
    frontier = next
  }
  return found.reverse()
}

/** One message rendered for a tool result or a UI notice. */
function text(value: string): { type: 'text'; text: string } {
  return { type: 'text', text: value }
}

/** The canonical output contract every purge result satisfies. */
const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown): unknown[] => [text(String(value))],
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

/** The `sessions` service, when the Host has it. */
function sessionsService(ctx: DshContext): DshSessionsService | undefined {
  return ctx.get('sessions') as DshSessionsService | undefined
}

/**
 * The live store entry for one session, trying every id spelling.
 *
 * `ctx.sessions` is the shipped `@deepseek-ai/dsh-session` store. Its public
 * `get(id)` returns the Session; the entered record — the object
 * `detachEntered` needs — lives in the `store` map the store exposes.
 *
 * @param ctx - Host context carrying the `sessions` service.
 * @param variants - candidate identities.
 * @returns the live entry, the session, and its key, or `undefined` values.
 */
function liveEntry(ctx: DshContext, variants: string[]): LiveSession {
  const sessions = sessionsService(ctx)
  if (sessions === undefined) return { sessions: undefined, store: undefined, key: undefined, entry: undefined, session: undefined }
  const store = sessions.store
  for (const variant of variants) {
    const session = sessions.get(variant)
    const entry = store?.get(variant)
    if (session !== undefined || entry !== undefined) {
      return { sessions, store, key: variant, entry, session: entry?.session ?? session }
    }
  }
  return { sessions, store, key: undefined, entry: undefined, session: undefined }
}

/**
 * Resolve the session header, preferring the live session and falling back to
 * the durable log. Returns `undefined` when the session is unknown.
 */
async function readHeader(ctx: DshContext, variants: string[]): Promise<DshSessionHeader | undefined> {
  const { session } = liveEntry(ctx, variants)
  if (session?.header !== undefined) return session.header
  const persistence = ctx.get('sessionPersistence') as DshSessionPersistenceService | undefined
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
  const agents = ctx.get('agents') as DshAgentsService | undefined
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

  const registry = ctx.get('workspaceRegistry') as DshWorkspaceRegistry | undefined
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
  const terminals = ctx.get('terminals') as DshTerminalsService | undefined
  if (terminals === undefined) return 0
  const agents = ctx.get('agents') as DshAgentsService | undefined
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
  const agents = ctx.get('agents') as DshAgentsService | undefined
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
  const registry = ctx.get('workspaceRegistry') as DshWorkspaceRegistry | undefined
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
  const registry = ctx.get('workspaceRegistry') as DshWorkspaceRegistry | undefined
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

/** The human-navigable project directories under the sessions root. */
async function listProjectDirectories(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name))
  } catch {
    // An absent root means no sessions at all; every other I/O fault surfaces
    // from the deletion attempt below instead of being swallowed here.
    return []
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
    if (!found) break
    // Give the dispose-time drain a moment to land before the final check.
    if (attempt < SWEEP_ATTEMPTS - 1) await sleep(DRAIN_SETTLE_MS)
  }
  if (failures.length > 0) {
    throw new Error(`could not remove every session directory for "${id}": ${failures.join('; ')}`)
  }
  return removed
}

/**
 * The projection-cache directory holding one checkpoint document per session.
 *
 * `@deepseek-ai/dsh-session-projection-cache` opens the `session_projcache`
 * domain with `layout: 'per-record'` and one `sessions` table, and
 * `@deepseek-ai/dsh-storage-json` writes a `per-record` unit as
 * `<root>/<table>/<key>.json`. Those two facts pin this path.
 */
function projectionRoot(): string {
  return dshHome('storages', 'session_projcache', 'sessions')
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
  const root = projectionRoot()
  const segments = new Set<string>()
  for (const variant of variants) {
    segments.add(`${encodeSegment(variant)}.json`)
    segments.add(`${encodeSegment(projectKey(variant))}.json`)
  }
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return []
  }
  const found: string[] = []
  for (const name of entries) {
    if (!segments.has(name)) continue
    const file = join(root, name)
    if (await stat(file).then((entry) => entry.isFile(), () => false)) found.push(file)
  }
  return found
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
  const cache = ctx.get('sessionProjectionCache') as DshProjectionCacheService | undefined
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
 * Decode one on-disk session segment back to its raw identity.
 *
 * The inverse of {@link encodeSegment}: `~XXXX` returns to the code unit it
 * escaped. Anything else is literal, so an unescaped name round-trips.
 */
function decodeSegment(encoded: string): string {
  if (encoded === '~002E') return '.'
  if (encoded === '~002E~002E') return '..'
  return encoded.replace(/~([0-9A-Fa-f]{4})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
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
    const persistence = ctx.get('sessionPersistence') as DshSessionPersistenceService | undefined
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
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return { orphans: [], removed: [], kept: [], dryRun }
  }
  const sessions = sessionsService(ctx)
  const known = await knownSessionSegments(ctx)
  const orphans: string[] = []
  const removed: string[] = []
  const kept: string[] = []
  const now = Date.now()
  for (const name of entries) {
    if (!name.endsWith('.json')) continue
    const id = decodeSegment(name.slice(0, -'.json'.length))
    const file = join(root, name)
    const info = await stat(file).then((entry) => entry, () => undefined)
    if (info === undefined || !info.isFile()) continue
    if (now - info.mtimeMs < minAgeMs) continue
    if (known.has(encodeSegment(id))) continue
    if (sessionIdVariants(id).some((variant) => sessions?.get(variant) !== undefined)) {
      kept.push(id)
      continue
    }
    orphans.push(id)
    if (dryRun) continue
    try {
      const cache = ctx.get('sessionProjectionCache') as DshProjectionCacheService | undefined
      await cache?.table?.delete(id)
      await rm(file, { force: true })
      removed.push(id)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-purge-session: could not remove the orphaned checkpoint "${id}": ${String(error)}`)
    }
  }
  return { orphans, removed, kept, dryRun }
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
    for (const dir of await sessionLogCandidates(header, variants)) {
      if (await removeDirectory(dir) === 'removed' && !directories.includes(dir)) directories.push(dir)
    }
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

/** Parse one purge request body. */
function parseRequest(request: Request): { sessionId: string } | { error: string } {
  const url = new URL(request.url)
  const id = url.searchParams.get('sessionId')
  if (id === null || id === '') {
    return { error: 'sessionId is required' }
  }
  return { sessionId: id }
}

/** One JSON response with the given status. */
function json(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * The Fetch route that serves one purge request.
 *
 * @param ctx - Host context.
 * @returns the route handler.
 */
function createPurgeRoute(ctx: DshContext): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const parsed = parseRequest(request)
    if ('error' in parsed) return json({ ok: false, error: parsed.error } satisfies PurgeAnswer, 400)
    try {
      const report = await purgeSession(ctx, parsed.sessionId)
      return json({ ok: true, ...report } satisfies PurgeAnswer, 200)
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        // A row the browser still lists but the Host cannot find is already
        // gone: answering success lets the browser close the dialog and refresh
        // the row away, instead of reporting that a departed session cannot be
        // deleted.
        return json({ ok: true, sessionId: parsed.sessionId, alreadyAbsent: true } satisfies PurgeAnswer, 200)
      }
      const message = error instanceof Error ? error.message : String(error)
      return json({ ok: false, error: message } satisfies PurgeAnswer, 500)
    }
  }
}

/**
 * The Fetch route that answers what a purge would remove.
 *
 * The browser calls it before the confirmation dialog is answered, so the
 * dialog can say that the session's subagent sessions go with it. It touches
 * nothing: the same family walk as the purge, without the removal.
 *
 * @param ctx - Host context.
 * @returns the route handler.
 */
function createPreviewRoute(ctx: DshContext): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const parsed = parseRequest(request)
    if ('error' in parsed) return json({ ok: false, error: parsed.error } satisfies PurgeAnswer, 400)
    try {
      return json({ ok: true, ...await previewPurge(ctx, parsed.sessionId) } satisfies PurgeAnswer, 200)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return json({ ok: false, error: message } satisfies PurgeAnswer, 500)
    }
  }
}

/**
 * The services this plugin reaches through the Cordis context. `sessions`,
 * `workspaceRegistry`, `sessionPersistence`, `agents`, `terminals`,
 * `sessionProjectionCache`, `subagents` and `storageDomain` are read
 * opportunistically with `ctx.get`, because a profile may not mount every one of
 * them.
 */
export const inject = ['connection', 'tools']

/**
 * Register the purge route and the agent tools.
 *
 * This plugin exports an object with `apply`, `inject`, and `Config` rather
 * than a bare function: the Loader unwraps a module's default export, which
 * would discard the sibling `inject` export and leave the plugin without its
 * declared service dependencies.
 *
 * @param ctx - Host context carrying the Harness services.
 */
export function apply(ctx: DshContext): void {
  const connection = ctx.get('connection') as DshConnectionService | undefined
  if (connection !== undefined) {
    ctx.effect(
      () => connection.fetch.register({
        path: PURGE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: createPurgeRoute(ctx),
      }),
      'dsh-purge-session: purge route',
    )
    ctx.effect(
      () => connection.fetch.register({
        path: PREVIEW_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: createPreviewRoute(ctx),
      }),
      'dsh-purge-session: preview route',
    )
  }

  const tools = ctx.get('tools') as DshToolsService | undefined
  if (tools !== undefined) {
    ctx.effect(() => tools.register({
      name: 'purge_session',
      description: 'Permanently delete one session and every subagent session it started: their durable logs, workspace accounting, live memory entries, and archive or pin entries. Descendants are removed deepest first, and one that cannot be removed is reported rather than aborting the parent. This cannot be undone.',
      parameters: {
        sessionId: {
          type: 'string',
          required: true,
          description: 'Identity of the session to delete, for example "session-1a2b3c4d".',
        },
      },
      output: TEXT_OUTPUT,
      async execute(args: Record<string, unknown>): Promise<string> {
        const sessionId = args?.sessionId
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw new Error('purge_session requires a sessionId')
        }
        const report = await purgeSession(ctx, sessionId)
        const children = report.descendants.length === 0
          ? ''
          : ` ${report.descendants.length} subagent session(s) it started were removed with it.`
        const failed = report.descendants.filter((entry) => !entry.ok)
        const failure = failed.length === 0
          ? ''
          : ` ${failed.length} could not be removed: ${failed.map((entry) => entry.id).join(', ')}.`
        return `Deleted session ${report.sessionId}. Its log, workspace accounting, live entry, and registry entries were removed.${children}${failure} This cannot be undone.`
      },
    }), 'dsh-purge-session: purge_session tool')

    ctx.effect(() => tools.register({
      name: 'sweep_orphaned_checkpoints',
      description: 'Report or remove leftover session projection checkpoints whose session no longer exists. This repairs residue left by an earlier incomplete purge. Inspect with dryRun first: the sweep deletes a cached copy of a deleted conversation, so it cannot be undone.',
      parameters: {
        dryRun: {
          type: 'boolean',
          required: false,
          description: 'When true (the default), only report. Pass false to actually remove the orphans.',
        },
        minAgeMs: {
          type: 'number',
          required: false,
          description: 'Keep checkpoints newer than this many milliseconds. Defaults to 24 hours, which stops a just-created session from being mistaken for an orphan.',
        },
      },
      output: TEXT_OUTPUT,
      async execute(args: Record<string, unknown>): Promise<string> {
        const report = await sweepOrphanedCheckpoints(ctx, {
          dryRun: args?.dryRun !== false,
          minAgeMs: typeof args?.minAgeMs === 'number' ? args.minAgeMs : undefined,
        })
        if (report.orphans.length === 0) return 'No orphaned session checkpoints were found.'
        const list = report.orphans.join(', ')
        return report.dryRun
          ? `${report.orphans.length} orphaned session checkpoint(s) found: ${list}. Nothing was removed; pass dryRun: false to remove them.`
          : `Removed ${report.removed.length} orphaned session checkpoint(s): ${list}.`
      },
    }), 'dsh-purge-session: sweep_orphaned_checkpoints tool')
  }
}

export default { inject, apply }

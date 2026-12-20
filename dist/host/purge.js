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
 * The root's work is stopped first — the shipped `workspace/session-stop`
 * waterfall already cancels running descendants, and stopping before the walk
 * closes the window in which a running root could spawn a child the walk never
 * sees. The family is then resolved (see `lineage.ts`), and each descendant is
 * removed deepest-first through the same single-session purge, before the root
 * itself. Only `origin === 'subagent'` counts as a child: a fork keeps its
 * source id in `parentSession` but is a conversation of its own, and deleting
 * it would remove work nobody asked to delete.
 *
 * The modules around this one: `paths.ts` (the on-disk contract), `services.ts`
 * (the Cordis lookups), `lineage.ts` (the descendant walk), `logs.ts` (the
 * durable log), `checkpoints.ts` (the derived checkpoint), `sweep.ts` (the
 * orphan repair), `wait.ts` (the bounded waits), `errors.ts` (what a failure
 * is), `report.ts` (what an operation answers).
 */
import { deleteProjectionCheckpoint } from './checkpoints.js';
import { errorMessage, SessionNotFoundError, warn } from './errors.js';
import { collectDescendants } from './lineage.js';
import { deleteSessionLog } from './logs.js';
import { sessionIdVariants } from './paths.js';
import { agentsService, liveEntry, sessionPersistenceService, terminalsService, workspaceRegistryService, } from './services.js';
import { bounded, DRAIN_GRACE_MS, DRAIN_SETTLE_MS, IDLE_TIMEOUT_MS, sleep } from './wait.js';
/**
 * Resolve the session header, preferring the live session and falling back to
 * the durable log. Returns `undefined` when the session is unknown.
 */
async function readHeader(ctx, variants) {
    const { session } = liveEntry(ctx, variants);
    if (session?.header !== undefined)
        return session.header;
    const persistence = sessionPersistenceService(ctx);
    if (persistence === undefined)
        return undefined;
    for (const variant of variants) {
        try {
            const handle = await persistence.open(variant, 'read');
            try {
                if (handle.header !== undefined)
                    return handle.header;
            }
            finally {
                await handle.close();
            }
        }
        catch {
            // Try the next spelling; only a complete miss is reported as unknown.
        }
    }
    return undefined;
}
/** Cancel the session's running turn, the way the shipped `workspace/session-stop` provider does. */
function cancelAgent(ctx, id) {
    const agents = agentsService(ctx);
    const agent = agents?.get(id);
    if (agent === undefined)
        return undefined;
    try {
        if (agent.status === 'running') {
            // `disposed` is the delete-semantics cancellation: a reference plugin uses
            // it because it also suppresses the re-wake a `user` cancel can still
            // schedule. A host whose cancel only accepts the documented `user` kind
            // rejects the first call, so the documented spelling is the fallback.
            try {
                agent.cancel?.({ kind: 'disposed' });
            }
            catch {
                agent.cancel?.({ kind: 'user' });
            }
        }
    }
    catch {
        // The agent may already be settling; the delete proceeds either way.
    }
    return agent;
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
 * Every lookup is tried for every candidate spelling, because the requested id
 * and the stored header id may disagree on the `session-` prefix.
 *
 * @param ctx - Host context.
 * @param variants - candidate identities.
 */
async function stopSessionWork(ctx, variants) {
    let agent;
    for (const variant of variants) {
        agent = cancelAgent(ctx, variant);
        if (agent !== undefined)
            break;
    }
    if (agent?.whenIdle !== undefined) {
        try {
            await bounded(agent.whenIdle(), IDLE_TIMEOUT_MS);
        }
        catch {
            // A turn that refuses to settle is deleted anyway; the log is removed
            // below regardless of what the driver was doing.
        }
    }
    const registry = workspaceRegistryService(ctx);
    if (registry !== undefined) {
        for (const variant of variants) {
            try {
                // Archiving is used only as the stop mechanism; the archive entry is
                // removed again by `clearRegistrySets` further down.
                await bounded(registry.archiveSession(variant, { stopActivity: true }), IDLE_TIMEOUT_MS);
            }
            catch {
                // A session with nothing running (or an unrecognised spelling) refuses
                // the archive; that is not a failure of the purge itself.
            }
        }
    }
    // An archived session short-circuits `archiveSession` before it dispatches
    // the stop waterfall, so dispatch it directly as well. Providers contain
    // their own failures; this catch only guards a rethrowing dispatcher.
    if (typeof ctx.parallel === 'function') {
        for (const variant of variants) {
            try {
                await bounded(ctx.parallel('workspace/session-stop', { sessionId: variant }), IDLE_TIMEOUT_MS);
            }
            catch {
                // A provider that refuses to stop is logged by the registry, not fatal here.
            }
        }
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
async function closeTerminals(ctx, variants) {
    const terminals = terminalsService(ctx);
    const agents = agentsService(ctx);
    if (terminals === undefined || agents === undefined)
        return 0;
    let closed = 0;
    for (const variant of variants) {
        const owner = agents.get(variant);
        if (owner === undefined)
            continue;
        let snapshots;
        try {
            snapshots = terminals.list(owner);
        }
        catch {
            continue;
        }
        for (const snapshot of snapshots ?? []) {
            // The shipped TerminalSessionSnapshot names its identity `sessionId`;
            // the other spellings are kept for older Host shapes and tests.
            const terminalId = snapshot?.sessionId ?? snapshot?.id ?? snapshot?.terminalId;
            if (typeof terminalId !== 'string' || terminalId.length === 0)
                continue;
            try {
                const killed = await bounded(terminals.kill(owner, terminalId, 'session deleted'), IDLE_TIMEOUT_MS);
                // `kill` answers false when the same close is already in flight; only a
                // newly closed terminal counts as closed by this purge.
                if (killed === true)
                    closed += 1;
            }
            catch (error) {
                warn(ctx, `could not close terminal "${terminalId}"`, error);
            }
        }
    }
    return closed;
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
 * @returns how many agent entries were removed, and any failures.
 */
function detachLiveAgents(ctx, variants) {
    const agents = agentsService(ctx);
    const store = agents?.store;
    if (agents === undefined || store === undefined)
        return { detached: 0, failures: [] };
    let detached = 0;
    const failures = [];
    for (const variant of variants) {
        const entry = store.get(variant);
        if (entry === undefined)
            continue;
        try {
            if (typeof agents.detachEntered === 'function')
                agents.detachEntered(entry);
            else if (store.delete(variant) !== true)
                throw new Error('the registry refused to delete the entry');
            detached += 1;
        }
        catch (error) {
            warn(ctx, `could not detach the live agent "${variant}"`, error);
            failures.push(`could not detach the live agent "${variant}": ${errorMessage(error)}`);
        }
    }
    return { detached, failures };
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
 * A live session whose entry cannot be removed is a hard failure: continuing
 * would delete the log while the resident entry keeps the session alive in
 * memory, which is exactly the "it comes back" bug. The returned `disposed`
 * flag says whether the store's own `session/disposed` edge ran; when it did
 * not (no live entry, or the store-delete fallback), the caller must announce
 * the removal itself.
 *
 * @param ctx - Host context.
 * @param variants - candidate identities.
 * @returns whether an entry was detached and whether the store emitted disposal.
 */
async function detachLiveSession(ctx, variants) {
    const { sessions, store, key, entry, session } = liveEntry(ctx, variants);
    if (sessions === undefined)
        return { detached: false, disposed: false };
    if (entry === undefined && session === undefined)
        return { detached: false, disposed: false };
    if (session !== undefined && typeof sessions.flush === 'function') {
        try {
            await bounded(sessions.flush(session), IDLE_TIMEOUT_MS);
        }
        catch {
            // The deletion removes the log either way.
        }
    }
    if (entry === undefined) {
        throw new Error(`live session "${session?.id ?? key ?? 'unknown'}" has no store entry to detach`);
    }
    if (typeof sessions.detachEntered === 'function') {
        try {
            sessions.detachEntered(entry);
            return { detached: true, disposed: true };
        }
        catch (error) {
            warn(ctx, 'could not detach the live session', error);
            throw new Error(`could not detach the live session "${entry.id}": ${errorMessage(error)}`);
        }
    }
    // Fallback for a store whose teardown method was renamed: drop the entry from
    // the store map. The store exposes no attachment table (it is a module-private
    // WeakMap), so this path cannot emit `session/disposed`; report it as not
    // disposed so the caller announces the removal directly.
    if (store === undefined || key === undefined) {
        throw new Error(`live session "${entry.id}" has no store entry to detach`);
    }
    try {
        if (store.delete(key) !== true)
            throw new Error('the store refused to delete the entry');
        return { detached: true, disposed: false };
    }
    catch (error) {
        warn(ctx, 'could not detach the live session', error);
        throw new Error(`could not detach the live session "${entry.id}": ${errorMessage(error)}`);
    }
}
/**
 * Drop the session from every workspace that accounts for it.
 *
 * Every workspace is attempted even after one fails, so the caller can report
 * all the accounting that survived instead of only the first failure.
 */
async function detachFromWorkspaces(ctx, variants) {
    const registry = workspaceRegistryService(ctx);
    if (registry === undefined)
        return { detached: 0, failures: [] };
    let detached = 0;
    const failures = [];
    for (const workspace of registry.list()) {
        const ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [];
        const present = variants.filter((variant) => ids.includes(variant));
        if (present.length === 0)
            continue;
        for (const variant of present) {
            try {
                await workspace.detachSession(variant);
                detached += 1;
            }
            catch (error) {
                warn(ctx, `could not detach session "${variant}" from workspace "${workspace.id}"`, error);
                failures.push(`could not detach "${variant}" from workspace "${workspace.id}": ${errorMessage(error)}`);
            }
        }
    }
    return { detached, failures };
}
/**
 * Remove the session from the registry-global archive and pin sets, and from
 * the registry's private header index.
 *
 * The archive set is where the purge's own stop mechanism put the id, and the
 * header index is the in-memory listing `sessionKnown()` consults. Dropping
 * the header is best-effort — those maps are not a public API — but a stale
 * header there is exactly what keeps a departed session resolvable.
 *
 * @returns whether the registry held any trace of the session before pruning.
 */
async function clearRegistrySets(ctx, variants) {
    const registry = workspaceRegistryService(ctx);
    if (registry === undefined)
        return false;
    let hadTrace = false;
    const knows = (value) => {
        try {
            return typeof value === 'boolean' ? value : false;
        }
        catch {
            return false;
        }
    };
    for (const variant of variants) {
        try {
            hadTrace ||= knows(registry.headers?.has?.(variant));
        }
        catch { /* private index */ }
        try {
            hadTrace ||= knows(registry.sessionPaths?.has?.(variant));
        }
        catch { /* private index */ }
        try {
            hadTrace ||= knows(registry.archivedSessionIds?.includes(variant));
        }
        catch { /* registry state */ }
        try {
            hadTrace ||= knows(registry.pinnedSessionIds?.includes(variant));
        }
        catch { /* registry state */ }
    }
    for (const variant of variants) {
        try {
            await registry.unarchiveSession(variant);
        }
        catch { /* removing an absent id is a no-op */ }
        try {
            await registry.unpinSession(variant);
        }
        catch { /* removing an absent id is a no-op */ }
    }
    for (const variant of variants) {
        try {
            registry.headers?.delete(variant);
        }
        catch { /* private index, best effort */ }
        try {
            registry.sessionPaths?.delete(variant);
        }
        catch { /* private index, best effort */ }
    }
    return hadTrace;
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
function announceRemoval(ctx, id) {
    try {
        ctx.emit?.('api-session/removed', id);
    }
    catch (error) {
        warn(ctx, `could not announce removal of "${id}"`, error);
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
async function purgeOne(ctx, id) {
    const requested = sessionIdVariants(id);
    const header = await readHeader(ctx, requested);
    // The header is the authority on the session's own id, so its spelling is
    // added to the candidate set: a prefix mismatch between the caller's id and
    // the stored one must not leave the artifact behind.
    const variants = typeof header?.id === 'string' && header.id.length > 0
        ? [...new Set([...requested, ...sessionIdVariants(header.id)])]
        : requested;
    await stopSessionWork(ctx, variants);
    const terminalsClosed = await closeTerminals(ctx, variants);
    const agentsResult = detachLiveAgents(ctx, variants);
    if (agentsResult.failures.length > 0) {
        throw new Error(`could not detach the live agent registry: ${agentsResult.failures.join('; ')}`);
    }
    const detachedAgents = agentsResult.detached;
    const detach = await detachLiveSession(ctx, variants);
    let checkpointRemoved = await deleteProjectionCheckpoint(ctx, variants);
    const directories = await deleteSessionLog(id, header, variants);
    // The dispose path is asynchronous: the persistence writer drains and the
    // projection cache writes on the `session/disposed` edge without either being
    // awaited by the store. Keep re-checking for a bounded grace window so a slow
    // write that lands after the first settle is still removed.
    if (detach.detached) {
        const deadline = Date.now() + DRAIN_GRACE_MS;
        do {
            await sleep(DRAIN_SETTLE_MS);
            const late = await deleteSessionLog(id, header, variants);
            for (const dir of late)
                if (!directories.includes(dir))
                    directories.push(dir);
            // The dispose-time cache checkpoint wrote its row from the live session;
            // if it landed late, drop the row and its file again.
            if (await deleteProjectionCheckpoint(ctx, variants))
                checkpointRemoved = true;
        } while (Date.now() < deadline);
    }
    // Only once the log is confirmed gone is the workspace accounting touched, so
    // a failed removal cannot leave a half-deleted session detached from its
    // group and re-grouped under "Ungrouped".
    const workspaceResult = await detachFromWorkspaces(ctx, variants);
    const registryHadTrace = await clearRegistrySets(ctx, variants);
    if (workspaceResult.failures.length > 0) {
        throw new Error(`could not detach workspace accounting: ${workspaceResult.failures.join('; ')}`);
    }
    if (header === undefined && directories.length === 0 && workspaceResult.detached === 0
        && !checkpointRemoved && !detach.detached && detachedAgents === 0
        && terminalsClosed === 0 && !registryHadTrace) {
        throw new SessionNotFoundError(id);
    }
    // A store that never held the session (an already-purged id, or one the Host
    // does not have resident) still needs the removal announced, so every window
    // drops a stale row. A session detached through the store already announced
    // it itself; the fallback path did not emit disposal, so announce it here.
    if (!detach.disposed)
        announceRemoval(ctx, id);
    return {
        sessionId: id,
        directories,
        checkpointRemoved,
        detached: detach.detached,
        detachedAgents,
        terminalsClosed,
        descendants: [],
        alreadyAbsent: false,
    };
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
 * The root's work is stopped first (across every candidate spelling), then the
 * family is resolved ({@link collectDescendants}) so a running root cannot
 * spawn a child the walk misses. Each descendant is removed deepest-first
 * through {@link purgeOne}, before the root itself. A descendant that cannot be
 * removed is reported and does not abort the root: the session the user clicked
 * is the one that must go. A failure to detach the root's live entries or to
 * remove its checkpoint/log/accounting is fatal instead, so a partial deletion
 * is never reported as success.
 *
 * @param ctx - Host context carrying the Harness services.
 * @param id - Session identity to remove.
 * @returns a report describing what was removed, descendants included.
 */
export async function purgeSession(ctx, id) {
    if (typeof id !== 'string' || id.length === 0) {
        throw new TypeError('purge requires a non-empty sessionId');
    }
    const roots = sessionIdVariants(id);
    // Stop the root BEFORE walking its family: a running parent can spawn a child
    // while the walk is in flight, and the shipped waterfall is what cancels the
    // children already running. Stopping does not remove the log, so the walk
    // still sees the complete family.
    await stopSessionWork(ctx, roots);
    const descendants = await collectDescendants(ctx, roots);
    const removed = [];
    for (const descendant of descendants) {
        try {
            const report = await purgeOne(ctx, descendant.id);
            removed.push({ id: descendant.id, depth: descendant.depth, ok: true, directories: report.directories });
        }
        catch (error) {
            const message = errorMessage(error);
            warn(ctx, `could not remove the subagent session "${descendant.id}"`, error);
            removed.push({ id: descendant.id, depth: descendant.depth, ok: false, directories: [], error: message });
        }
    }
    let root;
    try {
        root = await purgeOne(ctx, id);
    }
    catch (error) {
        // The root may be gone while its children were not (an earlier partial
        // purge): the children were still real residue and are now removed, so the
        // request succeeded. Only a family with nothing left at all is not found.
        if (!(error instanceof SessionNotFoundError) || removed.length === 0)
            throw error;
        return {
            sessionId: id,
            directories: [],
            checkpointRemoved: false,
            detached: false,
            detachedAgents: 0,
            terminalsClosed: 0,
            descendants: removed,
            alreadyAbsent: true,
        };
    }
    return { ...root, descendants: removed, alreadyAbsent: false };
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
export async function previewPurge(ctx, id) {
    if (typeof id !== 'string' || id.length === 0) {
        throw new TypeError('preview requires a non-empty sessionId');
    }
    const descendants = await collectDescendants(ctx, sessionIdVariants(id));
    return {
        sessionId: id,
        descendants: descendants.map((entry) => ({ id: entry.id, depth: entry.depth })),
        total: descendants.length,
    };
}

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
import { checkpointFiles, deleteProjectionCheckpoint } from './checkpoints.js';
import { errorMessage, SessionNotFoundError, warn } from './errors.js';
import { collectDescendants } from './lineage.js';
import { deleteSessionLog, existingSessionLogDirectories } from './logs.js';
import { sessionIdVariants } from './paths.js';
import { agentsService, liveEntry, sessionPersistenceService, terminalsService, workspaceRegistryService, } from './services.js';
import { bounded, drainGraceMs, drainSettleMs, headerTimeoutMs, idleTimeoutMs, sleep } from './wait.js';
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
        const opening = persistence.open(variant, 'read');
        let handle;
        try {
            handle = await bounded(opening, headerTimeoutMs());
        }
        catch {
            // Try the next spelling; only a complete miss is reported as unknown.
        }
        if (handle === undefined) {
            // A late open still has to close its handle, even though the purge has
            // already moved on from this spelling.
            void opening.then((late) => {
                try {
                    void Promise.resolve(late.close()).catch(() => { });
                }
                catch { /* best effort */ }
            }, () => { });
            continue;
        }
        try {
            if (handle.header !== undefined)
                return handle.header;
        }
        finally {
            try {
                await bounded(handle.close(), headerTimeoutMs());
            }
            catch { /* handle timeout is best effort */ }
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
    const agents = agentsService(ctx);
    const waited = new Set();
    const waits = [];
    for (const variant of variants) {
        const agent = cancelAgent(ctx, variant);
        if (agent === undefined || waited.has(agent) || agents === undefined)
            continue;
        waited.add(agent);
        if (agent.whenIdle !== undefined) {
            waits.push((async () => {
                try {
                    await bounded(agent.whenIdle?.(), idleTimeoutMs());
                }
                catch {
                    // A turn that refuses to settle is deleted anyway; the log is removed
                    // below regardless of what the driver was doing.
                }
            })());
        }
    }
    await Promise.all(waits);
    const registry = workspaceRegistryService(ctx);
    if (registry !== undefined) {
        const membership = registryMembership(registry, variants);
        try {
            for (const variant of variants) {
                try {
                    // Archiving is used only as the stop mechanism; the archive/pin state
                    // is restored right after, and a successful purge clears it at the end.
                    await bounded(registry.archiveSession(variant, { stopActivity: true }), idleTimeoutMs());
                }
                catch {
                    // A session with nothing running (or an unrecognised spelling) refuses
                    // the archive; that is not a failure of the purge itself.
                }
            }
        }
        finally {
            await restoreRegistryMembership(ctx, registry, variants, membership);
        }
    }
    // An archived session short-circuits `archiveSession` before it dispatches
    // the stop waterfall, so dispatch it directly as well. Providers contain
    // their own failures; this catch only guards a rethrowing dispatcher.
    if (typeof ctx.parallel === 'function') {
        for (const variant of variants) {
            try {
                await bounded(ctx.parallel('workspace/session-stop', { sessionId: variant }), idleTimeoutMs());
            }
            catch {
                // A provider that refuses to stop is logged by the registry, not fatal here.
            }
        }
    }
}
function registryMembership(registry, variants) {
    const archived = new Set();
    const pinned = new Set();
    for (const variant of variants) {
        try {
            if (registry.archivedSessionIds?.includes(variant) === true)
                archived.add(variant);
        }
        catch { /* optional state */ }
        try {
            if (registry.pinnedSessionIds?.includes(variant) === true)
                pinned.add(variant);
        }
        catch { /* optional state */ }
    }
    return { archived, pinned };
}
/**
 * Put archive/pin membership back the way it was before `archiveSession` was
 * used as a stop mechanism. A purge that later fails must not leave the
 * session archived or unpinned behind the user's back.
 */
async function restoreRegistryMembership(ctx, registry, variants, membership) {
    const current = registryMembership(registry, variants);
    for (const variant of variants) {
        if (current.archived.has(variant) !== membership.archived.has(variant)) {
            try {
                if (membership.archived.has(variant))
                    await registry.archiveSession(variant, { stopActivity: false });
                else
                    await registry.unarchiveSession(variant);
            }
            catch (error) {
                warn(ctx, `could not restore archive state for "${variant}"`, error);
            }
        }
        if (current.pinned.has(variant) !== membership.pinned.has(variant)) {
            try {
                if (membership.pinned.has(variant)) {
                    if (typeof registry.pinSession === 'function')
                        await registry.pinSession(variant);
                    else
                        warn(ctx, `could not restore pinned state for "${variant}": registry has no pinSession()`);
                }
                else {
                    await registry.unpinSession(variant);
                }
            }
            catch (error) {
                warn(ctx, `could not restore pinned state for "${variant}"`, error);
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
                const killed = await bounded(terminals.kill(owner, terminalId, 'session deleted'), idleTimeoutMs());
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
            await bounded(sessions.flush(session), idleTimeoutMs());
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
    const failures = [];
    for (const variant of variants) {
        try {
            await registry.unarchiveSession(variant);
        }
        catch (error) {
            warn(ctx, `could not unarchive session "${variant}"`, error);
            failures.push(`could not unarchive "${variant}": ${errorMessage(error)}`);
        }
        try {
            await registry.unpinSession(variant);
        }
        catch (error) {
            warn(ctx, `could not unpin session "${variant}"`, error);
            failures.push(`could not unpin "${variant}": ${errorMessage(error)}`);
        }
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
    if (failures.length > 0) {
        throw new Error(`could not clear the workspace registry sets: ${failures.join('; ')}`);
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
export function announceRemoval(ctx, id) {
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
async function purgeOne(ctx, id, options = {}) {
    const requested = sessionIdVariants(id);
    const header = await readHeader(ctx, requested);
    // The header is the authority on the session's own id, so its spelling is
    // added to the candidate set: a prefix mismatch between the caller's id and
    // the stored one must not leave the artifact behind.
    const variants = typeof header?.id === 'string' && header.id.length > 0
        ? [...new Set([...requested, ...sessionIdVariants(header.id)])]
        : requested;
    if (options.alreadyStopped !== true)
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
        const grace = drainGraceMs();
        if (grace > 0) {
            const deadline = Date.now() + grace;
            do {
                await sleep(drainSettleMs());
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
    let descendants = await collectDescendants(ctx, roots);
    // Stop every newly discovered descendant and re-walk until the family is
    // stable: a running child can spawn a grandchild while its own stop is in
    // flight. The bound mirrors the lineage walk's depth cap.
    const stopped = new Set();
    for (let round = 0; round < 32; round++) {
        const fresh = descendants.filter((entry) => !stopped.has(entry.id));
        if (fresh.length === 0)
            break;
        for (const entry of fresh) {
            stopped.add(entry.id);
            await stopSessionWork(ctx, sessionIdVariants(entry.id));
        }
        descendants = await collectDescendants(ctx, roots);
    }
    const removed = [];
    for (const descendant of descendants) {
        try {
            const report = await purgeOne(ctx, descendant.id, { alreadyStopped: stopped.has(descendant.id) });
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
        root = await purgeOne(ctx, id, { alreadyStopped: true });
    }
    catch (error) {
        // The root may be gone while its children were not (an earlier partial
        // purge): the children were still real residue and are now removed, so the
        // request succeeded. Only a family with nothing left at all is not found.
        if (!(error instanceof SessionNotFoundError) || removed.length === 0)
            throw error;
        announceRemoval(ctx, id);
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
    const requested = sessionIdVariants(id);
    const header = await readHeader(ctx, requested);
    const variants = typeof header?.id === 'string' && header.id.length > 0
        ? [...new Set([...requested, ...sessionIdVariants(header.id)])]
        : requested;
    const descendants = await collectDescendants(ctx, requested);
    const directories = await existingSessionLogDirectories(header, variants);
    let checkpoint = false;
    try {
        checkpoint = (await checkpointFiles(variants)).length > 0;
    }
    catch (error) {
        warn(ctx, 'could not inspect the projection checkpoint directory', error);
    }
    const live = liveEntry(ctx, variants);
    const livePresent = live.session !== undefined || live.entry !== undefined;
    const agents = agentsService(ctx);
    let agent = false;
    for (const variant of variants) {
        if (agents?.get(variant) !== undefined) {
            agent = true;
            break;
        }
    }
    const registry = workspaceRegistryService(ctx);
    const workspaces = [];
    if (registry !== undefined) {
        try {
            for (const workspace of registry.list()) {
                if (variants.some((variant) => workspace.sessionIds?.includes(variant)))
                    workspaces.push(workspace.id);
            }
        }
        catch (error) {
            warn(ctx, 'could not inspect workspace accounting for the preview', error);
        }
    }
    const membership = registry === undefined ? { archived: new Set(), pinned: new Set() } : registryMembership(registry, variants);
    const archived = membership.archived.size > 0;
    const pinned = membership.pinned.size > 0;
    return {
        sessionId: id,
        descendants: descendants.map((entry) => ({ id: entry.id, depth: entry.depth })),
        total: descendants.length,
        exists: header !== undefined || directories.length > 0 || checkpoint || livePresent || agent
            || workspaces.length > 0 || archived || pinned,
        directories,
        checkpoint,
        live: livePresent,
        agent,
        workspaces,
        archived,
        pinned,
    };
}

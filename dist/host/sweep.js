/**
 * DSH Purge Session — the repair sweep for orphaned checkpoints.
 *
 * A checkpoint whose session no longer exists is residue from an earlier
 * incomplete purge, and it still holds a copy of the conversation. It cannot be
 * removed automatically with confidence, because a checkpoint can legitimately
 * exist before its log directory does. So this is a separate, opt-in operation
 * behind the `sweep_orphaned_checkpoints` tool, and it guards itself three ways:
 * a live store entry is kept, a checkpoint newer than 24 hours is kept, and only
 * an id with no log directory in any project is removed. `dryRun` defaults to
 * true.
 */
import { readdir, rm } from 'node:fs/promises';
import { headerOf } from './lineage.js';
import { decodeSegment, dshHome, encodeSegment, listJsonDocuments, listProjectDirectories, projectionRoot, sessionIdVariants } from './paths.js';
import { projectionCacheService, sessionPersistenceService, sessionsService } from './services.js';
import { errorMessage } from './errors.js';
/**
 * Every session identity that still has a log directory on disk, as encoded
 * segments, so the sweep can tell a live session from a leftover.
 *
 * @param ctx - Host context, for the persistence listing when it is available.
 * @returns the encoded session segments found under the sessions root.
 */
async function knownSessionSegments(ctx) {
    const found = new Set();
    for (const project of await listProjectDirectories(dshHome('sessions'))) {
        let entries;
        try {
            entries = await readdir(project, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.isDirectory())
                found.add(entry.name);
        }
    }
    // A persistence backend that lists without touching this layout is a second
    // witness; an unreachable one simply adds nothing.
    try {
        const persistence = sessionPersistenceService(ctx);
        for (const snapshot of await persistence?.list() ?? []) {
            const header = headerOf(snapshot);
            if (header !== undefined)
                found.add(encodeSegment(header.id));
        }
    }
    catch {
        // A failing listing must not make the sweep delete more, only less.
    }
    return found;
}
/**
 * Delete every projection checkpoint whose session no longer exists.
 *
 * The purge keeps the cache in step from now on, but checkpoints written by an
 * earlier purge — one that removed the log without dropping the row — survive
 * it, and each one still holds a copy of a deleted conversation. This sweep is
 * the repair for that already-existing residue.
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
export async function sweepOrphanedCheckpoints(ctx, options = {}) {
    const minAgeMs = typeof options.minAgeMs === 'number' ? options.minAgeMs : 24 * 60 * 60 * 1000;
    // A dry run is the default: a checkpoint is a copy of a deleted conversation,
    // so an omitted option must report rather than destroy. Only an explicit
    // `dryRun: false` removes anything.
    const dryRun = options.dryRun !== false;
    const sessions = sessionsService(ctx);
    const known = await knownSessionSegments(ctx);
    const orphans = [];
    const removed = [];
    const kept = [];
    const now = Date.now();
    for (const { name, file, stats } of await listJsonDocuments(projectionRoot())) {
        if (stats === undefined || !stats.isFile())
            continue;
        const id = decodeSegment(name.slice(0, -'.json'.length));
        if (now - stats.mtimeMs < minAgeMs)
            continue;
        if (known.has(encodeSegment(id)))
            continue;
        if (sessionIdVariants(id).some((variant) => sessions?.get(variant) !== undefined)) {
            kept.push(id);
            continue;
        }
        orphans.push(id);
        if (dryRun)
            continue;
        try {
            const table = projectionCacheService(ctx)?.table;
            await table?.delete(id);
            await rm(file, { force: true });
            removed.push(id);
        }
        catch (error) {
            ctx.logger?.warn?.(`dsh-purge-session: could not remove the orphaned checkpoint "${id}": ${errorMessage(error)}`);
        }
    }
    return { orphans, removed, kept, dryRun };
}

/**
 * DSH Purge Session — the repair sweep for orphaned checkpoints.
 *
 * A checkpoint whose session no longer exists is residue from an earlier
 * incomplete purge, and it still holds a copy of the conversation. It cannot be
 * removed automatically with confidence, because a checkpoint can legitimately
 * exist before its log directory does. So this is a separate, opt-in operation
 * behind the `sweep_orphaned_checkpoints` tool, and it guards itself three ways:
 * a live store entry (in any id spelling, including the transitional
 * `--<id>--` checkpoint name) is kept, a checkpoint newer than 24 hours is kept,
 * and only an id with no log directory in any project is removed. `dryRun`
 * defaults to true. If the sessions root or the persistence listing cannot be
 * read, the sweep stops instead of treating an incomplete witness as proof that
 * a checkpoint is orphaned. `minAgeMs` must be finite and non-negative.
 */
import { rm } from 'node:fs/promises';
import { basename } from 'node:path';
import { headerOf } from './lineage.js';
import { decodeSegment, dshHome, encodeSegment, listDirectories, listJsonDocuments, projectionRoot, sessionIdVariants } from './paths.js';
import { projectionCacheService, sessionPersistenceService, sessionsService } from './services.js';
import { errorMessage, warn } from './errors.js';
/**
 * Every session identity known to have a durable log, as encoded segments: the
 * directories actually found under the sessions root, plus identities the
 * persistence backend lists without relying on that directory layout. The
 * sweep uses this set to tell a live session from a leftover.
 *
 * @param ctx - Host context, for the persistence listing when it is available.
 * @returns the encoded session segments found under the sessions root.
 */
async function knownSessionSegments(ctx) {
    const found = new Set();
    for (const project of await listDirectories(dshHome('sessions'))) {
        for (const directory of await listDirectories(project)) {
            const name = basename(directory);
            found.add(name);
            // Store the canonical spelling as well, so a directory whose escape case
            // was written by a different tool still matches the checkpoint alias.
            const decoded = decodeSegment(name);
            if (decoded.length > 0)
                found.add(encodeSegment(decoded));
        }
    }
    // A persistence backend that lists without touching this layout is a second
    // witness. If it is mounted but fails, stop the sweep: continuing with a
    // partial witness could classify a live session as an orphan.
    const persistence = sessionPersistenceService(ctx);
    if (persistence !== undefined) {
        if (typeof persistence.list !== 'function') {
            throw new Error('could not enumerate durable sessions for the orphan sweep: persistence has no list()');
        }
        let snapshots;
        try {
            snapshots = await persistence.list();
        }
        catch (error) {
            throw new Error(`could not enumerate durable sessions for the orphan sweep: ${errorMessage(error)}`);
        }
        for (const snapshot of snapshots) {
            const header = headerOf(snapshot);
            if (header !== undefined)
                found.add(encodeSegment(header.id));
        }
    }
    return found;
}
/**
 * Every identity a checkpoint's on-disk key may name.
 *
 * The current key is the encoded session id. A transitional generation wrote
 * the encoded `projectKey` instead (`--<id>--`), and both spellings may appear
 * for either DSH identity form. Normalising the name first is what keeps a
 * live session's legacy checkpoint from being mistaken for an orphan.
 *
 * @param encoded - the checkpoint file name without its `.json` suffix.
 * @returns the display id and every alias, or undefined for an undecodable key.
 */
function checkpointAliases(encoded) {
    const decoded = decodeSegment(encoded);
    if (decoded.length === 0)
        return undefined;
    const transitional = /^--(.+)--$/s.exec(decoded);
    const id = transitional?.[1] !== undefined && transitional[1].length > 0 ? transitional[1] : decoded;
    const aliases = new Set([decoded, id]);
    for (const value of [...aliases]) {
        for (const variant of sessionIdVariants(value))
            aliases.add(variant);
    }
    return { id, aliases: [...aliases] };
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
 * @returns the orphaned checkpoint ids, those removed, the older live ids kept
 * by the store guard, and whether this was a dry run.
 */
export async function sweepOrphanedCheckpoints(ctx, options = {}) {
    if (options.minAgeMs !== undefined
        && (typeof options.minAgeMs !== 'number' || !Number.isFinite(options.minAgeMs) || options.minAgeMs < 0)) {
        throw new RangeError('minAgeMs must be a finite, non-negative number');
    }
    const minAgeMs = options.minAgeMs ?? 24 * 60 * 60 * 1000;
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
    const groups = new Map();
    for (const { name, file, stats } of await listJsonDocuments(projectionRoot())) {
        if (stats === undefined || !stats.isFile())
            continue;
        if (now - stats.mtimeMs < minAgeMs)
            continue;
        const checkpoint = checkpointAliases(name.slice(0, -'.json'.length));
        if (checkpoint === undefined)
            continue;
        let group = groups.get(checkpoint.id);
        if (group === undefined) {
            group = { id: checkpoint.id, aliases: new Set(), files: [] };
            groups.set(checkpoint.id, group);
        }
        for (const alias of checkpoint.aliases)
            group.aliases.add(alias);
        group.files.push(file);
    }
    const table = projectionCacheService(ctx)?.table;
    for (const { id, aliases, files } of groups.values()) {
        if ([...aliases].some((alias) => known.has(encodeSegment(alias))))
            continue;
        if ([...aliases].some((alias) => sessions?.get(alias) !== undefined)) {
            kept.push(id);
            continue;
        }
        orphans.push(id);
        if (dryRun)
            continue;
        if (table !== undefined) {
            let tableFailure;
            for (const alias of aliases) {
                try {
                    await table.delete(alias);
                }
                catch (error) {
                    tableFailure ??= error;
                }
            }
            if (tableFailure !== undefined) {
                // The in-memory row and its record file are one unit; leaving both is
                // safer than deleting the copy while the row can republish it.
                warn(ctx, `could not drop the orphaned checkpoint "${id}"`, tableFailure);
                continue;
            }
        }
        let fileFailure = false;
        for (const file of files) {
            try {
                await rm(file, { force: true });
            }
            catch (error) {
                fileFailure = true;
                warn(ctx, `could not remove the orphaned checkpoint "${id}"`, error);
            }
        }
        if (!fileFailure)
            removed.push(id);
    }
    return { orphans, removed, kept, dryRun };
}

/**
 * DSH Purge Session — the derived projection checkpoint of one session.
 *
 * The projection cache keeps a fold shortcut for each session: an in-memory row
 * owned by its storage domain, plus a durable per-record document. A complete
 * purge drops both through {@link deleteProjectionCheckpoint}; the separate
 * repair sweep for checkpoints whose session is already gone lives in
 * `sweep.ts`.
 */
import { rm } from 'node:fs/promises';
import { encodeSegment, listJsonDocuments, projectKey, projectionRoot, } from './paths.js';
import { projectionCacheService } from './services.js';
import { errorMessage, warn } from './errors.js';
/**
 * Every checkpoint file in the cache directory that belongs to one session.
 *
 * The scan matches an explicit allowlist: each candidate identity encoded as
 * `<segment>.json`, plus the transitional `--<id>--` spelling an older plugin
 * generation left behind (the encoded `projectKey` of the identity). Only
 * regular files are returned, in directory order.
 *
 * @param variants - candidate identities.
 * @returns absolute file paths, in directory order.
 */
export async function checkpointFiles(variants) {
    const segments = new Set();
    for (const variant of variants) {
        segments.add(`${encodeSegment(variant)}.json`);
        segments.add(`${encodeSegment(projectKey(variant))}.json`);
    }
    const documents = await listJsonDocuments(projectionRoot());
    return documents
        .filter((document) => segments.has(document.name) && document.stats?.isFile() === true)
        .map((document) => document.file);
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
 * The file removal is the fallback for a profile where the domain is not
 * reachable. It uses the same allowlist as the directory scan: every candidate
 * identity's `<segment>.json` and legacy `projectKey` spelling, because a
 * checkpoint may have been written under either spelling of the same identity
 * (a bare UUID and its `session-`-prefixed form are the two DSH mints) and a
 * purged session must not leave either behind.
 *
 * A failure to drop a row or remove a file is collected and thrown after the
 * remaining candidates were attempted: the checkpoint is part of the removal,
 * so a leftover row or copy must fail the purge instead of only logging a
 * warning.
 *
 * @param ctx - Host context.
 * @param variants - candidate identities.
 * @returns whether at least one checkpoint row or file was present and removed.
 */
export async function deleteProjectionCheckpoint(ctx, variants) {
    let removed = false;
    const failures = [];
    const table = projectionCacheService(ctx)?.table;
    if (table !== undefined && typeof table.delete === 'function') {
        for (const variant of variants) {
            try {
                if (await table.delete(variant) === true)
                    removed = true;
            }
            catch (error) {
                warn(ctx, `could not drop the projection checkpoint for "${variant}"`, error);
                failures.push(`could not drop the row for "${variant}": ${errorMessage(error)}`);
            }
        }
    }
    let files = [];
    try {
        files = await checkpointFiles(variants);
    }
    catch (error) {
        warn(ctx, 'could not list the projection checkpoint directory', error);
        failures.push(`could not list the checkpoint directory: ${errorMessage(error)}`);
    }
    for (const file of files) {
        try {
            // `rm` with `force` succeeds for an absent file, so presence was
            // established by the scan: the report distinguishes "removed" from "was
            // not there", and the caller uses that to tell a real purge from an
            // unknown id.
            await rm(file, { force: true });
            removed = true;
        }
        catch (error) {
            warn(ctx, `could not remove the projection checkpoint file "${file}"`, error);
            failures.push(`could not remove "${file}": ${errorMessage(error)}`);
        }
    }
    // The checkpoint is part of the removal, not a best-effort side step: a
    // failure left only in a warning would let the purge report success while a
    // copy of the conversation (or its in-memory row) survived.
    if (failures.length > 0) {
        throw new Error(`could not delete the projection checkpoint: ${failures.join('; ')}`);
    }
    return removed;
}

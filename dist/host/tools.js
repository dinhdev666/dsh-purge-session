/**
 * DSH Purge Session — the agent tools.
 *
 * Two tools, both backed by the same operations the sidebar action uses: an
 * agent can delete one session with its whole subtree, and can inspect (or
 * repair) the projection checkpoints earlier purges left behind.
 *
 * The output contract is shared, because every answer here is one line of text:
 * a tool result the model reads, not a UI document.
 */
import { purgeSession } from './purge.js';
import { sweepOrphanedCheckpoints } from './sweep.js';
/** One message rendered for a tool result or a UI notice. */
function text(value) {
    return { type: 'text', text: value };
}
/** The canonical output contract every purge result satisfies. */
const TEXT_OUTPUT = {
    schema: { type: 'string' },
    render: (_args, value) => [text(String(value))],
};
/**
 * `purge_session`: delete one session and every subagent session it started.
 *
 * @param ctx - Host context carrying the Harness services.
 * @returns the tool registration.
 */
export function purgeSessionTool(ctx) {
    return {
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
        async execute(args) {
            const sessionId = args?.sessionId;
            if (typeof sessionId !== 'string' || sessionId.length === 0) {
                throw new Error('purge_session requires a sessionId');
            }
            const report = await purgeSession(ctx, sessionId);
            const children = report.descendants.length === 0
                ? ''
                : ` ${report.descendants.length} subagent session(s) it started were removed with it.`;
            const failed = report.descendants.filter((entry) => !entry.ok);
            const failure = failed.length === 0
                ? ''
                : ` ${failed.length} could not be removed: ${failed.map((entry) => entry.id).join(', ')}.`;
            return `Deleted session ${report.sessionId}. Its log, workspace accounting, live entry, and registry entries were removed.${children}${failure} This cannot be undone.`;
        },
    };
}
/**
 * `sweep_orphaned_checkpoints`: report or remove checkpoints whose session is gone.
 *
 * `dryRun` defaults to true, so an agent that calls the tool without arguments
 * only ever reports: removing a checkpoint destroys a copy of a conversation.
 *
 * @param ctx - Host context carrying the Harness services.
 * @returns the tool registration.
 */
export function sweepOrphanedCheckpointsTool(ctx) {
    return {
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
        async execute(args) {
            const report = await sweepOrphanedCheckpoints(ctx, {
                dryRun: args?.dryRun !== false,
                minAgeMs: typeof args?.minAgeMs === 'number' ? args.minAgeMs : undefined,
            });
            if (report.orphans.length === 0)
                return 'No orphaned session checkpoints were found.';
            const list = report.orphans.join(', ');
            return report.dryRun
                ? `${report.orphans.length} orphaned session checkpoint(s) found: ${list}. Nothing was removed; pass dryRun: false to remove them.`
                : `Removed ${report.removed.length} orphaned session checkpoint(s): ${list}.`;
        },
    };
}

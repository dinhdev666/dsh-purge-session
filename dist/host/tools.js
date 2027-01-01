/**
 * DSH Purge Session — the agent tools.
 *
 * Three tools, all backed by the same operations the sidebar action uses: an
 * agent can preview a session's subtree, delete one session with its whole
 * subtree, and inspect (or repair) the projection checkpoints earlier purges
 * left behind.
 *
 * The output contract is shared, because every answer here is one line of text:
 * a tool result the model reads, not a UI document.
 */
import { previewPurge, purgeSession } from './purge.js';
import { sweepOrphanedCheckpoints } from './sweep.js';
import { errorMessage } from './errors.js';
/** One message rendered for a tool result or a UI notice. */
function text(value) {
    return { type: 'text', text: value };
}
/** The canonical output contract every purge result satisfies. */
const TEXT_OUTPUT = {
    schema: { type: 'string' },
    render: (_args, value) => [text(String(value))],
};
/** Summarize only the traces a purge report says were actually removed. */
function describeRemoved(report) {
    const parts = [];
    if (report.directories.length > 0) {
        parts.push(`removed ${report.directories.length} log ${report.directories.length === 1 ? 'directory' : 'directories'}`);
    }
    if (report.checkpointRemoved)
        parts.push('removed its projection checkpoint');
    if (report.detached)
        parts.push('detached its live session entry');
    if (report.detachedAgents > 0) {
        parts.push(`detached ${report.detachedAgents} live ${report.detachedAgents === 1 ? 'agent' : 'agents'}`);
    }
    if (report.terminalsClosed > 0) {
        parts.push(`closed ${report.terminalsClosed} ${report.terminalsClosed === 1 ? 'terminal' : 'terminals'}`);
    }
    return parts.length > 0 ? `Removed: ${parts.join(', ')}.` : 'Its remaining traces were removed.';
}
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
            const removedChildren = report.descendants.filter((entry) => entry.ok);
            const failed = report.descendants.filter((entry) => !entry.ok);
            const failure = failed.length === 0
                ? ''
                : ` ${failed.length} could not be removed: ${failed.map((entry) => entry.id).join(', ')}.`;
            if (report.alreadyAbsent) {
                // The root itself had no trace left; only descendants were removed.
                const count = removedChildren.length;
                const children = count === 0
                    ? ''
                    : ` ${count} subagent ${count === 1 ? 'session it started was' : 'sessions it started were'} removed with it.`;
                return `Session ${report.sessionId} was already absent.${children}${failure} This cannot be undone.`;
            }
            const removedCount = removedChildren.length;
            const children = removedCount === 0
                ? ''
                : ` ${removedCount} subagent ${removedCount === 1 ? 'session it started was' : 'sessions it started were'} removed with it.`;
            return `Deleted session ${report.sessionId}. ${describeRemoved(report)}${children}${failure} This cannot be undone.`;
        },
    };
}
/**
 * `preview_purge`: report which subagent sessions a purge would take along.
 *
 * Read-only: it runs the same family walk as `purge_session` and returns the
 * count and each descendant id with its depth (deepest first) without touching
 * the log, the checkpoint or any registry.
 *
 * @param ctx - Host context carrying the Harness services.
 * @returns the tool registration.
 */
export function previewPurgeTool(ctx) {
    return {
        name: 'preview_purge',
        description: 'Report which subagent sessions purging one session would delete, without removing anything. Inspect the cascade before calling purge_session. Lists each descendant session id with its depth, deepest first.',
        parameters: {
            sessionId: {
                type: 'string',
                required: true,
                description: 'Identity of the session to inspect, for example "session-1a2b3c4d".',
            },
        },
        output: TEXT_OUTPUT,
        async execute(args) {
            const sessionId = args?.sessionId;
            if (typeof sessionId !== 'string' || sessionId.length === 0) {
                throw new Error('preview_purge requires a sessionId');
            }
            const report = await previewPurge(ctx, sessionId);
            const trace = report.exists
                ? `Root trace: logs ${report.directories.length}, checkpoint ${report.checkpoint ? 'present' : 'absent'}, live ${report.live ? 'present' : 'absent'}, agent ${report.agent ? 'present' : 'absent'}, workspaces ${report.workspaces.length}, archived ${report.archived ? 'yes' : 'no'}, pinned ${report.pinned ? 'yes' : 'no'}.`
                : 'Root trace: none found.';
            if (report.total === 0) {
                return `No subagent sessions would be deleted with session ${report.sessionId}. ${trace}`;
            }
            const count = report.total;
            const list = report.descendants.map((entry) => `${entry.id} (depth ${entry.depth})`).join(', ');
            return `${count} subagent ${count === 1 ? 'session' : 'sessions'} would be deleted with session ${report.sessionId}: ${list}. ${trace}`;
        },
    };
}
/**
 * `purge_sessions`: delete several sessions in one call, each independently.
 *
 * A failure on one id is reported and the batch continues; duplicate ids are
 * collapsed so a repeated entry cannot turn a successful delete into a
 * not-found failure. The cap keeps one tool call from monopolizing the Host.
 *
 * @param ctx - Host context carrying the Harness services.
 * @returns the tool registration.
 */
export function purgeSessionsTool(ctx) {
    return {
        name: 'purge_sessions',
        description: 'Permanently delete several sessions in one call, applying the same cascade and cleanup as purge_session to each. A failure on one session is reported and the remaining sessions are still attempted. This cannot be undone.',
        parameters: {
            sessionIds: {
                type: 'array',
                required: true,
                description: 'Identities of the sessions to delete, at most 100. Duplicate ids are processed once.',
            },
        },
        output: TEXT_OUTPUT,
        async execute(args) {
            const raw = args?.sessionIds;
            if (!Array.isArray(raw) || raw.length === 0) {
                throw new Error('purge_sessions requires a non-empty sessionIds array');
            }
            if (raw.length > 100)
                throw new Error('purge_sessions accepts at most 100 sessionIds');
            for (const id of raw) {
                if (typeof id !== 'string' || id.length === 0) {
                    throw new Error('purge_sessions requires every sessionId to be a non-empty string');
                }
            }
            const targets = [...new Set(raw)];
            const lines = [];
            let deleted = 0;
            for (const id of targets) {
                try {
                    const report = await purgeSession(ctx, id);
                    deleted += 1;
                    const failedDescendants = report.descendants.filter((entry) => !entry.ok).length;
                    const partial = failedDescendants === 0 ? '' : ` (${failedDescendants} subagent ${failedDescendants === 1 ? 'session' : 'sessions'} could not be removed)`;
                    lines.push(`Deleted session ${id}${partial}.`);
                }
                catch (error) {
                    lines.push(`Could not delete session ${id}: ${errorMessage(error)}`);
                }
            }
            return [`Deleted ${deleted} of ${targets.length} sessions.`, ...lines].join('\n');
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
            const count = report.orphans.length;
            const noun = count === 1 ? 'checkpoint' : 'checkpoints';
            if (report.dryRun) {
                return `${count} orphaned session ${noun} found: ${list}. Nothing was removed; pass dryRun: false to remove them.`;
            }
            if (report.removed.length === 0) {
                return `Found ${count} orphaned session ${noun}: ${list}. ${count} could not be removed.`;
            }
            const remaining = report.orphans.filter((id) => !report.removed.includes(id));
            let summary = `Removed ${report.removed.length} of ${count} orphaned session ${noun}: ${report.removed.join(', ')}.`;
            if (remaining.length > 0) {
                summary += ` ${remaining.length} could not be removed: ${remaining.join(', ')}.`;
            }
            return summary;
        },
    };
}

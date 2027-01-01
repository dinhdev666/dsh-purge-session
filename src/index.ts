/**
 * DSH Purge Session — Host half.
 *
 * Permanently removes one session: its durable log, its live in-memory store
 * entries, its workspace accounting, its archive/pin registry entries, and its
 * derived projection checkpoint — and every subagent session it started. The
 * browser half calls the exact Fetch route this plugin registers; an agent calls
 * the `purge_session`, `preview_purge` and `sweep_orphaned_checkpoints` tools.
 *
 * The bundle imports no DeepSeek Harness package: a profile-installed bundle
 * cannot resolve `@deepseek-ai/*` (the profile's node_modules holds only the
 * profile's own bundles), so every Harness service is reached through the
 * Cordis context this plugin is handed. The shapes of those services are
 * declared in `dsh.d.ts`.
 *
 * The implementation is split by concern, and this file is only the entry
 * point:
 *
 * | Module | What it owns |
 * |---|---|
 * | `host/paths.ts` | the on-disk contract: home, project key, session dir, checkpoint dir |
 * | `host/services.ts` | every Harness service, reached through `ctx.get` |
 * | `host/lineage.ts` | the session family: the descendant walk |
 * | `host/logs.ts` | the durable session log: candidate directories, removal and re-sweeps |
 * | `host/checkpoints.ts` | the derived projection checkpoint and its domain-level removal |
 * | `host/sweep.ts` | the opt-in repair sweep for orphaned checkpoints |
 * | `host/wait.ts` | the bounded waits every step races against |
 * | `host/errors.ts` | what a failure is, and how one is rendered |
 * | `host/report.ts` | what one operation answers |
 * | `host/purge.ts` | the deletion itself, root and descendants |
 * | `host/routes.ts` | the two exact `/api` routes |
 * | `host/tools.ts` | the three agent tools |
 */

import { createPreviewRoute, createPurgeRoute, PREVIEW_PATH, PREVIEW_ROUTE, PURGE_PATH, PURGE_ROUTE } from './host/routes.js'
import { previewPurgeTool, purgeSessionTool, purgeSessionsTool, sweepOrphanedCheckpointsTool } from './host/tools.js'
import { connectionService, toolsService } from './host/services.js'

export { PREVIEW_PATH, PREVIEW_ROUTE, PURGE_PATH, PURGE_ROUTE }
export { previewPurge, purgeSession } from './host/purge.js'
export { sweepOrphanedCheckpoints } from './host/sweep.js'
export { SessionNotFoundError } from './host/errors.js'
export type { DescendantPreview, DescendantPurge, OrphanSweepReport, PreviewReport, PurgeReport } from './host/report.js'

/**
 * The services this plugin reaches through the Cordis context. `connection` and
 * `tools` are declared because the plugin registers two routes and three tools; every
 * other service (`sessions`, `workspaceRegistry`, `sessionPersistence`,
 * `agents`, `terminals`, `sessionProjectionCache`, `subagents`, `sessionQuery`)
 * is read opportunistically with `ctx.get`, because a profile may not mount it.
 */
export const inject = ['connection', 'tools']

/**
 * Register the purge and preview routes, and the three agent tools.
 *
 * This plugin exports an object with `apply` and `inject` rather than a bare
 * function: the Loader unwraps a module's default export, which would discard
 * the sibling `inject` export and leave the plugin without its declared service
 * dependencies.
 *
 * @param ctx - Host context carrying the Harness services.
 */
export function apply(ctx: DshContext): void {
  const connection = connectionService(ctx)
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

  const tools = toolsService(ctx)
  if (tools !== undefined) {
    ctx.effect(() => tools.register(purgeSessionTool(ctx)), 'dsh-purge-session: purge_session tool')
    ctx.effect(() => tools.register(purgeSessionsTool(ctx)), 'dsh-purge-session: purge_sessions tool')
    ctx.effect(() => tools.register(previewPurgeTool(ctx)), 'dsh-purge-session: preview_purge tool')
    ctx.effect(() => tools.register(sweepOrphanedCheckpointsTool(ctx)), 'dsh-purge-session: sweep_orphaned_checkpoints tool')
  }
}

export default { inject, apply }

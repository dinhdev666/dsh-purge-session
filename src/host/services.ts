/**
 * DSH Purge Session — the Harness services, reached through the Cordis context.
 *
 * A profile-installed bundle cannot resolve `@deepseek-ai/*`: the profile's
 * `node_modules` holds only the profile's own bundles, and the Harness packages
 * live in the ASAR installation. So nothing here imports a Harness package —
 * every service is fetched from the context by name, and every accessor is
 * optional by construction. A profile that does not mount a service loses that
 * one step of the purge instead of failing to load.
 *
 * The shapes are declared in `dsh.d.ts`.
 */

/** The `sessions` service (`@deepseek-ai/dsh-session`'s store), when mounted. */
export function sessionsService(ctx: DshContext): DshSessionsService | undefined {
  return ctx.get('sessions') as DshSessionsService | undefined
}

/** The `agents` registry, when mounted. */
export function agentsService(ctx: DshContext): DshAgentsService | undefined {
  return ctx.get('agents') as DshAgentsService | undefined
}

/** The `terminals` service, when mounted. */
export function terminalsService(ctx: DshContext): DshTerminalsService | undefined {
  return ctx.get('terminals') as DshTerminalsService | undefined
}

/** The workspace registry, when mounted. */
export function workspaceRegistryService(ctx: DshContext): DshWorkspaceRegistry | undefined {
  return ctx.get('workspaceRegistry') as DshWorkspaceRegistry | undefined
}

/** The durable session persistence backend, when mounted. */
export function sessionPersistenceService(ctx: DshContext): DshSessionPersistenceService | undefined {
  return ctx.get('sessionPersistence') as DshSessionPersistenceService | undefined
}

/** The Session-list query service, when mounted. */
export function sessionQueryService(ctx: DshContext): DshSessionQueryService | undefined {
  return ctx.get('sessionQuery') as DshSessionQueryService | undefined
}

/** The subagent catalog, when the profile supports subagents. */
export function subagentService(ctx: DshContext): DshSubagentService | undefined {
  return ctx.get('subagents') as DshSubagentService | undefined
}

/** The projection cache that owns the derived checkpoint, when mounted. */
export function projectionCacheService(ctx: DshContext): DshProjectionCacheService | undefined {
  return ctx.get('sessionProjectionCache') as DshProjectionCacheService | undefined
}

/** The shared `/api` Fetch channel, when mounted. */
export function connectionService(ctx: DshContext): DshConnectionService | undefined {
  return ctx.get('connection') as DshConnectionService | undefined
}

/** The agent-tool registry, when mounted. */
export function toolsService(ctx: DshContext): DshToolsService | undefined {
  return ctx.get('tools') as DshToolsService | undefined
}

/** The live store record for one session, once located. */
export interface LiveSession {
  sessions: DshSessionsService | undefined
  store: Map<string, DshSessionEntry> | undefined
  key: string | undefined
  entry: DshSessionEntry | undefined
  session: DshSession | undefined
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
export function liveEntry(ctx: DshContext, variants: string[]): LiveSession {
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
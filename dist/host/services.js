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
export function sessionsService(ctx) {
    return ctx.get('sessions');
}
/** The `agents` registry, when mounted. */
export function agentsService(ctx) {
    return ctx.get('agents');
}
/** The `terminals` service, when mounted. */
export function terminalsService(ctx) {
    return ctx.get('terminals');
}
/** The workspace registry, when mounted. */
export function workspaceRegistryService(ctx) {
    return ctx.get('workspaceRegistry');
}
/** The durable session persistence backend, when mounted. */
export function sessionPersistenceService(ctx) {
    return ctx.get('sessionPersistence');
}
/** The Session-list query service, when mounted. */
export function sessionQueryService(ctx) {
    return ctx.get('sessionQuery');
}
/** The subagent catalog, when the profile supports subagents. */
export function subagentService(ctx) {
    return ctx.get('subagents');
}
/** The projection cache that owns the derived checkpoint, when mounted. */
export function projectionCacheService(ctx) {
    return ctx.get('sessionProjectionCache');
}
/** The shared `/api` Fetch channel, when mounted. */
export function connectionService(ctx) {
    return ctx.get('connection');
}
/** The agent-tool registry, when mounted. */
export function toolsService(ctx) {
    return ctx.get('tools');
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
export function liveEntry(ctx, variants) {
    const sessions = sessionsService(ctx);
    if (sessions === undefined)
        return { sessions: undefined, store: undefined, key: undefined, entry: undefined, session: undefined };
    const store = sessions.store;
    for (const variant of variants) {
        const session = sessions.get(variant);
        const entry = store?.get(variant);
        if (session !== undefined || entry !== undefined) {
            return { sessions, store, key: variant, entry, session: entry?.session ?? session };
        }
    }
    return { sessions, store, key: undefined, entry: undefined, session: undefined };
}

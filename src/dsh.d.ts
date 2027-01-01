/**
 * Ambient types for the two faces this bundle runs on.
 *
 * A profile-installed bundle cannot resolve `@deepseek-ai/*` — the profile's
 * `node_modules` holds only the profile's own bundles — so the Host half cannot
 * import the Harness's own type declarations and the browser half cannot import
 * its client packages. These are the shapes this plugin actually touches,
 * narrowed from the shipped sources, declared here instead of imported.
 *
 * Two rules keep them honest:
 *
 *  - everything reachable through `ctx.get(...)` is optional, because a
 *    terminal-only profile or a Harness release may not mount a service;
 *  - `unknown` is used for values the plugin only forwards, so a narrowing
 *    guard is required before any property is read.
 */

/**
 * One session header, as `dsh-session` publishes it: the durable identity of a
 * session. Only the fields this plugin reads, plus the ones the lineage rules
 * below turn on, are declared.
 */
interface DshSessionHeader {
  readonly id: string
  readonly cwd?: string
  /** Direct creator of a subagent Session; a fork may also carry one. */
  readonly parentSession?: string
  /**
   * Coarse classification of a session created as a subagent child. The shipped
   * `dsh-session` header contract is explicit that `parentSession` alone does
   * NOT classify a session as a subagent — "use `origin` for that distinction"
   * — because an ordinary fork keeps its source id in `parentSession`.
   */
  readonly origin?: 'subagent'
}

/** The live Session object a store entry holds. */
interface DshSession {
  readonly id: string
  readonly header?: DshSessionHeader
}

/** One entered record in the Session store (`ctx.sessions.store`). */
interface DshSessionEntry {
  readonly id: string
  readonly session: DshSession
}

/** `@deepseek-ai/dsh-session`'s store service. */
interface DshSessionsService {
  /**
   * Runtime view of the store's private entry map (TypeScript `private` is
   * erased in the shipped JS). The plugin reads an exact entered record here
   * because the public `get` returns only the Session; no attachment table is
   * exposed (the shipped store keeps it in a module-private WeakMap).
   */
  readonly store?: Map<string, DshSessionEntry>
  get(id: string): DshSession | undefined
  list(): DshSession[]
  /** Dispatch the awaited `session/flush` checkpoint for one session. */
  flush?(session: DshSession): Promise<boolean>
  /** Remove one exact entered record and emit its paired `session/disposed`. */
  detachEntered?(entry: DshSessionEntry): void
}

/** One entered record in the agent registry (`ctx.agents.store`). */
interface DshAgentEntry {
  readonly id: string
  readonly agent: DshAgent
}

/** The live Agent for one session. */
interface DshAgent {
  readonly id: string
  readonly status?: string
  cancel?(request?: { kind?: string }): void
  whenIdle?(): Promise<unknown>
}

/** `@deepseek-ai/dsh-agent`'s registry service. */
interface DshAgentsService {
  readonly store?: Map<string, DshAgentEntry>
  get(id: string): DshAgent | undefined
  detachEntered?(entry: DshAgentEntry): void
}

/**
 * One read handle from `ctx.sessionPersistence.open(id, 'read')`. The service
 * exposes create/open/stat/list and no delete, so a durable session is removed
 * by removing its directory.
 */
interface DshPersistenceHandle {
  readonly header?: DshSessionHeader
  close(): Promise<void>
}

/**
 * One stored-session observation. `SessionPersistence.list()` answers with these
 * snapshots (header plus revision), not with bare headers, so a reader must
 * accept both shapes: an older Host returned headers directly.
 */
interface DshSessionPersistenceSnapshot {
  readonly header?: DshSessionHeader
}

/** `@deepseek-ai/dsh-session-persistence`'s service face. */
interface DshSessionPersistenceService {
  open(id: string, access: string): Promise<DshPersistenceHandle>
  list(): Promise<readonly (DshSessionHeader | DshSessionPersistenceSnapshot)[]>
}

/** One row of `@deepseek-ai/dsh-session-query`'s `listSessions()`. */
interface DshSessionQueryRecord {
  readonly header?: DshSessionHeader
}

/** `@deepseek-ai/dsh-session-query`'s service face, narrowed to the listing. */
interface DshSessionQueryService {
  listSessions?(): Promise<readonly DshSessionQueryRecord[]>
}

/**
 * One row of `ctx.subagents.listDescendants()`: a child Session discovered
 * through its parent's durable `subagentCatalog` projection, or a diagnostic
 * for a branch whose catalog could not be read.
 */
interface DshSubagentDescendant {
  readonly kind: string
  readonly id: string
  /** Catalog that holds this child; absent only for a malformed row. */
  readonly parentId?: string
}

/**
 * `@deepseek-ai/dsh-subagent`'s service face. `listDescendants` is the shipped
 * catalog walk; it is optional because a profile without subagent support does
 * not mount the service, and the purge then falls back to the header lineage.
 */
interface DshSubagentService {
  listDescendants?(rootSessionId: string, signal?: AbortSignal): Promise<readonly DshSubagentDescendant[]>
}

/** One accounting workspace record. */
interface DshWorkspace {
  readonly id: string
  readonly sessionIds: string[]
  detachSession(id: string): Promise<void>
}

/**
 * `@deepseek-ai/dsh-workspace`'s registry. `headers` and `sessionPaths` are
 * private indexes the plugin only ever prunes, which is why they are optional
 * maps rather than a declared API.
 */
interface DshWorkspaceRegistry {
  /** Runtime views of the registry's private indexes, pruned best-effort. */
  readonly headers?: Map<string, unknown>
  readonly sessionPaths?: Map<string, unknown>
  /** Registry-global archive and pin sets, used to detect a registry-only trace. */
  readonly archivedSessionIds?: readonly string[]
  readonly pinnedSessionIds?: readonly string[]
  list(): DshWorkspace[]
  archiveSession(id: string, options?: { stopActivity?: boolean }): Promise<void>
  unarchiveSession(id: string): Promise<void>
  unpinSession(id: string): Promise<void>
  pinSession?(id: string): Promise<void>
}

/**
 * One terminal snapshot from `ctx.get('terminals').list(owner)`.
 *
 * The shipped `TerminalSessionSnapshot` names the identity `sessionId`; `id`
 * and `terminalId` are accepted as fallbacks for older Host shapes.
 */
interface DshTerminalSnapshot {
  readonly sessionId?: string
  readonly id?: string
  readonly terminalId?: string
}

/** `@deepseek-ai/dsh-terminal`'s service, which reaps only on owner release. */
interface DshTerminalsService {
  list(owner: unknown): DshTerminalSnapshot[]
  kill(owner: unknown, id: string, reason?: string): Promise<boolean>
}

/**
 * The `session_projcache` storage table. The cache service exposes no delete of
 * its own, but it owns this table, and deleting through it is the only way the
 * in-memory row and its `per-record` document go together.
 */
interface DshProjectionCacheTable {
  delete(key: string): Promise<boolean>
}

/** `@deepseek-ai/dsh-session-projection-cache`'s service face. */
interface DshProjectionCacheService {
  readonly table?: DshProjectionCacheTable
}

/** The exact-route registrar on the shared `/api` Fetch channel. */
interface DshFetchRegistration {
  path: string
  methods: string[]
  requestBody?: string
  fetch(request: Request): Promise<Response>
}

/** The `connection` service, narrowed to the route registration this uses. */
interface DshConnectionService {
  fetch: {
    register(registration: DshFetchRegistration): () => void
  }
}

/** One tool registration accepted by `@deepseek-ai/dsh-tools`. */
interface DshToolRegistration {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render(args: unknown, value: unknown): unknown[]
  }
  execute(args: Record<string, unknown>): Promise<string>
}

/** The `tools` service. */
interface DshToolsService {
  register(registration: DshToolRegistration): () => void
}

/**
 * The Cordis context the Host half is handed. Only the members the Host uses
 * are declared; every service access is optional by construction, and the
 * optional members below are guarded at runtime before they are called.
 */
interface DshContext {
  logger?: {
    warn?(message: string, ...rest: unknown[]): void
  }
  effect(callback: () => unknown, label?: string): () => void
  emit?(event: string, ...args: unknown[]): unknown
  parallel?(event: string, payload: unknown): Promise<unknown>
  get(service: string): unknown
}

/**
 * The browser-side module table entry point. A profile bundle is served as a
 * concatenated classic script (`dsh-client-modules`' `buildComboScript`), so the
 * client half registers itself here rather than exporting anything.
 */
interface DshClientModuleFactory {
  (require: (id: string) => unknown): unknown
}

interface Window {
  __ModuleLoader__: {
    load(entry: { id: string; factory: DshClientModuleFactory }): void
  }
}

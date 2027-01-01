/**
 * DSH Purge Session — what one operation reports.
 *
 * These shapes are the plugin's public answer: the two `/api` routes serialize
 * them, the agent tools summarize them, and the browser dialog reads the
 * descendant rows to decide whether the success notice must name a failure.
 * They live in one module because the operations in `purge.ts` and `sweep.ts`,
 * the routes, and the tools all have to agree on them.
 */

/** How one descendant of the requested session resolved. */
export interface DescendantPurge {
  id: string
  /** Edge distance from the requested session; a direct child is `1`. */
  depth: number
  ok: boolean
  directories: string[]
  error?: string
}

/** What one successful purge removed. */
export interface PurgeReport {
  sessionId: string
  directories: string[]
  checkpointRemoved: boolean
  detached: boolean
  detachedAgents: number
  terminalsClosed: number
  /** The subagent sessions removed with the requested one, deepest first. */
  descendants: DescendantPurge[]
  /** True when the requested session itself had no trace left (children did). */
  alreadyAbsent: boolean
}

/** One descendant the preview would remove, before anything is touched. */
export interface DescendantPreview {
  id: string
  depth: number
}

/** What a preview found below one session. */
export interface PreviewReport {
  sessionId: string
  descendants: DescendantPreview[]
  total: number
  /** Whether any trace of the requested session still exists. */
  exists: boolean
  /** Existing log directories of the requested session. */
  directories: string[]
  /** Whether a projection checkpoint file exists for the session. */
  checkpoint: boolean
  /** Whether the session still has a live store entry. */
  live: boolean
  /** Whether the session still has a live agent entry. */
  agent: boolean
  /** Ids of workspaces that still account for the session. */
  workspaces: string[]
  /** Whether the session id is still in the archive set. */
  archived: boolean
  /** Whether the session id is still in the pinned set. */
  pinned: boolean
}

/** What one orphan sweep found and removed. */
export interface OrphanSweepReport {
  orphans: string[]
  removed: string[]
  kept: string[]
  dryRun: boolean
}

/**
 * DSH Purge Session — what one operation reports.
 *
 * These shapes are the plugin's public answer: the two `/api` routes serialize
 * them, the agent tools summarize them, and the browser dialog reads the
 * descendant rows to decide whether the success notice must name a failure.
 * They are declared in one module because the producer (`purge.ts`), the
 * on-disk sweep (`artifacts.ts`) and the routes all have to agree on them.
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
}

/** What one orphan sweep found and removed. */
export interface OrphanSweepReport {
  orphans: string[]
  removed: string[]
  kept: string[]
  dryRun: boolean
}
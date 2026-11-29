/**
 * DSH Purge Session — what one operation reports.
 *
 * These shapes are the plugin's public answer: the two `/api` routes serialize
 * them, the agent tools summarize them, and the browser dialog reads the
 * descendant rows to decide whether the success notice must name a failure.
 * They are declared in one module because the producer (`purge.ts`), the
 * on-disk sweep (`artifacts.ts`) and the routes all have to agree on them.
 */
export {};

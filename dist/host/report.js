/**
 * DSH Purge Session — what one operation reports.
 *
 * These shapes are the plugin's public answer: the two `/api` routes serialize
 * them, the agent tools summarize them, and the browser dialog reads the
 * descendant rows to decide whether the success notice must name a failure.
 * They live in one module because the operations in `purge.ts` and `sweep.ts`,
 * the routes, and the tools all have to agree on them.
 */
export {};

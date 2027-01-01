/**
 * DSH Purge Session — the bounded waits.
 *
 * Every wait in a purge is bounded, because a stuck driver, a wedged writer or
 * an idle callback that never fires must not turn a delete into a hang. A
 * timeout only costs a re-sweep, never the deletion itself.
 */

/** Defaults for the bounded waits; overridable through `DSH_PURGE_*` env vars. */
const DEFAULT_IDLE_TIMEOUT_MS = 15_000
const DEFAULT_DRAIN_SETTLE_MS = 250
const DEFAULT_DRAIN_GRACE_MS = 1000

/**
 * Read one finite, non-negative millisecond setting from the environment.
 * An absent, blank or invalid value falls back to the built-in default so a
 * typo cannot turn a bounded delete into an unbounded one.
 */
function readTimeoutEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/** How long the purge waits for a cancelled turn to go idle before deleting anyway. */
export function idleTimeoutMs(): number {
  return readTimeoutEnv('DSH_PURGE_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS)
}

/** How long the purge waits for the store's dispose-time drain to settle. */
export function drainSettleMs(): number {
  return readTimeoutEnv('DSH_PURGE_DRAIN_SETTLE_MS', DEFAULT_DRAIN_SETTLE_MS)
}

/**
 * How long the purge keeps re-checking a detached session's log and checkpoint
 * for late dispose-time writes. The store's `session/disposed` listeners start
 * their drain and cache write without awaiting them, so a slow disk can land a
 * write after the first settle; the bounded grace window gives those writes a
 * chance to land and be swept again.
 */
export function drainGraceMs(): number {
  return readTimeoutEnv('DSH_PURGE_DRAIN_GRACE_MS', DEFAULT_DRAIN_GRACE_MS)
}

/** How long reading a durable header may wait before the purge moves on. */
export function headerTimeoutMs(): number {
  return readTimeoutEnv('DSH_PURGE_HEADER_TIMEOUT_MS', idleTimeoutMs())
}

/** A promise that settles after `ms`, keeping the event loop alive until it does. */
export function sleep(ms: number): Promise<void> {
  return new Promise<void>((settle) => { setTimeout(settle, ms) })
}

/**
 * Resolve `work` unless it takes longer than `ms`.
 *
 * The deadline timer is deliberately NOT `unref`'d: a purge may be the only
 * work the process has in flight, and an unref'd timer would let the event loop
 * drain and the process exit in the middle of a deletion that had already
 * decided to proceed.
 *
 * @param work - the work to await, or a plain value.
 * @param ms - the deadline in milliseconds.
 * @returns the work's result, or `undefined` when the deadline passed first.
 */
export async function bounded<T>(work: Promise<T> | T, ms: number): Promise<T | undefined> {
  // The Node and DOM `setTimeout` declarations disagree on the handle type, and
  // this bundle compiles with both libraries loaded, so the handle is held
  // opaquely rather than named as either one.
  let timer: unknown
  try {
    return await Promise.race([
      Promise.resolve(work),
      new Promise<undefined>((settle) => { timer = setTimeout(settle, ms) }),
    ])
  } finally {
    clearTimeout(timer as Parameters<typeof clearTimeout>[0])
  }
}

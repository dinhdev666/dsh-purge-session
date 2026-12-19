/**
 * DSH Purge Session — the errors this plugin raises, and how one is rendered.
 *
 * A caller that must distinguish "already gone" from a real failure matches on
 * {@link SessionNotFoundError.code} rather than on the message, so the code is
 * a stable marker and the message is not.
 */

/** Raised when a purge found no trace of the requested session anywhere. */
export class SessionNotFoundError extends Error {
  /** Stable marker for callers that must distinguish "already gone". */
  readonly code = 'SESSION_NOT_FOUND'

  /** @param id - the requested Session identity. */
  constructor(id: string) {
    super(`session "${id}" does not exist`)
    this.name = 'SessionNotFoundError'
  }
}

/**
 * The message one thrown value carries.
 *
 * A route, a tool and a log line all have to turn an unknown thrown value into
 * text, and they must agree on how: an `Error` contributes its message, and
 * anything else is stringified.
 *
 * @param error - the caught value.
 * @returns the text to report.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Report one non-fatal purge failure through the Host logger.
 *
 * Most steps of a purge are best-effort except the removal itself: the ones
 * whose failure is worth a line log and continue through this helper, while
 * deliberate control-flow catches stay silent. Every reported line has the
 * same shape — the plugin prefix, what was being done, then the reason — so a
 * new step cannot invent a second format. A Host with no logger, or a logger
 * without `warn`, simply drops the line: a missing log channel must never fail
 * a deletion that had already decided to proceed.
 *
 * @param ctx - Host context.
 * @param message - what the purge was doing, without the plugin prefix.
 * @param error - the caught value, when the failure came from one.
 */
export function warn(ctx: DshContext, message: string, error?: unknown): void {
  const detail = error === undefined ? '' : `: ${errorMessage(error)}`
  ctx.logger?.warn?.(`dsh-purge-session: ${message}${detail}`)
}

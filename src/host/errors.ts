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
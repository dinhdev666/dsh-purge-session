/**
 * DSH Purge Session — the exact Fetch routes.
 *
 * The browser half may only use the browser's seeded module table, and
 * `createTypertRemoteInfo` from `@deepseek-ai/dsh-typert-protocol` is not in it,
 * so a browser contribution cannot use the Typert Remote path. These two exact
 * routes are the same shape `@deepseek-ai/dsh-deepseek-chat-import` uses for its
 * upload route.
 *
 * Exact routes are owner-only: the shared `/api` handler answers 403 for every
 * principal that is not the owner, which is why an unauthenticated probe of a
 * registered route answers **401** — that is the proof the route exists.
 */

import { errorMessage, SessionNotFoundError } from './errors.js'
import { announceRemoval, previewPurge, purgeSession } from './purge.js'

/** Exact route below `/api` that serves one purge request. */
export const PURGE_PATH = '/api/dsh-purge-session/purge'

/** Browser-relative form of {@link PURGE_PATH}; the page resolves it against its document base. */
export const PURGE_ROUTE = PURGE_PATH.slice(1)

/** Exact route below `/api` that answers what a purge would remove. */
export const PREVIEW_PATH = '/api/dsh-purge-session/preview'

/** Browser-relative form of {@link PREVIEW_PATH}. */
export const PREVIEW_ROUTE = PREVIEW_PATH.slice(1)

/** One JSON value either route answers with. */
interface PurgeAnswer {
  ok: boolean
  sessionId?: string
  alreadyAbsent?: boolean
  error?: string
  directories?: string[]
  checkpointRemoved?: boolean
  detached?: boolean
  detachedAgents?: number
  terminalsClosed?: number
  /**
   * The subagent sessions the request covered. A purge reports one row per
   * descendant with `ok`/`directories`; a preview reports the same ids with
   * their depth and nothing else, because nothing was touched.
   */
  descendants?: { id: string; depth: number; ok?: boolean; directories?: string[]; error?: string }[]
}

/** Parse one request's session identity. */
function parseSessionId(request: Request): { sessionId: string } | { error: string } {
  const url = new URL(request.url)
  const id = url.searchParams.get('sessionId')
  if (id === null || id === '') {
    return { error: 'sessionId is required' }
  }
  return { sessionId: id }
}

/** One JSON response with the given status. */
function json(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * One exact route: the envelope both routes share.
 *
 * Parse the identity, answer `{ ok, ... }` with the operation's report, and turn
 * a thrown error into a JSON failure rather than a stack trace — the caller is a
 * browser that can only show `error`. `fail` is where the two routes differ: a
 * purge answers an already-departed session with success, a preview has no such
 * case.
 *
 * @param run - the operation, given the requested identity.
 * @param fail - the answer for a thrown error.
 * @returns the route handler.
 */
function createRoute(
  run: (sessionId: string) => Promise<object>,
  fail: (error: unknown, sessionId: string) => Response,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const parsed = parseSessionId(request)
    if ('error' in parsed) return json({ ok: false, error: parsed.error } satisfies PurgeAnswer, 400)
    try {
      return json({ ok: true, ...await run(parsed.sessionId) } satisfies PurgeAnswer, 200)
    } catch (error) {
      return fail(error, parsed.sessionId)
    }
  }
}

/**
 * The Fetch route that serves one purge request.
 *
 * @param ctx - Host context.
 * @returns the route handler.
 */
export function createPurgeRoute(ctx: DshContext): (request: Request) => Promise<Response> {
  return createRoute(
    (sessionId) => purgeSession(ctx, sessionId),
    (error, sessionId) => error instanceof SessionNotFoundError
      // A row the browser still lists but the Host cannot find is already
      // gone: answering success lets the browser close the dialog and refresh
      // the row away, instead of reporting that a departed session cannot be
      // deleted.
      ? (() => {
          // A session with no live entry has no store disposal to announce, so
          // emit the removal here to drop any stale row the browser still holds.
          announceRemoval(ctx, sessionId)
          return json({ ok: true, sessionId, alreadyAbsent: true } satisfies PurgeAnswer, 200)
        })()
      : json({ ok: false, error: errorMessage(error) } satisfies PurgeAnswer, 500),
  )
}

/**
 * The Fetch route that answers what a purge would remove.
 *
 * The browser calls it before the confirmation dialog is answered, so the
 * dialog can say that the session's subagent sessions go with it. It touches
 * nothing: the same family walk as the purge, without the removal.
 *
 * @param ctx - Host context.
 * @returns the route handler.
 */
export function createPreviewRoute(ctx: DshContext): (request: Request) => Promise<Response> {
  return createRoute(
    (sessionId) => previewPurge(ctx, sessionId),
    (error) => json({ ok: false, error: errorMessage(error) } satisfies PurgeAnswer, 500),
  )
}

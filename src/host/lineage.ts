/**
 * DSH Purge Session — the session family.
 *
 * A session is the root of a tree, not a row. A subagent is a Session of its
 * own (its own log, its own live entries, its own projection checkpoint) linked
 * to its parent only by the durable `SessionHeader.parentSession` field, so a
 * purge that walks one id would leave every descendant behind — and because the
 * Session list is disk ∪ memory, those children keep appearing under a parent
 * that no longer exists.
 *
 * This module resolves that family. It reads three sources and unions them,
 * because each one alone is incomplete, and it walks the result breadth-first
 * with a visited set, so a hand-edited `parentSession` cycle terminates.
 */

import { sessionPersistenceService, sessionQueryService, sessionsService, subagentService } from './services.js'

/**
 * How deep the descendant walk goes. A real delegation tree is shallow; the cap
 * only exists so a hand-edited `parentSession` chain cannot walk forever.
 */
const MAX_DESCENDANT_DEPTH = 32

/** One session found below the requested one, with the depth it was found at. */
export interface DescendantRef {
  id: string
  depth: number
}

/**
 * Read one session header out of either shape a Host hands back.
 *
 * `SessionPersistence.list()` answers with snapshots (`{ header, revision }`)
 * while `SessionStore.list()` answers with live Sessions; a Host may also be
 * old enough to return bare headers. Accepting all three keeps the lineage walk
 * working across releases instead of silently finding no children at all.
 *
 * @param value - one listed entry, in any of those shapes.
 * @returns the header, or `undefined` when the entry carries no usable id.
 */
export function headerOf(value: unknown): DshSessionHeader | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { header?: unknown }
  const candidate = (record.header ?? value) as Partial<DshSessionHeader>
  return typeof candidate.id === 'string' && candidate.id.length > 0
    ? candidate as DshSessionHeader
    : undefined
}

/**
 * Every session header the Host can see, deduplicated by id.
 *
 * Three sources are unioned because each one is blind somewhere: the
 * persistence listing sees durable sessions (including subagent children whose
 * parent is already gone), the live store sees resident sessions whose header
 * may not be flushed yet, and `sessionQuery` sees what the Session list is
 * built from. A source that is missing or throws contributes nothing — the
 * purge must not fail because one optional service is absent.
 *
 * @param ctx - Host context carrying the Harness services.
 * @returns the headers, in first-seen order.
 */
export async function knownSessionHeaders(ctx: DshContext): Promise<DshSessionHeader[]> {
  const byId = new Map<string, DshSessionHeader>()
  const add = (value: unknown): void => {
    const header = headerOf(value)
    if (header !== undefined && !byId.has(header.id)) byId.set(header.id, header)
  }
  try {
    const persistence = sessionPersistenceService(ctx)
    for (const snapshot of await (persistence?.list() ?? [])) add(snapshot)
  } catch { /* an unreadable backend contributes no lineage */ }
  try {
    const sessions = sessionsService(ctx)
    for (const session of sessions?.list() ?? []) add(session)
  } catch { /* a store that cannot list contributes no lineage */ }
  try {
    const query = sessionQueryService(ctx)
    for (const record of await (query?.listSessions?.() ?? [])) add(record)
  } catch { /* an absent query service contributes no lineage */ }
  return [...byId.values()]
}

/**
 * The parent → children index of every subagent session the Host can see.
 *
 * Two relations are indexed, because neither one alone is complete:
 *
 *   - the **header lineage** (`SessionHeader.parentSession` where
 *     `origin === 'subagent'`), which is durable and covers children whose
 *     parent catalog is already gone;
 *   - the **subagent catalog** (`ctx.subagents.listDescendants`), which covers
 *     a child that has no readable header of its own yet.
 *
 * `origin` is the discriminator, exactly as the shipped `dsh-session` header
 * contract and the `dsh-api-session-controller` client lineage require: a fork
 * records where it branched from but is a conversation of its own, so it is
 * never indexed as a child.
 *
 * @param ctx - Host context carrying the Harness services.
 * @param roots - identities whose catalogs are read, in caller order.
 * @returns the index, keyed by the parent id as it was stored.
 */
async function subagentIndex(ctx: DshContext, roots: string[]): Promise<Map<string, string[]>> {
  const index = new Map<string, string[]>()
  const link = (parent: string, child: string): void => {
    if (parent.length === 0 || child.length === 0 || parent === child) return
    const list = index.get(parent)
    if (list === undefined) index.set(parent, [child])
    else if (!list.includes(child)) list.push(child)
  }
  for (const header of await knownSessionHeaders(ctx)) {
    const parent = header.parentSession
    if (typeof parent !== 'string' || header.origin !== 'subagent') continue
    link(parent, header.id)
  }
  const subagents = subagentService(ctx)
  if (subagents?.listDescendants !== undefined) {
    for (const root of roots) {
      try {
        for (const entry of await (subagents.listDescendants(root) ?? [])) {
          if (entry?.kind !== 'child') continue
          if (typeof entry.id !== 'string' || entry.id.length === 0) continue
          link(typeof entry.parentId === 'string' ? entry.parentId : root, entry.id)
        }
      } catch {
        // A root whose catalog cannot be read simply has no catalog children;
        // the header lineage above is still walked.
      }
    }
  }
  return index
}

/**
 * Every subagent session below one session, deepest first.
 *
 * The walk is breadth-first from every spelling of the requested id, so a child
 * is found regardless of which spelling its parent recorded, and a visited set
 * makes a hand-edited `parentSession` cycle terminate instead of looping. The
 * result is reversed, so a descendant is always removed before the session it
 * descends from: no child outlives its parent by more than one call.
 *
 * The family is gathered **before** anything is removed, because the catalog
 * walk reads the root's own log — deleting the root first would make its
 * descendants undiscoverable.
 *
 * @param ctx - Host context carrying the Harness services.
 * @param roots - candidate identities of the requested session.
 * @returns the descendants, deepest first.
 */
export async function collectDescendants(ctx: DshContext, roots: string[]): Promise<DescendantRef[]> {
  const index = await subagentIndex(ctx, roots)
  const seen = new Set<string>(roots)
  const found: DescendantRef[] = []
  let frontier: string[] = [...roots]
  for (let depth = 1; frontier.length > 0 && depth <= MAX_DESCENDANT_DEPTH; depth += 1) {
    const next: string[] = []
    for (const parent of frontier) {
      for (const child of index.get(parent) ?? []) {
        if (seen.has(child)) continue
        seen.add(child)
        found.push({ id: child, depth })
        next.push(child)
      }
    }
    frontier = next
  }
  return found.reverse()
}
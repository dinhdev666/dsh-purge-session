// Shared fixtures for the committed test suite. Nothing here touches a real
// DSH_HOME: every test that needs a home gets a fresh temp directory and
// restores the previous DSH_HOME when it finishes.
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { encodeSegment, projectKey } from '../dist/host/paths.js'

export const SETTLE_MS = 250

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** A throwaway DSH_HOME bound to the test's lifetime. */
export async function makeHome(t, prefix = 'dsh-purge-test-') {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(root, { recursive: true, force: true })
  })
  return root
}

export async function writeAt(file, content = 'fixture') {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content)
  return file
}

/** Create a fake durable session log directory under <home>/sessions. */
export async function makeLogDir(home, cwd, id, fileName = 'session.v4.jsonl.zstd') {
  const dir = join(home, 'sessions', projectKey(cwd), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, fileName), 'fixture')
  return dir
}

export async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** Backdate a file or directory so age guards can be exercised deterministically. */
export async function age(path, ageMs) {
  const stamp = new Date(Date.now() - ageMs)
  await utimes(path, stamp, stamp)
}

/** A minimal Cordis-like context recording effects, warnings, emits and stop dispatches. */
export function createContext(services = {}, options = {}) {
  const warnings = []
  const emitted = []
  const parallels = []
  const effects = []
  const ctx = {
    logger: { warn: (...args) => { warnings.push(args.map(String).join(' ')) } },
    effect(callback, label) {
      const result = callback()
      effects.push({ label, result })
      return typeof result === 'function' ? result : () => {}
    },
    emit(event, ...args) {
      emitted.push({ event, args })
    },
    parallel: options.parallel ?? (async (event, payload) => {
      parallels.push({ event, payload })
      return []
    }),
    get(name) {
      return services[name]
    },
  }
  return { ctx, warnings, emitted, parallels, effects, services }
}

export function makeSession(id, header = {}) {
  return { id, header: { id, ...header } }
}

export function makeEntry(session) {
  return { id: session.id, session }
}

/**
 * A stand-in for @deepseek-ai/dsh-session-store. `detachEntered` removes the
 * entry and runs `onDispose`, which tests use to model the persistence/cache
 * writes that the real store's `session/disposed` listeners perform.
 */
export function fakeSessions({ entries = [], omitDetach = false, detachThrows = false, onDispose, flush } = {}) {
  const store = new Map(entries.map((entry) => [entry.id, entry]))
  const calls = []
  const sessions = {
    store,
    get(id) {
      return store.get(id)?.session
    },
    list() {
      return [...store.values()].map((entry) => entry.session)
    },
    async flush(session) {
      calls.push(['flush', session.id])
      if (flush) return flush(session)
      return true
    },
    detachEntered(entry) {
      calls.push(['detach', entry.id])
      if (detachThrows) throw new Error('store refused to detach')
      store.delete(entry.id)
      onDispose?.(entry)
    },
  }
  if (omitDetach) delete sessions.detachEntered
  return { sessions, calls }
}

export function fakeAgents({ entries = [], get, omitDetach = false, detachThrows = false } = {}) {
  const store = new Map(entries.map((entry) => [entry.id, entry]))
  const calls = []
  const agents = {
    store,
    get(id) {
      if (get) return get(id)
      return store.get(id)?.agent
    },
    list() {
      return [...store.values()].map((entry) => entry.agent)
    },
    detachEntered(entry) {
      calls.push(['detach', entry.id])
      if (detachThrows) throw new Error('registry refused to detach')
      store.delete(entry.id)
    },
  }
  if (omitDetach) delete agents.detachEntered
  return { agents, calls }
}

export function fakeWorkspaceRegistry({
  workspaces = [],
  headers = new Map(),
  sessionPaths = new Map(),
  archived = [],
  pinned = [],
  onArchive,
  onUnarchive,
  onUnpin,
  onPin,
} = {}) {
  const calls = []
  const archivedSet = new Set(archived)
  const pinnedSet = new Set(pinned)
  const registry = {
    headers,
    sessionPaths,
    get archivedSessionIds() {
      return [...archivedSet]
    },
    get pinnedSessionIds() {
      return [...pinnedSet]
    },
    list() {
      return workspaces
    },
    async archiveSession(id, options) {
      calls.push(['archive', id, options])
      if (onArchive) await onArchive(id, options)
      archivedSet.add(id)
      pinnedSet.delete(id)
    },
    async unarchiveSession(id) {
      calls.push(['unarchive', id])
      if (onUnarchive) await onUnarchive(id)
      archivedSet.delete(id)
    },
    async unpinSession(id) {
      calls.push(['unpin', id])
      if (onUnpin) await onUnpin(id)
      pinnedSet.delete(id)
    },
    async pinSession(id) {
      calls.push(['pin', id])
      if (onPin) await onPin(id)
      pinnedSet.add(id)
    },
  }
  return { registry, calls, archivedSet, pinnedSet }
}

export function fakeWorkspace(id, sessionIds = [], { detachImpl } = {}) {
  const calls = []
  const workspace = {
    id,
    sessionIds: [...sessionIds],
    async detachSession(sessionId) {
      calls.push(sessionId)
      if (detachImpl) return detachImpl(sessionId)
      workspace.sessionIds = workspace.sessionIds.filter((entry) => entry !== sessionId)
    },
  }
  return { workspace, calls }
}

export function fakeProjectionCache({ rows = [], deleteImpl } = {}) {
  const present = new Set(rows)
  const calls = []
  const cache = {
    table: {
      async delete(key) {
        calls.push(key)
        if (deleteImpl) return deleteImpl(key, present)
        const had = present.delete(key)
        return had
      },
    },
  }
  return { cache, calls, rows: present }
}

export function fakeTerminals({ listImpl, killImpl } = {}) {
  const calls = []
  const terminals = {
    list(owner) {
      calls.push(['list', owner])
      return listImpl ? listImpl(owner) : []
    },
    async kill(owner, id, reason) {
      calls.push(['kill', owner, id, reason])
      return killImpl ? killImpl(owner, id) : true
    },
  }
  return { terminals, calls }
}

export function fakePersistence(headers = []) {
  const calls = []
  const persistence = {
    async list() {
      calls.push(['list'])
      return headers.map((header) => ({ header }))
    },
    async open(id, access) {
      calls.push(['open', id, access])
      const header = headers.find((entry) => entry.id === id)
      if (header === undefined) throw new Error(`ENOENT: ${id}`)
      return {
        header,
        async close() {
          calls.push(['close', id])
        },
      }
    },
  }
  return { persistence, calls }
}

export function fakeSubagents({ listImpl } = {}) {
  const calls = []
  return {
    subagents: {
      async listDescendants(root) {
        calls.push(root)
        return listImpl ? listImpl(root) : []
      },
    },
    calls,
  }
}

export function fakeSessionQuery(headers = []) {
  return {
    async listSessions() {
      return headers.map((header) => ({ header }))
    },
  }
}

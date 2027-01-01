import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import {
  PREVIEW_PATH,
  PREVIEW_ROUTE,
  PURGE_PATH,
  PURGE_ROUTE,
  createPreviewRoute,
  createPurgeRoute,
} from '../dist/host/routes.js'
import * as toolModule from '../dist/host/tools.js'
import { encodeSegment, projectionRoot } from '../dist/host/paths.js'
import {
  age,
  createContext,
  exists,
  fakeAgents,
  fakePersistence,
  fakeProjectionCache,
  fakeSessions,
  fakeTerminals,
  fakeWorkspace,
  fakeWorkspaceRegistry,
  makeEntry,
  makeHome,
  makeLogDir,
  makeSession,
  writeAt,
} from './helpers.mjs'

function request(path, id) {
  const url = id === undefined
    ? `http://localhost${path}`
    : `http://localhost${path}?sessionId=${encodeURIComponent(id)}`
  return new Request(url, { method: 'POST' })
}

function assertJsonResponse(response, status) {
  assert.equal(response.status, status)
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  assert.equal(response.headers.get('cache-control'), 'no-store')
}

test('route constants are exact and exposed in browser-relative form', () => {
  assert.equal(PURGE_PATH, '/api/dsh-purge-session/purge')
  assert.equal(PREVIEW_PATH, '/api/dsh-purge-session/preview')
  assert.equal(PURGE_ROUTE, 'api/dsh-purge-session/purge')
  assert.equal(PREVIEW_ROUTE, 'api/dsh-purge-session/preview')
})

test('the purge route answers 200 with the report and 400 without a sessionId', async (t) => {
  const home = await makeHome(t)
  const id = 'session-route'
  const dir = await makeLogDir(home, '/work/app', id)
  const { sessions } = fakeSessions()
  const { persistence } = fakePersistence([{ id, cwd: '/work/app' }])
  const { cache } = fakeProjectionCache()
  const { ctx } = createContext({ sessions, sessionPersistence: persistence, sessionProjectionCache: cache })
  const route = createPurgeRoute(ctx)

  const missing = await route(request(PURGE_PATH))
  assertJsonResponse(missing, 400)
  assert.deepEqual(await missing.json(), { ok: false, error: 'sessionId is required' })

  const response = await route(request(PURGE_PATH, id))
  assertJsonResponse(response, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.sessionId, id)
  assert.equal(body.alreadyAbsent, false)
  assert.ok(body.directories.includes(dir))
  assert.equal(await exists(dir), false)
})

test('the purge route maps SessionNotFoundError to a successful alreadyAbsent answer', async (t) => {
  await makeHome(t)
  const { sessions } = fakeSessions()
  const { persistence } = fakePersistence([])
  const { cache } = fakeProjectionCache()
  const { ctx, emitted } = createContext({ sessions, sessionPersistence: persistence, sessionProjectionCache: cache })
  const response = await createPurgeRoute(ctx)(request(PURGE_PATH, 'session-gone'))
  assertJsonResponse(response, 200)
  assert.deepEqual(await response.json(), { ok: true, sessionId: 'session-gone', alreadyAbsent: true })
  const removedEvents = emitted.filter((entry) => entry.event === 'api-session/removed').map((entry) => entry.args[0])
  assert.deepEqual(removedEvents, ['session-gone'], 'a stale browser row must be dropped by the removal event')
})

test('the purge route maps a real failure to a 500 JSON answer', async (t) => {
  const home = await makeHome(t)
  const id = 'session-route-fail'
  await makeLogDir(home, '/work/app', id)
  const { sessions } = fakeSessions({ entries: [makeEntry(makeSession(id, { id, cwd: '/work/app' }))] })
  const { persistence } = fakePersistence([{ id, cwd: '/work/app' }])
  const { cache } = fakeProjectionCache({
    rows: [id],
    deleteImpl: () => { throw new Error('projection domain closed') },
  })
  const { ctx } = createContext({ sessions, sessionPersistence: persistence, sessionProjectionCache: cache })
  const response = await createPurgeRoute(ctx)(request(PURGE_PATH, id))
  assertJsonResponse(response, 500)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.match(body.error, /projection checkpoint.*projection domain closed/i)
})

test('the preview route reports the family without touching it', async (t) => {
  const home = await makeHome(t)
  const root = 'session-preview'
  const child = 'preview-child'
  const rootDir = await makeLogDir(home, '/work/app', root)
  const childDir = await makeLogDir(home, '/work/app', child)
  const headers = [
    { id: root, cwd: '/work/app' },
    { id: child, cwd: '/work/app', origin: 'subagent', parentSession: root },
  ]
  const { sessions } = fakeSessions()
  const { persistence } = fakePersistence(headers)
  const { ctx } = createContext({ sessions, sessionPersistence: persistence })
  const route = createPreviewRoute(ctx)

  const missing = await route(request(PREVIEW_PATH))
  assertJsonResponse(missing, 400)

  const response = await route(request(PREVIEW_PATH, root))
  assertJsonResponse(response, 200)
  assert.deepEqual(await response.json(), {
    ok: true,
    sessionId: root,
    descendants: [{ id: child, depth: 1 }],
    total: 1,
    exists: true,
    directories: [rootDir],
    checkpoint: false,
    live: false,
    agent: false,
    workspaces: [],
    archived: false,
    pinned: false,
  })
  assert.equal(await exists(rootDir), true)
  assert.equal(await exists(childDir), true)
})

test('the preview route reports the root trace without touching it', async (t) => {
  const home = await makeHome(t)
  const id = 'session-rich-preview'
  const dir = await makeLogDir(home, '/work/app', id)
  const checkpoint = await writeAt(join(projectionRoot(), `${encodeSegment(id)}.json`), '{}')
  const header = { id, cwd: '/work/app' }
  const { sessions } = fakeSessions({ entries: [makeEntry(makeSession(id, header))] })
  const { agents } = fakeAgents({ entries: [{ id, agent: { id, status: 'idle' } }] })
  const { persistence } = fakePersistence([header])
  const ws = fakeWorkspace('ws-rich', [id])
  const { registry } = fakeWorkspaceRegistry({
    workspaces: [ws.workspace],
    archived: [id],
    pinned: [id],
  })
  const { ctx } = createContext({ sessions, agents, sessionPersistence: persistence, workspaceRegistry: registry })

  const response = await createPreviewRoute(ctx)(request(PREVIEW_PATH, id))
  assertJsonResponse(response, 200)
  const body = await response.json()
  assert.equal(body.exists, true)
  assert.deepEqual(body.directories, [dir])
  assert.equal(body.checkpoint, true)
  assert.equal(body.live, true)
  assert.equal(body.agent, true)
  assert.deepEqual(body.workspaces, ['ws-rich'])
  assert.equal(body.archived, true)
  assert.equal(body.pinned, true)
  assert.equal(await exists(dir), true)
  assert.equal(await exists(checkpoint), true)
  assert.equal(ws.workspace.sessionIds.includes(id), true)
})

test('preview_purge is registered as a read-only agent tool and reports ids with depth', async (t) => {
  assert.equal(typeof toolModule.previewPurgeTool, 'function')
  const headers = [
    { id: 'session-root', cwd: '/work/app' },
    { id: 'child', cwd: '/work/app', origin: 'subagent', parentSession: 'session-root' },
    { id: 'grand', cwd: '/work/app', origin: 'subagent', parentSession: 'child' },
  ]
  const { persistence } = fakePersistence(headers)
  const { sessions } = fakeSessions()
  const { ctx } = createContext({ sessions, sessionPersistence: persistence })
  const tool = toolModule.previewPurgeTool(ctx)
  assert.equal(tool.name, 'preview_purge')
  assert.match(tool.description, /without (removing|deleting)/i)
  const answer = await tool.execute({ sessionId: 'session-root' })
  assert.match(answer, /2 subagent sessions/i)
  assert.match(answer, /grand \(depth 2\)/)
  assert.match(answer, /child \(depth 1\)/)
  assert.deepEqual(tool.output.render({}, answer), [{ type: 'text', text: answer }])
})

test('purge_session reports an already-absent root without claiming its log was removed', async (t) => {
  const home = await makeHome(t)
  const child = 'orphan-child'
  const childDir = await makeLogDir(home, '/work/app', child)
  const headers = [{ id: child, cwd: '/work/app', origin: 'subagent', parentSession: 'session-missing-root' }]
  const { persistence } = fakePersistence(headers)
  const { sessions } = fakeSessions()
  const { cache } = fakeProjectionCache({ rows: [child] })
  const { ctx } = createContext({ sessions, sessionPersistence: persistence, sessionProjectionCache: cache })
  const tool = toolModule.purgeSessionTool(ctx)

  const answer = await tool.execute({ sessionId: 'session-missing-root' })
  assert.match(answer, /already absent/i)
  assert.doesNotMatch(answer, /Its log, workspace accounting, live entry, and registry entries were removed/i)
  assert.match(answer, /1 subagent session/i)
  assert.equal(await exists(childDir), false)
})

test('purge_session validates its sessionId argument', async () => {
  const { ctx } = createContext({})
  const tool = toolModule.purgeSessionTool(ctx)
  await assert.rejects(() => tool.execute({}), /purge_session requires a sessionId/)
  await assert.rejects(() => tool.execute({ sessionId: '' }), /purge_session requires a sessionId/)
})

test('purge_session reports only the traces that were actually removed', async (t) => {
  await makeHome(t)
  const id = 'session-terminal-only'
  const owner = { id, status: 'idle' }
  const { sessions } = fakeSessions()
  const { agents } = fakeAgents({ get: (key) => (key === id ? owner : undefined) })
  const { terminals } = fakeTerminals({ listImpl: () => [{ sessionId: 'term-only' }] })
  const { persistence } = fakePersistence([])
  const { cache } = fakeProjectionCache()
  const { ctx } = createContext({ sessions, agents, terminals, sessionPersistence: persistence, sessionProjectionCache: cache })
  const tool = toolModule.purgeSessionTool(ctx)
  const answer = await tool.execute({ sessionId: id })
  assert.match(answer, /closed 1 terminal/i)
  assert.doesNotMatch(answer, /Its log, workspace accounting, live entry, and registry entries were removed/i)
})

test('purge_sessions validates input and reports partial failures while continuing', async (t) => {
  const home = await makeHome(t)
  const good = 'session-batch-good'
  const dir = await makeLogDir(home, '/work/app', good)
  const { persistence } = fakePersistence([])
  const { cache } = fakeProjectionCache()
  const { ctx } = createContext({ sessions: fakeSessions().sessions, sessionPersistence: persistence, sessionProjectionCache: cache })
  const tool = toolModule.purgeSessionsTool(ctx)
  assert.equal(tool.name, 'purge_sessions')
  await assert.rejects(() => tool.execute({}), /non-empty sessionIds array/)
  await assert.rejects(() => tool.execute({ sessionIds: [] }), /non-empty sessionIds array/)
  await assert.rejects(() => tool.execute({ sessionIds: ['ok', ''] }), /non-empty string/)
  await assert.rejects(() => tool.execute({ sessionIds: Array.from({ length: 101 }, (_, index) => `s-${index}`) }), /at most 100/)

  const answer = await tool.execute({ sessionIds: [good, 'session-batch-ghost', good] })
  assert.match(answer, /Deleted 1 of 2 sessions\./)
  assert.match(answer, new RegExp(`Deleted session ${good}`))
  assert.match(answer, /Could not delete session session-batch-ghost: session "session-batch-ghost" does not exist/)
  assert.equal(await exists(dir), false)
})

test('sweep_orphaned_checkpoints defaults to a dry run and reports the query', async (t) => {
  await makeHome(t)
  await ensureProjectionRoot()
  const file = await writeAt(join(projectionRoot(), `${encodeSegment('session-orphan')}.json`), '{}')
  await age(file, 25 * 60 * 60 * 1000)
  const { cache } = fakeProjectionCache()
  const { ctx } = createContext({
    sessionProjectionCache: cache,
    sessionPersistence: fakePersistence([]).persistence,
  })
  const tool = toolModule.sweepOrphanedCheckpointsTool(ctx)
  const answer = await tool.execute({})
  assert.match(answer, /1 orphaned session checkpoint/i)
  assert.match(answer, /Nothing was removed/)
  assert.equal(await exists(file), true)
})

test('sweep_orphaned_checkpoints lists only checkpoints it actually removed', async (t) => {
  await makeHome(t)
  await ensureProjectionRoot()
  const stuck = await writeAt(join(projectionRoot(), `${encodeSegment('session-stuck')}.json`), '{}')
  await age(stuck, 25 * 60 * 60 * 1000)
  const cache = { table: { async delete() { throw new Error('cache domain closed') } } }
  const { ctx } = createContext({
    sessionProjectionCache: cache,
    sessionPersistence: fakePersistence([]).persistence,
  })
  const tool = toolModule.sweepOrphanedCheckpointsTool(ctx)
  const answer = await tool.execute({ dryRun: false })
  assert.match(answer, /could not be removed|not removed/i)
  assert.doesNotMatch(answer, /Removed 0 orphaned session checkpoint\(s\): session-stuck\./)
  assert.equal(await exists(stuck), true)
})

test('sweep_orphaned_checkpoints rejects an invalid minAgeMs through the tool', async (t) => {
  await makeHome(t)
  await ensureProjectionRoot()
  const { cache } = fakeProjectionCache()
  const { ctx } = createContext({
    sessionProjectionCache: cache,
    sessionPersistence: fakePersistence([]).persistence,
  })
  const tool = toolModule.sweepOrphanedCheckpointsTool(ctx)
  await assert.rejects(() => tool.execute({ dryRun: false, minAgeMs: Number.NaN }), RangeError)
})

async function ensureProjectionRoot() {
  await writeAt(join(projectionRoot(), '.keep'), '')
}

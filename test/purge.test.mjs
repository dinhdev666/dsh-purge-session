import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { SessionNotFoundError } from '../dist/host/errors.js'
import { encodeSegment, projectionRoot } from '../dist/host/paths.js'
import { previewPurge, purgeSession } from '../dist/host/purge.js'
import {
  createContext,
  exists,
  fakeAgents,
  fakePersistence,
  fakeProjectionCache,
  fakeSessionQuery,
  fakeSessions,
  fakeSubagents,
  fakeTerminals,
  fakeWorkspace,
  fakeWorkspaceRegistry,
  makeEntry,
  makeHome,
  makeLogDir,
  makeSession,
  sleep,
  writeAt,
} from './helpers.mjs'

const CWD = '/work/app'

async function checkpointFor(id) {
  return writeAt(join(projectionRoot(), `${encodeSegment(id)}.json`), `{"id":${JSON.stringify(id)}}`)
}

test('purgeSession removes the root and its subagent subtree deepest-first, leaving forks and bystanders intact', async (t) => {
  const home = await makeHome(t)
  const headers = [
    { id: 'session-root', cwd: CWD },
    { id: 'child', cwd: CWD, origin: 'subagent', parentSession: 'session-root' },
    { id: 'grand', cwd: CWD, origin: 'subagent', parentSession: 'child' },
    { id: 'fork', cwd: CWD, parentSession: 'session-root', isSeeded: true },
    { id: 'bystander', cwd: CWD },
  ]
  const dirs = {}
  const checkpoints = {}
  for (const header of headers) {
    dirs[header.id] = await makeLogDir(home, CWD, header.id)
    checkpoints[header.id] = await checkpointFor(header.id)
  }

  const disposeOrder = []
  const live = [makeEntry(makeSession('session-root', headers[0])), makeEntry(makeSession('child', headers[1]))]
  const { sessions, calls: sessionCalls } = fakeSessions({
    entries: live,
    onDispose: (entry) => { disposeOrder.push(entry.id) },
  })
  const agentEntries = ['session-root', 'child'].map((id) => ({ id, agent: { id, status: 'idle' } }))
  const { agents, calls: agentCalls } = fakeAgents({ entries: agentEntries })
  const { persistence } = fakePersistence(headers)
  const { subagents } = fakeSubagents()
  const { cache, calls: cacheCalls } = fakeProjectionCache({ rows: ['session-root', 'child', 'grand'] })
  const ws1 = fakeWorkspace('ws-1', ['session-root', 'child', 'grand', 'bystander'])
  const ws2 = fakeWorkspace('ws-2', ['fork', 'session-root'])
  const registryHeaders = new Map([['session-root', headers[0]], ['child', headers[1]], ['fork', headers[3]]])
  const registryPaths = new Map([['session-root', CWD], ['child', CWD], ['fork', CWD]])
  const { registry, calls: registryCalls } = fakeWorkspaceRegistry({
    workspaces: [ws1.workspace, ws2.workspace],
    headers: registryHeaders,
    sessionPaths: registryPaths,
    archived: ['session-root', 'child', 'fork'],
    pinned: ['grand', 'bystander'],
  })
  const { ctx, emitted, warnings } = createContext({
    sessions,
    agents,
    sessionPersistence: persistence,
    sessionQuery: fakeSessionQuery(headers),
    subagents,
    sessionProjectionCache: cache,
    workspaceRegistry: registry,
  })

  const report = await purgeSession(ctx, 'session-root')

  assert.equal(report.sessionId, 'session-root')
  assert.equal(report.alreadyAbsent, false)
  assert.equal(report.detached, true)
  assert.equal(report.checkpointRemoved, true)
  // The root report counts the root's own live agent; the child's count lives in its descendant row.
  assert.equal(report.detachedAgents, 1)
  assert.deepEqual(report.descendants.map((entry) => [entry.id, entry.depth, entry.ok]), [
    ['grand', 2, true],
    ['child', 1, true],
  ])
  assert.deepEqual(report.descendants[0].directories, [dirs.grand])
  assert.deepEqual(report.descendants[1].directories, [dirs.child])
  assert.ok(report.directories.includes(dirs['session-root']))

  for (const id of ['session-root', 'child', 'grand']) {
    assert.equal(await exists(dirs[id]), false, `log ${id}`)
    assert.equal(await exists(checkpoints[id]), false, `checkpoint ${id}`)
  }
  for (const id of ['fork', 'bystander']) {
    assert.equal(await exists(dirs[id]), true, `log ${id} must survive`)
    assert.equal(await exists(checkpoints[id]), true, `checkpoint ${id} must survive`)
  }

  assert.deepEqual(ws1.workspace.sessionIds, ['bystander'])
  assert.deepEqual(ws2.workspace.sessionIds, ['fork'])
  assert.deepEqual([...registry.archivedSessionIds].sort(), ['fork'])
  assert.deepEqual([...registry.pinnedSessionIds].sort(), ['bystander'])
  assert.equal(registryHeaders.has('session-root'), false)
  assert.equal(registryHeaders.has('child'), false)
  assert.equal(registryHeaders.has('fork'), true)
  assert.equal(registryPaths.has('session-root'), false)
  assert.equal(registryPaths.has('fork'), true)

  assert.deepEqual(disposeOrder, ['child', 'session-root'])
  assert.deepEqual(agentCalls.map((call) => call[1]).sort(), ['child', 'session-root'])
  assert.ok(sessionCalls.some((call) => call[0] === 'flush' && call[1] === 'session-root'))
  assert.ok(cacheCalls.includes('session-root'))
  assert.ok(cacheCalls.includes('child'))
  assert.ok(cacheCalls.includes('grand'))
  assert.equal(cacheCalls.includes('fork'), false)
  assert.equal(cacheCalls.includes('bystander'), false)
  assert.ok(registryCalls.some((call) => call[0] === 'unarchive' && call[1] === 'session-root'))
  assert.ok(registryCalls.some((call) => call[0] === 'unpin' && call[1] === 'grand'))

  const removedEvents = emitted.filter((entry) => entry.event === 'api-session/removed').map((entry) => entry.args[0])
  assert.deepEqual(removedEvents, ['grand'])
  assert.deepEqual(warnings, [])
})

test('purgeSession closes every terminal snapshot field spelling and counts only real kills', async (t) => {
  const home = await makeHome(t)
  const id = 'session-term'
  await makeLogDir(home, CWD, id)
  const header = { id, cwd: CWD }
  const session = makeSession(id, header)
  const entry = makeEntry(session)
  const { sessions } = fakeSessions({ entries: [entry] })
  const owner = { id, status: 'idle' }
  const { agents } = fakeAgents({ entries: [{ id, agent: owner }] })
  const { terminals, calls } = fakeTerminals({
    listImpl: () => [
      { sessionId: 'term-1', type: 'bash', status: 'running' },
      { id: 'legacy-id' },
      { terminalId: 'legacy-terminal' },
      { sessionId: 'term-closing' },
    ],
    killImpl: (_owner, terminalId) => terminalId !== 'term-closing',
  })
  const { persistence } = fakePersistence([header])
  const { cache } = fakeProjectionCache()
  const { ctx, warnings } = createContext({
    sessions,
    agents,
    terminals,
    sessionPersistence: persistence,
    sessionProjectionCache: cache,
  })

  const report = await purgeSession(ctx, id)
  const kills = calls.filter((call) => call[0] === 'kill')
  assert.deepEqual(kills.map((call) => [call[2], call[3]]), [
    ['term-1', 'session deleted'],
    ['legacy-id', 'session deleted'],
    ['legacy-terminal', 'session deleted'],
    ['term-closing', 'session deleted'],
  ])
  assert.equal(report.terminalsClosed, 3)
  assert.deepEqual(warnings, [])
})

test('purgeSession aborts before removing anything when the live store refuses to detach', async (t) => {
  const home = await makeHome(t)
  const id = 'session-detach-fail'
  const dir = await makeLogDir(home, CWD, id)
  const checkpoint = await checkpointFor(id)
  const header = { id, cwd: CWD }
  const entry = makeEntry(makeSession(id, header))
  const { sessions, calls } = fakeSessions({ entries: [entry], detachThrows: true })
  const { persistence } = fakePersistence([header])
  const { cache, calls: cacheCalls } = fakeProjectionCache({ rows: [id] })
  const ws = fakeWorkspace('ws', [id])
  const { registry } = fakeWorkspaceRegistry({ workspaces: [ws.workspace] })
  const { ctx, warnings } = createContext({
    sessions,
    sessionPersistence: persistence,
    sessionProjectionCache: cache,
    workspaceRegistry: registry,
  })

  await assert.rejects(() => purgeSession(ctx, id), /detach.*store refused to detach/i)
  assert.ok(calls.some((call) => call[0] === 'detach'))
  assert.equal(await exists(dir), true)
  assert.equal(await exists(checkpoint), true)
  assert.deepEqual(ws.workspace.sessionIds, [id])
  assert.deepEqual(cacheCalls, [])
  assert.ok(warnings.some((line) => /could not detach the live session/.test(line)))
})

test('purgeSession uses the store-delete fallback only when it really removes the entry, and announces the removal itself', async (t) => {
  const home = await makeHome(t)
  const id = 'session-fallback'
  await makeLogDir(home, CWD, id)
  const header = { id, cwd: CWD }
  const entry = makeEntry(makeSession(id, header))
  const { sessions, calls } = fakeSessions({ entries: [entry], omitDetach: true })
  const { persistence } = fakePersistence([header])
  const { cache } = fakeProjectionCache({ rows: [id] })
  const { ctx, emitted } = createContext({
    sessions,
    sessionPersistence: persistence,
    sessionProjectionCache: cache,
  })

  const report = await purgeSession(ctx, id)
  assert.equal(report.detached, true)
  assert.equal(sessions.store.has(id), false)
  assert.ok(calls.some((call) => call[0] === 'detach') === false)
  const removedEvents = emitted.filter((entry) => entry.event === 'api-session/removed').map((entry) => entry.args[0])
  assert.deepEqual(removedEvents, [id])
})

test('purgeSession refuses to report success when a live session has no store entry to detach', async (t) => {
  const home = await makeHome(t)
  const id = 'session-no-entry'
  const dir = await makeLogDir(home, CWD, id)
  const header = { id, cwd: CWD }
  const session = makeSession(id, header)
  const store = new Map()
  const sessions = {
    store,
    get: (key) => (key === id ? session : undefined),
    list: () => [session],
    flush: async () => true,
    detachEntered: () => {},
  }
  const { persistence } = fakePersistence([header])
  const { cache } = fakeProjectionCache({ rows: [id] })
  const { ctx } = createContext({ sessions, sessionPersistence: persistence, sessionProjectionCache: cache })

  await assert.rejects(() => purgeSession(ctx, id), /live session.*(store entry|detach)/i)
  assert.equal(await exists(dir), true)
})

test('purgeSession surfaces a projection-checkpoint failure and keeps the log and workspace accounting', async (t) => {
  const home = await makeHome(t)
  const id = 'session-ckpt-fail'
  const dir = await makeLogDir(home, CWD, id)
  const header = { id, cwd: CWD }
  const { sessions } = fakeSessions({ entries: [makeEntry(makeSession(id, header))] })
  const { persistence } = fakePersistence([header])
  const { cache } = fakeProjectionCache({
    rows: [id],
    deleteImpl: () => { throw new Error('projection domain closed') },
  })
  const ws = fakeWorkspace('ws', [id])
  const { registry, archivedSet, pinnedSet } = fakeWorkspaceRegistry({
    workspaces: [ws.workspace],
    archived: [id],
    pinned: [id],
  })
  const { ctx, warnings } = createContext({
    sessions,
    sessionPersistence: persistence,
    sessionProjectionCache: cache,
    workspaceRegistry: registry,
  })

  await assert.rejects(() => purgeSession(ctx, id), /projection checkpoint.*projection domain closed/i)
  assert.equal(await exists(dir), true)
  assert.deepEqual(ws.workspace.sessionIds, [id])
  assert.equal(archivedSet.has(id), true, 'a failed purge must not archive the session')
  assert.equal(archivedSet.has('ckpt-fail'), false, 'the other id spelling must not stay archived')
  assert.equal(pinnedSet.has(id), true, 'a failed purge must restore the pinned state')
  assert.ok(warnings.some((line) => /projection checkpoint/.test(line)))
})

test('purgeSession surfaces a workspace-detach failure after cleaning the registry sets', async (t) => {
  const home = await makeHome(t)
  const id = 'session-ws-fail'
  const dir = await makeLogDir(home, CWD, id)
  const header = { id, cwd: CWD }
  const { sessions } = fakeSessions({ entries: [makeEntry(makeSession(id, header))] })
  const { persistence } = fakePersistence([header])
  const { cache } = fakeProjectionCache({ rows: [id] })
  const ws = fakeWorkspace('ws', [id], { detachImpl: () => { throw new Error('workspace disk full') } })
  const { registry, archivedSet } = fakeWorkspaceRegistry({
    workspaces: [ws.workspace],
    archived: [id],
    pinned: [id],
  })
  const { ctx, warnings } = createContext({
    sessions,
    sessionPersistence: persistence,
    sessionProjectionCache: cache,
    workspaceRegistry: registry,
  })

  await assert.rejects(() => purgeSession(ctx, id), /workspace.*workspace disk full/i)
  assert.equal(await exists(dir), false)
  assert.deepEqual(ws.workspace.sessionIds, [id])
  assert.equal(archivedSet.has(id), false)
  assert.ok(warnings.some((line) => /could not detach session/.test(line)))
})

test('purgeSession treats a terminal-only trace as found instead of SessionNotFoundError', async (t) => {
  await makeHome(t)
  const id = 'session-term-only'
  const owner = { id, status: 'idle' }
  const { sessions } = fakeSessions()
  const { agents } = fakeAgents({ get: (key) => (key === id ? owner : undefined) })
  const { terminals } = fakeTerminals({ listImpl: () => [{ sessionId: 'term-only' }] })
  const { persistence } = fakePersistence([])
  const { cache } = fakeProjectionCache()
  const { ctx, emitted } = createContext({
    sessions,
    agents,
    terminals,
    sessionPersistence: persistence,
    sessionProjectionCache: cache,
  })

  const report = await purgeSession(ctx, id)
  assert.equal(report.terminalsClosed, 1)
  assert.equal(report.detached, false)
  assert.equal(report.alreadyAbsent, false)
  const removedEvents = emitted.filter((entry) => entry.event === 'api-session/removed').map((entry) => entry.args[0])
  assert.deepEqual(removedEvents, [id])
})

test('purgeSession treats a registry-only trace as found instead of SessionNotFoundError', async (t) => {
  await makeHome(t)
  const id = 'session-registry-only'
  const { sessions } = fakeSessions()
  const { persistence } = fakePersistence([])
  const { cache } = fakeProjectionCache()
  const headers = new Map([[id, { id, cwd: CWD }]])
  const paths = new Map([[id, CWD]])
  const { registry, archivedSet } = fakeWorkspaceRegistry({ headers, sessionPaths: paths, archived: [id], pinned: [id] })
  const { ctx } = createContext({
    sessions,
    sessionPersistence: persistence,
    sessionProjectionCache: cache,
    workspaceRegistry: registry,
  })

  const report = await purgeSession(ctx, id)
  assert.equal(report.alreadyAbsent, false)
  assert.equal(headers.has(id), false)
  assert.equal(paths.has(id), false)
  assert.equal(archivedSet.has(id), false)
})

test('purgeSession throws SessionNotFoundError only when no trace exists anywhere', async (t) => {
  await makeHome(t)
  const { sessions } = fakeSessions()
  const { persistence } = fakePersistence([])
  const { cache } = fakeProjectionCache()
  const { ctx, emitted } = createContext({
    sessions,
    sessionPersistence: persistence,
    sessionProjectionCache: cache,
  })
  await assert.rejects(() => purgeSession(ctx, 'session-ghost'), SessionNotFoundError)
  assert.deepEqual(emitted, [])
  await assert.rejects(() => purgeSession(ctx, ''), TypeError)
  await assert.rejects(() => previewPurge(ctx, ''), TypeError)
})

test('stopSessionWork stops the root through every resolved id spelling', async (t) => {
  const home = await makeHome(t)
  const canonical = 'session-u1'
  const dir = await makeLogDir(home, CWD, canonical)
  const header = { id: canonical, cwd: CWD }
  const { sessions } = fakeSessions()
  const { persistence } = fakePersistence([header])
  const { cache } = fakeProjectionCache({ rows: [canonical] })
  const { registry, calls } = fakeWorkspaceRegistry()
  const { ctx, parallels } = createContext({
    sessions,
    sessionPersistence: persistence,
    sessionProjectionCache: cache,
    workspaceRegistry: registry,
  })

  const report = await purgeSession(ctx, 'u1')
  assert.equal(report.sessionId, 'u1')
  assert.equal(await exists(dir), false)
  assert.ok(calls.some((call) => call[0] === 'archive' && call[1] === canonical && call[2]?.stopActivity === true))
  assert.ok(parallels.some((entry) => entry.event === 'workspace/session-stop' && entry.payload.sessionId === canonical))
  assert.ok(parallels.some((entry) => entry.event === 'workspace/session-stop' && entry.payload.sessionId === 'u1'))
  assert.equal(calls.filter((call) => call[0] === 'archive').length, 2, 'root is stopped once, not again inside purgeOne')
})

test('purgeSession stops a running root before collecting its family, so a child spawned during the walk is not missed', async (t) => {
  const home = await makeHome(t)
  const rootDir = await makeLogDir(home, CWD, 'session-root')
  const childId = 'child-late'
  const childDir = await makeLogDir(home, CWD, childId)
  const header = { id: 'session-root', cwd: CWD }
  const { sessions } = fakeSessions()
  const { persistence } = fakePersistence([header])
  const { cache } = fakeProjectionCache({ rows: ['session-root', childId] })
  let stopped = false
  const { registry } = fakeWorkspaceRegistry({
    onArchive: (id) => { if (id === 'session-root' || id === 'root') stopped = true },
  })
  const { subagents, calls: catalogCalls } = fakeSubagents({
    listImpl: () => (stopped ? [{ kind: 'child', id: childId, parentId: 'session-root' }] : []),
  })
  const { ctx } = createContext({
    sessions,
    sessionPersistence: persistence,
    sessionProjectionCache: cache,
    workspaceRegistry: registry,
    subagents,
  })

  const report = await purgeSession(ctx, 'session-root')
  assert.equal(stopped, true)
  assert.ok(catalogCalls.length > 0)
  assert.deepEqual(report.descendants.map((entry) => [entry.id, entry.ok]), [[childId, true]])
  assert.equal(await exists(childDir), false)
  assert.equal(await exists(rootDir), false)
})

test('purgeSession re-sweeps a log and checkpoint re-created by a slow dispose-time drain', async (t) => {
  const home = await makeHome(t)
  const id = 'session-late-drain'
  const dir = await makeLogDir(home, CWD, id)
  const checkpoint = await checkpointFor(id)
  const header = { id, cwd: CWD }
  const timers = []
  const { sessions } = fakeSessions({
    entries: [makeEntry(makeSession(id, header))],
    onDispose: () => {
      timers.push(setTimeout(() => {
        mkdir(dir, { recursive: true })
          .then(() => writeFile(join(dir, 'late-drain.zstd'), 'late'))
          .catch(() => {})
      }, 700))
      timers.push(setTimeout(() => {
        mkdir(projectionRoot(), { recursive: true })
          .then(() => writeFile(checkpoint, '{"late":true}'))
          .catch(() => {})
      }, 700))
    },
  })
  t.after(() => { for (const timer of timers) clearTimeout(timer) })
  const { persistence } = fakePersistence([header])
  const { cache } = fakeProjectionCache({ rows: [id] })
  const { ctx } = createContext({ sessions, sessionPersistence: persistence, sessionProjectionCache: cache })

  const report = await purgeSession(ctx, id)
  await sleep(1100)
  assert.equal(report.detached, true)
  assert.equal(await exists(dir), false, 'late log directory must be swept')
  assert.equal(await exists(checkpoint), false, 'late checkpoint must be dropped')
})

test('purgeSession announces the root removal when only its descendants were removed', async (t) => {
  const home = await makeHome(t)
  const root = 'session-missing-root'
  const child = 'orphan-child'
  const childDir = await makeLogDir(home, CWD, child)
  const { sessions } = fakeSessions()
  const { persistence } = fakePersistence([{ id: child, cwd: CWD, origin: 'subagent', parentSession: root }])
  const { cache } = fakeProjectionCache({ rows: [child] })
  const { ctx, emitted } = createContext({ sessions, sessionPersistence: persistence, sessionProjectionCache: cache })

  const report = await purgeSession(ctx, root)
  assert.equal(report.alreadyAbsent, true)
  assert.equal(await exists(childDir), false)
  const removedIds = emitted.filter((entry) => entry.event === 'api-session/removed').map((entry) => entry.args[0])
  assert.ok(removedIds.includes(child))
  assert.ok(removedIds.includes(root), 'the stale root row must be dropped too')
})

test('stopSessionWork cancels and awaits every agent id spelling', async (t) => {
  const home = await makeHome(t)
  const id = 'session-dual'
  const dir = await makeLogDir(home, CWD, id)
  const cancelled = []
  const waited = []
  const makeAgent = (agentId) => ({
    id: agentId,
    status: 'running',
    cancel(request) { cancelled.push([agentId, request?.kind]) },
    async whenIdle() { waited.push(agentId) },
  })
  const { sessions } = fakeSessions()
  const { agents } = fakeAgents({ entries: [
    { id, agent: makeAgent(id) },
    { id: 'dual', agent: makeAgent('dual') },
  ] })
  const { persistence } = fakePersistence([{ id, cwd: CWD }])
  const { cache } = fakeProjectionCache({ rows: [id] })
  const { ctx } = createContext({ sessions, agents, sessionPersistence: persistence, sessionProjectionCache: cache })

  await purgeSession(ctx, id)
  assert.deepEqual(cancelled.map((entry) => entry[0]).sort(), ['dual', id])
  assert.deepEqual(waited.sort(), ['dual', id])
  assert.equal(await exists(dir), false)
})

test('purgeSession surfaces archive-set cleanup failures instead of reporting success', async (t) => {
  const home = await makeHome(t)
  const id = 'session-unarchive-fail'
  await makeLogDir(home, CWD, id)
  const { sessions } = fakeSessions()
  const { persistence } = fakePersistence([{ id, cwd: CWD }])
  const { cache } = fakeProjectionCache({ rows: [id] })
  const { registry } = fakeWorkspaceRegistry({
    archived: [id],
    onUnarchive: () => { throw new Error('archive store locked') },
  })
  const { ctx, warnings } = createContext({ sessions, sessionPersistence: persistence, sessionProjectionCache: cache, workspaceRegistry: registry })

  await assert.rejects(() => purgeSession(ctx, id), /could not clear.*unarchive.*archive store locked/i)
  assert.ok(warnings.some((line) => /could not unarchive/.test(line)))
})

test('purgeSession surfaces pin-set cleanup failures instead of reporting success', async (t) => {
  const home = await makeHome(t)
  const id = 'session-unpin-fail'
  await makeLogDir(home, CWD, id)
  const { sessions } = fakeSessions()
  const { persistence } = fakePersistence([{ id, cwd: CWD }])
  const { cache } = fakeProjectionCache({ rows: [id] })
  const { registry } = fakeWorkspaceRegistry({
    pinned: [id],
    onUnpin: () => { throw new Error('pin store locked') },
  })
  const { ctx, warnings } = createContext({ sessions, sessionPersistence: persistence, sessionProjectionCache: cache, workspaceRegistry: registry })

  await assert.rejects(() => purgeSession(ctx, id), /could not clear.*unpin.*pin store locked/i)
  assert.ok(warnings.some((line) => /could not unpin/.test(line)))
})

test('readHeader is bounded when persistence hangs and closes a late handle', async (t) => {
  const home = await makeHome(t)
  const previous = process.env.DSH_PURGE_HEADER_TIMEOUT_MS
  process.env.DSH_PURGE_HEADER_TIMEOUT_MS = '20'
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_PURGE_HEADER_TIMEOUT_MS
    else process.env.DSH_PURGE_HEADER_TIMEOUT_MS = previous
  })
  const id = 'session-hang-open'
  const dir = await makeLogDir(home, CWD, id)
  let closed = 0
  const persistence = {
    list: async () => [],
    open: () => new Promise((resolve) => {
      setTimeout(() => resolve({ header: { id, cwd: CWD }, async close() { closed += 1 } }), 60)
    }),
  }
  const { sessions } = fakeSessions()
  const { cache } = fakeProjectionCache({ rows: [id] })
  const { ctx } = createContext({ sessions, sessionPersistence: persistence, sessionProjectionCache: cache })

  const started = Date.now()
  const report = await purgeSession(ctx, id)
  assert.ok(Date.now() - started < 500, 'purge must not wait for the hanging header open')
  assert.equal(report.sessionId, id)
  assert.equal(await exists(dir), false)
  await sleep(90)
  assert.ok(closed >= 1, 'a late-opened handle must still be closed')
})

test('purgeSession re-walks the family when a descendant spawns a child while being stopped', async (t) => {
  const home = await makeHome(t)
  const root = 'session-root'
  const child = 'child-live'
  const grand = 'grand-late'
  const rootDir = await makeLogDir(home, CWD, root)
  const childDir = await makeLogDir(home, CWD, child)
  const grandDir = await makeLogDir(home, CWD, grand)
  const headers = [
    { id: root, cwd: CWD },
    { id: child, cwd: CWD, origin: 'subagent', parentSession: root },
  ]
  const { sessions } = fakeSessions()
  const { persistence } = fakePersistence(headers)
  const { cache } = fakeProjectionCache({ rows: [root, child, grand] })
  const { registry } = fakeWorkspaceRegistry({
    onArchive: (id) => {
      if (id === child && !headers.some((header) => header.id === grand)) {
        headers.push({ id: grand, cwd: CWD, origin: 'subagent', parentSession: child })
      }
    },
  })
  const { ctx } = createContext({ sessions, sessionPersistence: persistence, sessionProjectionCache: cache, workspaceRegistry: registry })

  const report = await purgeSession(ctx, root)
  assert.ok(report.descendants.some((entry) => entry.id === grand && entry.depth === 2 && entry.ok))
  assert.equal(await exists(grandDir), false)
  assert.equal(await exists(childDir), false)
  assert.equal(await exists(rootDir), false)
})

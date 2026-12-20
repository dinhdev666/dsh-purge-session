import assert from 'node:assert/strict'
import test from 'node:test'
import { collectDescendants, headerOf } from '../dist/host/lineage.js'
import { createContext, fakePersistence, fakeSessionQuery, fakeSessions, fakeSubagents, makeEntry, makeSession } from './helpers.mjs'

test('headerOf accepts snapshots, live sessions and bare headers', () => {
  assert.equal(headerOf({ header: { id: 'snapshot' }, revision: 3 })?.id, 'snapshot')
  assert.equal(headerOf({ id: 'live', header: { id: 'live' } })?.id, 'live')
  assert.equal(headerOf({ id: 'bare' })?.id, 'bare')
  assert.equal(headerOf(null), undefined)
  assert.equal(headerOf('x'), undefined)
  assert.equal(headerOf({ header: {} }), undefined)
  assert.equal(headerOf({ id: '' }), undefined)
})

test('collectDescendants returns subagent descendants deepest-first and leaves forks and bystanders alone', async () => {
  const headers = [
    { id: 'session-root', cwd: '/work' },
    { id: 'c1', origin: 'subagent', parentSession: 'session-root' },
    { id: 'g1', origin: 'subagent', parentSession: 'c1' },
    { id: 'fork-1', parentSession: 'session-root', isSeeded: true },
    { id: 'side-1', origin: 'side', parentSession: 'session-root' },
    { id: 'bystander', cwd: '/work' },
  ]
  const { persistence } = fakePersistence(headers)
  const { sessions } = fakeSessions({ entries: headers.map((header) => makeEntry(makeSession(header.id, header))) })
  const { ctx } = createContext({
    sessionPersistence: persistence,
    sessions,
    sessionQuery: fakeSessionQuery(headers),
    subagents: fakeSubagents().subagents,
  })
  const found = await collectDescendants(ctx, ['session-root', 'root'])
  assert.deepEqual(found, [
    { id: 'g1', depth: 2 },
    { id: 'c1', depth: 1 },
  ])
})

test('collectDescendants unions the live subagent catalog for children without readable headers', async () => {
  const { persistence } = fakePersistence([{ id: 'session-root' }])
  const { sessions } = fakeSessions()
  const { subagents } = fakeSubagents({
    listImpl: (root) => [
      { kind: 'child', id: 'cat-1', parentId: root },
      { kind: 'child', id: 'cat-2', parentId: 'cat-1' },
      { kind: 'child', id: 'cat-3' },
      { kind: 'diagnostic', id: 'broken', reason: 'unavailable' },
    ],
  })
  const { ctx } = createContext({ sessionPersistence: persistence, sessions, subagents })
  const found = await collectDescendants(ctx, ['session-root', 'root'])
  assert.deepEqual(found, [
    { id: 'cat-2', depth: 2 },
    { id: 'cat-3', depth: 1 },
    { id: 'cat-1', depth: 1 },
  ])
})

test('collectDescendants terminates on a hand-edited parent cycle', async () => {
  const headers = [
    { id: 'root', origin: 'subagent', parentSession: 'c2' },
    { id: 'c1', origin: 'subagent', parentSession: 'root' },
    { id: 'c2', origin: 'subagent', parentSession: 'c1' },
  ]
  const { persistence } = fakePersistence(headers)
  const { ctx } = createContext({ sessionPersistence: persistence })
  const found = await collectDescendants(ctx, ['root', 'session-root'])
  assert.deepEqual(found, [
    { id: 'c2', depth: 2 },
    { id: 'c1', depth: 1 },
  ])
})

test('collectDescendants caps the walk at depth 32', async () => {
  const headers = [{ id: 'root' }]
  let parent = 'root'
  for (let index = 1; index <= 35; index += 1) {
    const id = `n${index}`
    headers.push({ id, origin: 'subagent', parentSession: parent })
    parent = id
  }
  const { persistence } = fakePersistence(headers)
  const { ctx } = createContext({ sessionPersistence: persistence })
  const found = await collectDescendants(ctx, ['root'])
  assert.equal(found.length, 32)
  assert.deepEqual(found[0], { id: 'n32', depth: 32 })
  assert.deepEqual(found[31], { id: 'n1', depth: 1 })
  assert.equal(found.some((entry) => entry.id === 'n33'), false)
})

test('collectDescendants ignores absent or throwing optional services', async () => {
  const rejecting = async () => { throw new Error('offline') }
  const throwing = {
    list: rejecting,
    listSessions: rejecting,
    listDescendants: rejecting,
  }
  const { ctx } = createContext({
    sessionPersistence: { list: rejecting },
    // The live store's list() is synchronous; a failure throws before iteration.
    sessions: { list: () => { throw new Error('offline') }, get: () => undefined },
    sessionQuery: { listSessions: rejecting },
    subagents: { listDescendants: rejecting },
  })
  assert.deepEqual(await collectDescendants(ctx, ['root']), [])
  const empty = createContext({})
  assert.deepEqual(await collectDescendants(empty.ctx, ['root']), [])
})

import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { encodeSegment, projectKey, projectionRoot } from '../dist/host/paths.js'
import { sweepOrphanedCheckpoints } from '../dist/host/sweep.js'
import {
  age,
  createContext,
  exists,
  fakePersistence,
  fakeProjectionCache,
  fakeSessions,
  makeEntry,
  makeHome,
  makeLogDir,
  makeSession,
  writeAt,
} from './helpers.mjs'

const OLD = 25 * 60 * 60 * 1000

async function oldCheckpoint(name, ageMs = OLD) {
  const file = await writeAt(join(projectionRoot(), `${name}.json`), '{"checkpoint":true}')
  await age(file, ageMs)
  return file
}

async function fixture(t, { live = [], logged = [], persistence } = {}) {
  const home = await makeHome(t)
  await mkdir(projectionRoot(), { recursive: true })
  const entries = live.map((id) => makeEntry(makeSession(id)))
  const { sessions } = fakeSessions({ entries })
  for (const id of logged) await makeLogDir(home, '/work', id)
  const { cache, calls } = fakeProjectionCache({ rows: [...live] })
  // The persistence listing is only the second witness; a live session that
  // has not materialized a log yet is absent here, so the live-store guard is
  // what keeps its checkpoint.
  const { persistence: defaultPersistence } = fakePersistence(logged.map((id) => ({ id, cwd: '/work' })))
  const { ctx, warnings } = createContext({
    sessions,
    sessionProjectionCache: cache,
    sessionPersistence: persistence === undefined ? defaultPersistence : persistence,
  })
  return { home, ctx, cacheCalls: calls, warnings }
}

test('sweepOrphanedCheckpoints defaults to a dry run and keeps live, recent and logged checkpoints', async (t) => {
  const { ctx, cacheCalls } = await fixture(t, { live: ['session-live'], logged: ['session-logged'] })
  const orphan = await oldCheckpoint('session-orphan')
  const recent = await oldCheckpoint('session-recent', 60 * 1000)
  const live = await oldCheckpoint('session-live')
  const logged = await oldCheckpoint('session-logged')

  const report = await sweepOrphanedCheckpoints(ctx)
  assert.deepEqual(report, {
    orphans: ['session-orphan'],
    removed: [],
    kept: ['session-live'],
    dryRun: true,
  })
  assert.deepEqual(cacheCalls, [])
  for (const file of [orphan, recent, live, logged]) assert.equal(await exists(file), true)
})

test('sweepOrphanedCheckpoints removes only old orphans when dryRun is explicitly false', async (t) => {
  const { ctx, cacheCalls } = await fixture(t, { live: ['session-live'], logged: ['session-logged'] })
  const orphan = await oldCheckpoint('session-orphan')
  const recent = await oldCheckpoint('session-recent', 60 * 1000)
  const live = await oldCheckpoint('session-live')
  const logged = await oldCheckpoint('session-logged')

  const report = await sweepOrphanedCheckpoints(ctx, { dryRun: false })
  assert.deepEqual(report, {
    orphans: ['session-orphan'],
    removed: ['session-orphan'],
    kept: ['session-live'],
    dryRun: false,
  })
  // Both identity spellings are cleared; clearing an absent alias is a no-op.
  assert.deepEqual(cacheCalls, ['session-orphan', 'orphan'])
  assert.equal(await exists(orphan), false)
  for (const file of [recent, live, logged]) assert.equal(await exists(file), true)
})

test('sweepOrphanedCheckpoints recognises the transitional --id-- checkpoint spelling', async (t) => {
  const { ctx, cacheCalls } = await fixture(t, { live: ['session-legacy-live'] })
  const liveLegacy = await oldCheckpoint(encodeSegment(projectKey('session-legacy-live')))
  const orphanLegacy = await oldCheckpoint(encodeSegment(projectKey('session-legacy-orphan')))

  const report = await sweepOrphanedCheckpoints(ctx, { dryRun: false })
  assert.deepEqual(report.orphans, ['session-legacy-orphan'])
  assert.deepEqual(report.removed, ['session-legacy-orphan'])
  assert.deepEqual(report.kept, ['session-legacy-live'])
  assert.ok(cacheCalls.includes('session-legacy-orphan'))
  assert.equal(cacheCalls.some((key) => key.includes('legacy-live')), false)
  assert.equal(await exists(liveLegacy), true)
  assert.equal(await exists(orphanLegacy), false)
})

test('sweepOrphanedCheckpoints skips an undecodable empty checkpoint name instead of throwing', async (t) => {
  const { ctx, cacheCalls } = await fixture(t)
  const stray = await oldCheckpoint('')
  const report = await sweepOrphanedCheckpoints(ctx, { dryRun: false })
  assert.deepEqual(report.orphans, [])
  assert.deepEqual(report.removed, [])
  assert.deepEqual(cacheCalls, [])
  assert.equal(await exists(stray), true)
})

test('sweepOrphanedCheckpoints rejects a negative, NaN or infinite minAgeMs without touching disk', async (t) => {
  const { ctx, cacheCalls } = await fixture(t)
  const orphan = await oldCheckpoint('session-orphan')
  for (const minAgeMs of [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    await assert.rejects(
      () => sweepOrphanedCheckpoints(ctx, { minAgeMs, dryRun: false }),
      (error) => error instanceof RangeError && /minAgeMs/.test(error.message),
      String(minAgeMs),
    )
  }
  assert.deepEqual(cacheCalls, [])
  assert.equal(await exists(orphan), true)
})

test('sweepOrphanedCheckpoints accepts zero and a positive minAgeMs', async (t) => {
  const { ctx } = await fixture(t)
  const old = await oldCheckpoint('session-old')
  const young = await oldCheckpoint('session-young', 5 * 1000)
  const report = await sweepOrphanedCheckpoints(ctx, { minAgeMs: 60 * 1000, dryRun: false })
  assert.deepEqual(report.orphans, ['session-old'])
  assert.equal(await exists(old), false)
  assert.equal(await exists(young), true)
  const rest = await sweepOrphanedCheckpoints(ctx, { minAgeMs: 0, dryRun: false })
  assert.deepEqual(rest.orphans, ['session-young'])
  assert.equal(await exists(young), false)
})

test('sweepOrphanedCheckpoints fails closed when the sessions root cannot be listed', async (t) => {
  const { home, ctx, cacheCalls } = await fixture(t)
  await writeAt(join(home, 'sessions'), 'not a directory')
  const orphan = await oldCheckpoint('session-orphan')
  await assert.rejects(() => sweepOrphanedCheckpoints(ctx, { dryRun: false }), /ENOTDIR|not a directory/i)
  assert.deepEqual(cacheCalls, [])
  assert.equal(await exists(orphan), true)
})

test('sweepOrphanedCheckpoints fails closed when the persistence listing throws', async (t) => {
  const home = await makeHome(t)
  await mkdir(projectionRoot(), { recursive: true })
  const orphan = await oldCheckpoint('session-orphan')
  const { cache, calls } = fakeProjectionCache()
  const { ctx } = createContext({
    sessionProjectionCache: cache,
    sessionPersistence: { async list() { throw new Error('persistence offline') } },
  })
  assert.ok(home)
  await assert.rejects(
    () => sweepOrphanedCheckpoints(ctx, { dryRun: false }),
    /persistence offline|durable sessions/i,
  )
  assert.deepEqual(calls, [])
  assert.equal(await exists(orphan), true)
})

test('sweepOrphanedCheckpoints fails closed when the projection root cannot be listed', async (t) => {
  await makeHome(t)
  await writeAt(projectionRoot(), 'not a directory')
  const { cache, calls } = fakeProjectionCache()
  const { ctx } = createContext({
    sessionProjectionCache: cache,
    sessionPersistence: fakePersistence([]).persistence,
  })
  await assert.rejects(() => sweepOrphanedCheckpoints(ctx, { dryRun: false }), /ENOTDIR|not a directory/i)
  assert.deepEqual(calls, [])
})

test('sweepOrphanedCheckpoints does not report an orphan as removed when its cache row or file cannot be deleted', async (t) => {
  await makeHome(t)
  await mkdir(projectionRoot(), { recursive: true })
  const orphan = await oldCheckpoint('session-stuck')
  const cache = {
    table: {
      async delete() { throw new Error('cache domain closed') },
    },
  }
  const { ctx } = createContext({
    sessionProjectionCache: cache,
    sessionPersistence: fakePersistence([]).persistence,
  })
  const report = await sweepOrphanedCheckpoints(ctx, { dryRun: false })
  assert.deepEqual(report.orphans, ['session-stuck'])
  assert.deepEqual(report.removed, [])
  assert.equal(await exists(orphan), true)
})

test('sweepOrphanedCheckpoints groups current and transitional files of one session id', async (t) => {
  const { ctx } = await fixture(t)
  const id = 'session-legacy-dup'
  const current = await oldCheckpoint(encodeSegment(id))
  const legacy = await oldCheckpoint(encodeSegment(projectKey(id)))

  const report = await sweepOrphanedCheckpoints(ctx, { dryRun: false })
  assert.deepEqual(report.orphans, [id])
  assert.deepEqual(report.removed, [id])
  assert.equal(await exists(current), false)
  assert.equal(await exists(legacy), false)
})

test('sweepOrphanedCheckpoints leaves all files of an id when its cache row cannot be deleted', async (t) => {
  await makeHome(t)
  await mkdir(projectionRoot(), { recursive: true })
  const id = 'session-legacy-stuck'
  const current = await oldCheckpoint(encodeSegment(id))
  const legacy = await oldCheckpoint(encodeSegment(projectKey(id)))
  const cache = { table: { async delete() { throw new Error('cache domain closed') } } }
  const { ctx } = createContext({
    sessionProjectionCache: cache,
    sessionPersistence: fakePersistence([]).persistence,
  })
  const report = await sweepOrphanedCheckpoints(ctx, { dryRun: false })
  assert.deepEqual(report.orphans, [id])
  assert.deepEqual(report.removed, [])
  assert.equal(await exists(current), true)
  assert.equal(await exists(legacy), true)
})

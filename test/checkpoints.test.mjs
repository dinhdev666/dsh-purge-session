import assert from 'node:assert/strict'
import { chmod, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { deleteProjectionCheckpoint } from '../dist/host/checkpoints.js'
import { encodeSegment, projectKey, projectionRoot } from '../dist/host/paths.js'
import { createContext, exists, fakeProjectionCache, makeHome, writeAt } from './helpers.mjs'

const canDenyWrites = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0

async function checkpointFile(name) {
  return writeAt(join(projectionRoot(), `${name}.json`), '{"checkpoint":true}')
}

test('deleteProjectionCheckpoint drops every row spelling and both checkpoint file spellings', async (t) => {
  await makeHome(t)
  const normal = await checkpointFile(encodeSegment('session-a'))
  const bare = await checkpointFile('abc')
  const legacy = await checkpointFile(encodeSegment(projectKey('session-a')))
  const other = await checkpointFile('session-other')
  const { cache, calls } = fakeProjectionCache({ rows: ['session-a', 'abc'] })
  const { ctx } = createContext({ sessionProjectionCache: cache })

  assert.equal(await deleteProjectionCheckpoint(ctx, ['session-a', 'abc']), true)
  assert.deepEqual(calls, ['session-a', 'abc'])
  assert.equal(await exists(normal), false)
  assert.equal(await exists(bare), false)
  assert.equal(await exists(legacy), false)
  assert.equal(await exists(other), true)
})

test('deleteProjectionCheckpoint reports false when no row or file exists', async (t) => {
  await makeHome(t)
  const { cache } = fakeProjectionCache()
  const { ctx } = createContext({ sessionProjectionCache: cache })
  assert.equal(await deleteProjectionCheckpoint(ctx, ['session-missing', 'missing']), false)
})

test('deleteProjectionCheckpoint surfaces a table failure instead of reporting success', async (t) => {
  await makeHome(t)
  const file = await checkpointFile('session-table-failure')
  const { cache } = fakeProjectionCache({
    rows: ['session-table-failure'],
    deleteImpl: () => { throw new Error('storage domain is closed') },
  })
  const { ctx } = createContext({ sessionProjectionCache: cache })
  await assert.rejects(
    () => deleteProjectionCheckpoint(ctx, ['session-table-failure']),
    /projection checkpoint.*storage domain is closed/i,
  )
  // The file fallback still ran, but the in-memory table could not be trusted.
  assert.equal(await exists(file), false)
})

test('deleteProjectionCheckpoint surfaces a file removal failure', { skip: !canDenyWrites }, async (t) => {
  await makeHome(t)
  const root = projectionRoot()
  await mkdir(root, { recursive: true })
  const file = await checkpointFile('session-file-failure')
  await chmod(root, 0o555)
  try {
    const { cache } = fakeProjectionCache()
    const { ctx } = createContext({ sessionProjectionCache: cache })
    await assert.rejects(
      () => deleteProjectionCheckpoint(ctx, ['session-file-failure']),
      /projection checkpoint.*EACCES|permission denied/i,
    )
    assert.equal(await exists(file), true)
  } finally {
    await chmod(dirname(file), 0o755).catch(() => {})
  }
})

test('deleteProjectionCheckpoint fails closed when the checkpoint root is not a directory', async (t) => {
  const home = await makeHome(t)
  await writeAt(projectionRoot(), 'not a directory')
  const { cache } = fakeProjectionCache()
  const { ctx } = createContext({ sessionProjectionCache: cache })
  await assert.rejects(
    () => deleteProjectionCheckpoint(ctx, ['session-a']),
    /ENOTDIR|not a directory/i,
  )
  assert.equal(await exists(join(home, 'storages', 'session_projcache', 'sessions')), true)
})
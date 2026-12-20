import assert from 'node:assert/strict'
import { chmod } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { deleteSessionLog, sessionLogCandidates, sweepSessionLog } from '../dist/host/logs.js'
import { exists, makeHome, makeLogDir } from './helpers.mjs'

const canDenyWrites = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0

test('sessionLogCandidates unions the header path and every project directory for each spelling', async (t) => {
  const home = await makeHome(t)
  const id = 'session-abc'
  const first = await makeLogDir(home, '/work/one', id)
  const second = await makeLogDir(home, '/work/two', id)
  const header = { id, cwd: '/work/three' }
  const candidates = await sessionLogCandidates(header, ['session-abc', 'abc'])
  assert.ok(candidates.includes(first))
  assert.ok(candidates.includes(second))
  assert.ok(candidates.some((entry) => entry.endsWith(join('--work-three--', 'session-abc'))))
  assert.ok(candidates.some((entry) => entry.endsWith(join('--work-three--', 'abc'))))
})

test('deleteSessionLog removes every directory that belongs to the session', async (t) => {
  const home = await makeHome(t)
  const id = 'session-abc'
  const first = await makeLogDir(home, '/work/one', id)
  const second = await makeLogDir(home, '/work/two', 'abc')
  const bystander = await makeLogDir(home, '/work/one', 'session-other')
  const removed = await deleteSessionLog(id, { id, cwd: '/work/one' }, ['session-abc', 'abc'])
  assert.ok(removed.includes(first))
  assert.ok(removed.includes(second))
  assert.equal(await exists(first), false)
  assert.equal(await exists(second), false)
  assert.equal(await exists(bystander), true)
})

test('deleteSessionLog treats a missing sessions root as nothing to remove', async (t) => {
  const home = await makeHome(t)
  const removed = await deleteSessionLog('session-none', undefined, ['session-none', 'none'])
  assert.deepEqual(removed, [])
  assert.equal(await exists(join(home, 'sessions')), false)
})

test('deleteSessionLog does not let a transient failure from an earlier pass poison a later successful pass', { skip: !canDenyWrites }, async (t) => {
  const home = await makeHome(t)
  const id = 'session-sticky'
  const locked = await makeLogDir(home, '/work/locked', id)
  const removable = await makeLogDir(home, '/work/free', id)
  const lockedProject = dirname(locked)
  await chmod(lockedProject, 0o555)
  const timer = setTimeout(() => { chmod(lockedProject, 0o755).catch(() => {}) }, 100)
  try {
    const removed = await deleteSessionLog(id, undefined, [id])
    assert.ok(removed.includes(locked))
    assert.ok(removed.includes(removable))
    assert.equal(await exists(locked), false)
    assert.equal(await exists(removable), false)
  } finally {
    clearTimeout(timer)
    await chmod(lockedProject, 0o755).catch(() => {})
  }
})

test('deleteSessionLog retries a pass whose only outcome was a failure', { skip: !canDenyWrites }, async (t) => {
  const home = await makeHome(t)
  const id = 'session-retry'
  const locked = await makeLogDir(home, '/work/locked', id)
  const lockedProject = dirname(locked)
  await chmod(lockedProject, 0o555)
  const timer = setTimeout(() => { chmod(lockedProject, 0o755).catch(() => {}) }, 100)
  try {
    const removed = await deleteSessionLog(id, undefined, [id])
    assert.ok(removed.includes(locked))
    assert.equal(await exists(locked), false)
  } finally {
    clearTimeout(timer)
    await chmod(lockedProject, 0o755).catch(() => {})
  }
})

test('deleteSessionLog reports the directory and the reason when removal stays impossible', { skip: !canDenyWrites }, async (t) => {
  const home = await makeHome(t)
  const id = 'session-permanent'
  const locked = await makeLogDir(home, '/work/locked', id)
  const lockedProject = dirname(locked)
  await chmod(lockedProject, 0o555)
  try {
    await assert.rejects(
      () => deleteSessionLog(id, undefined, [id]),
      (error) => {
        assert.match(error.message, /could not remove every session directory/)
        assert.ok(error.message.includes(locked))
        assert.match(error.message, /EACCES|permission denied/i)
        return true
      },
    )
    assert.equal(await exists(locked), true)
  } finally {
    await chmod(lockedProject, 0o755).catch(() => {})
  }
})

test('sweepSessionLog reports removed, absent and failed candidates', async (t) => {
  const home = await makeHome(t)
  const present = await makeLogDir(home, '/work/one', 'session-one')
  const absent = join(home, 'sessions', '--work-one--', 'session-absent')
  const sweep = await sweepSessionLog([present, absent])
  assert.deepEqual(sweep.removed, [present])
  assert.deepEqual(sweep.failures, [])
  assert.equal(sweep.found, true)
  assert.equal(await exists(present), false)
})

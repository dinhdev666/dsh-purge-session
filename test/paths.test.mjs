import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  decodeSegment,
  dshHome,
  encodeSegment,
  listDirectories,
  listJsonDocuments,
  projectKey,
  projectionRoot,
  sessionDir,
  sessionIdVariants,
} from '../dist/host/paths.js'
import { makeHome, writeAt } from './helpers.mjs'

test('encodeSegment matches the shipped backend vectors and round-trips', () => {
  assert.equal(encodeSegment('session-1a2b3c4d'), 'session-1a2b3c4d')
  assert.equal(encodeSegment('.'), '~002E')
  assert.equal(encodeSegment('..'), '~002E~002E')
  assert.equal(encodeSegment('a/b'), 'a~002Fb')
  assert.equal(encodeSegment('a~b'), 'a~007Eb')
  assert.equal(encodeSegment('a b'), 'a~0020b')
  assert.equal(encodeSegment('phiên'), 'phi~00EAn')
  for (const raw of ['session-1a2b3c4d', '.', '..', 'a/b', 'a~b', '~002E', 'a b', 'phiên', '😀', 'x'.repeat(40)]) {
    assert.equal(decodeSegment(encodeSegment(raw)), raw, raw)
  }
  assert.throws(() => encodeSegment(''), /empty path segment/)
})

test('projectKey mirrors the shipped project directory naming', () => {
  assert.equal(projectKey('/Users/me/dev/app'), '--Users-me-dev-app--')
  assert.equal(projectKey('C:\\Users\\me\\app'), '--C-Users-me-app--')
  assert.equal(projectKey('///'), '--root--')
  assert.equal(projectKey('/a//b'), '--a-b--')
  assert.equal(projectKey('/a b'), '--a~0020b--')
  assert.equal(projectKey('/a~b'), '--a~007Eb--')
  assert.equal(projectKey('/' + 'x'.repeat(400)), `--${'x'.repeat(251)}--`)
})

test('dshHome honours DSH_HOME and expands a leading tilde against the OS home', (t) => {
  const previous = process.env.DSH_HOME
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
  delete process.env.DSH_HOME
  assert.equal(dshHome('sessions'), join(homedir(), '.dsh', 'sessions'))
  process.env.DSH_HOME = ''
  assert.equal(dshHome('sessions'), join(homedir(), '.dsh', 'sessions'))
  process.env.DSH_HOME = '~/somewhere'
  assert.equal(dshHome('sessions'), join(homedir(), 'somewhere', 'sessions'))
  process.env.DSH_HOME = '~'
  assert.equal(dshHome('x'), join(homedir(), 'x'))
  process.env.DSH_HOME = '/tmp/dsh-home-explicit'
  // dshHome resolves the configured value against the current drive on Windows;
  // derive the expectation the same way instead of assuming a POSIX root.
  assert.equal(dshHome('a', 'b'), join(resolve('/tmp/dsh-home-explicit'), 'a', 'b'))
})

test('sessionDir uses _no-cwd when no working directory is recorded', () => {
  assert.equal(sessionDir('/root', undefined, 'session-x'), join('/root', '_no-cwd', 'session-x'))
  assert.equal(sessionDir('/root', '/work/app', 'a/b'), join('/root', '--work-app--', 'a~002Fb'))
})

test('sessionIdVariants always yields the requested spelling first and both forms once', () => {
  assert.deepEqual(sessionIdVariants('session-abc'), ['session-abc', 'abc'])
  assert.deepEqual(sessionIdVariants('abc'), ['abc', 'session-abc'])
  assert.deepEqual(sessionIdVariants('session-'), ['session-'])
})

test('projectionRoot is <DSH_HOME>/storages/session_projcache/sessions', async (t) => {
  const home = await makeHome(t)
  assert.equal(projectionRoot(), join(home, 'storages', 'session_projcache', 'sessions'))
})

test('listDirectories returns [] for a missing root but rethrows real listing failures', async (t) => {
  const home = await makeHome(t)
  assert.deepEqual(await listDirectories(join(home, 'missing')), [])
  await writeAt(join(home, 'not-a-dir'), 'file')
  await assert.rejects(() => listDirectories(join(home, 'not-a-dir')), /ENOTDIR|not a directory/i)
})

test('listJsonDocuments lists only .json entries with stats, and fails closed when the root is unreadable', async (t) => {
  const home = await makeHome(t)
  const root = join(home, 'docs')
  await mkdir(join(root, 'nested.json'), { recursive: true })
  await writeAt(join(root, 'a.json'), '{}')
  await writeAt(join(root, 'b.txt'), 'x')
  await writeAt(join(root, 'c.JSON'), '{}')
  const documents = await listJsonDocuments(root)
  assert.deepEqual(documents.map((entry) => entry.name), ['a.json', 'nested.json'])
  assert.equal(documents[0].stats?.isFile(), true)
  assert.equal(documents[1].stats?.isFile(), false)
  assert.deepEqual(await listJsonDocuments(join(home, 'absent')), [])

  await writeAt(join(home, 'not-a-directory'), 'file')
  await assert.rejects(() => listJsonDocuments(join(home, 'not-a-directory')), /ENOTDIR|not a directory/i)
})

test('writeAt writes nested fixture files', async (t) => {
  const home = await makeHome(t)
  const file = await writeAt(join(home, 'x', 'y.json'), '{"ok":true}')
  assert.equal(file, join(home, 'x', 'y.json'))
  await writeFile(file, '{"ok":false}')
})

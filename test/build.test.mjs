import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const at = (...parts) => join(ROOT, ...parts)

const pkg = JSON.parse(await readFile(at('package.json'), 'utf8'))

test('package identity invariants hold', () => {
  assert.equal(pkg.name, '@dinhdev666/dsh-purge-session')
  assert.equal(pkg.version, '1.0.0')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.author?.name, 'Phạm Văn Định')
  assert.equal(pkg.repository?.url, 'git+https://github.com/dinhdev666/dsh-purge-session.git')
  assert.equal(pkg.homepage, 'https://github.com/dinhdev666/dsh-purge-session#readme')
  assert.equal(pkg.bugs?.url, 'https://github.com/dinhdev666/dsh-purge-session/issues')
  assert.equal(pkg.engines?.node, '>=20.10.0')
  assert.equal(typeof pkg.description, 'string')
  assert.ok(pkg.description.length > 0 && pkg.description.length <= 350)
  assert.match(pkg.description, /\.$/)
  assert.match(pkg.description, /DeepSeek Harness/)
  assert.match(pkg.description, /delete|remove/i)
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length > 0 && pkg.keywords.length <= 20)
  assert.equal(new Set(pkg.keywords).size, pkg.keywords.length)
  for (const keyword of pkg.keywords) {
    assert.match(keyword, /^[a-z0-9][a-z0-9-]*$/, keyword)
    assert.ok(keyword.length <= 50, keyword)
  }
})

test('the bundle entry name equals the package name', async () => {
  const patch = await readFile(at('cordis.patch.yml'), 'utf8')
  assert.match(patch, /-\s*insert:/)
  assert.match(patch, /id:\s*dsh-purge-session/)
  assert.match(patch, new RegExp(`name:\\s*'${pkg.name.replace('/', '\\/')}'`))
  assert.equal(pkg.exports['.'], './dist/index.js')
  assert.equal(pkg.exports['./client'], './dist/client.js')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.exports['./package.json'], './package.json')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh?.client?.platform, 'web')
})

test('the manifest declares no install-time lifecycle scripts', () => {
  for (const script of ['build', 'typecheck', 'test']) {
    assert.equal(typeof pkg.scripts?.[script], 'string', script)
  }
  for (const forbidden of ['prepare', 'preinstall', 'install', 'postinstall', 'prepublish', 'prepublishOnly', 'prepack', 'postpack']) {
    assert.equal(pkg.scripts?.[forbidden], undefined, `${forbidden} would break git-hosted pnpm installs`)
  }
  assert.equal(pkg.scripts.test, 'pnpm run build && node --test')
  for (const entry of ['dist', 'cordis.patch.yml', 'locale/*.json', 'LICENSE', 'README.md', 'CONTRIBUTING.md', 'AGENTS.md', 'icon.svg']) {
    assert.ok(pkg.files.includes(entry), entry)
  }
})

test('dist/index.js is ESM with the object-shaped default export and the public API', async () => {
  const mod = await import(pathToFileURL(at('dist/index.js')).href)
  assert.equal(typeof mod.default, 'object')
  assert.notEqual(mod.default, null)
  assert.equal(typeof mod.default.apply, 'function')
  assert.deepEqual(mod.default.inject, ['connection', 'tools'])
  assert.equal(mod.apply, mod.default.apply)
  assert.equal(typeof mod.purgeSession, 'function')
  assert.equal(typeof mod.previewPurge, 'function')
  assert.equal(typeof mod.sweepOrphanedCheckpoints, 'function')
  assert.equal(typeof mod.SessionNotFoundError, 'function')
  assert.equal(mod.PURGE_PATH, '/api/dsh-purge-session/purge')
  assert.equal(mod.PREVIEW_PATH, '/api/dsh-purge-session/preview')
  assert.equal(mod.PURGE_ROUTE, 'api/dsh-purge-session/purge')
  assert.equal(mod.PREVIEW_ROUTE, 'api/dsh-purge-session/preview')
  for (const file of ['index.js', 'client.js', 'host/paths.js', 'host/services.js', 'host/lineage.js', 'host/logs.js', 'host/checkpoints.js', 'host/sweep.js', 'host/wait.js', 'host/errors.js', 'host/report.js', 'host/purge.js', 'host/routes.js', 'host/tools.js']) {
    const text = await readFile(at('dist', file), 'utf8')
    assert.ok(text.length > 0, file)
    assert.doesNotMatch(text, /^\s*(?:import|export)\s+type\s/m, `${file} still contains TypeScript type syntax`)
  }
})

test('dist/client.js is a classic script with no module syntax', async () => {
  const text = await readFile(at('dist/client.js'), 'utf8')
  assert.doesNotMatch(text, /^\s*import\b/m)
  assert.doesNotMatch(text, /^\s*export\b/m)
  assert.doesNotMatch(text, /\bexport\s+default\b/)
  assert.match(text, /window\.__ModuleLoader__\.load\(/)
  assert.match(text, /@dinhdev666\/dsh-purge-session/)
})

test('locale metadata covers the same nine languages with one brand title', async () => {
  const files = (await readdir(at('locale'))).filter((name) => name.endsWith('.json')).sort()
  const codes = files.map((name) => name.replace(/\.json$/, ''))
  assert.deepEqual(codes, ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'vi', 'zh'])
  for (const file of files) {
    const locale = JSON.parse(await readFile(at('locale', file), 'utf8'))
    assert.equal(locale.meta?.title, 'DSH Purge Session', file)
    assert.equal(typeof locale.meta?.description, 'string', file)
    assert.ok(locale.meta.description.trim().length > 0, file)
    assert.doesNotMatch(locale.meta.description, /phiên chat/i, file)
  }
})

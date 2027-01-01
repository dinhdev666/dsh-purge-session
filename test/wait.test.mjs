import assert from 'node:assert/strict'
import test from 'node:test'
import { drainGraceMs, drainSettleMs, headerTimeoutMs, idleTimeoutMs } from '../dist/host/wait.js'

const NAMES = [
  'DSH_PURGE_IDLE_TIMEOUT_MS',
  'DSH_PURGE_DRAIN_SETTLE_MS',
  'DSH_PURGE_DRAIN_GRACE_MS',
  'DSH_PURGE_HEADER_TIMEOUT_MS',
]

function clearEnv(t) {
  const previous = new Map(NAMES.map((name) => [name, process.env[name]]))
  for (const name of NAMES) delete process.env[name]
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
}

test('purge timeouts have safe defaults and accept finite non-negative overrides', (t) => {
  clearEnv(t)
  assert.equal(idleTimeoutMs(), 15_000)
  assert.equal(drainSettleMs(), 250)
  assert.equal(drainGraceMs(), 1000)
  assert.equal(headerTimeoutMs(), 15_000)

  process.env.DSH_PURGE_IDLE_TIMEOUT_MS = '120'
  process.env.DSH_PURGE_DRAIN_SETTLE_MS = '5'
  process.env.DSH_PURGE_DRAIN_GRACE_MS = '0'
  process.env.DSH_PURGE_HEADER_TIMEOUT_MS = '40'
  assert.equal(idleTimeoutMs(), 120)
  assert.equal(drainSettleMs(), 5)
  assert.equal(drainGraceMs(), 0)
  assert.equal(headerTimeoutMs(), 40)
})

test('purge timeouts ignore blank, negative, NaN and infinite environment values', (t) => {
  clearEnv(t)
  for (const bad of ['', '   ', '-1', 'NaN', 'Infinity', 'not-a-number']) {
    process.env.DSH_PURGE_IDLE_TIMEOUT_MS = bad
    process.env.DSH_PURGE_DRAIN_SETTLE_MS = bad
    process.env.DSH_PURGE_DRAIN_GRACE_MS = bad
    process.env.DSH_PURGE_HEADER_TIMEOUT_MS = bad
    assert.equal(idleTimeoutMs(), 15_000, bad)
    assert.equal(drainSettleMs(), 250, bad)
    assert.equal(drainGraceMs(), 1000, bad)
    assert.equal(headerTimeoutMs(), 15_000, bad)
  }
})

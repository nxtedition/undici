'use strict'

const assert = require('node:assert/strict')
const { AsyncLocalStorage } = require('node:async_hooks')
const { test } = require('node:test')
const timers = require('../lib/util/timers')

const storage = new AsyncLocalStorage()

// Fake timers don't carry an async context, so this waits for real ticks.
test('the shared tick does not run in the context that started it', async (t) => {
  // The tick is unreferenced.
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))

  const { promise: idle, resolve: onIdle } = Promise.withResolvers()
  const first = await storage.run('first', () => new Promise(resolve => {
    timers.setFastTimeout(() => {
      resolve(storage.getStore())
      // The tick has stopped once the callbacks of this turn have run.
      setImmediate(onIdle)
    }, 1)
  }))
  assert.equal(first, undefined)

  await idle
  const restarted = await storage.run('second', () => new Promise(resolve => {
    timers.setFastTimeout(() => resolve(storage.getStore()), 1)
  }))
  assert.equal(restarted, undefined)
})

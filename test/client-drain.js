'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const { setImmediate } = require('node:timers/promises')
const { test } = require('node:test')
const { Client } = require('..')
const { kConnect } = require('../lib/core/symbols')

test('a queued drain waits for a new request to finish', async (t) => {
  const server = http.createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const client = new Client(`http://127.0.0.1:${server.address().port}`)
  t.after(async () => {
    await client.destroy()
    await new Promise(resolve => server.close(resolve))
  })
  await new Promise(resolve => client[kConnect](resolve))

  const failure = new Error('request start rejected')
  let drains = 0
  client.on('drain', () => { drains++ })
  client.dispatch({ path: '/', method: 'GET' }, {
    onConnect () { throw failure },
    onHeaders () {},
    onData () {},
    onComplete () {},
    onError (err) { assert.strictEqual(err, failure) }
  })

  const received = once(server, 'request')
  const response = client.request({ path: '/', method: 'GET' })
  const [, reply] = await received
  await setImmediate()
  const drainsWhileBusy = drains
  reply.end('ok')

  assert.strictEqual(await (await response).body.text(), 'ok')
  await setImmediate()
  assert.strictEqual(drainsWhileBusy, 0)
  assert.strictEqual(drains, 1)
})

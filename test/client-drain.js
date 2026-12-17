'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const { setImmediate } = require('node:timers/promises')
const { test } = require('node:test')
const { Client } = require('..')
const { kConnect } = require('../lib/core/symbols')

async function connectClient (t, server = http.createServer()) {
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const client = new Client(`http://127.0.0.1:${server.address().port}`)
  t.after(async () => {
    await client.destroy()
    await new Promise(resolve => server.close(resolve))
  })
  await new Promise(resolve => client[kConnect](resolve))
  return client
}

function queueDrain (client) {
  const failure = new Error('request start rejected')
  let reportedError
  client.dispatch({ path: '/', method: 'GET' }, {
    onConnect () { throw failure },
    onHeaders () {},
    onData () {},
    onComplete () {},
    onError (err) { reportedError = err }
  })
  assert.strictEqual(reportedError, failure)
}

test('a queued drain waits for a new request to finish', async (t) => {
  const server = http.createServer()
  const client = await connectClient(t, server)
  let drains = 0
  client.on('drain', () => { drains++ })
  queueDrain(client)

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

test('a queued drain fires once after consecutive request-start failures', async (t) => {
  const client = await connectClient(t)
  let drains = 0
  client.on('drain', () => { drains++ })
  queueDrain(client)
  queueDrain(client)

  assert.strictEqual(drains, 0)
  await setImmediate()
  assert.strictEqual(drains, 1)
})

for (const method of ['close', 'destroy']) {
  test(`a queued drain is suppressed after ${method}()`, async (t) => {
    const client = await connectClient(t)
    let drains = 0
    client.on('drain', () => { drains++ })
    queueDrain(client)

    await client[method]()
    await setImmediate()
    assert.strictEqual(drains, 0)
  })
}

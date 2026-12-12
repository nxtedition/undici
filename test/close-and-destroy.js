'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { tspl } = require('@matteo.collina/tspl')
const { test, after } = require('node:test')
const { Client, errors } = require('..')
const { createServer } = require('node:http')
const { kSocket } = require('../lib/core/symbols')

test('close waits for queued requests to finish', async (t) => {
  t = tspl(t, { plan: 16 })

  const server = createServer()

  server.on('request', (req, res) => {
    t.ok(true, 'request received')
    res.end('hello')
  })
  after(() => server.close())

  server.listen(0, () => {
    const client = new Client(`http://localhost:${server.address().port}`)
    after(() => client.destroy())

    client.request({ path: '/', method: 'GET' }, function (err, data) {
      onRequest(err, data)

      client.request({ path: '/', method: 'GET' }, onRequest)
      client.request({ path: '/', method: 'GET' }, onRequest)
      client.request({ path: '/', method: 'GET' }, onRequest)

      // needed because the next element in the queue will be called
      // after the current function completes
      process.nextTick(function () {
        client.close()
      })
    })
  })

  function onRequest (err, { statusCode, headers, body }) {
    t.ifError(err)
    t.strictEqual(statusCode, 200)
    const bufs = []
    body.on('data', (buf) => {
      bufs.push(buf)
    })
    body.on('end', () => {
      t.strictEqual('hello', Buffer.concat(bufs).toString('utf8'))
    })
  }

  await t.completed
})

test('destroy invoked all pending callbacks', async (t) => {
  t = tspl(t, { plan: 4 })

  const server = createServer()

  server.on('request', (req, res) => {
    res.write('hello')
  })
  after(() => server.close())

  server.listen(0, () => {
    const client = new Client(`http://localhost:${server.address().port}`)
    after(() => client.destroy())

    client.request({ path: '/', method: 'GET' }, (err, data) => {
      t.ifError(err)
      data.body.on('error', (err) => {
        t.ok(err)
      }).resume()
      client.destroy()
    })
    client.request({ path: '/', method: 'GET' }, (err) => {
      t.ok(err instanceof errors.ClientDestroyedError)
    })
    client.request({ path: '/', method: 'GET' }, (err) => {
      t.ok(err instanceof errors.ClientDestroyedError)
    })
  })

  await t.completed
})

test('destroy invoked all pending callbacks ticked', async (t) => {
  t = tspl(t, { plan: 4 })

  const server = createServer()

  server.on('request', (req, res) => {
    res.write('hello')
  })
  after(() => server.close())

  server.listen(0, () => {
    const client = new Client(`http://localhost:${server.address().port}`)
    after(() => client.destroy())

    let ticked = false
    client.request({ path: '/', method: 'GET' }, (err) => {
      t.strictEqual(ticked, true)
      t.ok(err instanceof errors.ClientDestroyedError)
    })
    client.request({ path: '/', method: 'GET' }, (err) => {
      t.strictEqual(ticked, true)
      t.ok(err instanceof errors.ClientDestroyedError)
    })
    client.destroy()
    ticked = true
  })

  await t.completed
})

test('close waits until socket is destroyed', async (t) => {
  t = tspl(t, { plan: 4 })

  const server = createServer((req, res) => {
    res.end(req.url)
  })
  after(() => server.close())

  server.listen(0, () => {
    const client = new Client(`http://localhost:${server.address().port}`)
    after(() => client.destroy())

    client.request({ path: '/', method: 'GET' }, (err, data) => {
      t.ifError(err)
      data.body.resume()
    })

    client.once('connect', () => {
      let done = false
      client[kSocket].on('close', () => {
        done = true
      })
      client.close((err) => {
        t.ifError(err)
        t.strictEqual(client.closed, true)
        t.strictEqual(done, true)
      })
    })
  })

  await t.completed
})

test('destroy waits for a closing socket to settle its active request', { timeout: 5000 }, async t => {
  const server = createServer()
  await once(server.listen(0, '127.0.0.1'), 'listening')
  t.after(() => server.close())
  const client = new Client(`http://127.0.0.1:${server.address().port}`)
  t.after(() => client.destroy())
  const events = []
  const pending = client.request({ method: 'GET', path: '/' }).catch(err => {
    events.push('failed')
    return err
  })
  await once(server, 'request')
  client.once('disconnect', () => events.push('disconnected'))
  client[kSocket].destroy()
  await client.destroy()
  assert.deepEqual(events, ['disconnected', 'failed'])
  assert.equal((await pending).code, 'UND_ERR_SOCKET')
})

for (const reconnect of [false, true]) {
  test(`close drains queued requests${reconnect ? ' after reconnecting' : ''}`, { timeout: 5000 }, async t => {
    const server = createServer((req, res) => setImmediate(() => res.end(req.url)))
    await once(server.listen(0, '127.0.0.1'), 'listening')
    t.after(() => server.close())
    const client = new Client(`http://127.0.0.1:${server.address().port}`)
    t.after(() => client.destroy())
    if (reconnect) client.once('connect', () => client[kSocket].destroy())

    const responses = ['/first', '/second'].map(path =>
      client.request({ path, method: 'GET' }).then(({ body }) => body.text())
    )
    const closed = new Promise((resolve, reject) => {
      client.close(err => err ? reject(err) : resolve())
    })
    assert.deepEqual(await Promise.all(responses), ['/first', '/second'])
    await closed
    assert.equal(client.closed, true)
  })
}

test('closed and destroyed errors', async (t) => {
  t = tspl(t, { plan: 4 })

  const client = new Client('http://localhost:4000')
  after(() => client.destroy())

  client.request({ path: '/', method: 'GET' }, (err) => {
    t.ok(err)
  })
  client.close((err) => {
    t.ifError(err)
  })
  client.request({ path: '/', method: 'GET' }, (err) => {
    t.ok(err instanceof errors.ClientClosedError)
    client.destroy()
    client.request({ path: '/', method: 'GET' }, (err) => {
      t.ok(err instanceof errors.ClientDestroyedError)
    })
  })

  await t.completed
})

test('close after and destroy should error', async (t) => {
  t = tspl(t, { plan: 2 })

  const client = new Client('http://localhost:4000')
  after(() => client.destroy())

  client.destroy()
  client.close((err) => {
    t.ok(err instanceof errors.ClientDestroyedError)
  })
  client.close().catch((err) => {
    t.ok(err instanceof errors.ClientDestroyedError)
  })

  await t.completed
})

test('close socket and reconnect after maxRequestsPerClient reached', async (t) => {
  t = tspl(t, { plan: 1 })
  let nextConnectionId = 0
  const socketToIdMap = new Map()
  const connectionUsedForRequest = []

  const server = createServer((req, res) => {
    connectionUsedForRequest.push(socketToIdMap.get(req.socket))
    res.end(req.url)
  })

  after(() => server.close())

  server.listen(0, async () => {
    server.on('connection', (sock) => {
      socketToIdMap.set(sock, nextConnectionId++)
    })
    const client = new Client(
      `http://localhost:${server.address().port}`,
      { maxRequestsPerClient: 2 }
    )
    after(() => client.destroy())

    await makeRequest()
    await makeRequest()
    await makeRequest()
    await makeRequest()
    t.deepEqual(connectionUsedForRequest, [0, 0, 1, 1])

    function makeRequest () {
      return client.request({ path: '/', method: 'GET' })
    }
  })

  await t.completed
})

test('close socket and reconnect after maxRequestsPerClient reached (async)', async (t) => {
  t = tspl(t, { plan: 1 })
  let nextConnectionId = 0
  const socketToIdMap = new Map()
  const connectionUsedForRequest = []

  const server = createServer((req, res) => {
    connectionUsedForRequest.push(socketToIdMap.get(req.socket))
    res.end(req.url)
  })

  after(() => server.close())

  server.listen(0, async () => {
    server.on('connection', (sock) => {
      socketToIdMap.set(sock, nextConnectionId++)
    })
    const client = new Client(
      `http://localhost:${server.address().port}`,
      { maxRequestsPerClient: 2 }
    )
    after(() => client.destroy())

    await Promise.all([
      makeRequest(),
      makeRequest(),
      makeRequest(),
      makeRequest()
    ])
    t.deepEqual(connectionUsedForRequest, [0, 0, 1, 1])

    function makeRequest () {
      return client.request({ path: '/', method: 'GET' })
    }
  })

  await t.completed
})

test('should not close socket when no maxRequestsPerClient is provided', async (t) => {
  t = tspl(t, { plan: 1 })

  const server = createServer((req, res) => {
    res.end(req.url)
  })

  after(() => server.close())

  server.listen(0, async () => {
    let connections = 0
    server.on('connection', () => {
      connections++
    })
    const client = new Client(`http://localhost:${server.address().port}`)
    after(() => client.destroy())

    await makeRequest()
    await makeRequest()
    await makeRequest()
    await makeRequest()
    t.strictEqual(connections, 1)

    function makeRequest () {
      return client.request({ path: '/', method: 'GET' })
    }
  })

  await t.completed
})

// `await using client = new Client(...)` desugars into the calls made below.
// The syntax itself is avoided here because eslint's parser cannot handle it yet.
test('asyncDispose destroys the dispatcher', async (t) => {
  t = tspl(t, { plan: 3 })

  const server = createServer((req, res) => {
    res.end('hello')
  })
  after(() => server.close())

  await new Promise(resolve => server.listen(0, resolve))

  const client = new Client(`http://localhost:${server.address().port}`)
  after(() => client.destroy())

  const { statusCode, body } = await client.request({ path: '/', method: 'GET' })
  t.strictEqual(statusCode, 200)
  await body.dump()

  t.strictEqual(client.destroyed, false)

  await client[Symbol.asyncDispose]()

  t.strictEqual(client.destroyed, true)

  await t.completed
})

test('asyncDispose is idempotent for an already destroyed dispatcher', async (t) => {
  t = tspl(t, { plan: 1 })

  const client = new Client('http://localhost:1')
  await client.destroy()
  await client[Symbol.asyncDispose]()

  t.ok(true, 'disposed without error')

  await t.completed
})

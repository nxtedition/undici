'use strict'

const assert = require('node:assert')
const { once } = require('node:events')
const { createServer } = require('node:http')
const net = require('node:net')
const { test } = require('node:test')
const { Client, Pool, errors } = require('..')
const { kSocket } = require('../lib/core/symbols')

// A connect error with code UND_ERR_SOCKET keeps the requests that wait for
// the connection, and the client tries again.

for (const [name, create] of [
  ['Client', (opts) => new Client('http://localhost:1', opts)],
  ['Pool', (opts) => new Pool('http://localhost:1', { connections: 1, ...opts })]
]) {
  test(`${name} fails its request once a connector has failed three times in a row`, async (t) => {
    let attempts = 0
    const runaway = Promise.withResolvers()
    const dispatcher = create({
      connect (opts, callback) {
        if (++attempts > 10) {
          // Left pending, for destroy() to cancel.
          runaway.resolve('runaway')
        } else {
          setImmediate(callback, new errors.SocketError('synthetic'))
        }
      }
    })
    t.after(() => dispatcher.destroy())

    const outcome = await Promise.race([
      dispatcher.request({ path: '/', method: 'GET' }).then(() => 'answered', (err) => err),
      runaway.promise
    ])

    assert.strictEqual(outcome.code, 'UND_ERR_SOCKET')
    assert.strictEqual(outcome.message, 'synthetic')
    assert.strictEqual(attempts, 3)
  })
}

test('a connection starts the count of failed connect attempts again', async (t) => {
  const server = createServer((req, res) => {
    res.setHeader('connection', 'close')
    res.end('ok')
  })
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')

  // Two failures before each connection: four in all, but never three in a row.
  let attempts = 0
  const client = new Client(`http://127.0.0.1:${server.address().port}`, {
    connect (opts, callback) {
      if (++attempts % 3 !== 0) {
        setImmediate(callback, new errors.SocketError('synthetic'))
        return
      }
      const socket = net.connect({ host: opts.hostname, port: Number(opts.port) })
      socket.once('error', callback)
      socket.once('connect', () => callback(null, socket))
    }
  })
  t.after(() => client.destroy())

  for (const expected of [3, 6]) {
    const { statusCode, body } = await client.request({ path: '/', method: 'GET' })
    assert.strictEqual(statusCode, 200)
    assert.strictEqual(await body.text(), 'ok')
    assert.strictEqual(attempts, expected)
    await once(client, 'disconnect')
  }
})

test('a certificate name error starts the count of failed connect attempts again', async (t) => {
  const server = createServer((req, res) => res.end('ok'))
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')

  // Two failures and the certificate error that fails the first request, then
  // one failure and a connection for the second.
  let attempts = 0
  const client = new Client(`http://127.0.0.1:${server.address().port}`, {
    connect (opts, callback) {
      if (++attempts === 3) {
        setImmediate(callback, Object.assign(new Error('synthetic'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }))
      } else if (attempts === 5) {
        const socket = net.connect({ host: opts.hostname, port: Number(opts.port) })
        socket.once('error', callback)
        socket.once('connect', () => callback(null, socket))
      } else {
        setImmediate(callback, new errors.SocketError('synthetic'))
      }
    }
  })
  t.after(() => client.destroy())

  await assert.rejects(client.request({ path: '/', method: 'GET' }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
  assert.strictEqual(attempts, 3)

  const { statusCode, body } = await client.request({ path: '/', method: 'GET' })
  assert.strictEqual(statusCode, 200)
  assert.strictEqual(await body.text(), 'ok')
  assert.strictEqual(attempts, 5)
})

test('a request fails once three connections in a row were lost before it was sent', async (t) => {
  // Answers before any request, so that the client discards each connection.
  let connections = 0
  const server = net.createServer((socket) => {
    connections++
    socket.on('error', () => {})
    socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n')
  })
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')

  const runaway = Promise.withResolvers()
  const client = new Client(`http://127.0.0.1:${server.address().port}`, {
    connect (opts, callback) {
      if (connections > 10) {
        // Left pending, for destroy() to cancel.
        runaway.resolve('runaway')
        return
      }
      const socket = net.connect({ host: opts.hostname, port: Number(opts.port) })
      socket.once('error', callback)
      // The answer is there before the client gets the connection.
      socket.once('readable', () => callback(null, socket))
    }
  })
  t.after(() => client.destroy())

  const outcome = await Promise.race([
    client.request({ path: '/', method: 'GET' }).then(() => 'answered', (err) => err),
    runaway.promise
  ])

  assert.strictEqual(outcome.code, 'UND_ERR_SOCKET')
  assert.strictEqual(outcome.message, 'bad response')
  assert.strictEqual(connections, 3)
})

test('a request that was not sent survives a TLS error on the connection', async (t) => {
  let connections = 0
  const server = createServer((req, res) => res.end(req.url))
  server.on('connection', () => connections++)
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')

  const client = new Client(`http://127.0.0.1:${server.address().port}`)
  t.after(() => client.destroy())

  const first = Promise.withResolvers()
  client.dispatch({ path: '/first', method: 'GET' }, {
    onConnect () {},
    onHeaders () {},
    onData () {},
    onComplete () {
      // The error is emitted once this response has completed, while the second
      // request waits. Like OpenSSL's errors, it names no system call.
      client[kSocket].destroy(Object.assign(new Error('synthetic'), { code: 'ERR_SSL_BAD_RECORD_TYPE' }))
      first.resolve()
    },
    onError: first.reject
  })
  const second = client.request({ path: '/second', method: 'GET' })

  await first.promise
  const { statusCode, body } = await second
  assert.strictEqual(statusCode, 200)
  assert.strictEqual(await body.text(), '/second')
  assert.strictEqual(connections, 2)
})

test('another server name starts the count of failed connect attempts again', async (t) => {
  const server = createServer((req, res) => res.end(req.url))
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')

  const ac = new AbortController()
  const names = []
  let second
  const client = new Client(`https://127.0.0.1:${server.address().port}`, {
    // Returns no socket, so the client cannot cancel an attempt.
    connect (opts, callback) {
      names.push(opts.servername)
      if (names.length === 3) {
        // Only a request for another name is left when this attempt connects,
        // so the client closes the connection.
        ac.abort()
        second = client.request({ path: '/second', method: 'GET', servername: 'b.test' })
      } else if (names.length !== 6) {
        setImmediate(callback, new errors.SocketError('synthetic'))
        return
      }
      const socket = net.connect({ host: opts.hostname, port: Number(opts.port) })
      socket.once('error', callback)
      socket.once('connect', () => callback(null, socket))
    }
  })
  t.after(() => client.destroy())

  await assert.rejects(
    client.request({ path: '/first', method: 'GET', servername: 'a.test', signal: ac.signal }),
    { name: 'AbortError' }
  )
  const { statusCode, body } = await second
  assert.strictEqual(statusCode, 200)
  assert.strictEqual(await body.text(), '/second')
  assert.deepStrictEqual(names, ['a.test', 'a.test', 'a.test', 'b.test', 'b.test', 'b.test'])
})

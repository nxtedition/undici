'use strict'

const assert = require('node:assert')
const { once } = require('node:events')
const { createServer } = require('node:http')
const net = require('node:net')
const { test } = require('node:test')
const { Client, Pool, errors } = require('..')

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

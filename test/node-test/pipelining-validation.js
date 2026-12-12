'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createServer } = require('node:http')
const { once } = require('node:events')
const { setImmediate } = require('node:timers/promises')
const { Client, Pool, Agent, errors } = require('../..')

const factories = [
  ['Client', (origin, options) => new Client(origin, options)],
  ['Pool', (origin, options) => new Pool(origin, options)],
  ['Agent with one connection', (origin, options) => new Agent({ ...options, connections: 1 })],
  ['Agent with a pool', (origin, options) => new Agent(options)]
]

for (const [name, createDispatcher] of factories) {
  test(`${name} rejects pipelining and invalid keepAlive options`, () => {
    const origin = 'http://localhost:200'
    for (const pipelining of [1, 2, -1, 1.5, '0', NaN, Infinity, true, null, {}, 0n]) {
      assert.throws(() => createDispatcher(origin, { pipelining }), errors.InvalidArgumentError)
    }
    for (const keepAlive of ['false', 0, null, {}]) {
      assert.throws(() => createDispatcher(origin, { keepAlive }), errors.InvalidArgumentError)
    }
  })

  test(`${name} controls connection reuse`, async t => {
    const headers = []
    const sockets = new Set()
    const server = createServer((req, res) => {
      headers.push(req.headers.connection)
      sockets.add(req.socket)
      // Even if the peer advertises reuse, the client must honor keepAlive: false.
      res.shouldKeepAlive = true
      res.setHeader('connection', 'keep-alive')
      res.end('ok')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    const origin = `http://127.0.0.1:${server.address().port}`

    for (const [options, reuse] of [
      [{}, true],
      [{ keepAlive: true }, true],
      [{ keepAlive: false }, false],
      [{ pipelining: 0 }, false],
      [{ pipelining: 0, keepAlive: true }, false]
    ]) {
      headers.length = 0
      sockets.clear()
      const dispatcher = createDispatcher(origin, options)
      try {
        assert.equal('pipelining' in dispatcher, false)
        for (let i = 0; i < 2; i++) {
          const response = await dispatcher.request({ origin, method: 'GET', path: '/', reset: false })
          assert.equal(await response.body.text(), 'ok')
          // Allow the Client to signal drain before a Pool selects a connection.
          await setImmediate()
        }
        assert.equal(sockets.size, reuse ? 1 : 2)
        assert.deepEqual(headers, reuse ? ['keep-alive', 'keep-alive'] : ['close', 'close'])
      } finally {
        await dispatcher.destroy()
      }
    }
  })
}

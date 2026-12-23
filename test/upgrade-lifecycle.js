'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const net = require('node:net')
const { Duplex, PassThrough, Readable } = require('node:stream')
const { test } = require('node:test')
const { Client } = require('..')
const Request = require('../lib/core/request')

// Adapted from nodejs/undici#5761 for the fork's legacy handler interface.
for (const [method, upgrade, statusCode] of [
  ['CONNECT', undefined, 200],
  ['GET', 'websocket', 101]
]) {
  test(`${method} keeps the socket exclusive with reset and blocking disabled`, { timeout: 5000 }, async t => {
    let connections = 0
    const server = net.createServer(socket => {
      const first = ++connections === 1
      socket.once('data', () => {
        if (!first) {
          socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
        } else if (method === 'CONNECT') {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        } else {
          socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
        }
      })
    })
    t.after(() => server.close())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const client = new Client(`http://127.0.0.1:${server.address().port}`)
    t.after(() => client.destroy())

    const handoff = new Promise((resolve, reject) => {
      client.dispatch({
        method,
        path: method === 'CONNECT' ? 'localhost:80' : '/',
        upgrade,
        reset: false,
        blocking: false
      }, {
        onConnect () {},
        onUpgrade (code, headers, socket) {
          socket.destroy()
          resolve(code)
        },
        onError: reject
      })
    })
    const next = client.request({ method: 'GET', path: '/next' })
    const [code, response] = await Promise.all([handoff, next])
    assert.equal(code, statusCode)
    assert.equal(await response.body.text(), 'ok')
    assert.equal(connections, 2)
  })

  test(`${method} upgrade completes the request and releases body listeners`, (t) => {
    const body = new PassThrough({ autoDestroy: false })
    t.after(() => body.destroy())
    const onEnd = () => {}
    const onError = () => {}
    body.on('end', onEnd)
    body.on('error', onError)
    const socket = new PassThrough()
    t.after(() => socket.destroy())
    const result = Symbol('result')
    const request = new Request('http://localhost', {
      method,
      path: method === 'CONNECT' ? 'localhost:80' : '/',
      upgrade,
      body
    }, {
      onConnect () {},
      onUpgrade (code, headers, upgradedSocket) {
        assert.equal(code, statusCode)
        assert.deepEqual(headers, { upgrade: 'websocket' })
        assert.equal(upgradedSocket, socket)
        assert.deepEqual(body.listeners('end'), [onEnd])
        assert.deepEqual(body.listeners('error'), [onError])
        return result
      },
      onComplete () { assert.fail('upgrade must not deliver a normal response completion') },
      onError (err) { assert.fail(err) }
    })

    assert.equal(body.listenerCount('end'), 2)
    assert.equal(body.listenerCount('error'), 2)
    assert.equal(request.onUpgrade(statusCode, { upgrade: 'websocket' }, socket), result)
    assert.equal(request.completed, true)
    assert.equal(request.aborted, false)
    assert.equal(body.destroyed, false)
    assert.equal(socket.destroyed, false)
  })

  test(`${method} upgrade handler errors reach onError and destroy the socket`, { timeout: 5000 }, async (t) => {
    const server = net.createServer((socket) => {
      t.after(() => socket.destroy())
      socket.once('data', () => {
        socket.write(method === 'CONNECT'
          ? 'HTTP/1.1 200 Connection Established\r\n\r\n'
          : 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      })
    })
    t.after(() => server.close())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')

    const client = new Client(`http://127.0.0.1:${server.address().port}`)
    t.after(() => client.destroy())
    const failure = new Error('upgrade handler failed')
    const requestErrors = []
    const socketErrors = []
    let upgradedSocket

    await new Promise((resolve, reject) => {
      client.dispatch({
        method,
        path: method === 'CONNECT' ? 'localhost:80' : '/',
        upgrade
      }, {
        onConnect () {},
        onUpgrade (code, headers, socket) {
          assert.equal(code, statusCode)
          upgradedSocket = socket
          socket.on('error', (err) => socketErrors.push(err))
          socket.once('close', resolve)
          throw failure
        },
        onComplete () { reject(new Error('unexpected normal response completion')) },
        onError (err) {
          requestErrors.push(err)
          if (err !== failure) reject(err)
        }
      })
    })

    assert.deepEqual(requestErrors, [failure])
    assert.deepEqual(socketErrors, [failure])
    assert.equal(upgradedSocket.destroyed, true)
  })
}

// The upgraded connection speaks the new protocol only once the request has been
// sent in full (RFC 9110 section 7.8), so the rest of the body must follow.
test('a body still being sent when the upgrade arrives is sent in full', { timeout: 5000 }, async (t) => {
  const received = []
  const server = net.createServer((socket) => {
    t.after(() => socket.destroy())
    socket.once('data', () => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n')
    })
    socket.on('data', (chunk) => {
      received.push(chunk)
      if (Buffer.concat(received).includes('0\r\n\r\n')) {
        socket.end('done')
      }
    })
  })
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')

  const client = new Client(`http://127.0.0.1:${server.address().port}`)
  t.after(() => client.destroy())
  const body = new PassThrough()
  body.write('one')

  const socket = await new Promise((resolve, reject) => {
    client.dispatch({ method: 'POST', path: '/', upgrade: 'test', body }, {
      onConnect () {},
      onUpgrade (statusCode, headers, socket) { resolve(socket) },
      onError: reject
    })
  })
  t.after(() => socket.destroy())
  body.write('two')
  body.end()

  assert.equal(Buffer.concat(await socket.toArray()).toString(), 'done')
  assert.equal(body.errored, null)
  assert.match(Buffer.concat(received).toString(), /\r\n\r\n3\r\none\r\n3\r\ntwo\r\n0\r\n\r\n$/)
})

// A peer that accepted the upgrade still needs the rest of the HTTP body.
for (const kind of ['stream', 'iterable']) {
  test(`a failed ${kind} upload closes the upgraded socket`, { timeout: 5000 }, async (t) => {
    const socket = new Duplex({
      read () {},
      write (chunk, encoding, callback) {
        callback()
        this.push('HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n')
      }
    })
    t.after(() => socket.destroy())
    const client = new Client('http://localhost', {
      connect (opts, callback) { process.nextTick(callback, null, socket) }
    })
    t.after(() => client.destroy())

    const failure = new Error('upload failed')
    const { promise: upgraded, resolve: onUpgrade } = Promise.withResolvers()
    async function * upload () {
      yield 'one'
      await upgraded
      throw failure
    }
    const body = kind === 'stream' ? Readable.from(upload()) : upload()
    const errors = []
    const closed = new Promise(resolve => socket.once('close', resolve))
    client.dispatch({ method: 'POST', path: '/', upgrade: 'test', body }, {
      onConnect () {},
      onUpgrade,
      onError (err) { errors.push(err) }
    })
    await closed
    assert.equal(socket.errored, failure)
    assert.deepEqual(errors, [])
  })
}

for (const scheduled of [false, true]) {
  test(`closing an upgraded socket releases a body still being sent (scheduler: ${scheduled})`, { timeout: 5000 }, async (t) => {
    // Accepts the upgrade on the first write, which it never completes, so the
    // upload waits for a drain that doesn't come.
    const socket = new Duplex({
      read () {},
      write () {
        this.push('HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n')
      }
    })
    const client = new Client('http://localhost', {
      connect (opts, callback) { process.nextTick(callback, null, socket) }
    })
    t.after(() => client.destroy())

    let slots = 0
    const scheduler = {
      acquire (callback) {
        slots++
        callback()
      },
      release () { slots-- }
    }
    const body = new PassThrough()
    t.after(() => body.destroy())
    body.write(Buffer.alloc(64 * 1024))

    await new Promise((resolve, reject) => {
      client.dispatch({ method: 'POST', path: '/', upgrade: 'test', body, scheduler: scheduled ? scheduler : null }, {
        onConnect () {},
        onUpgrade: resolve,
        onError: reject
      })
    })
    assert.equal(socket.writableNeedDrain, true)
    assert.equal(body.isPaused(), true)
    assert.equal(slots, scheduled ? 1 : 0)

    const failed = once(body, 'error')
    socket.destroy()
    const [err] = await failed
    assert.equal(err.code, 'UND_ERR_SOCKET')
    assert.equal(body.destroyed, true)
    assert.equal(slots, 0)
  })
}

test('an aborted upgrade remains an error terminal', (t) => {
  const body = new PassThrough({ autoDestroy: false })
  t.after(() => body.destroy())
  const failure = new Error('upgrade aborted')
  const errors = []
  let abort
  const request = new Request('http://localhost', {
    method: 'GET', path: '/', upgrade: 'websocket', body
  }, {
    onConnect (callback) { abort = callback },
    onUpgrade () { abort(failure) },
    onError (err) { errors.push(err) }
  })
  request.onConnect((err) => request.onError(err))
  request.onUpgrade(101, {}, null)

  assert.deepEqual(errors, [failure])
  assert.equal(request.aborted, true)
  assert.equal(request.completed, false)
  assert.equal(body.listenerCount('end'), 0)
  assert.equal(body.listenerCount('error'), 0)
})

test('a throwing upgrade handler releases body listeners and preserves its error', (t) => {
  const body = new PassThrough({ autoDestroy: false })
  t.after(() => body.destroy())
  const failure = new Error('upgrade handler failed')
  const request = new Request('http://localhost', {
    method: 'GET', path: '/', upgrade: 'websocket', body
  }, {
    onConnect () {},
    onUpgrade () { throw failure },
    onError () { assert.fail('the transport owns the handler error') }
  })

  assert.throws(() => request.onUpgrade(101, {}, null), (err) => err === failure)
  assert.equal(request.completed, false)
  assert.equal(body.listenerCount('end'), 0)
  assert.equal(body.listenerCount('error'), 0)
})

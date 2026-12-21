'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Duplex } = require('node:stream')
const { setImmediate: nextTurn } = require('node:timers/promises')
const { test } = require('node:test')
const { Client } = require('..')

// Every parser shares one WebAssembly buffer, so a handler that acts on another
// client while its own parser runs must not start that client's parser.

// A client whose sockets are streams the test pushes server bytes into.
// `encrypted` defers their reads like those of a TLS socket.
function createClient (t, encrypted) {
  const sockets = []
  const fixture = { client: null, sockets, answer: false }
  const client = new Client('http://localhost', {
    connect (opts, callback) {
      const socket = new Duplex({
        read () {},
        write (chunk, encoding, cb) {
          cb()
          const path = chunk.toString('latin1').split(' ', 2)[1]
          this.emit('request', path)
          if (fixture.answer) {
            this.push(response(path))
          }
        }
      })
      socket.encrypted = encrypted
      sockets.push(socket)
      process.nextTick(callback, null, socket)
    }
  })
  t.after(() => client.destroy())
  fixture.client = client
  return fixture
}

const response = (body) => `HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\n\r\n${body}`

function dispatch (client, path, handler) {
  return new Promise((resolve, reject) => {
    let body = ''
    client.dispatch({ method: 'GET', path }, {
      onConnect () {},
      onHeaders () { return true },
      onData (chunk) {
        body += chunk
        return handler?.onData?.(chunk) ?? true
      },
      onComplete () { resolve(body) },
      onError: reject,
      ...(handler?.onHeaders ? { onHeaders: handler.onHeaders } : undefined)
    })
  })
}

for (const encrypted of [false, true]) {
  test(`a handler can resume another client's response (encrypted: ${encrypted})`, { timeout: 5000 }, async (t) => {
    const a = createClient(t, encrypted)
    const b = createClient(t, encrypted)

    let resume
    const paused = Promise.withResolvers()
    const second = dispatch(b.client, '/b', {
      onHeaders (statusCode, headers, resumeResponse) {
        resume = resumeResponse
        paused.resolve()
        return false
      }
    })
    await once(b.sockets[0], 'request')
    b.sockets[0].push(response('second'))
    await paused.promise

    const first = dispatch(a.client, '/a', {
      onData () {
        resume()
        return true
      }
    })
    await once(a.sockets[0], 'request')
    a.sockets[0].push(response('first'))

    assert.deepEqual(await Promise.all([first, second]), ['first', 'second'])
  })
}

test('a handler can dispatch on an idle client that has unsolicited bytes buffered', { timeout: 5000 }, async (t) => {
  const a = createClient(t, true)
  const b = createClient(t, true)

  // Leave B's connection idle.
  const warm = dispatch(b.client, '/warm')
  const socketB = b.sockets[0]
  await once(socketB, 'request')
  socketB.push(response('warm'))
  assert.equal(await warm, 'warm')
  await nextTurn()
  await nextTurn()

  // From its next connection on, B answers with the path it was asked for.
  b.client.on('disconnect', () => { b.answer = true })

  let inner
  const outer = dispatch(a.client, '/outer', {
    onData () {
      inner = dispatch(b.client, '/inner')
      return true
    }
  })
  const socketA = a.sockets[0]
  await once(socketA, 'request')

  // Both reads are deferred to the same turn and A's runs first.
  socketA.push(response('outer'))
  socketB.push('HTTP/1.1 408 Request Timeout\r\ncontent-length: 0\r\nconnection: close\r\n\r\n')

  assert.equal(await outer, 'outer')
  assert.equal(await inner, '/inner')
  assert.equal(await dispatch(b.client, '/later'), '/later')
  assert.equal(b.sockets.length, 2)
  assert.equal(socketB.destroyed, true)
})

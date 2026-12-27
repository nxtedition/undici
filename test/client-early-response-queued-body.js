'use strict'

const assert = require('node:assert')
const { once } = require('node:events')
const net = require('node:net')
const { Readable } = require('node:stream')
const { test } = require('node:test')
const { Client } = require('..')

// More than the kernel buffers hold while the server does not read.
const SIZE = 32 * 1024 * 1024

const bodies = {
  Buffer: () => ({ body: Buffer.alloc(SIZE, 'a') }),
  string: () => ({ body: 'a'.repeat(SIZE) }),
  // 'end' follows the only chunk at once, before the socket has taken it.
  'stream that ends with its only chunk': () => ({
    body: new Readable({
      read () {
        this.push(Buffer.alloc(SIZE, 'a'))
        this.push(null)
      }
    }),
    headers: { 'content-length': String(SIZE) }
  })
}

for (const [name, makeBody] of Object.entries(bodies)) {
  test(`a connection with a queued ${name} body is not reused after an early response`, async (t) => {
    let connections = 0
    const server = net.createServer((socket) => {
      connections++
      socket.on('error', () => {})
      // A paused socket never sees the client close the connection.
      t.after(() => socket.destroy())
      socket.once('data', (head) => {
        if (head.toString('latin1').startsWith('PUT')) {
          // Answer before the body has arrived, keep the connection and never
          // read the rest.
          socket.pause()
          socket.write('HTTP/1.1 413 Payload Too Large\r\nContent-Length: 5\r\n\r\nearly')
        } else {
          socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
        }
      })
    })
    t.after(() => server.close())

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')

    const client = new Client(`http://127.0.0.1:${server.address().port}`, {
      headersTimeout: 500,
      // The socket can still have bytes queued even when write() returned true.
      connect: name === 'string' ? { highWaterMark: 2 * SIZE } : undefined
    })
    t.after(() => client.destroy())

    const upload = await client.request({ path: '/', method: 'PUT', ...makeBody() })
    assert.strictEqual(upload.statusCode, 413)
    assert.strictEqual(await upload.body.text(), 'early')

    // Behind the rest of the body, the next request would never be answered.
    const next = await client.request({ path: '/', method: 'GET' })
    assert.strictEqual(await next.body.text(), 'ok')
    assert.strictEqual(connections, 2)
  })
}

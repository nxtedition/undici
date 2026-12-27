'use strict'

const assert = require('node:assert')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { readFileSync } = require('node:fs')
const net = require('node:net')
const { join } = require('node:path')
const { Readable } = require('node:stream')
const { after, test } = require('node:test')
const tls = require('node:tls')
const { Client, buildConnector } = require('..')

function readBody (body) {
  return new Promise((resolve, reject) => {
    let data = ''
    body.setEncoding('latin1')
    body.on('data', chunk => { data += chunk })
    body.on('end', () => resolve(data))
    body.on('error', reject)
  })
}

test('should not reuse an idle socket with buffered unsolicited response bytes', async () => {
  let evilServerSocket

  const server = createServer((req, res) => {
    if (!evilServerSocket) {
      evilServerSocket = req.socket
    }

    res.end(req.url)
  })
  after(() => server.close())

  await new Promise(resolve => server.listen(0, resolve))

  const client = new Client(`http://localhost:${server.address().port}`, {
    keepAliveTimeout: 300e3
  })
  after(() => client.close())

  const response1 = await client.request({ path: '/request1', method: 'GET' })
  assert.strictEqual(await readBody(response1.body), '/request1')

  const disconnected = once(client, 'disconnect')

  evilServerSocket.write(
    'HTTP/1.1 200 OK\r\n' +
    'Poison-Free-Socket: true\r\n' +
    'Connection: keep-alive\r\n' +
    'Keep-Alive: timeout=300\r\n' +
    'Content-Length: 0\r\n' +
    '\r\n'
  )

  await disconnected

  const response2 = await client.request({ path: '/request2', method: 'GET' })
  assert.strictEqual(response2.headers['poison-free-socket'], undefined)
  assert.strictEqual(await readBody(response2.body), '/request2')
})

test('should not match a response to a request whose head has not been written', async () => {
  let serverSocket
  let requests = 0
  const server = net.createServer((socket) => {
    serverSocket = socket
    socket.on('error', () => {})
    socket.on('data', () => {
      requests++
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
    })
  })
  after(() => server.close())

  await new Promise(resolve => server.listen(0, resolve))

  const client = new Client(`http://localhost:${server.address().port}`, {
    keepAliveTimeout: 300e3
  })
  after(() => client.destroy())

  const response1 = await client.request({ path: '/request1', method: 'GET' })
  assert.strictEqual(await readBody(response1.body), 'ok')

  // The head of a stream body is written with its first chunk, which never
  // comes here. Whatever arrives in the meantime answers no request.
  const body = new Readable({ read () {} })
  const outcome = await new Promise((resolve) => {
    client.dispatch({ path: '/request2', method: 'PUT', body }, {
      onConnect () {
        serverSocket.write(
          'HTTP/1.1 200 OK\r\n' +
          'Poison-Free-Socket: true\r\n' +
          'Content-Length: 4\r\n' +
          '\r\n' +
          'EVIL'
        )
      },
      onHeaders (statusCode, headers) {
        resolve(headers)
      },
      onData () {},
      onComplete () {},
      onError: resolve
    })
  })

  assert.strictEqual(outcome.code, 'UND_ERR_SOCKET')
  assert.strictEqual(outcome.message, 'bad response')
  assert.strictEqual(requests, 1)
  assert.strictEqual(body.destroyed, true)

  const response3 = await client.request({ path: '/request3', method: 'GET' })
  assert.strictEqual(response3.headers['poison-free-socket'], undefined)
  assert.strictEqual(await readBody(response3.body), 'ok')
})

// The client reads a TLS socket from its own connector through onread, and
// any other one through its Readable side. Either way the bytes are parsed
// later in the turn of the event loop that received them.
for (const mode of ['onread', 'readable']) {
  test(`should not match a response that was received before the head was written (${mode})`, async () => {
    let serverSocket
    let requests = 0
    const server = tls.createServer({
      key: readFileSync(join(__dirname, 'fixtures', 'key.pem')),
      cert: readFileSync(join(__dirname, 'fixtures', 'cert.pem'))
    }, (socket) => {
      serverSocket = socket
      socket.on('error', () => {})
      socket.on('data', () => {
        requests++
        socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
      })
    })
    after(() => server.close())

    await new Promise(resolve => server.listen(0, resolve))

    let onReceived = null
    const received = () => {
      onReceived?.()
      onReceived = null
    }
    const connector = buildConnector({
      ca: readFileSync(join(__dirname, 'fixtures', 'ca.pem')),
      servername: 'agent1'
    })
    const client = new Client(`https://localhost:${server.address().port}`, {
      keepAliveTimeout: 300e3,
      connect (opts, callback) {
        if (mode === 'readable') {
          opts = { ...opts, onread: undefined }
        } else {
          const { buffer, callback: onRead } = opts.onread
          opts = {
            ...opts,
            onread: {
              buffer,
              callback (nread, buf) {
                const ret = onRead.call(this, nread, buf)
                received()
                return ret
              }
            }
          }
        }
        connector(opts, (err, socket) => {
          if (socket && mode === 'readable') {
            socket.on('readable', received)
          }
          callback(err, socket)
        })
      }
    })
    after(() => client.destroy())

    const response1 = await client.request({ path: '/request1', method: 'GET' })
    assert.strictEqual(await readBody(response1.body), 'ok')

    // Let the first chunk of the body, and with it the head, come in between.
    const body = new Readable({ read () {} })
    const outcome = await new Promise((resolve) => {
      client.dispatch({ path: '/request2', method: 'PUT', body }, {
        onConnect () {
          onReceived = () => body.push('hello')
          serverSocket.write(
            'HTTP/1.1 200 OK\r\n' +
            'Poison-Free-Socket: true\r\n' +
            'Content-Length: 4\r\n' +
            '\r\n' +
            'EVIL'
          )
        },
        onHeaders (statusCode, headers) {
          resolve(headers)
        },
        onData () {},
        onComplete () {},
        onError: resolve
      })
    })

    assert.strictEqual(outcome.code, 'UND_ERR_SOCKET')
    assert.strictEqual(outcome.message, 'bad response')
    assert.strictEqual(requests, 1)
    assert.strictEqual(body.destroyed, true)

    const response3 = await client.request({ path: '/request3', method: 'GET' })
    assert.strictEqual(response3.headers['poison-free-socket'], undefined)
    assert.strictEqual(await readBody(response3.body), 'ok')
  })
}

'use strict'

const assert = require('node:assert/strict')
const { tspl } = require('@matteo.collina/tspl')
const { test, after } = require('node:test')
const { Client, errors } = require('..')
const { createServer } = require('node:http')
const net = require('node:net')
const { once } = require('node:events')
const timers = require('../lib/util/timers')

test('ignore informational response', async (t) => {
  t = tspl(t, { plan: 2 })

  const server = createServer((req, res) => {
    res.writeProcessing()
    req.pipe(res)
  })
  after(() => server.close())
  server.listen(0)

  await once(server, 'listening')
  const client = new Client(`http://localhost:${server.address().port}`)
  after(() => client.close())

  client.request({
    path: '/',
    method: 'POST',
    body: 'hello'
  }, (err, response) => {
    t.ifError(err)
    const bufs = []
    response.body.on('data', (buf) => {
      bufs.push(buf)
    })
    response.body.on('end', () => {
      t.strictEqual('hello', Buffer.concat(bufs).toString('utf8'))
    })
  })

  await t.completed
})

test('an informational response keeps the original headers timeout', { timeout: 5000 }, async (t) => {
  timers.reset()
  t.after(() => timers.reset())
  let sendFinal
  const server = createServer((req, res) => {
    sendFinal = () => res.end('late')
    timers.tick(800)
    res.writeProcessing()
  })
  server.listen(0)
  await once(server, 'listening')
  t.after(() => server.close())
  const client = new Client(`http://localhost:${server.address().port}`, { headersTimeout: 1000 })
  t.after(() => client.destroy())

  const interim = Promise.withResolvers()
  const response = Promise.withResolvers()
  client.dispatch({ path: '/', method: 'GET' }, {
    onConnect () {},
    onHeaders (statusCode) {
      if (statusCode === 102) interim.resolve()
      return true
    },
    onData () { return true },
    onComplete () { response.resolve() },
    onError (err) {
      response.reject(err)
    }
  })
  await Promise.race([interim.promise, response.promise])
  timers.tick(300)
  sendFinal()
  await assert.rejects(response.promise, { code: 'UND_ERR_HEADERS_TIMEOUT' })
})

test('error 103 body', async (t) => {
  t = tspl(t, { plan: 2 })

  const server = net.createServer((socket) => {
    socket.write('HTTP/1.1 103 Early Hints\r\n')
    socket.write('Content-Length: 1\r\n')
    socket.write('\r\n')
    socket.write('a\r\n')
  })
  server.listen(0)

  await once(server, 'listening')
  const client = new Client(`http://localhost:${server.address().port}`)

  after(() => server.close())
  after(() => client.close())

  client.on('disconnect', () => {
    t.ok(true, 'pass')
  })

  t.rejects(client.request({
    path: '/',
    method: 'GET'
  }), errors.HTTPParserError)

  await t.completed
})

test('ignore unsolicited 100 Continue response', async (t) => {
  t = tspl(t, { plan: 5 })

  let connections = 0
  const server = net.createServer({ joinDuplicateHeaders: true }, (socket) => {
    connections++
    let requests = 0
    let received = ''
    socket.on('data', (chunk) => {
      received += chunk
      if (!received.includes('\r\n\r\n')) {
        return
      }

      received = ''
      requests++
      if (requests === 1) {
        socket.write(
          'HTTP/1.1 100 Continue\r\n\r\n' +
          'HTTP/1.1 200 OK\r\n' +
          'content-length: 5\r\n' +
          'connection: keep-alive\r\n\r\n' +
          'hello'
        )
      } else {
        socket.end(
          'HTTP/1.1 200 OK\r\n' +
          'content-length: 5\r\n' +
          'connection: close\r\n\r\n' +
          'world'
        )
      }
    })
  })
  after(() => server.close())
  server.listen(0)

  await once(server, 'listening')
  const client = new Client(`http://localhost:${server.address().port}`)
  after(() => client.close())

  const first = await client.request({ path: '/', method: 'GET' })
  t.strictEqual(first.statusCode, 200)
  t.strictEqual(await first.body.text(), 'hello')

  const second = await client.request({ path: '/', method: 'GET' })
  t.strictEqual(second.statusCode, 200)
  t.strictEqual(await second.body.text(), 'world')
  t.strictEqual(connections, 1)

  await t.completed
})

test('error 101 upgrade', async (t) => {
  t = tspl(t, { plan: 2 })

  const server = net.createServer((socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: example/1\r\nConnection: Upgrade\r\n')
    socket.write('\r\n')
  })
  after(() => server.close())
  server.listen(0)

  await once(server, 'listening')
  const client = new Client(`http://localhost:${server.address().port}`)
  after(() => client.close())

  client.request({
    path: '/',
    method: 'GET'
  }, (err) => {
    t.strictEqual(err.message, 'bad upgrade')
  })
  client.on('disconnect', () => {
    t.ok(true, 'pass')
  })
  await t.completed
})

test('error 101 without upgrade headers', async (t) => {
  t = tspl(t, { plan: 4 })

  const server = net.createServer((socket) => {
    socket.on('error', () => {})
    socket.once('data', () => socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n'))
  })
  after(() => server.close())
  server.listen(0)

  await once(server, 'listening')
  const client = new Client(`http://localhost:${server.address().port}`)
  after(() => client.destroy())

  // With and without asking for an upgrade: the response is not one.
  for (const upgrade of [undefined, 'example/1']) {
    const err = await new Promise((resolve) => {
      client.dispatch({ path: '/', method: 'GET', upgrade }, {
        onConnect () {},
        onHeaders () {},
        onData () {},
        onComplete () {},
        onUpgrade () {
          resolve(new Error('upgraded'))
        },
        onError: resolve
      })
    })
    t.strictEqual(err.code, 'UND_ERR_SOCKET')
    t.strictEqual(err.message, 'bad upgrade')
  }

  await t.completed
})

test('1xx response without timeouts', async t => {
  t = tspl(t, { plan: 2 })

  const server = createServer((req, res) => {
    res.writeProcessing()
    setTimeout(() => req.pipe(res), 2000)
  })
  after(() => server.close())
  server.listen(0)

  await once(server, 'listening')
  const client = new Client(`http://localhost:${server.address().port}`, {
    bodyTimeout: 0,
    headersTimeout: 0
  })
  after(() => client.close())

  client.request({
    path: '/',
    method: 'POST',
    body: 'hello'
  }, (err, response) => {
    t.ifError(err)
    const bufs = []
    response.body.on('data', (buf) => {
      bufs.push(buf)
    })
    response.body.on('end', () => {
      t.strictEqual('hello', Buffer.concat(bufs).toString('utf8'))
    })
  })
  await t.completed
})

for (const informationalStatus of [100, 103]) {
  test(`CONNECT waits for its final response after ${informationalStatus}`, async (t) => {
    const server = net.createServer((socket) => {
      t.after(() => socket.destroy())
      socket.once('data', () => {
        socket.end(
          `HTTP/1.1 ${informationalStatus} Informational\r\n\r\n` +
          'HTTP/1.1 200 Connection Established\r\nx-tunnel: established\r\n\r\ntunnel'
        )
      })
    })
    t.after(() => server.close())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')

    const client = new Client(`http://127.0.0.1:${server.address().port}`)
    t.after(() => client.destroy())
    const informational = []
    const { statusCode, headers, socket } = await new Promise((resolve, reject) => {
      client.dispatch({ path: 'localhost:80', method: 'CONNECT' }, {
        onConnect () {},
        onHeaders (code) { informational.push(code) },
        onUpgrade (statusCode, headers, socket) { resolve({ statusCode, headers, socket }) },
        onComplete () { reject(new Error('unexpected normal response completion')) },
        onError: reject
      })
    })
    t.after(() => socket.destroy())
    assert.strictEqual(statusCode, 200)
    assert.deepStrictEqual(informational, [informationalStatus])
    assert.strictEqual(headers['x-tunnel'], 'established')
    const chunks = []
    for await (const chunk of socket) chunks.push(chunk)
    assert.strictEqual(Buffer.concat(chunks).toString(), 'tunnel')
  })
}

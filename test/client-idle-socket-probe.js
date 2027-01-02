'use strict'

const { test } = require('node:test')
const assert = require('node:assert')
const { once } = require('node:events')
const { stat } = require('node:fs')
const { createServer } = require('node:http')
const net = require('node:net')
const { setImmediate: waitImmediate } = require('node:timers/promises')
const { Worker } = require('node:worker_threads')
const { Client } = require('..')

const skip = process.platform === 'win32' && 'sockets have no file descriptor on Windows'

function sleepSync (ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

async function connect (t, url, keepAliveTimeout = 60e3) {
  const disconnects = []
  const client = new Client(url, { keepAliveTimeout })
  client.on('disconnect', (origin, targets, err) => {
    disconnects.push(err)
  })
  t.after(() => client.close())

  const res = await client.request({ path: '/first', method: 'GET' })
  await res.body.dump()
  await waitImmediate()

  return { client, disconnects }
}

async function startWorker (t, source, workerData) {
  const worker = new Worker(source, { eval: true, workerData })
  t.after(() => worker.terminate())
  const [port] = await once(worker, 'message')
  return { worker, url: `http://127.0.0.1:${port}` }
}

test('a request on an idle socket is written before the event loop is blocked', { skip }, async (t) => {
  const arrivals = new Int32Array(new SharedArrayBuffer(4))
  const { url } = await startWorker(t, `
    const { createServer } = require('node:http')
    const { parentPort, workerData } = require('node:worker_threads')
    const server = createServer((req, res) => {
      Atomics.add(workerData, 0, 1)
      Atomics.notify(workerData, 0)
      res.end('ok')
    }).listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port))
  `, arrivals)
  const { client, disconnects } = await connect(t, url)
  assert.strictEqual(Atomics.load(arrivals, 0), 1)

  const response = client.request({ path: '/second', method: 'GET' })
  assert.notStrictEqual(Atomics.wait(arrivals, 0, 1, 5000), 'timed-out')

  await (await response).body.dump()
  assert.strictEqual(disconnects.length, 0)
})

for (const { name, sent, message } of [
  {
    name: 'an unsolicited response',
    sent: 'HTTP/1.1 200 OK\\r\\nPoisoned: true\\r\\nContent-Length: 0\\r\\n\\r\\n',
    message: 'bad response'
  },
  { name: 'a FIN', sent: '', message: 'other side closed' }
]) {
  test(`${name} received while the event loop was blocked discards the idle socket`, { skip }, async (t) => {
    const { worker, url } = await startWorker(t, `
      const { createServer } = require('node:http')
      const { parentPort } = require('node:worker_threads')
      let idle
      const server = createServer((req, res) => {
        idle ??= req.socket
        res.end('ok')
      }).listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port))
      parentPort.on('message', (signal) => {
        const sent = '${sent}'
        const done = () => {
          Atomics.store(signal, 0, 1)
          Atomics.notify(signal, 0)
        }
        if (sent) idle.write(sent, done)
        else idle.end(done)
      })
    `)
    const { client, disconnects } = await connect(t, url)

    // Continue in a callback of the poll phase, like most requests made while
    // handling I/O. An immediate scheduled here runs before the next poll, so
    // it cannot see what arrives during the block.
    await new Promise((resolve) => stat(__filename, resolve))

    const signal = new Int32Array(new SharedArrayBuffer(4))
    worker.postMessage(signal)
    assert.notStrictEqual(Atomics.wait(signal, 0, 0, 5000), 'timed-out')
    sleepSync(50)

    const res = await client.request({ path: '/second', method: 'GET' })
    assert.strictEqual(res.headers.poisoned, undefined)
    assert.strictEqual(await res.body.text(), 'ok')
    assert.strictEqual(disconnects.length, 1)
    assert.strictEqual(disconnects[0].code, 'UND_ERR_SOCKET')
    assert.strictEqual(disconnects[0].message, message)
  })
}

test('an idle socket without a file descriptor is validated by the event loop', async (t) => {
  const server = createServer((req, res) => res.end('ok'))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())

  const { client, disconnects } = await connect(t, `http://127.0.0.1:${server.address().port}`)
  const { kSocket } = require('../lib/core/symbols')
  Object.defineProperty(client[kSocket]._handle, 'fd', { value: -1 })

  const res = await client.request({ path: '/second', method: 'GET' })
  assert.strictEqual(await res.body.text(), 'ok')
  assert.strictEqual(disconnects.length, 0)
})

test('bytes waiting in the socket reader discard the idle socket', async (t) => {
  const server = createServer((req, res) => res.end('ok'))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const { port } = server.address()

  // An https: client reads through onread, also when its connector returns a
  // plaintext socket.
  let socket
  let onread
  const client = new Client(`https://127.0.0.1:${port}`, {
    keepAliveTimeout: 60e3,
    connect (opts, callback) {
      onread = opts.onread
      socket = net.connect({ host: '127.0.0.1', port, onread })
      socket.once('connect', () => callback(null, socket))
    }
  })
  t.after(() => client.destroy())
  const other = new Client(`http://127.0.0.1:${port}`)
  t.after(() => other.destroy())

  const first = await client.request({ path: '/first', method: 'GET' })
  await first.body.dump()
  await waitImmediate()

  // The reader received an unsolicited response in this turn of the event
  // loop. It cannot be parsed while the other client's parser runs.
  const second = await new Promise((resolve, reject) => {
    other.dispatch({ path: '/', method: 'GET' }, {
      onConnect () {},
      onHeaders () {
        const bytes = Buffer.from('HTTP/1.1 200 OK\r\nPoisoned: true\r\nContent-Length: 0\r\n\r\n')
        onread.callback.call(socket, bytes.length, bytes)
        client.request({ path: '/second', method: 'GET' }).then(resolve, reject)
        return true
      },
      onData () { return true },
      onComplete () {},
      onError: reject
    })
  })
  assert.strictEqual(second.headers.poisoned, undefined)
  assert.strictEqual(await second.body.text(), 'ok')
})

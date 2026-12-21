'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { PassThrough, Readable } = require('node:stream')
const { test } = require('node:test')
const { Agent, Client, Pool, errors } = require('..')

const bodies = {
  string: () => 'abcd',
  buffer: () => Buffer.from('abcd'),
  blob: () => new Blob(['abcd']),
  stream: () => Readable.from(['ab', 'cd']),
  iterable: () => ['ab', 'cd'],
  asyncIterable: () => (async function * () {
    yield 'ab'
    yield 'cd'
  })()
}

for (const Dispatcher of [Client, Pool, Agent]) {
  for (const options of [{}, { strictContentLength: false }]) {
    const mode = options.strictContentLength === false ? 'legacy false option' : 'default options'

    test(`${Dispatcher.name} checks content-length with ${mode}`, { timeout: 10000 }, async (t) => {
      const emitWarning = t.mock.method(process, 'emitWarning', () => {})
      const server = createServer((req, res) => {
        req.on('error', () => {})
        req.resume()
        req.on('end', () => res.end('ok'))
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')

      const origin = `http://127.0.0.1:${server.address().port}`
      const dispatcher = Dispatcher === Agent ? new Agent(options) : new Dispatcher(origin, options)
      t.after(async () => {
        await dispatcher.destroy()
        server.closeAllConnections()
        await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
      })

      for (const [name, createBody] of Object.entries(bodies)) {
        for (const contentLength of [0, 2, 6]) {
          await t.test(`${name} rejects content-length ${contentLength}`, async () => {
            await assert.rejects(dispatcher.request({
              origin,
              path: '/',
              method: 'PUT',
              headers: { 'content-length': contentLength },
              body: createBody()
            }), errors.RequestContentLengthMismatchError)

            const { statusCode, body } = await dispatcher.request({
              origin,
              path: '/',
              method: 'PUT',
              headers: { 'content-length': 4 },
              body: createBody()
            })
            assert.equal(statusCode, 200)
            assert.equal(await body.text(), 'ok')
          })
        }
      }

      assert.equal(emitWarning.mock.callCount(), 0)
    })
  }
}

const emptyBodies = {
  null: () => null,
  string: () => '',
  buffer: () => Buffer.alloc(0),
  blob: () => new Blob([]),
  iterable: () => [],
  asyncIterable: () => (async function * () {})(),
  'open stream': () => {
    const body = new PassThrough()
    setImmediate(() => body.end())
    return body
  },
  'ended stream': () => new PassThrough().end(),
  'closed stream': async () => {
    const body = new PassThrough().destroy()
    await once(body, 'close')
    return body
  }
}

for (const method of ['PUT', 'DELETE']) {
  for (const [name, createBody] of Object.entries(emptyBodies)) {
    test(`${method} sends nothing for an empty ${name} body that declared a length`, { timeout: 10000 }, async (t) => {
      const requests = []
      const connections = []
      const server = createServer((req, res) => {
        requests.push(req.headers['content-length'])
        req.resume()
        res.end('ok')
      })
      server.on('connection', (socket) => connections.push(once(socket, 'close')))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      t.after(() => server.close())
      const origin = `http://127.0.0.1:${server.address().port}`

      const client = new Client(origin)
      t.after(() => client.destroy())
      await assert.rejects(
        client.request({ path: '/', method, headers: { 'content-length': 5 }, body: await createBody() }),
        errors.RequestContentLengthMismatchError
      )
      // The server has handled whatever was sent once its sockets closed.
      await client.destroy()
      await Promise.all(connections)
      assert.deepEqual(requests, [])

      const next = new Client(origin)
      t.after(() => next.destroy())
      const { statusCode, body } = await next.request({ path: '/', method, headers: { 'content-length': 0 }, body: await createBody() })
      assert.equal(statusCode, 200)
      assert.equal(await body.text(), 'ok')
      assert.deepEqual(requests, [method === 'PUT' ? '0' : undefined])
    })
  }
}

// Only the dispatcher can release this body: a plain dispatch() has no API layer
// that destroys it.
for (const name of ['open stream', 'ended stream']) {
  test(`dispatch destroys an empty ${name} body that declared a length`, { timeout: 10000 }, async (t) => {
    const server = createServer((req, res) => res.end())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    const client = new Client(`http://127.0.0.1:${server.address().port}`)
    t.after(() => client.destroy())

    const body = emptyBodies[name]()
    const closed = once(body, 'close').catch(() => {})
    await assert.rejects(new Promise((resolve, reject) => {
      client.dispatch({ path: '/', method: 'PUT', headers: { 'content-length': 5 }, body }, {
        onConnect () {},
        onHeaders () { return true },
        onData () { return true },
        onComplete: resolve,
        onError: reject
      })
    }), errors.RequestContentLengthMismatchError)
    await closed
    assert.equal(body.destroyed, true)
  })
}

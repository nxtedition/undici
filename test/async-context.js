'use strict'

const assert = require('node:assert/strict')
const { AsyncLocalStorage } = require('node:async_hooks')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { test } = require('node:test')
const { Client, Pool } = require('..')

// Each request is dispatched in its own store. The socket is opened by an
// earlier request in another store, so a callback delivered in the context of
// the socket's opener sees 'opener' instead.
const storage = new AsyncLocalStorage()

async function setup (t, Dispatcher, options) {
  const streams = []
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/stream') {
        // The second chunk waits for the client to have read the first, so it
        // arrives in a later socket read.
        res.write('first')
        streams.push((chunk) => res.end(chunk))
      } else if (req.url === '/slow') {
        setTimeout(() => res.end('slow'), 50)
      } else {
        res.end('ok')
      }
    })
  })
  server.keepAliveTimeout = 60000
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const dispatcher = new Dispatcher(`http://127.0.0.1:${server.address().port}`, options)
  t.after(async () => {
    await dispatcher.destroy()
    server.closeAllConnections()
    server.close()
  })
  await storage.run('opener', async () => {
    const { body } = await dispatcher.request({ path: '/', method: 'GET' })
    await body.dump()
  })
  return { dispatcher, streams }
}

function recordingHandler (seen) {
  const { promise, resolve, reject } = Promise.withResolvers()
  const at = (site) => seen.push(`${site}:${storage.getStore()}`)
  const handler = {
    onConnect: () => at('connect'),
    onRequestBegin: () => at('request-begin'),
    onRequestEnd: () => at('request-end'),
    onHeaders: () => (at('headers'), true),
    onData: () => (at('data'), true),
    onComplete: () => (at('complete'), resolve()),
    onError: (err) => (at('error'), reject(err))
  }
  return { handler, promise }
}

test('a client calls back in the dispatching context on a reused socket', async (t) => {
  const { dispatcher } = await setup(t, Client)
  const first = []
  const second = []
  const a = recordingHandler(first)
  const b = recordingHandler(second)
  // The second request waits in the client's queue until the first completes.
  storage.run('first', () => dispatcher.dispatch({ path: '/slow', method: 'GET' }, a.handler))
  storage.run('second', () => dispatcher.dispatch({ path: '/', method: 'GET' }, b.handler))
  await Promise.all([a.promise, b.promise])
  for (const [seen, label] of [[first, 'first'], [second, 'second']]) {
    assert.deepEqual(seen, ['connect', 'request-begin', 'request-end', 'headers', 'data', 'complete'].map((site) => `${site}:${label}`))
  }
})

test('request() calls back and streams the body in the calling context', async (t) => {
  const { dispatcher, streams } = await setup(t, Client)
  const seen = []
  await storage.run('caller', async () => {
    const { promise, resolve, reject } = Promise.withResolvers()
    dispatcher.request({ path: '/stream', method: 'GET' }, (err, data) => {
      seen.push(`callback:${storage.getStore()}`)
      if (err) {
        reject(err)
        return
      }
      data.body.on('data', () => {
        seen.push(`data:${storage.getStore()}`)
        streams.shift()?.('second')
      })
      data.body.on('end', resolve).on('error', reject)
    })
    await promise
  })
  assert.deepEqual(seen, ['callback:caller', 'data:caller', 'data:caller'])
})

test('a pool dispatches a queued request in the context it was submitted in', async (t) => {
  const { dispatcher } = await setup(t, Pool, { connections: 1 })
  const first = []
  const second = []
  const a = recordingHandler(first)
  const b = recordingHandler(second)
  storage.run('first', () => dispatcher.dispatch({ path: '/slow', method: 'GET' }, a.handler))
  storage.run('second', () => dispatcher.dispatch({ path: '/', method: 'GET' }, b.handler))
  await Promise.all([a.promise, b.promise])
  assert.deepEqual(second, ['connect', 'request-begin', 'request-end', 'headers', 'data', 'complete'].map((site) => `${site}:second`))
})

test('a destroyed pool fails a queued request in the context it was submitted in', async (t) => {
  const { dispatcher } = await setup(t, Pool, { connections: 1 })
  const first = recordingHandler([])
  const seen = []
  const queued = recordingHandler(seen)
  storage.run('first', () => dispatcher.dispatch({ path: '/slow', method: 'GET' }, first.handler))
  storage.run('queued', () => dispatcher.dispatch({ path: '/', method: 'GET' }, queued.handler))
  const settled = Promise.allSettled([first.promise, queued.promise])
  await storage.run('destroyer', () => dispatcher.destroy())
  assert.deepEqual((await settled).map(({ status }) => status), ['rejected', 'rejected'])
  assert.deepEqual(seen, ['error:queued'])
})

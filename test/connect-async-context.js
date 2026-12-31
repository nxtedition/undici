'use strict'

const assert = require('node:assert/strict')
const { AsyncLocalStorage } = require('node:async_hooks')
const { once } = require('node:events')
const http = require('node:http')
const https = require('node:https')
const { test } = require('node:test')
const pem = require('@metcoder95/https-pem')
const { Client, buildConnector } = require('..')

const storage = new AsyncLocalStorage()

// Sends one upload in the given store and returns the store seen while its
// body was read and when its response arrived.
function send (client, name) {
  return storage.run(name, () => new Promise((resolve, reject) => {
    const seen = {}
    client.dispatch({
      path: '/',
      method: 'PUT',
      body: (async function * () {
        seen.body = storage.getStore()
        yield 'hello'
      })()
    }, {
      onConnect () {},
      onHeaders () {
        seen.headers = storage.getStore()
        return true
      },
      onData () { return true },
      onComplete () { resolve(seen) },
      onError: reject
    })
  }))
}

// A kept-alive socket must not deliver a later response in the context of the
// request that opened it, while each upload is still read in its own.
for (const protocol of ['http', 'https']) {
  test(`a ${protocol} socket does not run in the context of the request that opened it`, async (t) => {
    const onRequest = (req, res) => {
      req.resume().on('end', () => res.end('ok'))
    }
    const server = protocol === 'https'
      ? https.createServer(pem, onRequest)
      : http.createServer(onRequest)
    t.after(() => server.close())
    let sockets = 0
    server.on('connection', () => sockets++)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')

    let identityStore
    let callbackStore
    const connect = buildConnector({
      ca: pem.cert,
      checkServerIdentity () {
        identityStore = storage.getStore()
      }
    })
    const client = new Client(`${protocol}://127.0.0.1:${server.address().port}`, {
      connect (opts, callback) {
        return connect(opts, (...args) => {
          callbackStore = storage.getStore()
          callback(...args)
        })
      }
    })
    t.after(() => client.close())

    assert.deepEqual(await send(client, 'opener'), { body: 'opener', headers: undefined })
    assert.deepEqual(await send(client, 'second'), { body: 'second', headers: undefined })
    assert.equal(sockets, 1)
    assert.equal(callbackStore, 'opener')
    if (protocol === 'https') assert.equal(identityStore, 'opener')
  })
}

// A custom lookup may read the caller's stores, but the socket that is opened
// from its callback must not keep them. The server is not on the first address,
// and Node creates a new handle for the second one from that callback.
for (const protocol of ['http', 'https']) {
  test(`a custom lookup for ${protocol} runs in the context of the request, its socket does not`, async (t) => {
    const onRequest = (req, res) => {
      req.resume().on('end', () => res.end('ok'))
    }
    const server = protocol === 'https'
      ? https.createServer(pem, onRequest)
      : http.createServer(onRequest)
    t.after(() => server.close())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')

    const lookups = []
    const client = new Client(`${protocol}://lookup.test:${server.address().port}`, {
      connect: {
        ca: pem.cert,
        autoSelectFamily: true,
        checkServerIdentity: () => undefined,
        lookup (hostname, options, callback) {
          lookups.push([hostname, storage.getStore()])
          setImmediate(callback, null, [
            { address: '::1', family: 6 },
            { address: '127.0.0.1', family: 4 }
          ])
        }
      }
    })
    t.after(() => client.close())

    assert.deepEqual(await send(client, 'opener'), { body: 'opener', headers: undefined })
    assert.deepEqual(await send(client, 'second'), { body: 'second', headers: undefined })
    assert.deepEqual(lookups, [['lookup.test', 'opener']])
  })
}

// A TLS socket keeps its connect options, so a custom lookup must let go of the
// caller's store, also for an address, which needs no lookup.
for (const hostname of ['lookup.test', '127.0.0.1']) {
  test(`an open socket to ${hostname} with a custom lookup does not retain the store of its request`, { skip: !global.gc }, async (t) => {
    const server = https.createServer(pem, (req, res) => {
      req.resume().on('end', () => res.end('ok'))
    })
    t.after(() => server.close())
    let sockets = 0
    server.on('connection', () => sockets++)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')

    const client = new Client(`https://${hostname}:${server.address().port}`, {
      connect: {
        ca: pem.cert,
        autoSelectFamily: true,
        checkServerIdentity: () => undefined,
        lookup (hostname, options, callback) {
          setImmediate(callback, null, [{ address: '127.0.0.1', family: 4 }])
        }
      }
    })
    t.after(() => client.close())

    const store = await (async () => {
      const store = {}
      await send(client, store)
      return new WeakRef(store)
    })()
    for (let n = 0; n < 20 && store.deref(); n++) {
      await send(client, 'later')
      global.gc()
    }
    assert.equal(store.deref(), undefined)
    assert.equal(sockets, 1)
  })
}

// A failed connection is reported in the context of the request that opened it.
test('a connect error reaches the request in its own context', async (t) => {
  const error = new Error('lookup failed')
  const connect = buildConnector({
    lookup (hostname, options, callback) {
      queueMicrotask(() => callback(error))
    }
  })
  let callbackStore
  const client = new Client('http://lookup.test', {
    connect (opts, callback) {
      return connect(opts, (...args) => {
        callbackStore = storage.getStore()
        callback(...args)
      })
    }
  })
  t.after(() => client.destroy())
  const seen = await storage.run('caller', () => new Promise(resolve => {
    client.dispatch({ path: '/', method: 'GET' }, {
      onConnect () {},
      onHeaders () { return true },
      onData () { return true },
      onComplete () { resolve() },
      onError (err) { resolve([err, storage.getStore()]) }
    })
  }))
  assert.equal(callbackStore, 'caller')
  assert.deepEqual(seen, [error, 'caller'])
})

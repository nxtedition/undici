'use strict'

const { getEventListeners, once } = require('node:events')
const { createServer } = require('node:http')
const assert = require('node:assert/strict')
const { test, after } = require('node:test')
const { tspl } = require('@matteo.collina/tspl')
const { Client, Dispatcher, request } = require('..')

test('pre abort signal w/ reason', async (t) => {
  t = tspl(t, { plan: 1 })

  const server = createServer((req, res) => {
    res.end('asd')
  })
  after(() => server.close())

  server.listen(0, async () => {
    const ac = new AbortController()
    const _err = new Error()
    ac.abort(_err)
    try {
      await request(`http://0.0.0.0:${server.address().port}`, { signal: ac.signal })
    } catch (err) {
      t.equal(err, _err)
    }
  })
  await t.completed
})

test('post abort signal', async (t) => {
  t = tspl(t, { plan: 1 })

  const server = createServer((req, res) => {
    res.end('asd')
  })
  after(() => server.close())

  server.listen(0, async () => {
    const ac = new AbortController()
    const ures = await request(`http://0.0.0.0:${server.address().port}`, { signal: ac.signal })
    ac.abort()
    try {
      /* eslint-disable-next-line no-unused-vars */
      for await (const chunk of ures.body) {
        // Do nothing...
      }
    } catch (err) {
      t.equal(err.name, 'AbortError')
    }
  })
  await t.completed
})

test('post abort signal w/ reason', async (t) => {
  t = tspl(t, { plan: 1 })

  const server = createServer((req, res) => {
    res.end('asd')
  })
  after(() => server.close())

  server.listen(0, async () => {
    const ac = new AbortController()
    const _err = new Error()
    const ures = await request(`http://0.0.0.0:${server.address().port}`, { signal: ac.signal })
    ac.abort(_err)
    try {
      /* eslint-disable-next-line no-unused-vars */
      for await (const chunk of ures.body) {
        // Do nothing...
      }
    } catch (err) {
      t.equal(err, _err)
    }
  })
  await t.completed
})

test('request abort cannot be blocked by stopImmediatePropagation', async (t) => {
  const server = createServer((req, res) => {
    setTimeout(() => res.end('not aborted'), 50)
  })
  await new Promise((resolve) => server.listen(0, resolve))

  const client = new Client(`http://localhost:${server.address().port}`)
  t.after(async () => {
    await client.destroy()
    await new Promise((resolve) => server.close(resolve))
  })

  const controller = new AbortController()
  const reason = new Error('abort reason')
  controller.signal.addEventListener('abort', (event) => {
    event.stopImmediatePropagation()
  })

  const pending = client.request({
    path: '/',
    method: 'GET',
    signal: controller.signal
  })
  controller.abort(reason)

  await assert.rejects(pending, err => err === reason)
})

test('request disposes structural AbortSignal listener after body close', async (t) => {
  const server = createServer((req, res) => {
    res.end('ok')
  })
  await new Promise((resolve) => server.listen(0, resolve))

  const client = new Client(`http://localhost:${server.address().port}`)
  t.after(async () => {
    await client.destroy()
    await new Promise((resolve) => server.close(resolve))
  })

  const target = new EventTarget()
  let removals = 0
  const signal = {
    aborted: false,
    reason: undefined,
    addEventListener (...args) {
      target.addEventListener(...args)
    },
    removeEventListener (...args) {
      removals++
      target.removeEventListener(...args)
    }
  }

  const response = await client.request({
    path: '/',
    method: 'GET',
    signal
  })
  await response.body.dump()

  assert.equal(removals, 1)
})

test('request preserves legacy third-party EventTarget signals', async (t) => {
  const server = createServer((req, res) => {
    setTimeout(() => res.end('not aborted'), 50)
  })
  await new Promise((resolve) => server.listen(0, resolve))

  const client = new Client(`http://localhost:${server.address().port}`)
  t.after(async () => {
    await client.destroy()
    await new Promise((resolve) => server.close(resolve))
  })

  const target = new EventTarget()
  const reason = new Error('third-party abort reason')
  let removals = 0
  const signal = {
    reason,
    addEventListener (...args) {
      target.addEventListener(...args)
    },
    removeEventListener (...args) {
      removals++
      target.removeEventListener(...args)
    }
  }

  const pending = client.request({
    path: '/',
    method: 'GET',
    signal
  })
  target.dispatchEvent(new Event('abort'))

  await assert.rejects(pending, err => err === reason)
  assert.equal(removals, 1)
})

test('an unread empty response releases the signal, a buffered one keeps it', async (t) => {
  t = tspl(t, { plan: 6 })

  const server = createServer((req, res) => {
    res.statusCode = req.url === '/204' ? 204 : 200
    res.end(req.url === '/buffered' ? 'asd' : undefined)
  })
  after(() => server.close())
  await once(server.listen(0, '127.0.0.1'), 'listening')

  const client = new Client(`http://127.0.0.1:${server.address().port}`)
  after(() => client.destroy())
  const ac = new AbortController()
  // The next request on the only connection starts after the previous response
  // has completed.
  const completed = () => client.request({ path: '/', method: 'GET' }).then(({ body }) => body.dump())

  for (const [method, path] of [['HEAD', '/'], ['GET', '/204'], ['GET', '/empty']]) {
    await client.request({ path, method, signal: ac.signal })
    await completed()
    t.equal(getEventListeners(ac.signal, 'abort').length, 0, `${method} ${path}`)
  }

  const { body } = await client.request({ path: '/buffered', method: 'GET', signal: ac.signal })
  await completed()
  t.equal(getEventListeners(ac.signal, 'abort').length, 1)
  const reason = new Error('stop')
  ac.abort(reason)
  await t.rejects(body.text(), reason)
  t.equal(getEventListeners(ac.signal, 'abort').length, 0)
  await t.completed
})

test('a dispatcher that throws settles the request once and releases the signal', async () => {
  class ThrowingDispatcher extends Dispatcher {
    dispatch () {
      throw new Error('dispatch failed')
    }
  }

  const ac = new AbortController()
  const calls = []
  request('http://localhost', { dispatcher: new ThrowingDispatcher(), signal: ac.signal, opaque: 'opaque' }, (err, data) => {
    calls.push([err.message, data.opaque])
  })
  await new Promise(resolve => setImmediate(resolve))

  assert.deepStrictEqual(calls, [['dispatch failed', 'opaque']])
  assert.strictEqual(getEventListeners(ac.signal, 'abort').length, 0)

  ac.abort()
  await new Promise(resolve => setImmediate(resolve))

  assert.deepStrictEqual(calls, [['dispatch failed', 'opaque']])
})

test('a dispatcher that reports an error and then throws settles the request once', async () => {
  class ThrowingDispatcher extends Dispatcher {
    dispatch (opts, handler) {
      handler.onError(new Error('reported'))
      throw new Error('thrown')
    }
  }

  const calls = []
  request('http://localhost', { dispatcher: new ThrowingDispatcher() }, (err) => {
    calls.push(err.message)
  })
  await new Promise(resolve => setImmediate(resolve))

  assert.deepStrictEqual(calls, ['reported'])
})

for (const complete of [false, true]) {
  test(`dispatch throwing after headers only fails an unfinished body (complete=${complete})`, async () => {
    const error = new Error('after headers')
    class ThrowingDispatcher extends Dispatcher {
      dispatch (opts, handler) {
        handler.onConnect(() => {})
        handler.onHeaders(200, {}, () => {})
        handler.onData(Buffer.from('ok'))
        if (complete) handler.onComplete({})
        throw error
      }
    }

    const ac = new AbortController()
    const { body } = await request('http://localhost', { dispatcher: new ThrowingDispatcher(), signal: ac.signal })
    if (complete) {
      const closed = once(body, 'close')
      assert.strictEqual(await body.text(), 'ok')
      await closed
    } else {
      await assert.rejects(body.text(), error)
    }
    assert.strictEqual(getEventListeners(ac.signal, 'abort').length, 0)
  })
}

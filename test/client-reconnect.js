'use strict'

const assert = require('node:assert/strict')
const { tspl } = require('@matteo.collina/tspl')
const { test, after } = require('node:test')
const { once } = require('node:events')
const { Client, buildConnector } = require('..')
const https = require('node:https')
const pem = require('@metcoder95/https-pem')
const { createServer } = require('node:http')
const FakeTimers = require('@sinonjs/fake-timers')
const timers = require('../lib/util/timers')

test('multiple reconnect', async (t) => {
  t = tspl(t, { plan: 5 })

  let n = 0
  const clock = FakeTimers.install()
  after(() => clock.uninstall())

  const orgTimers = { ...timers }
  Object.assign(timers, { setTimeout, clearTimeout })
  after(() => {
    Object.assign(timers, orgTimers)
  })

  const server = createServer((req, res) => {
    n === 0 ? res.destroy() : res.end('ok')
  })
  after(() => server.close())

  server.listen(0)
  await once(server, 'listening')
  const client = new Client(`http://localhost:${server.address().port}`)
  after(client.destroy.bind(client))

  client.request({ path: '/', method: 'GET' }, (err, data) => {
    t.ok(err)
    t.strictEqual(err.code, 'UND_ERR_SOCKET')
  })

  client.request({ path: '/', method: 'GET' }, (err, data) => {
    t.ifError(err)
    data.body
      .resume()
      .on('end', () => {
        t.ok(true, 'pass')
      })
  })

  client.on('disconnect', () => {
    if (++n === 1) {
      t.ok(true, 'pass')
    } else if (!client.closed && !client.destroyed) {
      t.fail('unexpected disconnect')
    }
    process.nextTick(() => {
      clock.tick(1000)
    })
  })
  await t.completed
})

for (const code of ['ECONNREFUSED', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
  test(`a retry dispatched from onError survives ${code}`, { timeout: 5000 }, async t => {
    const first = Object.assign(new Error('first connection failed'), { code })
    const second = new Error('second connection failed')
    let attempts = 0
    const client = new Client('https://example.test', {
      connect (opts, callback) {
        callback(++attempts === 1 ? first : second)
      }
    })
    t.after(() => client.destroy())
    const opts = { method: 'GET', path: '/' }
    const errors = []
    const retry = Promise.withResolvers()
    const failures = []
    client.on('connectionError', (origin, targets, err) => failures.push(err))
    client.dispatch(opts, {
      onConnect () {},
      onHeaders () {},
      onData () {},
      onComplete () {},
      onError (err) {
        errors.push(err)
        retry.resolve(client.request(opts).catch(err => err))
      }
    })
    const queued = client.request(opts).catch(err => err)

    assert.equal(await queued, first)
    assert.equal(await retry.promise, second)
    assert.deepEqual(errors, [first])
    assert.deepEqual(failures, [first, second])
    assert.equal(attempts, 2)
  })
}

test('a TLS name failure preserves a different queued name and a retry', { timeout: 5000 }, async t => {
  const server = https.createServer(pem, (req, res) => res.end(req.socket.servername))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const failure = Object.assign(new Error('wrong name'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
  const connect = buildConnector({ rejectUnauthorized: false })
  const attempts = []
  const client = new Client(`https://127.0.0.1:${server.address().port}`, {
    connect (opts, callback) {
      attempts.push(opts.servername)
      if (attempts.length === 1) return callback(failure)
      return connect(opts, callback)
    }
  })
  t.after(async () => {
    await client.destroy()
    server.close()
  })

  const opts = { method: 'GET', path: '/', servername: 'first.test' }
  const retry = Promise.withResolvers()
  client.dispatch(opts, {
    onConnect () {},
    onHeaders () {},
    onData () {},
    onComplete () {},
    onError (err) {
      assert.equal(err, failure)
      retry.resolve(client.request(opts))
    }
  })
  const same = assert.rejects(client.request(opts), err => err === failure)
  const other = client.request({ ...opts, servername: 'other.test' })
  const [, next, retried] = await Promise.all([same, other, retry.promise])
  assert.equal(await next.body.text(), 'other.test')
  assert.equal(await retried.body.text(), 'first.test')
  assert.deepEqual(attempts, ['first.test', 'other.test', 'first.test'])
})

'use strict'

const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { test } = require('node:test')
const { Agent } = require('..')

for (const destroy of [true, false]) {
  test(`queued request after socket failure when onError ${destroy ? 'destroys the closing Agent' : 'allows the next request'}`, { timeout: 5000 }, async t => {
    const paths = []
    const server = createServer((req, res) => {
      paths.push(req.url)
      if (req.url === '/first') req.socket.destroy()
      else res.end('second')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const agent = new Agent({ connections: 1 })
    t.after(async () => {
      await agent.destroy()
      server.closeAllConnections()
      server.close()
    })

    const origin = `http://127.0.0.1:${server.address().port}`
    const reason = new Error('forced shutdown')
    const failures = []
    let shutdown
    agent.dispatch({ origin, method: 'GET', path: '/first' }, {
      onConnect () {},
      onHeaders () {},
      onData () {},
      onComplete () { assert.fail('unexpected response') },
      onError (err) {
        failures.push(err)
        if (destroy) shutdown = agent.destroy(reason)
      }
    })
    const next = agent.request({ origin, method: 'GET', path: '/second' })
    const closing = agent.close()
    if (destroy) {
      await assert.rejects(next, err => err === reason)
      await shutdown
      assert.deepEqual(paths, ['/first'])
    } else {
      assert.equal(await (await next).body.text(), 'second')
      assert.deepEqual(paths, ['/first', '/second'])
    }
    await closing
    assert.equal(failures.length, 1)
    assert.equal(failures[0].code, 'UND_ERR_SOCKET')
  })
}

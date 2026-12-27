'use strict'

const { tspl } = require('@matteo.collina/tspl')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { test } = require('node:test')
const net = require('node:net')
const { Client, errors } = require('..')

function createTrackedServer (onConnection) {
  const sockets = new Set()
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => {
      sockets.delete(socket)
    })
    onConnection(socket)
  })

  return {
    server,
    async [Symbol.asyncDispose] () {
      for (const socket of sockets) {
        socket.destroy()
      }

      if (server.listening) {
        await server[Symbol.asyncDispose]()
      }
    }
  }
}

async function listen (server) {
  const listening = once(server, 'listening')
  server.listen(0)
  await listening
}

const truncatedChunkedResponse = Buffer.from(
  'HTTP/1.1 200 OK\r\n' +
  'Transfer-Encoding: chunked\r\n' +
  'Connection: close\r\n' +
  '\r\n' +
  '3\r\n' +
  'hel\r\n'
)

test('truncated chunked responses terminated by EOF error the response body', async (testContext) => {
  const t = tspl(testContext, { plan: 3 })
  const resources = new globalThis.AsyncDisposableStack()
  testContext.after(() => resources.disposeAsync())

  const { server } = resources.use(createTrackedServer(socket => {
    socket.end(truncatedChunkedResponse)
  }))

  await listen(server)

  const client = resources.use(new Client(`http://localhost:${server.address().port}`))

  client.request({
    method: 'GET',
    path: '/'
  }, (err, { body } = {}) => {
    t.ifError(err)
    if (err) {
      return
    }

    body
      .on('end', () => {
        t.fail('expected the truncated chunked body to fail')
      })
      .on('error', (err) => {
        t.strictEqual(err.name, 'HTTPParserError')
        t.strictEqual(err.message, 'Response does not match the HTTP/1.1 protocol (Invalid EOF state)')
      })
      .resume()
  })

  await t.completed
})

test('https://github.com/mcollina/undici/issues/268', async (testContext) => {
  const t = tspl(testContext, { plan: 2 })
  const resources = new globalThis.AsyncDisposableStack()
  testContext.after(() => resources.disposeAsync())

  const { server } = resources.use(createTrackedServer(socket => {
    socket.write('HTTP/1.1 200 OK\r\n')
    socket.write('Transfer-Encoding: chunked\r\n\r\n')
    setTimeout(() => {
      socket.write('1\r\n')
      socket.write('\n\r\n')
      setTimeout(() => {
        socket.write('1\r\n')
        socket.write('\n\r\n')
      }, 500)
    }, 500)
  }))

  await listen(server)

  const client = resources.use(new Client(`http://localhost:${server.address().port}`))
  client.on('disconnect', () => {
    if (!client.closed && !client.destroyed) {
      t.fail('unexpected disconnect')
    }
  })

  client.request({
    method: 'GET',
    path: '/nxt/_changes?feed=continuous&heartbeat=5000',
    headersTimeout: 1e3
  }, (err, data) => {
    t.ifError(err)
    if (err) {
      return
    }

    data.body.on('error', () => {})
    data.body.resume()
    setTimeout(() => {
      t.ok(true, 'pass')
    }, 2e3)
  })

  await t.completed
})

test('parser fail', async (testContext) => {
  const t = tspl(testContext, { plan: 2 })
  const resources = new globalThis.AsyncDisposableStack()
  testContext.after(() => resources.disposeAsync())

  const { server } = resources.use(createTrackedServer(socket => {
    socket.end('HTT/1.1 200 OK\r\n')
  }))

  await listen(server)

  const client = resources.use(new Client(`http://localhost:${server.address().port}`))
  client.request({
    method: 'GET',
    path: '/'
  }, (err, data) => {
    t.ok(err)
    t.ok(err instanceof errors.HTTPParserError)
  })

  await t.completed
})

test('rejects DEL inside a quoted chunk extension value', async (testContext) => {
  // llhttp 9.3.1 no longer accepts 0x7F in a quoted chunk-ext value; it is
  // not qdtext (RFC 9110 5.6.4).
  const t = tspl(testContext, { plan: 2 })
  const resources = new globalThis.AsyncDisposableStack()
  testContext.after(() => resources.disposeAsync())

  const { server } = resources.use(createTrackedServer(socket => {
    socket.on('error', () => {})
    socket.once('data', () => {
      socket.end(
        'HTTP/1.1 200 OK\r\n' +
        'Transfer-Encoding: chunked\r\n' +
        '\r\n' +
        '2;ext="a\x7fb"\r\n' +
        'ok\r\n' +
        '0\r\n' +
        '\r\n'
      )
    })
  }))

  await listen(server)

  const client = resources.use(new Client(`http://localhost:${server.address().port}`))
  const { body } = await client.request({ method: 'GET', path: '/' })
  // The status line and headers are valid; the chunk that follows is not.
  const err = await body.text().then(() => null, (err) => err)
  t.ok(err instanceof errors.HTTPParserError)
  t.match(err.message, /chunk extensions quoted value/)

  await t.completed
})

test('split header field', async (testContext) => {
  const t = tspl(testContext, { plan: 2 })
  const resources = new globalThis.AsyncDisposableStack()
  testContext.after(() => resources.disposeAsync())

  const { server } = resources.use(createTrackedServer(socket => {
    socket.write('HTTP/1.1 200 OK\r\nA')
    setTimeout(() => {
      socket.end('SD: asd,asd\r\nContent-Length: 0\r\n\r\n')
    }, 100)
  }))

  await listen(server)

  const client = resources.use(new Client(`http://localhost:${server.address().port}`))
  client.request({
    method: 'GET',
    path: '/'
  }, (err, data) => {
    t.ifError(err)
    if (err) {
      return
    }

    t.equal(data.headers.asd, 'asd,asd')
    data.body.resume()
  })

  await t.completed
})

test('header values keep obs-text and a split tracked name is still recognised', async (testContext) => {
  const t = tspl(testContext, { plan: 4 })
  const resources = new globalThis.AsyncDisposableStack()
  testContext.after(() => resources.disposeAsync())

  const { server } = resources.use(createTrackedServer(socket => {
    socket.on('error', () => {})
    socket.once('data', () => {
      // Split the Content-Length name across two reads, and send a value with
      // obs-text bytes (0x80-0xFF), which are decoded as latin1.
      socket.write('HTTP/1.1 200 OK\r\nConte')
      setTimeout(() => {
        socket.end(Buffer.concat([
          Buffer.from('nt-Length: 10\r\nConnection: close\r\nX-Latin: caf', 'latin1'),
          Buffer.from([0xe9, 0x20, 0xff]),
          Buffer.from('\r\n\r\nshort', 'latin1')
        ]))
      }, 50)
    })
  }))

  await listen(server)

  const client = resources.use(new Client(`http://localhost:${server.address().port}`))
  const { headers, body } = await client.request({ method: 'GET', path: '/' })
  t.strictEqual(headers['content-length'], '10')
  t.strictEqual(headers['x-latin'], 'caf\u00e9 \u00ff')

  // The declared length is still tracked, so the short body is an error.
  const err = await body.text().then(() => null, (err) => err)
  t.ok(err)
  t.strictEqual(err.code, 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH')

  await t.completed
})

test('split header value', async (testContext) => {
  const t = tspl(testContext, { plan: 2 })
  const resources = new globalThis.AsyncDisposableStack()
  testContext.after(() => resources.disposeAsync())

  const { server } = resources.use(createTrackedServer(socket => {
    socket.write('HTTP/1.1 200 OK\r\nASD: asd')
    setTimeout(() => {
      socket.end(',asd\r\nContent-Length: 0\r\n\r\n')
    }, 100)
  }))

  await listen(server)

  const client = resources.use(new Client(`http://localhost:${server.address().port}`))
  client.request({
    method: 'GET',
    path: '/'
  }, (err, data) => {
    t.ifError(err)
    if (err) {
      return
    }

    t.equal(data.headers.asd, 'asd,asd')
    data.body.resume()
  })

  await t.completed
})

test('refreshes wasm input view after reallocating parser buffer', async (testContext) => {
  const t = tspl(testContext, { plan: 4 })
  const resources = new globalThis.AsyncDisposableStack()
  testContext.after(() => resources.disposeAsync())

  const smallBody = Buffer.from('ok')
  const largeBody = Buffer.alloc(8192, 'a')
  const responses = [
    Buffer.concat([
      Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${smallBody.length}\r\n\r\n`),
      smallBody
    ]),
    Buffer.concat([
      Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${largeBody.length}\r\n\r\n`),
      largeBody
    ])
  ]

  const server = resources.use(net.createServer(socket => {
    let responseIndex = 0
    let requestBuffer = ''

    socket.setEncoding('latin1')
    socket.on('data', chunk => {
      requestBuffer += chunk

      let requestEnd
      while ((requestEnd = requestBuffer.indexOf('\r\n\r\n')) !== -1) {
        requestBuffer = requestBuffer.slice(requestEnd + 4)

        const response = responses[responseIndex++]
        if (response === undefined) {
          t.fail('received an unexpected request')
          return
        }

        socket.write(response)
      }
    })
  }))

  await new Promise(resolve => server.listen(0, resolve))

  const client = resources.use(new Client(`http://localhost:${server.address().port}`))

  async function request () {
    const { statusCode, body } = await client.request({
      method: 'GET',
      path: '/'
    })

    return {
      statusCode,
      body: await body.text()
    }
  }

  const smallResponse = await request()
  t.strictEqual(smallResponse.statusCode, 200)
  t.strictEqual(smallResponse.body, smallBody.toString())

  const largeResponse = await request()
  t.strictEqual(largeResponse.statusCode, 200)
  t.strictEqual(largeResponse.body, largeBody.toString())

  await t.completed
})

test('HTTPParserError carries the llhttp error code', async (testContext) => {
  const t = tspl(testContext, { plan: 4 })
  const resources = new globalThis.AsyncDisposableStack()
  testContext.after(() => resources.disposeAsync())

  const responses = [
    ['HTTP/1.1 2x0 OK\r\n\r\n', 'HPE_INVALID_STATUS'],
    ['HTT/1.1 200 OK\r\n\r\n', 'HPE_INVALID_CONSTANT']
  ]

  for (const [response, code] of responses) {
    const { server } = resources.use(createTrackedServer(socket => {
      socket.on('error', () => {})
      socket.once('data', () => socket.end(response))
    }))
    await listen(server)

    const client = resources.use(new Client(`http://localhost:${server.address().port}`))
    const err = await client.request({ method: 'GET', path: '/' }).then(() => null, (err) => err)
    t.ok(err instanceof errors.HTTPParserError)
    t.strictEqual(err.code, code)
  }

  await t.completed
})

for (const [name, response, code] of [
  ['bare LF in status line', 'HTTP/1.1 200 OK\nContent-Length: 0\r\n\r\n', 'HPE_CR_EXPECTED'],
  ['CR CR after status line', 'HTTP/1.1 200 OK\r\rContent-Length: 0\r\n\r\n', 'HPE_STRICT'],
  ['empty Transfer-Encoding', 'HTTP/1.1 200 OK\r\nTransfer-Encoding:\r\n\r\n', 'HPE_INVALID_TRANSFER_ENCODING'],
  ['whitespace-only Transfer-Encoding', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: \t\r\n\r\n', 'HPE_INVALID_TRANSFER_ENCODING']
]) {
  test(`llhttp rejects ${name}`, async (t) => {
    const resources = new globalThis.AsyncDisposableStack()
    t.after(() => resources.disposeAsync())
    const { server } = resources.use(createTrackedServer(socket => {
      socket.on('error', () => {})
      socket.once('data', () => socket.end(response))
    }))
    await listen(server)
    const client = resources.use(new Client(`http://localhost:${server.address().port}`))
    await assert.rejects(client.request({ method: 'GET', path: '/' }), {
      name: 'HTTPParserError', code
    })
  })
}

test('llhttp accepts a tab after Connection: close', async (t) => {
  const resources = new globalThis.AsyncDisposableStack()
  t.after(() => resources.disposeAsync())
  const { server } = resources.use(createTrackedServer(socket => {
    socket.on('error', () => {})
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nConnection: close\t\r\n\r\nhello'))
  }))
  await listen(server)
  const client = resources.use(new Client(`http://localhost:${server.address().port}`))
  const { statusCode, body } = await client.request({ method: 'GET', path: '/' })
  assert.strictEqual(statusCode, 200)
  assert.strictEqual(await body.text(), 'hello')
})

// llhttp 9.4.3 took `chunked` followed by a tab for another transfer coding and
// read the body until the connection closed, chunk framing included.
test('llhttp decodes a chunked response with tabs around the transfer coding', async (t) => {
  const tracked = createTrackedServer(socket => {
    socket.on('error', () => {})
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding:\tchunked\t\r\n\r\n5\r\nhello\r\n0\r\n\r\n'))
  })
  t.after(() => tracked[Symbol.asyncDispose]())
  await listen(tracked.server)
  const client = new Client(`http://localhost:${tracked.server.address().port}`)
  t.after(() => client.destroy())
  const { statusCode, body } = await client.request({ method: 'GET', path: '/' })
  assert.strictEqual(statusCode, 200)
  assert.strictEqual(await body.text(), 'hello')
})

// llhttp 9.4.3 forgot the close directive here and reported keep-alive, so the
// next request went to a connection that the server was about to close.
test('llhttp keeps Connection: close when whitespace and another token follow it', async (t) => {
  let connections = 0
  const tracked = createTrackedServer(socket => {
    connections++
    socket.on('error', () => {})
    socket.on('data', () => socket.write('HTTP/1.1 200 OK\r\nConnection: close foo\r\nContent-Length: 5\r\n\r\nhello'))
  })
  t.after(() => tracked[Symbol.asyncDispose]())
  await listen(tracked.server)
  const client = new Client(`http://localhost:${tracked.server.address().port}`)
  t.after(() => client.destroy())
  for (let i = 0; i < 2; i++) {
    const { body } = await client.request({ method: 'GET', path: '/' })
    assert.strictEqual(await body.text(), 'hello')
  }
  assert.strictEqual(connections, 2)
})

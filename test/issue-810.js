'use strict'

const { tspl } = require('@matteo.collina/tspl')
const { test, after } = require('node:test')
const { once } = require('node:events')
const { Client, errors } = require('..')
const net = require('node:net')

test('https://github.com/mcollina/undici/issues/810', async (t) => {
  t = tspl(t, { plan: 5 })

  let x = 0
  const server = net.createServer(socket => {
    if (x++ === 0) {
      socket.write('HTTP/1.1 200 OK\r\n')
      socket.write('Content-Length: 1\r\n\r\n')
      socket.write('11111\r\n')
    } else {
      socket.write('HTTP/1.1 200 OK\r\n')
      socket.write('Content-Length: 0\r\n\r\n')
      socket.write('\r\n')
    }
  })
  after(() => server.close())

  server.listen(0)

  await once(server, 'listening')
  const client = new Client(`http://localhost:${server.address().port}`)
  after(() => client.close())

  client.request({
    path: '/',
    method: 'GET'
  }, (err, data) => {
    t.ifError(err)
    data.body.resume().on('end', () => {
      // t.fail() FIX: Should fail.
      t.ok(true, 'pass')
    }).on('error', err => (
      t.ok(err instanceof errors.HTTPParserError)
    ))
  })
  client.request({
    path: '/',
    method: 'GET'
  }, (err, data) => {
    t.ifError(err)
    t.strictEqual(x, 2, 'the queued request used a fresh connection')
    t.strictEqual(data.statusCode, 200)
    data.body.resume()
  })
  await t.completed
})

test('https://github.com/mcollina/undici/issues/810 single request', async (t) => {
  t = tspl(t, { plan: 2 })

  const server = net.createServer(socket => {
    socket.write('HTTP/1.1 200 OK\r\n')
    socket.write('Content-Length: 1\r\n\r\n')
    socket.write('11111\r\n')
  })
  after(() => server.close())

  server.listen(0)

  await once(server, 'listening')
  const client = new Client(`http://localhost:${server.address().port}`)

  client.request({
    path: '/',
    method: 'GET'
  }, (err, data) => {
    t.ifError(err)
    data.body.resume().on('end', () => {
      // t.fail() FIX: Should fail.
      t.ok(true, 'pass')
    })
  })
  await t.completed
})

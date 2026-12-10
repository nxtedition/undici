'use strict'

const { tspl } = require('@matteo.collina/tspl')
const { test, describe } = require('node:test')
const { once } = require('node:events')
const Readable = require('../lib/api/readable')

async function isCollected (ref) {
  for (let i = 0; i < 10 && ref.deref() !== undefined; i++) {
    await new Promise(resolve => setImmediate(resolve))
    global.gc()
  }

  return ref.deref() === undefined
}

describe('Readable', () => {
  test('body mixins preserve order across coalesced and direct chunks', async (t) => {
    const chunks = [
      Buffer.from('{"value":"'),
      ...Array.from({ length: 26 }, (_, index) => Buffer.alloc(4095, 65 + index)),
      Buffer.alloc(4096, 90),
      Buffer.from('x"}')
    ]
    const expected = Buffer.concat(chunks).toString()

    for (const [type, toText] of Object.entries({
      arrayBuffer: value => Buffer.from(value).toString(),
      blob: value => value.text(),
      bytes: value => Buffer.from(value).toString(),
      json: value => JSON.stringify(value),
      text: value => value
    })) {
      const body = new Readable({ resume () {}, abort () {} })
      body.setEncoding('utf8')
      for (const chunk of chunks.slice(0, 12)) {
        body.push(chunk)
      }

      const result = body[type]()
      await Promise.resolve()
      for (const chunk of chunks.slice(12)) {
        body.push(chunk)
      }
      body.push(null)
      t.assert.equal(await toText(await result), expected, type)
    }
  })

  test('coalescing releases small chunks before the body ends', { skip: typeof global.gc !== 'function' }, async (t) => {
    const body = new Readable({ resume () {}, abort () {} })
    const result = body.bytes()
    await Promise.resolve()
    const chunkRef = (() => {
      let chunk
      for (let i = 0; i < 32; i++) {
        chunk = Buffer.from('abc')
        body.push(chunk)
      }
      return new WeakRef(chunk)
    })()

    const collected = await isCollected(chunkRef)
    body.push(null)
    t.assert.equal((await result).length, 96)
    t.assert.ok(collected)
  })

  test('avoid body reordering', async function (t) {
    t = tspl(t, { plan: 1 })

    function resume () {
    }
    function abort () {
    }
    const r = new Readable({ resume, abort })

    r.push(Buffer.from('hello'))

    process.nextTick(() => {
      r.push(Buffer.from('world'))
      r.push(null)
    })

    const text = await r.text()

    t.strictEqual(text, 'helloworld')
  })

  test('destroy timing text', async function (t) {
    t = tspl(t, { plan: 1 })

    function resume () {
    }
    function abort () {
    }

    const r = new Readable({ resume, abort })
    r.destroy(new Error('kaboom'))

    await t.rejects(r.text(), new Error('kaboom'))
  })

  test('destroy timing promise', async function (t) {
    t = tspl(t, { plan: 1 })

    function resume () {
    }
    function abort () {
    }
    const r = await new Promise(resolve => {
      const r = new Readable({ resume, abort })
      r.destroy(new Error('kaboom'))
      resolve(r)
    })
    await new Promise(resolve => {
      r.on('error', err => {
        t.ok(err)
        resolve(null)
      })
    })
  })

  test('generic destroy keeps falsy errors on the normal Readable path', async function (t) {
    t = tspl(t, { plan: 4 })

    let aborts = 0
    const r = new Readable({
      resume () {},
      abort () { aborts++ }
    })
    const errorEvent = once(r, 'error')
    const closeEvent = new Promise(resolve => r.once('close', resolve))

    r.destroy(false)

    const [err] = await errorEvent
    await closeEvent
    t.ok(err instanceof Error)
    t.strictEqual(err.code, 'UND_ERR_ABORTED')
    t.strictEqual(aborts, 1)
    t.strictEqual(await r.text().catch(err => err), err)
  })

  test('destroy releases raw chunks preserved by setEncoding', async function (t) {
    if (typeof global.gc !== 'function') {
      throw new Error('gc is not available. Run with \'--expose-gc\'.')
    }

    t = tspl(t, { plan: 2 })

    let aborts = 0
    const r = new Readable({
      resume () {},
      abort () {
        aborts++
      }
    })

    r.on('error', () => {})
    r.setEncoding('utf8')

    const rawChunkRef = (() => {
      const chunk = Buffer.allocUnsafeSlow(64 * 1024).fill(0x61)
      r.push(chunk)
      return new WeakRef(chunk)
    })()

    const closed = new Promise(resolve => r.once('close', resolve))
    r.destroy()
    await closed

    t.strictEqual(aborts, 1)
    t.strictEqual(await isCollected(rawChunkRef), true)
  })

  test('flowing consumption releases preserved chunks while open', async function (t) {
    if (typeof global.gc !== 'function') {
      throw new Error('gc is not available. Run with \'--expose-gc\'.')
    }

    const testContext = t
    t = tspl(t, { plan: 5 })

    const r = new Readable({
      resume () {},
      abort () {}
    })
    r.on('error', () => {})
    testContext.after(() => r.destroy())
    r.setEncoding('utf8')

    const firstChunkRef = (() => {
      const chunk = Buffer.allocUnsafeSlow(64 * 1024).fill(0x61)
      r.push(chunk)
      return new WeakRef(chunk)
    })()

    let bytesRead = 0
    const firstData = new Promise(resolve => {
      r.on('data', chunk => {
        bytesRead += Buffer.byteLength(chunk)
        resolve()
      })
    })

    await firstData
    t.strictEqual(bytesRead, 64 * 1024)
    t.strictEqual(await isCollected(firstChunkRef), true)

    // The stream is now fully flowing, so push() emits this chunk directly
    // without the overridden read() returning it.
    const secondChunkRef = (() => {
      const chunk = Buffer.allocUnsafeSlow(64 * 1024).fill(0x62)
      r.push(chunk)
      return new WeakRef(chunk)
    })()

    t.strictEqual(bytesRead, 128 * 1024)
    t.strictEqual(await isCollected(secondChunkRef), true)
    t.strictEqual(r.destroyed || r.readableEnded, false)
  })

  test('destroy rejects a pending encoded body mixin', async function (t) {
    t = tspl(t, { plan: 1 })

    const r = new Readable({
      resume () {},
      abort () {}
    })
    r.setEncoding('utf8')
    r.push(Buffer.from('hello'))

    const text = r.text()
    const error = new Error('kaboom')
    r.destroy(error)

    await t.rejects(text, error)
  })

  test('destroy rejects a pending body mixin after readable observation', { timeout: 1000 }, async function (t) {
    t = tspl(t, { plan: 1 })

    const r = new Readable({
      resume () {},
      abort () {}
    })
    r.on('readable', () => {})
    r.on('error', () => {})

    const text = r.text()
    const error = new Error('kaboom')
    r.destroy(error)

    await t.rejects(text, error)
  })

  test('.arrayBuffer()', async function (t) {
    t = tspl(t, { plan: 1 })

    function resume () {
    }
    function abort () {
    }
    const r = new Readable({ resume, abort })

    r.push(Buffer.from('hello world'))

    process.nextTick(() => {
      r.push(null)
    })

    const arrayBuffer = await r.arrayBuffer()

    const expected = new ArrayBuffer(11)
    const view = new Uint8Array(expected)
    view.set(Buffer.from('hello world'))
    t.deepStrictEqual(arrayBuffer, expected)
  })

  test('.bytes()', async function (t) {
    t = tspl(t, { plan: 1 })

    function resume () {
    }
    function abort () {
    }
    const r = new Readable({ resume, abort })

    r.push(Buffer.from('hello'))
    r.push(Buffer.from(' world'))

    process.nextTick(() => {
      r.push(null)
    })

    const bytes = await r.bytes()

    t.deepStrictEqual(bytes, new TextEncoder().encode('hello world'))
  })

  test('.json()', async function (t) {
    t = tspl(t, { plan: 1 })

    function resume () {
    }
    function abort () {
    }
    const r = new Readable({ resume, abort })

    r.push(Buffer.from('{"hello": "world"}'))

    process.nextTick(() => {
      r.push(null)
    })

    const obj = await r.json()

    t.deepStrictEqual(obj, { hello: 'world' })
  })

  test('.json() rejects invalid JSON without aborting the completed body', async function (t) {
    t = tspl(t, { plan: 2 })

    let aborts = 0
    const r = new Readable({
      resume () {},
      abort () { aborts++ }
    })

    r.push(Buffer.from('not json'))
    r.push(null)

    await t.rejects(r.json(), SyntaxError)
    t.strictEqual(aborts, 0)
  })

  test('.json() preserves its parse error after the body already ended', async function (t) {
    t = tspl(t, { plan: 2 })

    let aborts = 0
    const r = new Readable({
      resume () {},
      abort () { aborts++ }
    })

    r.push(null)
    r.resume()
    await once(r, 'end')

    await t.rejects(r.json(), SyntaxError)
    t.strictEqual(aborts, 0)
  })

  test('.json() ignores late chunks after close', async function (t) {
    t = tspl(t, { plan: 2 })

    function resume () {
    }
    function abort () {
    }
    const r = new Readable({ resume, abort })
    const jsonPromise = r.json()

    await new Promise(resolve => queueMicrotask(resolve))

    r.emit('close')
    t.strictEqual(r.push(Buffer.from('late chunk')), true)

    await t.rejects(jsonPromise, { name: 'AbortError' })
  })

  test('.text()', async function (t) {
    t = tspl(t, { plan: 1 })

    function resume () {
    }
    function abort () {
    }
    const r = new Readable({ resume, abort })

    r.push(Buffer.from('hello world'))

    process.nextTick(() => {
      r.push(null)
    })

    const text = await r.text()

    t.strictEqual(text, 'hello world')
  })

  test('ignore BOM', async function (t) {
    t = tspl(t, { plan: 1 })

    function resume () {
    }
    function abort () {
    }
    const r = new Readable({ resume, abort })

    r.push('\uFEFF')
    r.push(Buffer.from('hello world'))

    process.nextTick(() => {
      r.push(null)
    })

    const text = await r.text()

    t.strictEqual(text, 'hello world')
  })

  test('.bodyUsed', async function (t) {
    t = tspl(t, { plan: 3 })

    function resume () {
    }
    function abort () {
    }
    const r = new Readable({ resume, abort })

    r.push(Buffer.from('hello world'))

    process.nextTick(() => {
      r.push(null)
    })

    t.strictEqual(r.bodyUsed, false)

    const text = await r.text()

    t.strictEqual(r.bodyUsed, true)

    t.strictEqual(text, 'hello world')
  })

  test('.bodyUsed reflects Node Readable consumption', async function (t) {
    t = tspl(t, { plan: 3 })

    const r = new Readable({
      resume () {},
      abort () {}
    })

    r.push(Buffer.from('hello world'))
    r.push(null)

    t.strictEqual(r.bodyUsed, false)
    t.strictEqual(r.read().toString(), 'hello world')
    t.strictEqual(r.bodyUsed, true)

    await t.completed
  })

  // Regression: for a body that has already emitted 'end' but was never
  // disturbed, consumeEnd() completes synchronously and consumeFinish() nulls
  // consume.stream. consumeStart() must return immediately instead of falling
  // through to resume()/read() on that null stream.
  test('consume on an already-ended, undisturbed empty body resolves', async function (t) {
    t = tspl(t, { plan: 1 })

    function resume () {
    }
    function abort () {
    }
    const r = new Readable({ resume, abort })

    r.push(null)
    r.resume()
    await once(r, 'end')

    // endEmitted is true while the stream is not disturbed, so consume() reaches
    // the synchronous completion path in consumeStart().
    const text = await r.text()

    t.strictEqual(text, '')
  })

  test('setEncoding() then .text() keeps chunks pushed after setEncoding()', async function (t) {
    t = tspl(t, { plan: 2 })

    function resume () {}
    function abort () {}
    const r = new Readable({ resume, abort })

    // '傳' is 3 bytes in UTF-8, so cutting every 2 bytes splits each of them
    // across a chunk boundary.
    const expected = 'a傳b傳c傳d'
    const buf = Buffer.from(expected)
    const chunks = []
    for (let n = 0; n < buf.length; n += 2) {
      chunks.push(buf.subarray(n, n + 2))
    }

    r.push(chunks[0])
    r.push(chunks[1])
    r.setEncoding('utf8')
    r.push(chunks[2])
    r.push(chunks[3])

    const promise = r.text()
    r.push(chunks[4])

    setImmediate(() => {
      r.push(chunks[5])
      r.push(chunks[6])
      r.push(null)
    })

    const text = await promise
    t.strictEqual(text, expected)
    t.strictEqual(Buffer.byteLength(text), buf.length)
  })

  test('setEncoding() with only a partial character buffered', async function (t) {
    t = tspl(t, { plan: 1 })

    function resume () {}
    function abort () {}
    const r = new Readable({ resume, abort })
    const buf = Buffer.from('傳')

    r.push(buf.subarray(0, 1))
    r.setEncoding('utf8')
    r.push(buf.subarray(1))
    process.nextTick(() => r.push(null))

    t.strictEqual(await r.text(), '傳')
  })

  for (const encoding of ['utf8', 'hex', 'base64', 'latin1']) {
    test(`setEncoding('${encoding}') before any chunk arrives`, async function (t) {
      t = tspl(t, { plan: 5 })

      function body () {
        const r = new Readable({ resume () {}, abort () {} })
        r.setEncoding(encoding)
        const buf = Buffer.from('hello 傳 world')
        r.push(buf.subarray(0, 4))
        r.push(buf.subarray(4, 8))
        process.nextTick(() => {
          r.push(buf.subarray(8))
          r.push(null)
        })
        return r
      }

      const buf = Buffer.from('hello 傳 world')
      t.deepStrictEqual(await body().bytes(), new Uint8Array(buf))
      t.deepStrictEqual(new Uint8Array(await body().arrayBuffer()), new Uint8Array(buf))

      const blob = await body().blob()
      t.strictEqual(blob.size, buf.length)
      t.deepStrictEqual(Buffer.from(await blob.arrayBuffer()), buf)
      t.strictEqual(await body().text(), buf.toString(encoding))
    })
  }

  test('setEncoding() then .json()', async function (t) {
    t = tspl(t, { plan: 1 })

    const r = new Readable({ resume () {}, abort () {} })
    const buf = Buffer.from(JSON.stringify({ hello: '傳' }))

    r.setEncoding('utf8')
    r.push(buf.subarray(0, 12))
    process.nextTick(() => {
      r.push(buf.subarray(12))
      r.push(null)
    })

    t.deepStrictEqual(await r.json(), { hello: '傳' })
  })
})

'use strict'

const assert = require('node:assert')
const { once } = require('node:events')
const { createServer } = require('node:http')

if (process.argv[2] === 'deleted') {
  delete globalThis.WebAssembly
}

async function main () {
  if (typeof WebAssembly !== 'undefined') {
    console.log('WebAssembly available')
    return
  }

  // Importing must not end the process with an unhandled rejection.
  const { Client } = require('../..')

  const server = createServer((req, res) => res.end('ok'))
  server.listen(0)
  await once(server, 'listening')

  const client = new Client(`http://localhost:${server.address().port}`)
  try {
    // The second request must fail as well instead of waiting for a parser.
    for (let i = 0; i < 2; i++) {
      await assert.rejects(client.request({ path: '/', method: 'GET' }), ReferenceError)
    }
  } finally {
    await client.destroy()
    server.close()
  }

  console.log('ok')
}

main()

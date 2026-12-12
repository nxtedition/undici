'use strict'

const { InvalidArgumentError } = require('../core/errors')
const { kBusy, kClients, kConnected, kHasConnectedClient, kRunning, kPending, kClose, kDestroy, kDispatch } = require('../core/symbols')
const DispatcherBase = require('./dispatcher-base')
const Pool = require('./pool')
const Client = require('./client')
const util = require('../core/util')

const kOnConnect = Symbol('onConnect')
const kOnDisconnect = Symbol('onDisconnect')
const kOnConnectionError = Symbol('onConnectionError')
const kOnDrain = Symbol('onDrain')
const kFactory = Symbol('factory')
const kOptions = Symbol('options')

function defaultFactory (origin, opts) {
  return opts && opts.connections === 1
    ? new Client(origin, opts)
    : new Pool(origin, opts)
}

class Agent extends DispatcherBase {
  constructor ({ factory = defaultFactory, connect, tls, pipelining, ...options } = {}) {
    if (typeof factory !== 'function') {
      throw new InvalidArgumentError('factory must be a function.')
    }

    if (connect != null && typeof connect !== 'function' && typeof connect !== 'object') {
      throw new InvalidArgumentError('connect must be a function or an object')
    }

    super()

    if (connect && typeof connect !== 'function') {
      connect = { ...connect }
    }

    if (tls && typeof tls !== 'function') {
      tls = { ...tls }
    }

    // Preserve pipelining for Client validation; JSON cloning changes invalid values.
    this[kOptions] = { ...util.deepClone(options), pipelining, connect, tls }
    this[kFactory] = factory
    this[kClients] = new Map()

    this[kOnDrain] = (origin, targets) => {
      this.emit('drain', origin, [this, ...targets])
    }

    this[kOnConnect] = (origin, targets) => {
      this.emit('connect', origin, [this, ...targets])
    }

    this[kOnDisconnect] = (origin, targets, err) => {
      this.emit('disconnect', origin, [this, ...targets], err)
    }

    this[kOnConnectionError] = (origin, targets, err) => {
      this.emit('connectionError', origin, [this, ...targets], err)
    }
  }

  get [kRunning] () {
    let ret = 0
    for (const client of this[kClients].values()) {
      ret += client[kRunning]
    }
    return ret
  }

  [kDispatch] (opts, handler) {
    let key
    if (opts.origin && (typeof opts.origin === 'string' || opts.origin instanceof URL)) {
      key = String(opts.origin)
    } else {
      throw new InvalidArgumentError('opts.origin must be a non-empty string or URL.')
    }

    let dispatcher = this[kClients].get(key)

    if (!dispatcher) {
      dispatcher = this[kFactory](opts.origin, this[kOptions])

      const closeClientIfUnused = () => {
        if (this.closed || this[kClients].get(key) !== dispatcher) {
          return
        }

        if (dispatcher.closed === true || dispatcher.destroyed === true) {
          this[kClients].delete(key)
          return
        }

        // Agent factories publicly accept any Dispatcher. Undici's built-ins
        // use these private lifecycle symbols; a custom dispatcher that does
        // not expose them must remain owned until Agent close or destroy rather
        // than being mistaken for an idle built-in.
        if (!(kConnected in dispatcher) || !(kBusy in dispatcher)) {
          return
        }

        // A connection that closes informationally (e.g. `connection: close`
        // while later requests were pipelined behind it) puts those requests
        // back in the pending queue before a replacement connection exists. The
        // dispatcher then reports no connections and is not busy, yet still
        // owns work. Ported from nodejs/undici#5740.
        if ((dispatcher[kHasConnectedClient] ?? dispatcher[kConnected]) || dispatcher[kBusy] || dispatcher[kPending] > 0) {
          return
        }

        this[kClients].delete(key)
        if (!dispatcher.destroyed) {
          dispatcher.close()
        }
      }

      dispatcher
        .on('drain', (origin, targets) => {
          closeClientIfUnused()
          this[kOnDrain](origin, targets)
        })
        .on('connect', this[kOnConnect])
        .on('disconnect', (origin, targets, err) => {
          closeClientIfUnused()
          this[kOnDisconnect](origin, targets, err)
        })
        .on('connectionError', (origin, targets, err) => {
          closeClientIfUnused()
          this[kOnConnectionError](origin, targets, err)
        })

      this[kClients].set(key, dispatcher)
    }

    return dispatcher.dispatch(opts, handler)
  }

  async [kClose] () {
    const closePromises = []
    for (const client of this[kClients].values()) {
      closePromises.push(client.close())
    }
    // A concurrent destroy() must still reach children draining their queues.
    await Promise.all(closePromises)
    this[kClients].clear()
  }

  async [kDestroy] (err) {
    const destroyPromises = []
    for (const client of this[kClients].values()) {
      destroyPromises.push(client.destroy(err))
    }
    this[kClients].clear()

    await Promise.all(destroyPromises)
  }
}

module.exports = Agent

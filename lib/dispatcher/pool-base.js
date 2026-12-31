'use strict'

const DispatcherBase = require('./dispatcher-base')
const FixedQueue = require('./fixed-queue')
const { hasSafeIterator, isStream, removeBodyErrorListener } = require('../core/util')
const { InvalidArgumentError } = require('../core/errors')
const { kConnected, kHasConnectedClient, kSize, kRunning, kPending, kQueued, kBusy, kFree, kUrl, kClose, kDestroy, kDispatch, kDispatchFailed, kOnQueuedAbort } = require('../core/symbols')
const PoolStats = require('./pool-stats')

const kClients = Symbol('clients')
const kNeedDrain = Symbol('needDrain')
const kQueue = Symbol('queue')
const kClosedResolve = Symbol('closed resolve')
const kOnDrain = Symbol('onDrain')
const kOnConnect = Symbol('onConnect')
const kOnDisconnect = Symbol('onDisconnect')
const kOnConnectionError = Symbol('onConnectionError')
const kGetDispatcher = Symbol('get dispatcher')
const kAddClient = Symbol('add client')
const kDetachClient = Symbol('detach client')
const kResumeQueue = Symbol('resume queue')
const kScheduleDrain = Symbol('schedule drain')
const kClientListeners = Symbol('client listeners')
const kDrainScheduled = Symbol('drain scheduled')
const kStats = Symbol('stats')
const kRetireClient = Symbol('retire client')
const kRetiring = Symbol('retiring clients')

function copyArrayValues (values) {
  const copy = { ...values }
  for (const key of Object.keys(copy)) {
    if (Array.isArray(copy[key])) {
      copy[key] = copy[key].slice()
    }
  }
  return copy
}

function copyHeaderEntry (entry) {
  return Array.isArray(entry) ? entry.map(value => Array.isArray(value) ? value.slice() : value) : entry
}

/**
 * A custom child can use the failure marker to distinguish an immediate
 * rejection from backpressure. Other children signal capacity by their return
 * value alone.
 *
 * @param {import('./dispatcher.js')} dispatcher
 * @param {boolean} dispatched
 * @returns {boolean}
 */
function needsDrain (dispatcher, dispatched) {
  return !dispatched && dispatcher[kDispatchFailed] !== true
}

function takeHandler (pool, item) {
  const { handler } = item
  item.handler = null
  pool[kQueued]--
  if (item.onBodyError) {
    removeBodyErrorListener(item.opts.body, item.onBodyError)
    item.onBodyError = null
  }
  return handler
}

/**
 * Closes every live client, including detached clients that are still
 * finishing requests of their own.
 *
 * @param {PoolBase} pool
 * @returns {Promise<unknown>}
 */
function closeClients (pool) {
  const closeAll = []
  for (let i = 0; i < pool[kClients].length; i++) {
    const client = pool[kClients][i]
    if (!client.destroyed) {
      closeAll.push(client.close())
    }
  }
  for (const closed of pool[kRetiring].values()) {
    closeAll.push(closed)
  }
  return Promise.all(closeAll)
}

class PoolBase extends DispatcherBase {
  constructor () {
    super()

    this[kQueue] = new FixedQueue()
    this[kClients] = []
    this[kQueued] = 0
    this[kClientListeners] = new WeakMap()
    this[kDrainScheduled] = new WeakSet()
    // Detached clients that have not finished closing, mapped to a promise
    // that settles once they have.
    this[kRetiring] = new Map()

    const pool = this

    this[kOnDrain] = function onDrain (client, origin, targets) {
      // A client can emit drain immediately after connectionError. Ignore it
      // once the client has been detached so queued work is never dispatched
      // through a client the pool no longer owns.
      if (!pool[kClientListeners].has(client)) {
        return
      }

      let needDrain = false

      while (!needDrain) {
        const item = pool[kQueue].shift()
        if (!item) {
          break
        }
        if (!item.handler) continue
        const handler = takeHandler(pool, item)
        needDrain = needsDrain(client, client.dispatch(item.opts, handler))
      }

      client[kNeedDrain] = needDrain

      if (!needDrain && pool[kNeedDrain]) {
        pool[kNeedDrain] = false
        pool.emit('drain', origin, [pool, ...targets])
      }

      if (pool[kClosedResolve] && pool[kQueued] === 0) {
        // Clear it so later drains don't close every client again.
        const resolve = pool[kClosedResolve]
        pool[kClosedResolve] = null
        closeClients(pool).then(resolve)
      }
    }

    this[kOnConnect] = (origin, targets) => {
      pool.emit('connect', origin, [pool, ...targets])
    }

    this[kOnDisconnect] = (origin, targets, err) => {
      pool.emit('disconnect', origin, [pool, ...targets], err)
    }

    this[kOnConnectionError] = (origin, targets, err) => {
      pool.emit('connectionError', origin, [pool, ...targets], err)
    }

    this[kStats] = new PoolStats(this)
  }

  get [kBusy] () {
    return this[kNeedDrain]
  }

  get [kHasConnectedClient] () {
    for (const client of this[kClients]) {
      if (client[kConnected]) {
        return true
      }
    }
    for (const client of this[kRetiring].keys()) {
      if (client[kConnected]) {
        return true
      }
    }
    return false
  }

  get [kConnected] () {
    let ret = this[kClients].filter(client => client[kConnected]).length
    for (const client of this[kRetiring].keys()) {
      if (client[kConnected]) {
        ret++
      }
    }
    return ret
  }

  get [kFree] () {
    return this[kClients].filter(client => client[kConnected] && !client[kNeedDrain]).length
  }

  get [kPending] () {
    let ret = this[kQueued]
    for (const { [kPending]: pending } of this[kClients]) {
      ret += pending
    }
    for (const { [kPending]: pending } of this[kRetiring].keys()) {
      ret += pending
    }
    return ret
  }

  get [kRunning] () {
    let ret = 0
    for (const { [kRunning]: running } of this[kClients]) {
      ret += running
    }
    for (const { [kRunning]: running } of this[kRetiring].keys()) {
      ret += running
    }
    return ret
  }

  get [kSize] () {
    let ret = this[kQueued]
    for (const { [kSize]: size } of this[kClients]) {
      ret += size
    }
    for (const { [kSize]: size } of this[kRetiring].keys()) {
      ret += size
    }
    return ret
  }

  get stats () {
    return this[kStats]
  }

  async [kClose] () {
    if (this[kQueued] === 0) {
      await closeClients(this)
    } else {
      await new Promise((resolve) => {
        this[kClosedResolve] = resolve
      })
    }
  }

  async [kDestroy] (err) {
    while (true) {
      const item = this[kQueue].shift()
      if (!item) {
        break
      }
      if (!item.handler) continue
      takeHandler(this, item).onError(err)
    }

    // A close() that parked on kClosedResolve (because the pool queue was
    // non-empty) is otherwise only ever resolved by kOnDrain on a client
    // 'drain' event. Destroyed clients never emit 'drain', so destroying the
    // pool here would leave that close() promise — and every callback queued
    // in dispatcher-base's kOnClosed — pending forever. Resolve it explicitly,
    // mirroring client.js[kDestroy].
    if (this[kClosedResolve]) {
      this[kClosedResolve]()
      this[kClosedResolve] = null
    }

    await Promise.all([
      ...this[kClients].map(c => c.destroy(err)),
      ...Array.from(this[kRetiring].keys(), c => c.destroy(err))
    ])
  }

  [kDispatch] (opts, handler) {
    const dispatcher = this[kGetDispatcher]()

    if (!dispatcher) {
      // A client validates the request when it takes it. A queued one reaches
      // it from the drain handler, where a handler without onError has nothing
      // to report to: the error would be thrown out of the client's resume and
      // leave it unable to dispatch again.
      if (typeof handler.onError !== 'function') {
        throw new InvalidArgumentError('invalid onError method')
      }

      // The Client builds the Request when it takes the item. Capture options
      // the caller can reuse meanwhile, keeping the original upload and signal.
      const { headers, query } = opts
      const descriptors = Object.getOwnPropertyDescriptors(opts)
      for (const key of Reflect.ownKeys(descriptors)) {
        descriptors[key] = {
          value: opts[key],
          enumerable: descriptors[key].enumerable,
          writable: true,
          configurable: true
        }
      }
      if (headers != null && typeof headers === 'object') {
        // The iterable form is a sequence of pairs and can repeat a name.
        const value = Array.isArray(headers)
          ? headers.map(copyHeaderEntry)
          : hasSafeIterator(headers)
            ? new Set(Array.from(headers, copyHeaderEntry))
            : copyArrayValues(headers)
        descriptors.headers = { value, writable: true, enumerable: true, configurable: true }
      }
      if (query != null && typeof query === 'object') {
        descriptors.query = { value: copyArrayValues(query), writable: true, enumerable: true, configurable: true }
      }
      opts = Object.create(Object.getPrototypeOf(opts), descriptors)

      this[kNeedDrain] = true
      const item = { opts, handler }
      this[kQueue].push(item)
      this[kQueued]++
      const stream = isStream(opts.body)
      if (stream || opts.signal != null) {
        const cancel = reason => {
          if (!item.handler) return
          takeHandler(this, item)
          item.opts = null
          if (this[kQueued] === 0) this[kQueue] = new FixedQueue()
          handler.onError(reason)
          if (this[kClosedResolve] && this[kQueued] === 0) {
            const resolve = this[kClosedResolve]
            this[kClosedResolve] = null
            closeClients(this).then(resolve)
          }
        }
        // The Client only starts watching the body once it takes this item.
        if (stream) {
          item.onBodyError = cancel
          opts.body.on('error', cancel)
        }
        if (opts.signal != null) handler[kOnQueuedAbort]?.(cancel)
      }
    } else if (needsDrain(dispatcher, dispatcher.dispatch(opts, handler))) {
      dispatcher[kNeedDrain] = true
      this[kNeedDrain] = !this[kGetDispatcher]()
    }

    return !this[kNeedDrain]
  }

  [kScheduleDrain] (client) {
    if (
      !this[kNeedDrain] ||
      this.destroyed ||
      !this[kClients].includes(client) ||
      client.closed === true ||
      client.destroyed === true ||
      client[kNeedDrain] ||
      this[kDrainScheduled].has(client)
    ) {
      return
    }

    this[kDrainScheduled].add(client)
    queueMicrotask(() => {
      this[kDrainScheduled].delete(client)
      if (
        this[kNeedDrain] &&
        !this.destroyed &&
        this[kClients].includes(client) &&
        client.closed !== true &&
        client.destroyed !== true &&
        !client[kNeedDrain]
      ) {
        this[kOnDrain](client, client[kUrl], [client])
      }
    })
  }

  [kResumeQueue] () {
    if (!this[kNeedDrain] || this.destroyed) {
      return
    }

    const dispatcher = this[kGetDispatcher]()
    if (dispatcher) {
      this[kScheduleDrain](dispatcher)
    }
  }

  [kAddClient] (client) {
    const listeners = {
      drain: this[kOnDrain].bind(this, client),
      connect: this[kOnConnect],
      disconnect: this[kOnDisconnect],
      connectionError: this[kOnConnectionError]
    }
    this[kClientListeners].set(client, listeners)

    client
      .on('drain', listeners.drain)
      .on('connect', listeners.connect)
      .on('disconnect', listeners.disconnect)
      .on('connectionError', listeners.connectionError)

    this[kClients].push(client)
    this[kScheduleDrain](client)

    return this
  }

  [kDetachClient] (client) {
    const listeners = this[kClientListeners].get(client)
    if (listeners) {
      client
        .off('drain', listeners.drain)
        .off('connect', listeners.connect)
        .off('disconnect', listeners.disconnect)
        .off('connectionError', listeners.connectionError)
      this[kClientListeners].delete(client)
    }

    const idx = this[kClients].indexOf(client)
    if (idx === -1) {
      return false
    }

    this[kClients].splice(idx, 1)
    this[kRetireClient](client)
    return true
  }

  /**
   * A detached client no longer takes work from the pool queue, but a
   * connection error does not always fail the requests it already holds
   * (UND_ERR_SOCKET, or a TLS altname error for another servername), and it
   * reconnects to finish them. Close it so it shuts down once they are done,
   * and track it until then so that pool.close() waits for it and
   * pool.destroy() reaches it.
   *
   * @param {import('./dispatcher.js')} client
   */
  [kRetireClient] (client) {
    if (client.destroyed === true || this[kRetiring].has(client)) {
      return
    }

    // Use the callback form: a custom dispatcher from `factory` need not
    // return a promise, and may call back synchronously.
    let resolveClosed
    const closed = new Promise((resolve) => { resolveClosed = resolve })
    this[kRetiring].set(client, closed)
    client.close(() => {
      this[kRetiring].delete(client)
      resolveClosed()
    })
  }
}

module.exports = {
  PoolBase,
  kClients,
  kNeedDrain,
  kAddClient,
  kDetachClient,
  kResumeQueue,
  kGetDispatcher,
  kRetiring
}

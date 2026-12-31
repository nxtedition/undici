'use strict'

const net = require('node:net')
const assert = require('node:assert')
const { AsyncLocalStorage } = require('node:async_hooks')
const util = require('./util')
const { InvalidArgumentError, ConnectTimeoutError } = require('./errors')
const timers = require('../util/timers')

function noop () {}

/**
 * A socket serves many requests. It must not keep the async context, and so
 * the AsyncLocalStorage stores, of whichever request opened it, nor deliver
 * the events of later requests in that context.
 */
const runInRootContext = AsyncLocalStorage.snapshot()

let tls // include tls conditionally since it is not always available

// TODO: session re-use does not wait for the first
// connection to resolve the session and might therefore
// resolve the same servername multiple times even when
// re-use is enabled.

class SessionCache {
  constructor (maxCachedSessions) {
    this._maxCachedSessions = maxCachedSessions
    this._sessionCache = new Map()
    this._sessionRegistry = new global.FinalizationRegistry((key) => {
      if (this._sessionCache.size < this._maxCachedSessions) {
        return
      }

      const ref = this._sessionCache.get(key)
      if (ref !== undefined && ref.deref() === undefined) {
        this._sessionCache.delete(key)
      }
    })
  }

  get (sessionKey) {
    const ref = this._sessionCache.get(sessionKey)
    return ref ? ref.deref() : null
  }

  set (sessionKey, session) {
    if (this._maxCachedSessions === 0) {
      return
    }

    if (this._sessionCache.has(sessionKey)) {
      // Refresh the insertion order so the least-recently stored session is
      // evicted first when the cache reaches its configured limit.
      this._sessionCache.delete(sessionKey)
    } else if (this._sessionCache.size >= this._maxCachedSessions) {
      let removedDeadEntry = false

      for (const [key, ref] of this._sessionCache) {
        if (ref.deref() === undefined) {
          this._sessionCache.delete(key)
          removedDeadEntry = true
          break
        }
      }

      if (!removedDeadEntry) {
        const oldest = this._sessionCache.keys().next()
        if (!oldest.done) {
          this._sessionCache.delete(oldest.value)
        }
      }
    }

    this._sessionCache.set(sessionKey, new WeakRef(session))
    this._sessionRegistry.register(session, sessionKey)
  }
}

function buildConnector ({ maxCachedSessions, socketPath, timeout, session: customSession, ...opts } = {}) {
  if (maxCachedSessions != null && (!Number.isInteger(maxCachedSessions) || maxCachedSessions < 0)) {
    throw new InvalidArgumentError('maxCachedSessions must be a positive integer or zero')
  }

  // This build is HTTP/1.1 only — never destructure/forward `allowH2`; it stays
  // swallowed here so a stray `allowH2` (e.g. nested in `connect`) can never
  // re-enable the (removed) h2 ALPN advertisement below.
  delete opts.allowH2

  const options = { path: socketPath, ...opts }
  const sessionCache = new SessionCache(maxCachedSessions == null ? 100 : maxCachedSessions)
  timeout = timeout == null ? 10e3 : timeout
  return function connect ({ hostname, host, protocol, port, servername, localAddress, httpSocket, onread }, callback) {
    let socket
    // A TLS socket keeps its connect options until close. Share one snapshot
    // across the setup hooks and release it as soon as the connection settles.
    let runInCallerContext = AsyncLocalStorage.snapshot()
    // A custom lookup may read the caller's stores. Node opens the socket for a
    // further address from its callback, which must not have them.
    const lookup = options.lookup && ((hostname, lookupOptions, cb) =>
      runInCallerContext(options.lookup, hostname, lookupOptions,
        (...args) => runInRootContext(cb, ...args)))
    if (protocol === 'https:') {
      if (!tls) {
        tls = require('node:tls')
      }
      servername = servername || options.servername || util.getServerName(host) || null

      const sessionKey = servername || hostname
      assert(sessionKey)

      const session = customSession || sessionCache.get(sessionKey) || null

      port = port || 443

      const connectOptions = {
        highWaterMark: 16384,
        ...options,
        lookup,
        servername,
        session,
        localAddress,
        // This build only speaks HTTP/1.1, so never advertise h2 over ALPN.
        // Otherwise an h2-capable server would negotiate h2 and its frames
        // would be fed to the HTTP/1.1 parser, yielding a cryptic
        // HTTPParserError ("Expected HTTP/").
        ALPNProtocols: ['http/1.1'],
        socket: httpSocket, // upgrade socket connection
        port,
        host: hostname,
        // Node decrypts into the caller's buffer instead of a new ArrayBuffer
        // per TLS record. It applies only to a socket tls.connect creates; TLS
        // over httpSocket reads through that socket.
        ...(options.onread === undefined && onread != null && httpSocket == null ? { onread } : undefined)
      }
      // Preserve the receiver and return value of each custom handshake hook.
      for (const key of ['checkServerIdentity', 'pskCallback']) {
        const hook = options[key]
        if (typeof hook === 'function') {
          connectOptions[key] = function (...args) {
            return runInCallerContext(Reflect.apply, hook, this, args)
          }
        }
      }
      socket = runInRootContext(tls.connect, connectOptions)

      // tls.connect only forwards the shared highWaterMark, so raise the read
      // threshold separately to batch TLS records without buffering uploads
      // beyond the existing 16 KiB writable threshold. Preserve custom values.
      if (options.highWaterMark == null) {
        socket._readableState.highWaterMark = 256 * 1024
      }

      socket
        .on('session', function (session) {
          // TODO (fix): Can a session become invalid once established? Don't think so?
          sessionCache.set(sessionKey, session)
        })
    } else {
      assert(!httpSocket, 'httpSocket can only be sent on TLS update')

      port = port || 80

      const connectOptions = {
        highWaterMark: 64 * 1024, // Same as nodejs fs streams.
        ...options,
        lookup,
        localAddress,
        port,
        host: hostname
      }

      const family = net.isIP(hostname)
      if (family !== 0 && servername && servername !== hostname) {
        connectOptions.host = servername
        connectOptions.lookup = (_hostname, lookupOptions, cb) => {
          if (lookupOptions.all) {
            cb(null, [{ address: hostname, family }])
          } else {
            cb(null, hostname, family)
          }
        }
      }

      socket = runInRootContext(net.connect, connectOptions)
    }

    // Set TCP keep alive options on the socket here instead of in connect() for the case of assigning the socket
    if (options.keepAlive == null || options.keepAlive) {
      const keepAliveInitialDelay = options.keepAliveInitialDelay === undefined ? 60e3 : options.keepAliveInitialDelay
      socket.setKeepAlive(true, keepAliveInitialDelay)
    }

    // The request that opened the socket is written from the callback.
    const settle = (err, socket) => {
      const run = runInCallerContext
      runInCallerContext = runInRootContext
      if (callback) {
        const cb = callback
        callback = null
        run(cb, err, socket)
      }
    }

    const clearConnectTimeout = setupConnectTimeout(new WeakRef(socket), { timeout, hostname, port })

    socket
      .setNoDelay(true)
      .once(protocol === 'https:' ? 'secureConnect' : 'connect', function () {
        queueMicrotask(clearConnectTimeout)

        settle(null, this)
      })
      .on('error', function (err) {
        queueMicrotask(clearConnectTimeout)

        if (callback) {
          settle(maybeNormalizeConnectError(err, this, { timeout, hostname, port }), null)
        }
      })

    return socket
  }
}

/**
 * @param {WeakRef<net.Socket>} socketWeakRef
 * @param {object} opts
 * @param {number} opts.timeout
 * @param {string} opts.hostname
 * @param {number} opts.port
 * @returns {() => void}
 */
const setupConnectTimeout = process.platform === 'win32'
  ? (socketWeakRef, opts) => {
      if (!opts.timeout) {
        return noop
      }

      let s1 = null
      let s2 = null
      const fastTimer = timers.setFastTimeout(() => {
      // setImmediate is added to make sure that we prioritize socket error events over timeouts
        s1 = setImmediate(() => {
        // Windows needs an extra setImmediate probably due to implementation differences in the socket logic
          s2 = setImmediate(() => onConnectTimeout(socketWeakRef.deref(), opts))
        })
      }, opts.timeout)
      return () => {
        timers.clearFastTimeout(fastTimer)
        clearImmediate(s1)
        clearImmediate(s2)
      }
    }
  : (socketWeakRef, opts) => {
      if (!opts.timeout) {
        return noop
      }

      let s1 = null
      const fastTimer = timers.setFastTimeout(() => {
      // setImmediate is added to make sure that we prioritize socket error events over timeouts
        s1 = setImmediate(() => {
          onConnectTimeout(socketWeakRef.deref(), opts)
        })
      }, opts.timeout)
      return () => {
        timers.clearFastTimeout(fastTimer)
        clearImmediate(s1)
      }
    }

/**
 * @param {net.Socket} socket
 * @param {object} opts
 * @param {number} opts.timeout
 * @param {string} opts.hostname
 * @param {number} opts.port
 */
function onConnectTimeout (socket, opts) {
  // The socket could be already garbage collected
  if (socket == null) {
    return
  }

  let message = 'Connect Timeout Error'
  if (Array.isArray(socket.autoSelectFamilyAttemptedAddresses)) {
    message += ` (attempted addresses: ${socket.autoSelectFamilyAttemptedAddresses.join(', ')},`
  } else {
    message += ` (attempted address: ${opts.hostname}:${opts.port},`
  }

  message += ` timeout: ${opts.timeout}ms)`

  util.destroy(socket, new ConnectTimeoutError(message))
}

// `net.connect` with `autoSelectFamily` raises an `AggregateError` when every
// attempted address fails. If any of those failures is a timeout, surface the
// error as a `ConnectTimeoutError` so callers see the same error regardless of
// which timer (Node's internal one or undici's `connectTimeout`) wins the race.
// The original `AggregateError` is preserved on `.cause`.
function maybeNormalizeConnectError (err, socket, opts) {
  if (
    err instanceof AggregateError &&
    (err.code === 'ETIMEDOUT' || err.errors.some((e) => e != null && e.code === 'ETIMEDOUT'))
  ) {
    let message = 'Connect Timeout Error'
    if (Array.isArray(socket.autoSelectFamilyAttemptedAddresses)) {
      message += ` (attempted addresses: ${socket.autoSelectFamilyAttemptedAddresses.join(', ')},`
    } else {
      message += ` (attempted address: ${opts.hostname}:${opts.port},`
    }
    message += ` timeout: ${opts.timeout}ms)`

    const wrapped = new ConnectTimeoutError(message)
    wrapped.cause = err
    return wrapped
  }
  return err
}

module.exports = buildConnector

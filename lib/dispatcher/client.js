'use strict'

const assert = require('node:assert')
const net = require('node:net')
const http = require('node:http')
const util = require('../core/util.js')
const Request = require('../core/request.js')
const DispatcherBase = require('./dispatcher-base')
const {
  InvalidArgumentError,
  InformationalError,
  ClientDestroyedError
} = require('../core/errors.js')
const buildConnector = require('../core/connect.js')
const {
  kUrl,
  kServerName,
  kBusy,
  kBackpressured,
  kConnect,
  kResuming,
  kRunning,
  kPending,
  kSize,
  kQueue,
  kConnected,
  kConnecting,
  kNeedDrain,
  kKeepAliveDefaultTimeout,
  kHostHeader,
  kRunningRequest,
  kKeepAlive,
  kKeepAliveTimeoutValue,
  kMaxHeadersSize,
  kKeepAliveMaxTimeout,
  kKeepAliveTimeoutThreshold,
  kHeadersTimeout,
  kBodyTimeout,
  kConnector,
  kMaxRequests,
  kClose,
  kDestroy,
  kDispatch,
  kOnQueuedAbort,
  kLocalAddress,
  kMaxResponseSize,
  kOnError,
  kSocket,
  kSocketClosedResolve,
  kResume
} = require('../core/symbols.js')
const h1 = require('./client-h1.js')
const { trackSocket } = require('../core/socket-registry.js')

const kPendingIdx = Symbol('pending index')
const kClosedResolve = Symbol('kClosedResolve')
const kCancelConnect = Symbol('kCancelConnect')
const kFailedConnects = Symbol('kFailedConnects')
const kOrigin = Symbol('kOrigin')

const getDefaultNodeMaxHeaderSize = http &&
  http.maxHeaderSize &&
  Number.isInteger(http.maxHeaderSize) &&
  http.maxHeaderSize > 0
  ? () => http.maxHeaderSize
  : () => { throw new InvalidArgumentError('http module not available or http.maxHeaderSize invalid') }

const noop = () => {}

class Client extends DispatcherBase {
  /**
   *
   * @param {string|URL} url
   * @param {import('../../index.js').Client.Options} [options]
   */
  constructor (url, {
    maxHeaderSize,
    headersTimeout,
    socketTimeout,
    requestTimeout,
    connectTimeout,
    bodyTimeout,
    idleTimeout,
    keepAlive,
    keepAliveTimeout,
    maxKeepAliveTimeout,
    keepAliveMaxTimeout,
    keepAliveTimeoutThreshold,
    socketPath,
    pipelining,
    tls,
    maxCachedSessions,
    connect,
    maxRequestsPerClient,
    localAddress,
    maxResponseSize,
    autoSelectFamily,
    autoSelectFamilyAttemptTimeout,
    // h2
    maxConcurrentStreams,
    allowH2
  } = {}) {
    if (socketTimeout !== undefined) {
      throw new InvalidArgumentError('unsupported socketTimeout, use headersTimeout & bodyTimeout instead')
    }

    if (requestTimeout !== undefined) {
      throw new InvalidArgumentError('unsupported requestTimeout, use headersTimeout & bodyTimeout instead')
    }

    if (idleTimeout !== undefined) {
      throw new InvalidArgumentError('unsupported idleTimeout, use keepAliveTimeout instead')
    }

    if (maxKeepAliveTimeout !== undefined) {
      throw new InvalidArgumentError('unsupported maxKeepAliveTimeout, use keepAliveMaxTimeout instead')
    }

    if (allowH2) {
      throw new InvalidArgumentError('unsupported allowH2, this build only supports HTTP/1.1')
    }

    if (maxConcurrentStreams != null) {
      throw new InvalidArgumentError('unsupported maxConcurrentStreams, this build only supports HTTP/1.1')
    }

    if (maxHeaderSize != null) {
      if (!Number.isInteger(maxHeaderSize) || maxHeaderSize < 1) {
        throw new InvalidArgumentError('invalid maxHeaderSize')
      }
    } else {
      // If maxHeaderSize is not provided, use the default value from the http module
      // or if that is not available, throw an error.
      maxHeaderSize = getDefaultNodeMaxHeaderSize()
    }

    if (socketPath != null && typeof socketPath !== 'string') {
      throw new InvalidArgumentError('invalid socketPath')
    }

    if (connectTimeout != null && (!Number.isFinite(connectTimeout) || connectTimeout < 0)) {
      throw new InvalidArgumentError('invalid connectTimeout')
    }

    if (keepAliveTimeout != null && (!Number.isFinite(keepAliveTimeout) || keepAliveTimeout <= 0)) {
      throw new InvalidArgumentError('invalid keepAliveTimeout')
    }

    if (keepAliveMaxTimeout != null && (!Number.isFinite(keepAliveMaxTimeout) || keepAliveMaxTimeout <= 0)) {
      throw new InvalidArgumentError('invalid keepAliveMaxTimeout')
    }

    if (keepAliveTimeoutThreshold != null && !Number.isFinite(keepAliveTimeoutThreshold)) {
      throw new InvalidArgumentError('invalid keepAliveTimeoutThreshold')
    }

    if (headersTimeout != null && (!Number.isInteger(headersTimeout) || headersTimeout < 0)) {
      throw new InvalidArgumentError('headersTimeout must be a positive integer or zero')
    }

    if (bodyTimeout != null && (!Number.isInteger(bodyTimeout) || bodyTimeout < 0)) {
      throw new InvalidArgumentError('bodyTimeout must be a positive integer or zero')
    }

    if (connect != null && typeof connect !== 'function' && typeof connect !== 'object') {
      throw new InvalidArgumentError('connect must be a function or an object')
    }

    if (maxRequestsPerClient != null && (!Number.isInteger(maxRequestsPerClient) || maxRequestsPerClient < 0)) {
      throw new InvalidArgumentError('maxRequestsPerClient must be a positive number')
    }

    if (localAddress != null && (typeof localAddress !== 'string' || net.isIP(localAddress) === 0)) {
      throw new InvalidArgumentError('localAddress must be valid string IP address')
    }

    if (maxResponseSize != null && (!Number.isInteger(maxResponseSize) || maxResponseSize < -1)) {
      throw new InvalidArgumentError('maxResponseSize must be a positive number')
    }

    if (
      autoSelectFamilyAttemptTimeout != null &&
      (!Number.isInteger(autoSelectFamilyAttemptTimeout) || autoSelectFamilyAttemptTimeout < -1)
    ) {
      throw new InvalidArgumentError('autoSelectFamilyAttemptTimeout must be a positive number')
    }

    super()

    if (typeof connect !== 'function') {
      connect = buildConnector({
        ...tls,
        maxCachedSessions,
        socketPath,
        timeout: connectTimeout,
        ...(typeof autoSelectFamily === 'boolean' ? { autoSelectFamily, autoSelectFamilyAttemptTimeout } : undefined),
        ...connect
      })
    } else if (socketPath != null) {
      const customConnect = connect
      connect = function (opts, callback) {
        return customConnect.call(this, { ...opts, socketPath }, callback)
      }
    }

    this[kUrl] = util.parseOrigin(url)
    // URL#origin builds a new string on every access; dispatches without an
    // explicit origin would otherwise pay for it per request.
    this[kOrigin] = this[kUrl].origin
    this[kConnector] = connect
    this[kKeepAlive] = util.getKeepAlive(keepAlive, pipelining)
    this[kMaxHeadersSize] = maxHeaderSize
    this[kKeepAliveDefaultTimeout] = keepAliveTimeout == null ? 4e3 : keepAliveTimeout
    this[kKeepAliveMaxTimeout] = keepAliveMaxTimeout == null ? 600e3 : keepAliveMaxTimeout
    this[kKeepAliveTimeoutThreshold] = keepAliveTimeoutThreshold == null ? 2e3 : keepAliveTimeoutThreshold
    this[kKeepAliveTimeoutValue] = this[kKeepAliveDefaultTimeout]
    this[kServerName] = null
    this[kLocalAddress] = localAddress != null ? localAddress : null
    this[kResuming] = 0 // 0, idle, 1, scheduled, 2 resuming
    this[kNeedDrain] = 0 // 0, idle, 1, scheduled, 2 pending
    this[kHostHeader] = `host: ${this[kUrl].hostname}${this[kUrl].port ? `:${this[kUrl].port}` : ''}\r\n`
    this[kBodyTimeout] = bodyTimeout != null ? bodyTimeout : 300e3
    this[kHeadersTimeout] = headersTimeout != null ? headersTimeout : 300e3
    this[kMaxRequests] = maxRequestsPerClient
    this[kClosedResolve] = null
    this[kMaxResponseSize] = maxResponseSize > -1 ? maxResponseSize : -1
    this[kSocket] = null
    this[kCancelConnect] = null
    this[kFailedConnects] = 0

    // Keep a cursor into the pending queue for amortized O(1) removal.
    this[kQueue] = []
    this[kPendingIdx] = 0
    this[kRunningRequest] = null

    this[kResume] = (sync) => resume(this, sync)
    this[kOnError] = (err) => onError(this, err)
  }

  get [kPending] () {
    return this[kQueue].length - this[kPendingIdx]
  }

  get [kRunning] () {
    return this[kRunningRequest] === null ? 0 : 1
  }

  get [kSize] () {
    return this[kRunning] + this[kPending]
  }

  get [kConnected] () {
    return this[kSocket] !== null && !this[kConnecting] && !this[kSocket].destroyed
  }

  get [kBackpressured] () {
    return this[kNeedDrain] === 2
  }

  get [kBusy] () {
    return this[kSize] > 0 || h1.isBusy(this[kSocket])
  }

  /* istanbul ignore: only used for test */
  [kConnect] (cb) {
    connect(this, true)
    this.once('connect', cb)
  }

  [kDispatch] (opts, handler) {
    const origin = opts.origin || this[kOrigin]
    const request = new Request(origin, opts, handler)
    const bodyLength = request.getBodyLength()

    this[kQueue].push(request)
    if (this[kResuming]) {
      // Do nothing.
    } else if (bodyLength == null && util.isIterable(request.body)) {
      // Wait a tick in case stream/iterator is ended in the same tick.
      this[kResuming] = 1
      queueMicrotask(() => resume(this))
    } else {
      this[kResume](true)
    }

    if ((opts.signal != null || request.errorHandler) && request.abort === null && !request.aborted) {
      const cancel = reason => {
        const queue = this[kQueue]
        const idx = queue.indexOf(request, this[kPendingIdx])
        // A reentrant abort while write() owns the head reaches onConnect.
        if (idx < 0 || (idx === this[kPendingIdx] && this[kResuming] === 2 && !this[kConnecting])) return
        queue.splice(idx, 1)
        util.errorRequest(this, request, reason)
        this[kResume](false)
        if (this[kConnecting] && this[kSize] === 0) {
          // Let a Pool drain its own queue into this Client before deciding
          // that nobody needs the connection attempt.
          queueMicrotask(() => cancelUnusedConnect(this))
        }
      }

      // onConnect replaces the queued stream error handler with the socket abort.
      if (request.errorHandler) {
        request.abort = cancel
      }
      if (request.error) {
        cancel(request.error)
      } else if (opts.signal != null) {
        handler[kOnQueuedAbort]?.(cancel)
      }
    }

    if (this[kResuming] && this[kNeedDrain] !== 2 && this[kBusy]) {
      this[kNeedDrain] = 2
    }

    return !this[kBackpressured]
  }

  async [kClose] () {
    if (this[kSize]) {
      return new Promise(resolve => { this[kClosedResolve] = resolve })
    }
  }

  async [kDestroy] (err) {
    failPending(this, err)

    const socket = this[kSocket]
    if (socket) {
      // The socket may already be closing, even inside a connector's close
      // listener. Wait for the HTTP close handler to settle the active request.
      await new Promise(resolve => {
        socket[kSocketClosedResolve] = resolve
        socket.destroy(err)
      })
    } else {
      // A custom connector can destroy the client before returning its socket.
      await Promise.resolve()
      this[kCancelConnect]?.(err)
    }

    this[kClosedResolve]?.()
    this[kClosedResolve] = null
  }
}

// Detach the failed batch before onError can dispatch a retry.
function failPending (client, err, count = client[kPending]) {
  const requests = client[kQueue].splice(client[kPendingIdx], count)
  for (const request of requests) {
    util.errorRequest(client, request, err)
  }
}

function cancelUnusedConnect (client) {
  const cancel = client[kCancelConnect]
  if (cancel !== null && client[kSize] === 0) {
    cancel(new InformationalError('no request waits for this connection'))
  }
}

// A connect attempt failed, or a connection ended before the next request was
// sent on it. The waiting requests are kept for another attempt, but only three
// times in a row: a server or connector that fails this way every time would be
// called without end, and those requests would never settle.
function onError (client, err) {
  if (client[kPending] > 0 && ++client[kFailedConnects] === 3) {
    client[kFailedConnects] = 0
    failPending(client, err)
  }
}

/**
 * @param {Client} client
 * @param {boolean} [preconnect]
 * @returns
 */
async function connect (client, preconnect = false) {
  assert(!client[kConnecting])
  assert(!client[kSocket])

  let { host, hostname, protocol, port } = client[kUrl]

  // Resolve ipv6
  if (hostname[0] === '[') {
    const idx = hostname.indexOf(']')

    assert(idx !== -1)
    const ip = hostname.substring(1, idx)

    assert(net.isIPv6(ip))
    hostname = ip
  }

  client[kConnecting] = true

  let cancelled = false

  try {
    const options = {
      host,
      hostname,
      protocol,
      port,
      servername: client[kServerName],
      localAddress: client[kLocalAddress]
    }
    // The default connector passes onread to the TLS socket it creates, which
    // then delivers its bytes to the reader instead of its Readable side. Other
    // sockets, e.g. from custom connectors that drop onread, use the Readable.
    const reader = protocol === 'https:' ? new h1.SocketReader() : null
    const socket = await new Promise((resolve, reject) => {
      let calledBack = false
      const connecting = client[kConnector](reader === null ? options : { ...options, onread: reader.onread }, (err, socket) => {
        calledBack = true

        if (cancelled) {
          if (socket) {
            util.destroy(socket.on('error', noop))
          }
          return
        }

        client[kCancelConnect] = null
        if (err) {
          reject(err)
        } else {
          resolve(socket)
        }
      })

      if (!calledBack && connecting instanceof net.Socket) {
        client[kCancelConnect] = (err) => {
          // An explicit preconnect survives an empty queue until shutdown.
          if (preconnect && !client.destroyed) return
          cancelled = true
          client[kCancelConnect] = null
          client[kConnecting] = false
          util.destroy(connecting.on('error', noop), err)
          reject(err)
        }
      }
    })

    if (client.destroyed) {
      util.destroy(socket.on('error', noop), new ClientDestroyedError())
      return
    }

    assert(socket)

    if (reader !== null) {
      reader.socket = socket
    }

    try {
      await h1.connect(client, socket, reader?.attached ? reader : null)
    } catch (err) {
      socket.destroy().on('error', noop)
      throw err
    }

    client[kConnecting] = false

    if (client.destroyed) return

    trackSocket(socket, client[kUrl].origin, options)

    client.emit('connect', client[kUrl], [client])
  } catch (err) {
    if (cancelled) {
      client[kResume]()
      return
    }

    if (client.destroyed) {
      return
    }

    client[kConnecting] = false

    if (err.code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
      // Only consecutive requests with the same server name belong to this attempt.
      const queue = client[kQueue]
      let end = client[kPendingIdx]
      while (end < queue.length && queue[end].servername === client[kServerName]) {
        end++
      }
      client[kFailedConnects] = 0
      failPending(client, err, end - client[kPendingIdx])
    } else if (err.code === 'UND_ERR_INFO' || err.code === 'UND_ERR_SOCKET') {
      onError(client, err)
    } else {
      client[kFailedConnects] = 0
      failPending(client, err)
    }

    client.emit('connectionError', client[kUrl], [client], err)
  }

  client[kResume]()
}

function emitDrain (client) {
  client[kNeedDrain] = 0
  client.emit('drain', client[kUrl], [client])
}

function resume (client, sync) {
  if (client[kResuming] === 2) {
    return
  }

  client[kResuming] = 2

  _resume(client, sync)
  client[kResuming] = 0

  if (client[kPendingIdx] > 256) {
    client[kQueue].splice(0, client[kPendingIdx])
    client[kPendingIdx] = 0
  }
}

function _resume (client, sync) {
  while (true) {
    if (client.destroyed) {
      assert(client[kPending] === 0)
      return
    }

    if (client[kClosedResolve] && !client[kSize]) {
      client[kClosedResolve]()
      client[kClosedResolve] = null
      return
    }

    h1.resume(client)

    if (client[kBusy]) {
      client[kNeedDrain] = 2
    } else if (client[kNeedDrain] === 2) {
      if (sync) {
        client[kNeedDrain] = 1
        queueMicrotask(() => {
          if (client[kNeedDrain] !== 1) return

          if (client.closed || client.destroyed) {
            client[kNeedDrain] = 0
          } else if (client[kBusy]) {
            client[kNeedDrain] = 2
          } else {
            emitDrain(client)
          }
        })
      } else {
        emitDrain(client)
      }
      continue
    }

    if (client[kRunningRequest] || client[kPending] === 0) {
      return
    }

    const request = client[kQueue][client[kPendingIdx]]

    if (client[kUrl].protocol === 'https:' && client[kServerName] !== request.servername) {
      // The connector captured the previous name. Keep that identity until the
      // attempt ends, even when the connector cannot be cancelled.
      if (client[kConnecting]) {
        client[kCancelConnect]?.(new InformationalError('servername changed'))
        return
      }

      if (client[kSocket]) {
        // The socket's close handler resumes the queue.
        client[kSocket].destroy(new InformationalError('servername changed'))
        return
      }
    }

    if (client[kConnecting]) {
      return
    }

    if (!client[kSocket]) {
      if (client[kServerName] !== request.servername) {
        client[kServerName] = request.servername
        client[kFailedConnects] = 0
      }
      connect(client)
      return
    }

    if (client[kSocket].destroyed || h1.isBusy(client[kSocket])) {
      return
    }

    const written = !request.aborted && h1.write(client, request)
    // A synchronous write hook can destroy the client and drain the queue.
    if (client.destroyed) {
      return
    }

    client[kQueue][client[kPendingIdx]++] = null
    client[kFailedConnects] = 0
    if (written) {
      client[kRunningRequest] = request
    }
  }
}

module.exports = Client

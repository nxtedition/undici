'use strict'

const {
  InvalidArgumentError,
  NotSupportedError
} = require('./errors')
const assert = require('node:assert')
const { AsyncResource } = require('node:async_hooks')
const {
  isValidHTTPToken,
  isValidHeaderValue,
  isStream,
  destroy,
  isBuffer,
  isFormDataLike,
  isIterable,
  hasSafeIterator,
  isBlobLike,
  bodyLength: getBodyLength,
  serializePathWithQuery,
  assertRequestHandler,
  getServerName,
  normalizedMethodRecords
} = require('./util')
const { headerNameLowerCasedRecord } = require('./constants')

// Verifies that a given path is valid does not contain control chars \x00 to \x20
const invalidPathRegex = /[^\u0021-\u00ff]/

function isValidContentLengthHeaderValue (val) {
  if (typeof val !== 'string' || val.length === 0) {
    return false
  }

  for (let i = 0; i < val.length; i++) {
    const charCode = val.charCodeAt(i)
    if (charCode < 48 || charCode > 57) {
      return false
    }
  }

  return true
}

const kHandler = Symbol('handler')
const kResource = Symbol('async resource')

class Request {
  constructor (origin, {
    path,
    method,
    body,
    headers,
    query,
    idempotent,
    blocking,
    upgrade,
    headersTimeout,
    typeOfService,
    bodyTimeout,
    reset,
    expectContinue,
    servername,
    throwOnError,
    scheduler,
    priority
  }, handler) {
    if (typeof path !== 'string') {
      throw new InvalidArgumentError('path must be a string')
    } else if (
      path[0] !== '/' &&
      !(path.startsWith('http://') || path.startsWith('https://')) &&
      method !== 'CONNECT'
    ) {
      throw new InvalidArgumentError('path must be an absolute URL or start with a slash')
    } else if (invalidPathRegex.test(path)) {
      throw new InvalidArgumentError('invalid request path')
    }

    if (typeof method !== 'string') {
      throw new InvalidArgumentError('method must be a string')
    } else if (normalizedMethodRecords[method] === undefined && !isValidHTTPToken(method)) {
      throw new InvalidArgumentError('invalid request method')
    }

    if (upgrade && typeof upgrade !== 'string') {
      throw new InvalidArgumentError('upgrade must be a string')
    }

    if (upgrade && !isValidHeaderValue(upgrade)) {
      throw new InvalidArgumentError('invalid upgrade header')
    }

    if (headersTimeout != null && (!Number.isFinite(headersTimeout) || headersTimeout < 0)) {
      throw new InvalidArgumentError('invalid headersTimeout')
    }

    if (bodyTimeout != null && (!Number.isFinite(bodyTimeout) || bodyTimeout < 0)) {
      throw new InvalidArgumentError('invalid bodyTimeout')
    }

    if (reset != null && typeof reset !== 'boolean') {
      throw new InvalidArgumentError('invalid reset')
    }

    if (expectContinue != null && typeof expectContinue !== 'boolean') {
      throw new InvalidArgumentError('invalid expectContinue')
    }

    if (throwOnError != null) {
      throw new InvalidArgumentError('invalid throwOnError')
    }

    if (typeOfService != null && (!Number.isInteger(typeOfService) || typeOfService < 0 || typeOfService > 255)) {
      throw new InvalidArgumentError('invalid typeOfService')
    }

    if (scheduler != null && (typeof scheduler.acquire !== 'function' || typeof scheduler.release !== 'function')) {
      throw new InvalidArgumentError('invalid scheduler')
    }

    if (priority != null && typeof priority !== 'number' && typeof priority !== 'string') {
      throw new InvalidArgumentError('invalid priority')
    }

    this.typeOfService = typeOfService ?? 0

    this.hasTypeOfService = typeOfService != null

    this.headersTimeout = headersTimeout

    this.bodyTimeout = bodyTimeout

    this.scheduler = scheduler ?? null

    this.priority = priority

    this.method = method

    this.abort = null
    this.blob = null
    this.bodyLength = 0

    if (body == null) {
      this.body = null
    } else if (isStream(body) && body.closed) {
      // A stream that already closed has nothing left to send. One that closed
      // because it failed must fail the request, though: sending it as an
      // empty body would turn a broken upload into a successful empty one.
      // One destroyed without an error before it ended is still sent empty
      // (see "Closed stream bodies" in README.md).
      if (body.errored) {
        throw body.errored
      }
      this.body = null
    } else if (isStream(body)) {
      this.body = body
      // Stream length can change between construction and dispatch.
      this.bodyLength = undefined

      const rState = this.body._readableState
      if (!rState || !rState.autoDestroy) {
        this.endHandler = function autoDestroy () {
          destroy(this)
        }
        this.body.on('end', this.endHandler)
      }

      this.errorHandler = err => {
        if (this.abort) {
          this.abort(err)
        } else {
          this.error = err
        }
      }
      this.body.on('error', this.errorHandler)
    } else if (isBuffer(body)) {
      this.body = body.byteLength ? body : null
      this.bodyLength = this.body?.byteLength ?? 0
    } else if (ArrayBuffer.isView(body)) {
      this.body = body.buffer.byteLength ? Buffer.from(body.buffer, body.byteOffset, body.byteLength) : null
      this.bodyLength = this.body?.byteLength ?? 0
    } else if (body instanceof ArrayBuffer) {
      this.body = body.byteLength ? Buffer.from(body) : null
      this.bodyLength = this.body?.byteLength ?? 0
    } else if (typeof body === 'string') {
      this.body = body.length ? Buffer.from(body) : null
      this.bodyLength = this.body?.byteLength ?? 0
    } else if (isBlobLike(body)) {
      const size = body.size
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new InvalidArgumentError('invalid Blob size')
      }

      const stream = body.stream
      if (typeof stream !== 'function') {
        throw new InvalidArgumentError('invalid Blob stream')
      }

      this.body = body
      this.blob = stream
      this.bodyLength = size
    } else if (isFormDataLike(body) || isIterable(body)) {
      this.body = body
      this.bodyLength = null
    } else {
      throw new InvalidArgumentError('body must be a string, a Buffer, a Readable stream, an iterable, or an async iterable')
    }

    this.completed = false
    this.aborted = false

    this.upgrade = upgrade || null

    this.path = query ? serializePathWithQuery(path, query) : path

    this.origin = origin

    this.idempotent = idempotent == null
      ? method === 'HEAD' || method === 'GET' || method === 'QUERY'
      : idempotent

    this.blocking = blocking ?? this.method !== 'HEAD'

    this.reset = reset == null ? null : reset

    this.host = null

    this.contentLength = null

    this.contentType = null

    this.headers = []

    // Only for H2
    this.expectContinue = expectContinue != null ? expectContinue : false

    if (Array.isArray(headers)) {
      if (headers.length > 0 && Array.isArray(headers[0])) {
        for (const header of headers) {
          if (!Array.isArray(header) || header.length !== 2) {
            throw new InvalidArgumentError('headers must be in key-value pair format')
          }
          processHeader(this, header[0], header[1])
        }
      } else {
        if (headers.length % 2 !== 0) {
          throw new InvalidArgumentError('headers array must be even')
        }
        for (let i = 0; i < headers.length; i += 2) {
          processHeader(this, headers[i], headers[i + 1])
        }
      }
    } else if (headers && typeof headers === 'object') {
      if (hasSafeIterator(headers)) {
        for (const header of headers) {
          if (!Array.isArray(header) || header.length !== 2) {
            throw new InvalidArgumentError('headers must be in key-value pair format')
          }
          processHeader(this, header[0], header[1])
        }
      } else {
        const keys = Object.keys(headers)
        for (let i = 0; i < keys.length; ++i) {
          processHeader(this, keys[i], headers[keys[i]])
        }
      }
    } else if (headers != null) {
      throw new InvalidArgumentError('headers must be an object or an array')
    }

    if (this.blob !== null && this.contentType === null) {
      const type = body.type
      if (typeof type !== 'string') {
        throw new InvalidArgumentError('invalid Blob type')
      }
      if (type) {
        if (!isValidHeaderValue(type)) {
          throw new InvalidArgumentError('invalid content-type header')
        }
        this.contentType = type
        this.headers.push('content-type', type)
      }
    }

    assertRequestHandler(handler, method, upgrade)

    this.servername = servername || getServerName(this.host) || null

    this[kHandler] = handler
    // Socket events arrive in the async context of whichever request opened
    // the socket. Call the handler in the context that dispatched this one.
    this[kResource] = new AsyncResource('UNDICI_REQUEST')
  }

  getBodyLength () {
    return this.bodyLength === undefined
      ? getBodyLength(this.body)
      : this.bodyLength
  }

  onConnect (abort) {
    assert(!this.aborted)
    assert(!this.completed)

    if (this.error) {
      abort(this.error)
    } else {
      this.abort = abort
      return this[kResource].runInAsyncScope(this[kHandler].onConnect, this[kHandler], abort)
    }
  }

  onHeaders (statusCode, headers, resume) {
    assert(!this.aborted)
    assert(!this.completed)

    try {
      return this[kResource].runInAsyncScope(this[kHandler].onHeaders, this[kHandler], statusCode, headers, resume)
    } catch (err) {
      this.abort(err)
    }
  }

  onData (chunk) {
    assert(!this.aborted)
    assert(!this.completed)

    try {
      return this[kResource].runInAsyncScope(this[kHandler].onData, this[kHandler], chunk)
    } catch (err) {
      this.abort(err)
      return false
    }
  }

  onUpgrade (statusCode, headers, socket) {
    this.onFinally()

    assert(!this.aborted)
    assert(!this.completed)

    const result = this[kResource].runInAsyncScope(this[kHandler].onUpgrade, this[kHandler], statusCode, headers, socket)

    if (!this.aborted) {
      this.completed = true
    }

    return result
  }

  onComplete (trailers) {
    this.onFinally()

    assert(!this.aborted)
    assert(!this.completed)

    this.completed = true

    try {
      return this[kResource].runInAsyncScope(this[kHandler].onComplete, this[kHandler], trailers)
    } catch (err) {
      // TODO (fix): This might be a bad idea?
      this.onError(err)
    }
  }

  onError (error) {
    this.onFinally()

    if (this.aborted) {
      return
    }
    this.aborted = true

    return this[kResource].runInAsyncScope(this[kHandler].onError, this[kHandler], error)
  }

  onFinally () {
    if (this.errorHandler) {
      this.body.off('error', this.errorHandler)
      this.errorHandler = null
    }

    if (this.endHandler) {
      this.body.off('end', this.endHandler)
      this.endHandler = null
    }
  }

  addHeader (key, value) {
    processHeader(this, key, value)
    return this
  }

  // The request body hooks are optional. The writer calls them from inside its
  // own error handling, so a handler that throws fails the request as a failed
  // write would. They are skipped once the request has settled: an upgrade
  // completes it while a streaming body may still be writing.

  onRequestBegin () {
    const handler = this[kHandler]
    if (!this.aborted && !this.completed && handler.onRequestBegin) {
      this[kResource].runInAsyncScope(handler.onRequestBegin, handler)
    }
  }

  onRequestData (chunk) {
    const handler = this[kHandler]
    if (!this.aborted && !this.completed && handler.onRequestData) {
      this[kResource].runInAsyncScope(handler.onRequestData, handler, chunk)
    }
  }

  onRequestEnd () {
    const handler = this[kHandler]
    if (!this.aborted && !this.completed && handler.onRequestEnd) {
      this[kResource].runInAsyncScope(handler.onRequestEnd, handler)
    }
  }
}

function processHeader (request, key, val) {
  if (typeof key !== 'string') {
    throw new InvalidArgumentError('invalid header key')
  }

  if (val && (typeof val === 'object' && !Array.isArray(val))) {
    throw new InvalidArgumentError(`invalid ${key} header`)
  } else if (val === undefined) {
    return
  }

  let headerName = headerNameLowerCasedRecord[key]

  if (headerName === undefined) {
    headerName = key.toLowerCase()
    if (headerNameLowerCasedRecord[headerName] === undefined && !isValidHTTPToken(headerName)) {
      throw new InvalidArgumentError('invalid header key')
    }
  }

  if (Array.isArray(val)) {
    const arr = []
    const length = val.length
    for (let i = 0; i < length; i++) {
      const value = val[i]
      if (typeof value === 'string') {
        if (!isValidHeaderValue(value)) {
          throw new InvalidArgumentError(`invalid ${key} header`)
        }
        arr.push(value)
      } else if (value === null) {
        arr.push('')
      } else if (typeof value === 'object') {
        throw new InvalidArgumentError(`invalid ${key} header`)
      } else {
        const string = `${value}`
        if (!isValidHeaderValue(string)) {
          throw new InvalidArgumentError(`invalid ${key} header`)
        }
        arr.push(string)
      }
    }
    val = arr
  } else if (typeof val === 'string') {
    if (!isValidHeaderValue(val)) {
      throw new InvalidArgumentError(`invalid ${key} header`)
    }
  } else if (val === null) {
    val = ''
  } else {
    val = `${val}`
    if (!isValidHeaderValue(val)) {
      throw new InvalidArgumentError(`invalid ${key} header`)
    }
  }

  if (headerName === 'host') {
    if (request.host !== null) {
      throw new InvalidArgumentError('duplicate host header')
    }
    if (typeof val !== 'string') {
      throw new InvalidArgumentError('invalid host header')
    }
    // Consumed by Client
    request.host = val
  } else if (headerName === 'content-length') {
    if (request.contentLength !== null) {
      throw new InvalidArgumentError('duplicate content-length header')
    }
    if (!isValidContentLengthHeaderValue(val)) {
      throw new InvalidArgumentError('invalid content-length header')
    }
    request.contentLength = parseInt(val, 10)
  } else if (request.contentType === null && headerName === 'content-type') {
    request.contentType = val
    request.headers.push(key, val)
  } else if (headerName === 'transfer-encoding' || headerName === 'keep-alive' || headerName === 'upgrade') {
    throw new InvalidArgumentError(`invalid ${headerName} header`)
  } else if (headerName === 'connection') {
    // Per RFC 7230 Section 6.1, Connection header can contain
    // a comma-separated list of connection option tokens (header names)
    const value = typeof val === 'string' ? val : null
    if (value === null) {
      throw new InvalidArgumentError('invalid connection header')
    }

    for (const token of value.toLowerCase().split(',')) {
      const trimmed = token.trim()
      if (!isValidHTTPToken(trimmed)) {
        throw new InvalidArgumentError('invalid connection header')
      }
      if (trimmed === 'close') {
        request.reset = true
      }
    }
  } else if (headerName === 'expect') {
    throw new NotSupportedError('expect header not supported')
  } else {
    request.headers.push(key, val)
  }
}

module.exports = Request

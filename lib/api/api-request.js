'use strict'

const assert = require('node:assert')
const Readable = require('./readable')
const { InvalidArgumentError, RequestAbortedError } = require('../core/errors')
const util = require('../core/util')
const { kAbortBody, kOnQueuedAbort } = require('../core/symbols')

function noop () {}

class RequestHandler {
  constructor (opts, callback) {
    if (!opts || typeof opts !== 'object') {
      throw new InvalidArgumentError('invalid opts')
    }

    const { signal, method, opaque, body, highWaterMark } = opts

    try {
      if (typeof callback !== 'function') {
        throw new InvalidArgumentError('invalid callback')
      }

      if (highWaterMark != null && (!Number.isInteger(highWaterMark) || highWaterMark < 0)) {
        throw new InvalidArgumentError('invalid highWaterMark')
      }

      if (signal && typeof signal.on !== 'function' && typeof signal.addEventListener !== 'function') {
        throw new InvalidArgumentError('signal must be an EventEmitter or EventTarget')
      }

      if (method === 'CONNECT') {
        throw new InvalidArgumentError('invalid method')
      }
    } catch (err) {
      if (util.isStream(body)) {
        util.destroy(body.on('error', noop), err)
      }
      throw err
    }

    this.method = method
    this.opaque = opaque ?? null
    this.callback = callback
    this.res = null
    this.abort = null
    this.body = body
    this.trailers = {}
    this.context = null
    this.highWaterMark = highWaterMark
    this.reason = null
    this.abortListener = null

    if (signal?.aborted) {
      this.reason = signal.reason ?? new RequestAbortedError()
    } else if (signal) {
      this.abortListener = util.addAbortListener(signal, () => {
        this.reason = signal.reason ?? new RequestAbortedError()
        if (this.res) {
          this.res.on('error', noop)[kAbortBody](this.reason)
        } else {
          this.abort?.(this.reason)
          // Custom dispatchers may provide no queue or connection callback.
          if (this.callback) this.onError(this.reason)
        }
      })
    }
  }

  [kOnQueuedAbort] (cancel) {
    if (this.reason !== null) {
      cancel(this.reason)
    } else {
      this.abort = cancel
    }
  }

  onConnect (abort, context) {
    if (this.reason !== null) {
      abort(this.reason)
      return
    }

    assert(this.callback)

    this.abort = abort
    this.context = context
  }

  onHeaders (statusCode, headers, resume) {
    const { callback, opaque, abort, context, highWaterMark } = this

    if (statusCode < 200) {
      return
    }

    const contentType = headers['content-type']
    const contentLength = headers['content-length']
    const res = new Readable({
      resume,
      abort,
      contentType,
      // HEAD, 204 and 304 responses have no body, so their Content-Length is
      // not the size of what will be read. (The parser still rejects a 204
      // with a non-zero Content-Length.)
      contentLength: this.method !== 'HEAD' && statusCode !== 204 && statusCode !== 304 && contentLength
        ? Number(contentLength)
        : null,
      highWaterMark
    })

    if (this.abortListener) {
      const abortListener = this.abortListener
      res.once('close', () => abortListener[Symbol.dispose]())
    }

    this.callback = null
    this.res = res
    if (callback !== null) {
      try {
        callback(null, {
          statusCode,
          headers,
          trailers: this.trailers,
          opaque,
          body: res,
          context
        })
      } catch (err) {
        this.res = null
        util.destroy(res.on('error', noop), err)

        // Request.onHeaders catches handler exceptions in order to abort the
        // request. Re-throw outside that call so user callback errors retain
        // the usual uncaughtException behavior.
        queueMicrotask(() => {
          throw err
        })
      }
    }
  }

  onData (chunk) {
    return this.res.push(chunk)
  }

  onComplete (trailers) {
    if (trailers && typeof trailers === 'object') {
      for (const key of Object.keys(trailers)) {
        // Dropped for the same reason the parser drops it: assigning
        // `__proto__` onto a plain object hits Object.prototype's setter. The
        // trailers reaching here normally come from the parser and so never
        // carry one, but an interceptor may synthesize a field section.
        if (key === '__proto__') {
          continue
        }
        this.trailers[key] = trailers[key]
      }
    }
    this.res.push(null)

    // An empty body that nobody reads never closes. An abort has nothing left
    // to cancel, so don't hold the signal until it does.
    if (this.abortListener && this.res.readableLength === 0) {
      this.abortListener[Symbol.dispose]()
      this.abortListener = null
    }
  }

  onError (err) {
    const { res, callback, body, opaque } = this

    if (callback) {
      // TODO: Does this need queueMicrotask?
      this.callback = null
      queueMicrotask(() => {
        callback(err, { opaque })
      })
    }

    if (res) {
      this.res = null
      // Ensure all queued handlers are invoked before destroying res.
      queueMicrotask(() => {
        if (!util.isDestroyed(res)) {
          util.destroy(res.once('error', noop), err)
        }
      })
    }

    if (body) {
      this.body = null

      if (util.isStream(body)) {
        body.on('error', noop)
        util.destroy(body, err)
      }
    }

    if (this.abortListener) {
      this.abortListener[Symbol.dispose]()
      this.abortListener = null
    }
  }
}

function request (opts, callback) {
  if (callback === undefined) {
    return new Promise((resolve, reject) => {
      request.call(this, opts, (err, data) => {
        return err != null ? reject(err) : resolve(data)
      })
    })
  }

  let handler = null
  try {
    handler = new RequestHandler(opts, callback)

    if (handler.reason !== null) {
      handler.onError(handler.reason)
      return
    }

    this.dispatch(opts, handler)
  } catch (err) {
    if (typeof callback !== 'function') {
      throw err
    }
    if (handler === null) {
      const opaque = opts?.opaque
      queueMicrotask(() => callback(err, { opaque }))
    } else if (!handler.res?._readableState.ended) {
      // Settle once and release the signal. A synchronous dispatcher may have
      // already pushed EOF, even if the caller hasn't read the body yet.
      handler.onError(err)
    }
  }
}

module.exports = request

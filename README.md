# @nxtedition/undici

Internal HTTP/1.1 client for Node.js 26.

## Connection reuse

A Client sends one request at a time. The next request waits for the full
response, including the body. Consume or discard the body to let the queue
advance. For concurrent requests use a Pool or Agent with multiple connections.

Client, Pool and Agent reuse HTTP/1.1 connections by default. To close each
connection after one request, pass `{ keepAlive: false }`. This controls HTTP
reuse independently of TCP keep-alive probes configured under `connect`.

HTTP/1 pipelining and the `client.pipelining` accessor have been removed.
Omit `pipelining: 1`. Higher depths are also rejected. Only `pipelining: 0`
is accepted for compatibility and disables reuse even with `keepAlive: true`.
The request options `blocking` and `idempotent` no longer affect dispatch.

## 204 and 304 responses

These responses never have a body, so the response ends at the blank line
after the header section, whatever header fields it carries (RFC 9112 §6.3).
This client deliberately differs from upstream undici
([nodejs/undici#5864](https://github.com/nodejs/undici/pull/5864)) in how it
treats their `Content-Length`. The table describes responses to non-HEAD
requests without `Transfer-Encoding`, when connection reuse is otherwise
allowed:

| response                                           | this client                                                                                         | upstream undici                                              |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 304 with a non-zero `Content-Length`               | succeeds and keeps the connection; the length describes the selected representation (RFC 9110 §8.6) | succeeds and closes the connection                           |
| 204 with a non-zero `Content-Length`               | fails with `ResponseContentLengthMismatchError` (RFC 9110 §8.6 forbids it)                          | succeeds and closes the connection                           |

A 204 or 304 to a non-HEAD request that also carries `Transfer-Encoding`
closes the connection.

## Migrating request telemetry

Starting with `@nxtedition/undici` 14, send traced requests through
`@nxtedition/nxt-undici` and pass the captured context as `telemetry`, for
example `telemetry: httpTelemetry.capture()`. Direct transport requests ignore
the old `telemetry` option.

## Request body hooks

A `dispatch()` handler can observe the request being written with three
optional methods:

- `onRequestBegin()` runs once per write attempt, before the request head is written. A stream
  or iterable body is read before its head goes out, so this runs when its
  first non-empty chunk arrives, or when it ends empty.
- `onRequestData(chunk)` runs for each non-empty body chunk, before it is
  written. `chunk` is what the body produced: a `Uint8Array` (usually a
  `Buffer`) or, from a stream with an encoding or an iterable yielding
  strings, a `string`; use `Buffer.byteLength(chunk)` to count bytes. A Buffer
  or string body is a single chunk, unless a `scheduler` splits it into 64 KiB
  chunks.
- `onRequestEnd()` runs once the whole request, body included, has been
  written.

```js
client.dispatch(
  { path: "/upload", method: "PUT", body: stream },
  {
    onRequestBegin() {},
    onRequestData(chunk) {
      sent += Buffer.byteLength(chunk);
    },
    onRequestEnd() {},
    // onConnect, onHeaders, onData, onComplete, onError ...
  },
);
```

The hooks run after `onConnect()`. If a request fails, is aborted, or gets
a complete response before the upload finishes, the handler receives
`onError()` or `onComplete()` without `onRequestEnd()`. No hook runs
after the request has completed, failed or been upgraded. A hook that throws
fails the request with that error. A response can start before
`onRequestEnd()` when the server answers early. Calling `destroy(error)`
from a hook interrupts a graceful close and fails outstanding requests with
that error.

An upgrade or `CONNECT` can hand the socket to `onUpgrade()` while the upload
is still in progress. Let the upload finish before writing to the socket.
If the upload fails after handoff, the socket closes with the upload error.
The request has already completed, so the handler gets no `onError()` call.

## Early responses to uploads

If a response completes while the client is still writing the upload or the
socket has bytes queued, the client closes that connection. The next request
uses a new connection, even if the server advertised keep-alive.

A stream or iterable body counts as being written until it ends. With a
declared `content-length`, the server has a complete request once that many
bytes are sent, and its response can complete before a body that signals its
end later. Then:

- The request succeeds with that response and the connection is closed, as
  above. A stream body is destroyed without an error and without emitting
  `'end'`; an async iterable is closed when it yields its next value.
- Bytes the body still holds beyond the declared length go unnoticed. Had
  they been delivered before the response completed, the request would have
  failed with `RequestContentLengthMismatchError`, even though the server may
  already have acted on the complete request it received.

A server can answer before it has read the whole upload and then close the
connection, which fails the client's next write. A response with a
`content-length` or chunked encoding still completes if all of it was received,
even if the consumer paused it and the server sent `connection: close`.
If the connection closing marks the end of the body, the client cannot tell
whether any bytes were lost and reports the write error (`ECONNRESET` or `EPIPE`).
Its status, headers and the start of its body may already have been delivered.

## Closed stream bodies

A stream passed as a request `body` may already be closed when the request is
created. It has nothing left to read, so:

- If it closed because it errored (`body.errored` is set), the request fails
  with that error and nothing is sent.
- Otherwise the request is sent with an empty body. Methods that normally
  carry a payload, such as POST and PUT, send `content-length: 0`; other
  methods may omit that header. This includes a stream destroyed without an
  error before it ended
  (`body.readableEnded === false`), such as one whose reader was cancelled
  midway: the incomplete upload is not detected. If the request declares a
  non-zero `content-length`, it fails with `RequestContentLengthMismatchError`
  instead, and nothing is sent.

If an upload stream emits an error while queued in a Client or Pool,
the request fails with that error immediately, even while a preceding
response is still open.

A stream destroyed without an error while it is being sent fails the request
with `RequestAbortedError`.

If an incomplete upload must not succeed, destroy the stream with an error, or
check `body.readableEnded` before sending it.

## Connection attempts

When every request waiting for a connection attempt is aborted, the client
destroys the connecting socket instead of holding a Client or Pool slot until
the connect timeout. A request already queued in a Pool, or dispatched
synchronously after the abort, can reuse the attempt. If it needs a different
TLS server name, it starts a matching connection. Destroying the dispatcher
also cancels its pending socket.

Calling `agent.destroy(reason)` during `agent.close()` cancels outstanding
work in the closing clients and pools. Both calls settle after shutdown.

The built-in connector returns its connecting socket. A custom `connect`
function can opt into cancellation by returning its connecting `net.Socket` or
`tls.TLSSocket`. For callback-only connectors and other return values, the
attempt runs until the callback reports success or failure.

The built-in connector creates sockets in the async context captured when
this package first loads. Import it at startup, outside any request, so a
reused socket doesn't carry one request's `AsyncLocalStorage` stores into
another request's response. The connector callback and custom `lookup`,
`checkServerIdentity` and `pskCallback` hooks run in the caller's context
during setup. To keep a request's context in response callbacks, bind those
callbacks with `AsyncLocalStorage.bind()`. Code after `await client.request()`
already runs in the caller's context.

A connect attempt that fails with an error coded `UND_ERR_SOCKET` or
`UND_ERR_INFO` keeps the requests that wait for the connection, and the client
tries again at once. That is how a socket that closed while it was being set
up is reported, and a custom `connect` function can report a failure the same
way. After three such failures in a row, the waiting requests fail with the
last error. Any other connect error fails them at the first attempt.

A connection that is lost, for any reason, before the next waiting request was
sent on it counts as such a failure too: the client reconnects for that request,
and gives up after the third in a row. A connection that the client closes
itself, for example to connect with another TLS server name, does not count.

## Scheduled socket I/O

Servers that don't honor request priority, such as S3, serve every request
alike. A request's `scheduler` option orders its socket I/O against other
requests instead. It takes an `@nxtedition/scheduler` `Scheduler`, or
anything with the same `acquire(fn, priority)` and `release()`. `priority` is
passed to `acquire()`.

```js
const scheduler = new Scheduler({ concurrency: 8 });

await client.request({ path, method: "PUT", body, scheduler, priority: "low" });
```

A request holds one of the scheduler's slots while it waits on the network:

- **Writes.** Once the socket pushes back, a stream or iterable body pauses
  until it is granted a slot, then holds it until the socket drains. Buffer
  and string bodies over 64 KiB are written in 64 KiB chunks and pause the
  same way. Smaller ones are written at once and aren't scheduled. Once all of
  a declared or known length is written, the body doesn't wait for a slot.
- **Reads.** Once the response body has read everything the socket received,
  it waits for a slot before reading more, then holds it until more bytes
  arrive. A body queued for a slot leaves its bytes unread, so the server's
  TCP window closes and the bandwidth goes to the responses holding slots.
  Waiting for the slot doesn't count toward `bodyTimeout`. A response whose
  TLS socket ends while it waits reads the rest of its body without the slot;
  over plain HTTP the rest waits for the slot. A socket read error while it
  waits still parses the bytes that arrived before it; an incomplete body
  still fails.
  If a response starts during an upload, reads continue without a read slot
  until the upload finishes, so the response cannot block its own upload
  from getting a write slot.

So the scheduler's concurrency bounds how many requests use the network at
once, and priority decides which go first. A request queued for a slot stops
sending or reading, so a server may time out a request that waits too long.
Slots are released when a request finishes, fails or is aborted; one granted
after that is released at once.
A completed request's scheduler can be garbage collected while its connection
stays alive.

Run `npm run test:fuzzing:scheduler` for the HTTP/HTTPS lifecycle matrix and
seeded contention and backpressure fuzz tests. They check progress, producer
cleanup, byte integrity, per-request slot accounting, and a healthy follow-up
using the same scheduler. They also run as part of the unit suite. Increase
the sample count with `SCHEDULER_FUZZ_RUNS=1000`; replay a failing seed with
`SCHEDULER_FUZZ_SEED=<seed>`.

## Timeout accuracy

The connect timeout (`connectTimeout`, or `timeout` under `connect`),
`headersTimeout` and `bodyTimeout` have no timer of their own. One tick,
shared by the whole process and 499 ms long, checks them all, which keeps
setting and resetting them cheap. A timeout expires on a tick, so:

- A timeout of half a second or more expires within about half a second of
  its value, before or after it. With `headersTimeout: 900`, a response that
  takes 600 ms can fail with `HeadersTimeoutError`.
- A shorter timeout expires between half a second and a second after it was
  set.

Give these timeouts at least half a second more than the longest wait that
must succeed. A busy event loop delays them further, as it does any timer.

The keep-alive timeout uses a timer of its own and is not affected.

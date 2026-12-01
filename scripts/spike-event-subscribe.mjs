#!/usr/bin/env node
/**
 * SDK Phase 2 spike — `client.event.subscribe` feasibility for replacing the
 * hand-written SSE transport in `lib/sse.js`.
 *
 * This script is a throwaway investigation aid (not part of the published
 * package): it drives `@opencode/client@2.4.2` directly and reports what the
 * AsyncIterable actually does, so the decision "replace / keep" is evidence
 * instead of a reading of the SDK source.
 *
 * Usage:
 *   # real server checks + local protocol checks
 *   OPC_SPIKE_URL=http://192.168.4.65:4096 OPC_SPIKE_PASSWORD='...' \
 *     node scripts/spike-event-subscribe.mjs
 *
 *   # only the local protocol checks (disconnect/backpressure/frame/abort)
 *   node scripts/spike-event-subscribe.mjs --sim-only
 *
 *   node scripts/spike-event-subscribe.mjs --json   # machine-readable summary
 *
 * Exit code 0 when every check that ran passed, 1 otherwise.
 */
import http from 'node:http'
import net from 'node:net'
import { OpenCode } from '@opencode/client'

const args = new Set(process.argv.slice(2))
const JSON_OUT = args.has('--json')
const SIM_ONLY = args.has('--sim-only')
const URL_ENV = process.env.OPC_SPIKE_URL || process.env.OPC_LIVE_URL || ''
const PASSWORD = process.env.OPC_SPIKE_PASSWORD || process.env.OPC_LIVE_PASSWORD || ''
const DIRECTORY = process.env.OPC_SPIKE_DIR || '/tmp'
const SECONDS = Number(process.env.OPC_SPIKE_SECONDS || 12)

const checks = []

function record(section, name, ok, detail) {
  checks.push({ section, name, ok, detail: detail === undefined ? undefined : String(detail) })
  if (!JSON_OUT) console.log((ok ? 'PASS ' : 'FAIL ') + '[' + section + '] ' + name + (detail === undefined ? '' : ' — ' + detail))
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms) })
}

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise(function (_resolve, reject) {
    timer = setTimeout(function () { reject(new Error('timeout after ' + ms + 'ms: ' + label)) }, ms)
  })
  return Promise.race([promise, timeout]).finally(function () { clearTimeout(timer) })
}

function once(iterable) {
  return iterable[Symbol.asyncIterator]()
}

function startFakeServer(handler) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      requests.push({ url: request.url, headers: request.headers, at: Date.now() })
      handler(request, response, requests)
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        port: server.address().port,
        requests: requests,
        close: function () {
          return new Promise(function (done) {
            server.closeAllConnections()
            server.close(function () { done() })
          })
        },
      })
    })
  })
}

function sseHead(response) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  response.write(': heartbeat\n\n')
}

function frame(payload) {
  return 'data: ' + JSON.stringify(payload) + '\n\n'
}

/** `client.fetch` hook: records request/response metadata without changing behaviour. */
function instrumentFetch(log) {
  return function (input, init) {
    const url = typeof input === 'string' ? input : (input !== null && typeof input === 'object' && input.url !== undefined ? input.url : String(input))
    const entry = {
      url: url,
      method: init !== undefined && init !== null && init.method !== undefined ? init.method : 'GET',
      at: Date.now(),
      status: undefined,
      contentType: undefined,
      aborted: false,
    }
    log.push(entry)
    if (init !== undefined && init !== null && init.signal !== undefined && init.signal !== null) {
      init.signal.addEventListener('abort', function () { entry.aborted = true }, { once: true })
    }
    return globalThis.fetch(input, init).then(function (response) {
      entry.status = response.status
      entry.contentType = response.headers.get('content-type')
      return response
    }, function (error) {
      entry.error = error !== null && typeof error === 'object' ? String(error.name || 'Error') + ': ' + String(error.message || '') : String(error)
      throw error
    })
  }
}

function makeClient(baseUrl, password, fetchHook) {
  const headers = {}
  if (password !== undefined && password !== '') headers.authorization = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')
  const options = { baseUrl: baseUrl, headers: headers }
  if (fetchHook !== undefined) options.fetch = fetchHook
  return OpenCode.make(options)
}

function countEvents(events) {
  const counts = new Map()
  for (const event of events) {
    const type = event !== null && typeof event === 'object' && typeof event.type === 'string' ? event.type : '?'
    counts.set(type, (counts.get(type) || 0) + 1)
  }
  return Object.fromEntries(Array.from(counts.entries()).sort(function (a, b) { return b[1] - a[1] }))
}

// ---------------------------------------------------------------------------
// A1 — real server: server.connected / session.*, `types` filtering semantics
// ---------------------------------------------------------------------------
async function sectionRealFilters(baseUrl, password) {
  const log = []
  const client = makeClient(baseUrl, password, instrumentFetch(log))
  try {
    await withTimeout(client.server.info({ signal: AbortSignal.timeout(5000) }), 6000, 'server.info')
    record('A1', 'server.info reachable', true, baseUrl)
  } catch (error) {
    record('A1', 'server.info reachable', false, error && error.message)
    return
  }

  let session
  try {
    session = await withTimeout(client.session.create({
      location: { directory: DIRECTORY },
      title: 'sdk-phase2-spike event subscribe',
    }), 8000, 'session.create')
    record('A1', 'session.create', true, session !== null && typeof session === 'object' ? String(session.id) : String(session))
  } catch (error) {
    record('A1', 'session.create', false, error && error.message)
    return
  }
  const sessionID = session !== null && typeof session === 'object' ? session.id : undefined

  // Two subscribers on purpose: they share one connection, so both see the very
  // same run. That isolates "types reduces what the consumer receives" from
  // "the run happened to emit different events".
  const unfiltered = []
  const filtered = []
  const filterTypes = ['server.connected', 'session.text.delta', 'session.execution.succeeded', 'session.tool.called']
  const activity = []
  const controller = new AbortController()
  const startedAt = Date.now()
  const unfilteredIter = once(client.event.subscribe({ signal: controller.signal, onActivity: function () { activity.push(Date.now() - startedAt) } }))
  const filteredIter = once(client.event.subscribe({ types: filterTypes, signal: controller.signal }))

  async function consume(iterator, sink, deadline) {
    while (Date.now() < deadline) {
      const step = await withTimeout(iterator.next(), Math.max(100, deadline - Date.now()), 'next')
      if (step.done === true) return 'done'
      sink.push(step.value)
      if (step.value !== null && typeof step.value === 'object' && step.value.type === 'session.execution.succeeded') return 'succeeded'
    }
    return 'deadline'
  }

  let outcome = 'unknown'
  try {
    const prompt = client.session.prompt({ sessionID: sessionID, text: 'Reply with the single word PONG and nothing else.' })
    prompt.catch(function () {})
    const results = await Promise.all([
      consume(unfilteredIter, unfiltered, startedAt + SECONDS * 1000),
      consume(filteredIter, filtered, startedAt + SECONDS * 1000),
    ])
    outcome = results.join('/')
  } finally {
    controller.abort()
  }

  record('A1', 'run produced events', unfiltered.length > 0, 'unfiltered=' + unfiltered.length + ' filtered=' + filtered.length + ' outcome=' + outcome)

  const unfilteredTypes = countEvents(unfiltered)
  const filteredTypes = countEvents(filtered)
  record('A1', 'server.connected received (unfiltered)', Object.prototype.hasOwnProperty.call(unfilteredTypes, 'server.connected'), JSON.stringify(unfilteredTypes))
  record('A1', 'server.connected received (filtered)', Object.prototype.hasOwnProperty.call(filteredTypes, 'server.connected'), JSON.stringify(filteredTypes))
  const sessionTypes = Object.keys(unfilteredTypes).filter(function (type) { return type.startsWith('session.') })
  record('A1', 'session.* events received', sessionTypes.length > 0, sessionTypes.join(','))

  const allowed = new Set(filterTypes)
  const leaked = Object.keys(filteredTypes).filter(function (type) { return type !== 'server.connected' && !allowed.has(type) })
  record('A1', 'types filter drops disallowed event types', leaked.length === 0, leaked.length === 0 ? 'ok' : 'leaked: ' + leaked.join(','))
  record('A1', 'types filter reduces delivered events', filtered.length < unfiltered.length, 'filtered=' + filtered.length + ' < unfiltered=' + unfiltered.length)
  record('A1', 'server.connected is always delivered despite types', Object.prototype.hasOwnProperty.call(filteredTypes, 'server.connected'))

  // Does the filter reach the server (a query param) or is it client-side?
  const eventRequests = log.filter(function (entry) { return entry.url.indexOf('/api/event') >= 0 })
  const sentTypes = eventRequests.filter(function (entry) { return entry.url.indexOf('types=') >= 0 })
  record('A1', 'types filter is client-side (no types= on the wire)', sentTypes.length === 0, 'requests=' + JSON.stringify(eventRequests.map(function (entry) { return entry.url })))
  record('A1', 'two subscribers share one event connection', eventRequests.length === 1, 'event connections=' + eventRequests.length)

  // Activity reporting: the SDK forwards keepalive chunks through onActivity.
  const gaps = activity.slice(1).map(function (at, index) { return at - activity[index] })
  const maxGap = gaps.length === 0 ? undefined : Math.max.apply(null, gaps)
  record('A1', 'onActivity reports transport activity', activity.length > 0, 'chunks=' + activity.length + ' first=' + (activity[0] === undefined ? '-' : activity[0] + 'ms') + ' maxGap=' + (maxGap === undefined ? '-' : maxGap + 'ms'))
  notesForReport('A1', {
    unfilteredTypes: unfilteredTypes,
    filteredTypes: filteredTypes,
    activity: { chunks: activity.length, firstAtMs: activity[0], maxGapMs: maxGap },
    eventRequestLog: eventRequests,
  })

  // Clean up the throwaway session (best effort).
  try { await withTimeout(client.session.remove({ sessionID: sessionID }), 5000, 'session.remove') } catch (error) {}

  return { unfilteredTypes, filteredTypes, log }
}

const REPORT = {}
function notesForReport(section, value) {
  REPORT[section] = Object.assign(REPORT[section] || {}, value)
}

// ---------------------------------------------------------------------------
// A2 — real server via a killable TCP proxy: what does a server-side drop do?
// ---------------------------------------------------------------------------
function startProxy(targetHost, targetPort) {
  return new Promise(function (resolve) {
    const sockets = new Set()
    let connections = 0
    const server = net.createServer(function (client) {
      connections += 1
      const upstream = net.connect(targetPort, targetHost)
      sockets.add(client)
      sockets.add(upstream)
      client.on('error', function () {})
      upstream.on('error', function () {})
      client.pipe(upstream)
      upstream.pipe(client)
      const teardown = function () {
        sockets.delete(client)
        sockets.delete(upstream)
        try { client.destroy() } catch (error) {}
        try { upstream.destroy() } catch (error) {}
      }
      client.on('close', teardown)
      upstream.on('close', teardown)
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        get connections() { return connections },
        killAll: function () {
          for (const socket of Array.from(sockets)) socket.destroy()
        },
        close: function () {
          for (const socket of Array.from(sockets)) socket.destroy()
          return new Promise(function (done) { server.close(function () { done() }) })
        },
      })
    })
  })
}

async function sectionRealDisconnect(baseUrl, password) {
  const target = new URL(baseUrl)
  const proxy = await startProxy(target.hostname, Number(target.port))
  const client = makeClient(proxy.url, password)
  const controller = new AbortController()
  let iter
  try {
    iter = once(client.event.subscribe({ signal: controller.signal }))
    const first = await withTimeout(iter.next(), 6000, 'server.connected')
    const connected = first.done !== true && first.value !== null && typeof first.value === 'object' && first.value.type === 'server.connected'
    record('A2', 'connected through proxy (server.connected)', connected, connected ? 'ok' : JSON.stringify(first.value))

    proxy.killAll()
    const closedAt = Date.now()
    let outcome
    try {
      const step = await withTimeout(iter.next(), 4000, 'next after server drop')
      outcome = step.done === true ? { kind: 'done' } : { kind: 'event', type: step.value && step.value.type }
    } catch (error) {
      outcome = { kind: 'rejected', name: error && error.name, reason: error && error.reason, message: error && error.message, afterMs: Date.now() - closedAt }
    }
    record('A2', 'server-side drop ends the AsyncIterable (no auto-reconnect)', outcome.kind === 'done' || outcome.kind === 'rejected', JSON.stringify(outcome))
    await sleep(1500)
    record('A2', 'no automatic reconnect after the drop', proxy.connections === 1, 'connections=' + proxy.connections)

    // Supervisor contract: a fresh subscribe() recovers.
    const controller2 = new AbortController()
    const recovered = once(client.event.subscribe({ signal: controller2.signal }))
    let recoveredOk = false
    let recoveredType
    try {
      const step = await withTimeout(recovered.next(), 6000, 'recovery server.connected')
      recoveredType = step.value && step.value.type
      recoveredOk = step.done !== true && recoveredType === 'server.connected'
    } catch (error) {
      recoveredType = 'rejected: ' + (error && error.message)
    } finally {
      controller2.abort()
    }
    record('A2', 'a fresh subscribe() after the drop recovers', recoveredOk, 'type=' + recoveredType + ' connections=' + proxy.connections)
    REPORT.A2 = { outcome, connections: proxy.connections, recovery: recoveredType }
  } finally {
    controller.abort()
    await proxy.close()
  }
}

// ---------------------------------------------------------------------------
// A3 — backpressure: a slow consumer vs the SDK's per-subscriber queue
// ---------------------------------------------------------------------------
async function sectionBackpressure() {
  const EVENT_COUNT = 5000
  const fake = await startFakeServer(function (request, response) {
    if (request.url.indexOf('/api/event') !== 0) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{}')
      return
    }
    sseHead(response)
    let sent = 0
    function pump() {
      while (sent < EVENT_COUNT) {
        sent += 1
        const ok = response.write(frame({ id: 'e' + sent, created: sent, type: 'session.text.delta', data: { sessionID: 'ses_bp', delta: 'x' } }))
        if (!ok) {
          response.once('drain', pump)
          return
        }
      }
    }
    pump()
    const heartbeat = setInterval(function () { try { response.write(': heartbeat\n\n') } catch (error) {} }, 1000)
    response.on('close', function () { clearInterval(heartbeat) })
  })
  const client = makeClient(fake.url)
  const controller = new AbortController()
  try {
    const fastIter = once(client.event.subscribe({ signal: controller.signal }))
    const slowIter = once(client.event.subscribe({ signal: controller.signal }))
    let fastCount = 0
    let slowCount = 0
    let fastDone = false
    let slowError
    const fast = (async function () {
      while (fastCount < EVENT_COUNT) {
        const step = await fastIter.next()
        if (step.done === true) { fastDone = true; return }
        fastCount += 1
      }
    })().catch(function (error) { fastError = error })
    let fastError
    const slow = (async function () {
      while (true) {
        const step = await slowIter.next()
        if (step.done === true) return
        slowCount += 1
        if (slowCount === 1) await sleep(800) // fall far behind on purpose
      }
    })().catch(function (error) { slowError = error })
    await withTimeout(Promise.all([fast, slow]), 15000, 'backpressure run')
    record('A3', 'fast consumer keeps up', fastError === undefined && fastCount === EVENT_COUNT, 'fast=' + fastCount + ' error=' + (fastError && fastError.message))
    record('A3', 'slow consumer is stopped, not buffered forever', slowError !== undefined, 'slow=' + slowCount + ' error=' + (slowError && slowError.message))
    record('A3', 'slow-consumer overflow does not kill the shared stream for others', fastError === undefined && fastDone === false, 'fast=' + fastCount + ' fastDone=' + fastDone)
    REPORT.A3 = { eventCount: EVENT_COUNT, fastCount, fastError: fastError && fastError.message, slowCount, slowError: slowError && slowError.message, queueCapacityHint: /4096/.test(String(slowError && slowError.message)) }
  } finally {
    controller.abort()
    await fake.close()
  }
}

// ---------------------------------------------------------------------------
// A4 — frame / event size: what happens to an oversized single event?
// ---------------------------------------------------------------------------
async function sectionFrameSize() {
  const LIMIT = 16 * 1024 * 1024
  // (a) a single frame above the SDK's own ceiling
  const fakeOver = await startFakeServer(function (request, response) {
    if (request.url.indexOf('/api/event') !== 0) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{}')
      return
    }
    sseHead(response)
    const payload = { id: 'huge', created: 1, type: 'session.tool.success', data: { sessionID: 'ses_huge', id: 'call_huge', content: [{ type: 'text', text: 'x'.repeat(LIMIT + 1024) }] } }
    response.write(frame(payload))
  })
  const clientOver = makeClient(fakeOver.url)
  const controller = new AbortController()
  const heapBefore = process.memoryUsage().heapUsed
  let outcome
  try {
    const iter = once(clientOver.event.subscribe({ signal: controller.signal }))
    try {
      await withTimeout(iter.next(), 30000, 'oversized event')
      outcome = { kind: 'yielded' }
    } catch (error) {
      outcome = { kind: 'rejected', name: error && error.name, reason: error && error.reason, message: error && error.message }
    }
  } finally {
    controller.abort()
    await fakeOver.close()
  }
  const heapAfterOver = process.memoryUsage().heapUsed
  record('A4', 'a frame above the SDK ceiling fails the subscription (no OOM crash)', outcome.kind !== 'yielded', JSON.stringify(outcome) + ' heapDelta=' + Math.round((heapAfterOver - heapBefore) / 1024 / 1024) + 'MiB')
  REPORT.A4 = Object.assign(REPORT.A4 || {}, { oversized: outcome, heapDeltaMiB: Math.round((heapAfterOver - heapBefore) / 1024 / 1024) })

  // (b) a large-but-legal frame (~12 MiB) parses and is delivered
  const LEGAL = 12 * 1024 * 1024
  const fakeLegal = await startFakeServer(function (request, response) {
    if (request.url.indexOf('/api/event') !== 0) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{}')
      return
    }
    sseHead(response)
    const payload = { id: 'big', created: 1, type: 'session.tool.success', data: { sessionID: 'ses_big', id: 'call_big', content: [{ type: 'text', text: 'y'.repeat(LEGAL) }] } }
    response.write(frame(payload))
  })
  const clientLegal = makeClient(fakeLegal.url)
  const controller2 = new AbortController()
  const started = Date.now()
  const heapBeforeLegal = process.memoryUsage().heapUsed
  let legal
  try {
    const iter = once(clientLegal.event.subscribe({ signal: controller2.signal }))
    try {
      const step = await withTimeout(iter.next(), 30000, 'large legal event')
      legal = {
        kind: step.done === true ? 'done' : 'yielded',
        type: step.value && step.value.type,
        payloadBytes: step.value && step.value.data && step.value.data.content ? step.value.data.content[0].text.length : undefined,
        elapsedMs: Date.now() - started,
      }
    } catch (error) {
      legal = { kind: 'rejected', name: error && error.name, reason: error && error.reason, message: error && error.message, elapsedMs: Date.now() - started }
    }
  } finally {
    controller2.abort()
    await fakeLegal.close()
  }
  const heapAfterLegal = process.memoryUsage().heapUsed
  record('A4', 'a large-but-legal frame (12 MiB) is delivered', legal.kind === 'yielded', JSON.stringify(legal) + ' heapDelta=' + Math.round((heapAfterLegal - heapBeforeLegal) / 1024 / 1024) + 'MiB')
  REPORT.A4.legal = Object.assign({}, legal, { heapDeltaMiB: Math.round((heapAfterLegal - heapBeforeLegal) / 1024 / 1024) })
}

// ---------------------------------------------------------------------------
// A5 — abort: signal ends the iteration promptly, no unhandled rejection
// ---------------------------------------------------------------------------
async function sectionAbort() {
  const unhandled = []
  const onUnhandled = function (reason) { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  // Heartbeat-only stream: a pending next() never resolves on its own.
  const quiet = await startFakeServer(function (request, response) {
    if (request.url.indexOf('/api/event') !== 0) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{}')
      return
    }
    sseHead(response)
    const timer = setInterval(function () {
      try { response.write(': heartbeat\n\n') } catch (error) {}
    }, 40)
    response.on('close', function () { clearInterval(timer) })
  })
  // Event stream: used for the for-await abort.
  const noisy = await startFakeServer(function (request, response) {
    if (request.url.indexOf('/api/event') !== 0) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{}')
      return
    }
    sseHead(response)
    let sent = 0
    const timer = setInterval(function () {
      sent += 1
      try { response.write(frame({ id: 'a' + sent, created: sent, type: 'session.text.delta', data: { sessionID: 'ses_abort', delta: 'x' } })) } catch (error) {}
    }, 20)
    response.on('close', function () { clearInterval(timer) })
  })
  const quietClient = makeClient(quiet.url)
  const noisyClient = makeClient(noisy.url)
  try {
    // (a) abort while a next() is pending and no event is being produced
    const controllerA = new AbortController()
    const iterA = once(quietClient.event.subscribe({ signal: controllerA.signal }))
    const pendingNext = iterA.next()
    await sleep(250)
    const abortedAt = Date.now()
    controllerA.abort()
    let pendingOutcome
    try {
      const step = await withTimeout(pendingNext, 3000, 'pending next after abort')
      pendingOutcome = step.done === true ? 'done' : 'event:' + (step.value && step.value.type)
    } catch (error) {
      pendingOutcome = 'rejected: ' + (error && error.message)
    }
    const settleMs = Date.now() - abortedAt
    record('A5', 'abort settles a pending next() promptly', pendingOutcome === 'done' && settleMs < 1000, pendingOutcome + ' in ' + settleMs + 'ms')

    // (b) abort while inside for-await after receiving events
    const controllerB = new AbortController()
    let received = 0
    const consumer = (async function () {
      for await (const event of noisyClient.event.subscribe({ signal: controllerB.signal })) {
        received += 1
        if (received === 3) controllerB.abort()
        if (received > 100) break
      }
    })()
    await withTimeout(consumer, 5000, 'for-await after abort')
    record('A5', 'abort ends a for-await loop without throwing', received >= 3 && received <= 100, 'received=' + received)

    // (c) abort before the first next(): iteration must not start a connection
    const requestsBefore = quiet.requests.length
    const controllerC = new AbortController()
    controllerC.abort()
    const iterC = once(quietClient.event.subscribe({ signal: controllerC.signal }))
    const stepC = await withTimeout(iterC.next(), 1000, 'next on aborted signal')
    await sleep(150)
    record('A5', 'abort before first next() yields done immediately (no connection)', stepC.done === true && quiet.requests.length === requestsBefore, JSON.stringify(stepC) + ' newRequests=' + (quiet.requests.length - requestsBefore))

    record('A5', 'no unhandled rejections', unhandled.length === 0, unhandled.length === 0 ? 'ok' : unhandled.map(String).join(' | '))
    REPORT.A5 = { pendingOutcome, settleMs, received, unhandled: unhandled.map(String) }
  } finally {
    process.off('unhandledRejection', onUnhandled)
    await quiet.close()
    await noisy.close()
  }
}

// ---------------------------------------------------------------------------
// A6 — error mapping: what does the iterator throw for the failure modes the
// supervisor has to classify (401/403/404/HTML/transport/malformed frame)?
// ---------------------------------------------------------------------------
async function sectionErrorMapping() {
  async function attempt(handler, options) {
    const fake = await startFakeServer(handler)
    const log = []
    const client = makeClient(fake.url, '', instrumentFetch(log))
    const controller = new AbortController()
    if (options !== undefined && options.timeoutMs !== undefined) {
      setTimeout(function () { controller.abort() }, options.timeoutMs).unref()
    }
    const started = Date.now()
    let result
    try {
      const iter = once(client.event.subscribe({ signal: controller.signal }))
      const step = await withTimeout(iter.next(), options !== undefined && options.timeoutMs !== undefined ? 4000 : 4000, 'error mapping')
      result = { kind: step.done === true ? 'done' : 'event', type: step.value && step.value.type }
    } catch (error) {
      result = {
        kind: 'rejected',
        name: error && error.name,
        reason: error && error.reason,
        message: error && error.message,
        status: error && error.status,
        causeStatus: error && error.cause && typeof error.cause === 'object' ? error.cause.status : undefined,
        causeName: error && error.cause && typeof error.cause === 'object' ? error.cause.name : undefined,
        afterMs: Date.now() - started,
        sawResponse: log.length > 0 ? log[0].status : undefined,
        sawContentType: log.length > 0 ? log[0].contentType : undefined,
      }
    } finally {
      controller.abort()
      await fake.close()
    }
    return result
  }

  const cases = {
    unauthorized401: await attempt(function (request, response) {
      if (request.url.indexOf('/api/event') !== 0) { response.writeHead(404); response.end('{}'); return }
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ _tag: 'UnauthorizedError', message: 'Unauthorized' }))
    }),
    forbidden403: await attempt(function (request, response) {
      if (request.url.indexOf('/api/event') !== 0) { response.writeHead(404); response.end('{}'); return }
      response.writeHead(403, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ _tag: 'ForbiddenError', message: 'nope' }))
    }),
    notFound404: await attempt(function (request, response) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{}')
    }),
    html200: await attempt(function (request, response) {
      if (request.url.indexOf('/api/event') !== 0) { response.writeHead(404); response.end('{}'); return }
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<html></html>')
    }),
    malformedFrame: await attempt(function (request, response) {
      if (request.url.indexOf('/api/event') !== 0) { response.writeHead(404); response.end('{}'); return }
      sseHead(response)
      response.write('data: {not json}\n\n')
    }),
    blackholeNoHeaders: await attempt(function (request, response) {
      if (request.url.indexOf('/api/event') === 0) return // never answer
      response.writeHead(404); response.end('{}')
    }, { timeoutMs: 250 }),
  }
  record('A6', '401/403/404 are distinguishable via the fetch hook', cases.unauthorized401.sawResponse === 401 && cases.forbidden403.sawResponse === 403 && cases.notFound404.sawResponse === 404,
    '401=' + cases.unauthorized401.sawResponse + ' 403=' + cases.forbidden403.sawResponse + ' 404=' + cases.notFound404.sawResponse)
  record('A6', 'non-SSE 200 is a typed ClientError', cases.html200.kind === 'rejected' && cases.html200.reason === 'UnsupportedContentType', JSON.stringify(cases.html200))
  record('A6', 'malformed frame ends the subscription', cases.malformedFrame.kind === 'rejected', JSON.stringify(cases.malformedFrame))
  record('A6', 'abort while waiting for headers settles', cases.blackholeNoHeaders.kind !== 'event', JSON.stringify(cases.blackholeNoHeaders))
  REPORT.A6 = cases
}

// ---------------------------------------------------------------------------
// A7 — supervision contract (not an SDK behaviour): after a rejected iteration
// a *new* subscription must be able to start a fresh connection, including on
// the same client instance.
// ---------------------------------------------------------------------------

async function main() {
  if (!SIM_ONLY) {
    if (URL_ENV === '') {
      console.error('OPC_SPIKE_URL is required unless --sim-only is passed')
      process.exit(2)
    }
    if (PASSWORD === '') {
      console.error('OPC_SPIKE_PASSWORD is required for the real-server checks')
      process.exit(2)
    }
    if (!JSON_OUT) console.log('\n== real server: ' + URL_ENV + ' ==')
    await sectionRealFilters(URL_ENV, PASSWORD)
    await sectionRealDisconnect(URL_ENV, PASSWORD)
  }
  if (!JSON_OUT) console.log('\n== local protocol checks ==')
  await sectionBackpressure()
  await sectionFrameSize()
  await sectionAbort()
  await sectionErrorMapping()

  const failed = checks.filter(function (check) { return check.ok !== true })
  if (JSON_OUT) {
    console.log(JSON.stringify({ checks, report: REPORT, failed: failed.length }, null, 2))
  } else {
    console.log('\n' + (checks.length - failed.length) + '/' + checks.length + ' checks passed' + (failed.length === 0 ? '' : ' — ' + failed.length + ' failed'))
    console.log('REPORT ' + JSON.stringify(REPORT, null, 2))
  }
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch(function (error) {
  console.error('spike crashed:', error)
  process.exit(3)
})
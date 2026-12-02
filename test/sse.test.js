/**
 * Integration tests for the SSE consumer (lib/sse.js): version-specific
 * endpoints, Basic auth on the v2 stream, progress state and completion kinds.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createEventStream, recentParseFailures, PARSE_FAILURE_WINDOW_MS } from '../lib/sse.js'
import { normalizeServers } from '../lib/config.js'

const SES = 'ses_00000000000000000000000002'
const BASIC = 'Basic ' + Buffer.from('opencode:secret').toString('base64')

function startServer(handler) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      requests.push({ url: request.url, headers: request.headers })
      handler(request, response, requests)
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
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

function replyJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

function openSse(response) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  response.write(': heartbeat\n\n')
}

function writeEvent(response, payload) {
  response.write('data: ' + JSON.stringify(payload) + '\n\n')
}

function waitFor(predicate, timeoutMs) {
  const limit = timeoutMs === undefined ? 3000 : timeoutMs
  return new Promise(function (resolve, reject) {
    const startedAt = Date.now()
    const timer = setInterval(function () {
      let value
      try { value = predicate() } catch (error) { clearInterval(timer); reject(error); return }
      if (value) { clearInterval(timer); resolve(value); return }
      if (Date.now() - startedAt > limit) { clearInterval(timer); reject(new Error('timed out waiting for condition')) }
    }, 10)
  })
}

function makeServer(input) {
  const servers = normalizeServers([input])
  assert.equal(servers.length, 1)
  return servers[0]
}

function createStream() {
  return createEventStream({
    activeRuns: new Map(),
    handlePermission: function () {},
    handleQuestion: function () {},
  })
}

test('v2: subscribes /api/event and maps the execution/tool sequence to completion', async function () {
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      openSse(response)
      stream = response
      return
    }
    replyJson(response, 404, { _tag: 'NotFoundError' })
  })
  const events = createStream()
  const server = makeServer({ id: 'v2', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'open' && stream !== undefined })
    assert.equal(server.sse.target, '/api/event')

    const idle = new Promise(function (resolve) { events.subscribeIdle(server, SES, resolve) })
    writeEvent(stream, { id: 'e1', created: 1, type: 'session.tool.called', data: { sessionID: SES, id: 'call_1', name: 'bash', input: {} } })
    writeEvent(stream, { id: 'e2', created: 2, type: 'session.text.delta', data: { sessionID: SES, delta: 'hello ' } })
    writeEvent(stream, { id: 'e3', created: 3, type: 'session.tool.success', data: { sessionID: SES, id: 'call_1', name: 'bash', content: [{ type: 'text', text: 'hello world' }] } })
    writeEvent(stream, { id: 'e4', created: 4, type: 'session.execution.succeeded', data: { sessionID: SES } })

    assert.equal(await idle, 'succeeded')
    const progress = server.progress.get(SES)
    assert.equal(progress.status, 'idle')
    assert.equal(progress.tool, 'bash')
    assert.equal(progress.tail, 'hello world')
    const kinds = server.events.map(function (event) { return event.type })
    assert.ok(kinds.indexOf('tool.started') >= 0)
    assert.ok(kinds.indexOf('text.delta') >= 0)
    assert.ok(kinds.indexOf('tool.finished') >= 0)
    assert.ok(kinds.indexOf('run.finished') >= 0)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('v2: probes /api/info, subscribes /api/event with Basic auth, completes on execution.succeeded', async function () {
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      replyJson(response, 200, { version: '2.3.0', pid: 1, urls: [], paths: { tmp: '/tmp' } })
      return
    }
    if (request.url === '/api/event') {
      openSse(response)
      stream = response
      return
    }
    replyJson(response, 404, { _tag: 'NotFoundError' })
  })
  const events = createStream()
  const server = makeServer({ id: 'v2', url: fake.url, password: 'secret' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'open' && stream !== undefined })
    assert.equal(server.sse.version, '2')
    assert.equal(server.sse.target, '/api/event')
    const probe = fake.requests.find(function (request) { return request.url === '/api/info' })
    const eventRequest = fake.requests.find(function (request) { return request.url === '/api/event' })
    assert.equal(probe.headers.authorization, BASIC)
    assert.equal(eventRequest.headers.authorization, BASIC)
    // The old transport sent this explicitly; the generated descriptor does not.
    assert.equal(eventRequest.headers.accept, 'text/event-stream')

    const idle = new Promise(function (resolve) { events.subscribeIdle(server, SES, resolve) })
    writeEvent(stream, { id: 'evt_1', created: 1, type: 'session.execution.started', data: { sessionID: SES } })
    writeEvent(stream, { id: 'evt_2', created: 2, type: 'session.text.delta', data: { sessionID: SES, assistantMessageID: 'msg_1', ordinal: 0, delta: 'PONG' } })
    writeEvent(stream, { id: 'evt_3', created: 3, type: 'session.tool.called', data: { sessionID: SES, assistantMessageID: 'msg_1', id: 'call_1', name: 'shell', input: { command: 'echo x' }, executed: false } })
    writeEvent(stream, { id: 'evt_4', created: 4, type: 'session.tool.success', data: { sessionID: SES, assistantMessageID: 'msg_1', id: 'call_1', content: [{ type: 'text', text: 'HELLO\n' }], metadata: { exit: 0 }, executed: false } })
    // Forward compatibility: an unknown event must not stop the stream or crash.
    writeEvent(stream, { id: 'evt_5', created: 5, type: 'session.future.event', data: { sessionID: SES } })
    writeEvent(stream, { id: 'evt_6', created: 6, type: 'session.execution.succeeded', data: { sessionID: SES } })

    assert.equal(await idle, 'succeeded')
    const progress = server.progress.get(SES)
    assert.equal(progress.status, 'idle')
    assert.equal(progress.tool, 'shell')
    assert.equal(progress.tail, 'HELLO\n')
    const kinds = server.events.map(function (event) { return event.type })
    assert.ok(kinds.indexOf('run.started') >= 0)
    assert.ok(kinds.indexOf('tool.finished') >= 0)
    assert.ok(kinds.indexOf('unknown') >= 0)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('v2: session.idle is not completion; execution.failed completes as failed', async function () {
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      replyJson(response, 200, { version: '2.3.0' })
      return
    }
    if (request.url === '/api/event') {
      openSse(response)
      stream = response
      return
    }
    replyJson(response, 404, {})
  })
  const events = createStream()
  const server = makeServer({ id: 'v2-failed', url: fake.url, password: 'secret', apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'open' && stream !== undefined })
    const kinds = []
    events.subscribeIdle(server, SES, function (kind) { kinds.push(kind) })

    writeEvent(stream, { id: 'evt_1', created: 1, type: 'session.idle', data: { sessionID: SES } })
    writeEvent(stream, { id: 'evt_2', created: 2, type: 'session.status', data: { sessionID: SES, status: { type: 'idle' } } })
    await new Promise(function (resolve) { setTimeout(resolve, 60) })
    assert.deepEqual(kinds, [], 'v2 session.idle/session.status must not complete a run')

    writeEvent(stream, { id: 'evt_3', created: 3, type: 'session.execution.failed', data: { sessionID: SES, error: { type: 'unknown', message: 'boom' } } })
    await waitFor(function () { return kinds.length > 0 })
    assert.deepEqual(kinds, ['failed'])
    assert.equal(server.progress.get(SES).status, 'error')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('v2: execution.interrupted completes as interrupted', async function () {
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      replyJson(response, 200, { version: '2.3.0' })
      return
    }
    if (request.url === '/api/event') {
      openSse(response)
      stream = response
      return
    }
    replyJson(response, 404, {})
  })
  const events = createStream()
  const server = makeServer({ id: 'v2-interrupted', url: fake.url, password: 'secret', apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'open' && stream !== undefined })
    const idle = new Promise(function (resolve) { events.subscribeIdle(server, SES, resolve) })
    writeEvent(stream, { id: 'evt_1', created: 1, type: 'session.execution.interrupted', data: { sessionID: SES, reason: 'user' } })
    assert.equal(await idle, 'interrupted')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})
test('v2: backfills running progress when the stream opens mid-run', async function () {
  const fake = await startServer(function (request, response, requests) {
    if (request.url === '/api/event') {
      openSse(response)
      return
    }
    if (request.url.indexOf('/api/session/active') === 0) {
      replyJson(response, 200, { data: { [SES]: { type: 'running' } } })
      return
    }
    if (request.url.indexOf('/api/session/' + SES + '/message') === 0) {
      replyJson(response, 200, {
        data: [{
          type: 'assistant',
          time: { created: 1000 },
          content: [{ type: 'tool', id: 'call_backfill', name: 'shell', state: { status: 'running' }, time: { created: 1100, ran: 1200 } }],
        }],
        cursor: {},
      })
      return
    }
    replyJson(response, 404, {})
  })
  const events = createStream()
  const server = makeServer({ id: 'v2', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    const progress = await waitFor(function () { return server.progress instanceof Map ? server.progress.get(SES) : undefined }, 5000)
    assert.equal(progress.status, 'tool')
    assert.equal(progress.tool, 'shell')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('v2: permission and form events reach the interaction bridge', async function () {
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      replyJson(response, 200, { version: '2.3.0' })
      return
    }
    if (request.url === '/api/event') {
      openSse(response)
      stream = response
      return
    }
    replyJson(response, 404, {})
  })
  const seen = []
  const events = createEventStream({
    activeRuns: new Map(),
    handlePermission: function (server, run, data) { seen.push({ kind: 'permission', data: data }) },
    handleQuestion: function (server, run, data) { seen.push({ kind: 'question', data: data }) },
  })
  const server = makeServer({ id: 'v2-bridge', url: fake.url, password: 'secret', apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'open' && stream !== undefined })
    writeEvent(stream, {
      id: 'evt_1', created: 1, type: 'permission.asked',
      data: { id: 'per_1', sessionID: SES, action: 'read', resources: ['a.txt'] },
    })
    writeEvent(stream, {
      id: 'evt_2', created: 2, type: 'form.created',
      data: { form: { id: 'frm_1', sessionID: SES, title: 'Questions', fields: [{ key: 'q0', type: 'string' }] } },
    })
    await waitFor(function () { return seen.length === 2 })
    assert.equal(seen[0].kind, 'permission')
    assert.equal(seen[0].data.action, 'read')
    assert.equal(seen[1].kind, 'question')
    assert.equal(seen[1].data.form.id, 'frm_1')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('v2: session.deleted forgets the row and drops the cached listing', async function () {
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  observation.observeIdentity('v2', { id: 'ses_x', title: 'deleted meanwhile' })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      openSse(response)
      writeEvent(response, { id: 'e1', created: 1, type: 'session.deleted', data: { sessionID: 'ses_x' } })
      return
    }
    replyJson(response, 404, {})
  })
  try {
    const server = makeServer({ id: 'v2', url: fake.url, apiVersion: '2' })
    // A cached listing still containing this session would re-add the row on the
    // next refresh; the deletion must invalidate it.
    server.snapshot = { at: Date.now(), value: { projects: [] } }
    const stream = createEventStream({
      activeRuns: new Map(),
      handlePermission: function () {},
      handleQuestion: function () {},
      onEvent: function (subject, event) { observation.observeEvent(subject.id, event) },
    })
    const dispose = stream.subscribeEvents(server)
    await waitFor(function () {
      return observation.rows().length === 0 && server.snapshot === undefined && server.snapshotEpoch === 1
    }, 4000)
    dispose()
  } finally {
    await fake.close()
  }
})

test('v2: session.archived/session.unarchived drop the listing snapshots and the archived caches', async function () {
  // P2-7: 2.4.2 announces archive transitions on the stream, but the consumer only
  // knew session.deleted — an unarchive stayed invisible for up to the 10 s
  // snapshot TTL (and the archive count / truncated-board scan for up to 300 s/60 s).
  for (const type of ['session.archived', 'session.unarchived']) {
    const fake = await startServer(function (request, response) {
      if (request.url === '/api/event') {
        openSse(response)
        writeEvent(response, { id: 'e1', created: 1, type: type, data: { sessionID: 'ses_x' } })
        return
      }
      replyJson(response, 404, {})
    })
    try {
      const server = makeServer({ id: 'v2', url: fake.url, apiVersion: '2' })
      server.snapshot = { at: Date.now(), value: { projects: [] } }
      server.visibleSnapshot = { at: Date.now(), value: { projects: [] } }
      server.archivedCache = { at: Date.now(), value: { supported: true, count: 3 } }
      server.archivedScanAt = Date.now()
      server.archivedScanIds = ['ses_old']
      const dispose = createStream().subscribeEvents(server)
      await waitFor(function () {
        return server.snapshot === undefined && server.visibleSnapshot === undefined
          && server.archivedCache === undefined && server.archivedScanAt === undefined && server.archivedScanIds === undefined
      }, 4000)
      assert.equal(server.snapshotEpoch, 1, type + ': the snapshot invalidator ran')
      dispose()
    } finally {
      await fake.close()
    }
  }
})

test('v2: onEvent feeds the observation registry before the state switch', async function () {
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      openSse(response)
      writeEvent(response, { id: 'e1', created: 1, type: 'permission.asked', data: { id: 'perm_9', sessionID: 'ses_x', action: 'bash', resources: ['git push'] } })
      return
    }
    replyJson(response, 404, {})
  })
  try {
    const stream = createEventStream({
      activeRuns: new Map(),
      handlePermission: function () {},
      handleQuestion: function () {},
      onEvent: function (server, event) { observation.observeEvent(server.id, event) },
    })
    const dispose = stream.subscribeEvents(makeServer({ id: 'v2', url: fake.url, apiVersion: '2' }))
    const waiting = await waitFor(function () {
      const board = observation.board()
      return board.needsMe.length > 0 ? board.needsMe[0] : undefined
    })
    assert.equal(waiting.status, 'waiting-permission')
    assert.equal(waiting.sessionId, 'ses_x')
    assert.match(waiting.pending.detail, /push/)
    dispose()
  } finally {
    await fake.close()
  }
})

// --- SSE health ------------------------------------------------------------
// Regression: the board used to render `connects > 1` as a permanent yellow
// "reconnected Nx" warning. These tests pin the new model: only the current
// state (or a recent recovery) is a warning, short-lived 200s are failures, and
// an auth rejection ends in `failed` instead of retrying forever.

function healthStream(health) {
  return createEventStream({
    activeRuns: new Map(),
    handlePermission: function () {},
    handleQuestion: function () {},
    health: health,
  })
}

test('health: a 200 that closes immediately is a failure, not a reconnect', async function () {
  let connections = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      connections += 1
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('')
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 40, backoffMs: 10, maxAttempts: 3, recentReconnectMs: 1000 })
  const server = makeServer({ id: 'flap', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'failed' }, 4000)
    assert.equal(server.sse.connects, 0, 'short-lived opens must never count as healthy connects')
    assert.equal(connections, 3, 'one open per attempt, then the cap stops it')
    assert.equal(server.sse.lastErrorCode, 'gave-up')
    assert.match(server.sse.lastError, /gave up/)
    assert.equal(server.sse.reconnectAt, undefined, 'no recovery means no "just reconnected" hint')
    assert.ok(typeof server.sse.failedAt === 'number')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('health: a rejected event stream ends in failed instead of retrying forever', async function () {
  let connections = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      connections += 1
      replyJson(response, 401, { error: 'unauthorized' })
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 40, backoffMs: 10 })
  const server = makeServer({ id: 'denied', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'failed' }, 3000)
    assert.equal(server.sse.lastErrorCode, 'unauthorized')
    assert.match(server.sse.lastError, /HTTP 401/)
    assert.equal(connections, 1, 'a 401 cannot be fixed by retrying the same request')
    assert.equal(server.sse.connects, 0)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('health: a long-lived stream reconnects and only keeps a short recovery hint', async function () {
  let stream
  let opens = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      opens += 1
      openSse(response)
      stream = response
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 30, backoffMs: 10, recentReconnectMs: 60 })
  const server = makeServer({ id: 'stable', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.connects === 1 }, 3000)
    assert.equal(server.sse.state, 'open')
    assert.equal(server.sse.reconnectAt, undefined, 'the first healthy open is not a reconnection')

    // Server restart / proxy idle timeout: a long-lived stream ends normally.
    stream.end()
    await waitFor(function () { return opens === 2 && server.sse.connects === 2 }, 3000)
    assert.equal(server.sse.state, 'open')
    assert.equal(server.sse.attempts, 0, 'a normal close is not a failure streak')
    assert.ok(typeof server.sse.reconnectAt === 'number')
    assert.ok(server.sse.recentReconnectUntil > Date.now())

    // The "just reconnected" hint expires on its own (no lifetime badge).
    await new Promise(function (resolve) { setTimeout(resolve, 80) })
    assert.ok(Date.now() > server.sse.recentReconnectUntil)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('health: manual retry recovers a failed stream and marks the recovery', async function () {
  let reject = true
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      if (reject) {
        replyJson(response, 401, { error: 'unauthorized' })
        return
      }
      openSse(response)
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 30, backoffMs: 10, recentReconnectMs: 1000 })
  const server = makeServer({ id: 'retry', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'failed' }, 3000)
    reject = false
    server.sse.retry()
    // The chip must not drop back to "connecting" while the re-probe runs.
    assert.equal(server.sse.state, 'reconnecting')
    await waitFor(function () { return server.sse.state === 'open' && server.sse.connects === 1 }, 3000)
    assert.equal(server.sse.failedAt, undefined)
    assert.ok(typeof server.sse.reconnectAt === 'number', 'retry after failure is a recovery')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})


test('health: a failed version probe keeps backing off instead of failing the stream', async function () {
  let probes = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      probes += 1
      // First probes fail like a server that is still starting; then it is up.
      if (probes <= 2) { replyJson(response, 503, {}); return }
      replyJson(response, 200, { version: '2.4.2' })
      return
    }
    if (request.url === '/api/event') {
      openSse(response)
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 30, backoffMs: 10, maxAttempts: 5, idleTimeoutMs: 1000, connectTimeoutMs: 500 })
  const server = makeServer({ id: 'probe-flap', url: fake.url, password: 'secret' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'open' && server.sse.connects === 1 }, 4000)
    assert.ok(probes >= 3, 'the probe was retried, not cached as v1')
    assert.equal(server.sse.failedAt, undefined, 'a transient probe failure must not be terminal')
    assert.equal(server.sse.attempts, 0, 'a healthy open clears the failure streak')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('health: retry during the version probe is refused instead of opening a second stream', async function () {
  let probes = 0
  let opens = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      probes += 1
      const delay = probes === 1 ? 200 : 0
      setTimeout(function () { replyJson(response, 200, { version: '2.4.2' }) }, delay)
      return
    }
    if (request.url === '/api/event') {
      opens += 1
      openSse(response)
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 30, backoffMs: 10, idleTimeoutMs: 1000, connectTimeoutMs: 500 })
  const server = makeServer({ id: 'probe-busy', url: fake.url, password: 'secret' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.phase === 'probing' }, 1000)
    assert.equal(server.sse.retry(), false, 'an in-flight probe must not be duplicated')
    await waitFor(function () { return server.sse.state === 'open' }, 3000)
    assert.equal(probes, 1)
    assert.equal(opens, 1)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('health: a double retry cannot leave two event streams open', async function () {
  let opens = 0
  let active = 0
  let rejectNext = true
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      if (rejectNext) { replyJson(response, 401, {}); return }
      opens += 1
      active += 1
      openSse(response)
      response.on('close', function () { active -= 1 })
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 30, backoffMs: 10, idleTimeoutMs: 1000, connectTimeoutMs: 500 })
  const server = makeServer({ id: 'double-retry', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'failed' }, 2000)
    rejectNext = false
    assert.equal(server.sse.retry(), true)
    // The first retry is already probing/opening; the second click must be a no-op.
    assert.equal(server.sse.retry(), false)
    await waitFor(function () { return server.sse.state === 'open' }, 3000)
    assert.equal(opens, 1, 'one click, one stream')
    assert.equal(active, 1)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('health: a server that accepts but never sends headers times out instead of hanging', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') return // accept the socket, never answer
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 30, backoffMs: 10, maxAttempts: 3, connectTimeoutMs: 80, idleTimeoutMs: 1000 })
  const server = makeServer({ id: 'blackhole', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.lastErrorCode === 'connect-timeout' }, 2000)
    assert.equal(server.sse.connects, 0)
    assert.match(server.sse.lastError, /did not answer/)
    await waitFor(function () { return server.sse.state === 'failed' }, 3000)
    assert.match(server.sse.lastError, /gave up/)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('health: a half-open stream is detected by the heartbeat watchdog', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      openSse(response) // one heartbeat, then silence (sleep / NAT drop)
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 20, backoffMs: 10, maxAttempts: 5, idleTimeoutMs: 120, connectTimeoutMs: 500 })
  const server = makeServer({ id: 'half-open', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.connects === 1 }, 2000)
    await waitFor(function () { return server.sse.lastErrorCode === 'idle-timeout' }, 3000)
    assert.ok(server.sse.attempts > 0, 'the watchdog starts a failure streak')
    assert.match(server.sse.lastError, /no heartbeat/)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('v2: CR-only framing (SSE spec) parses the same events as LF', async function () {
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      replyJson(response, 200, { version: '2.3.0', pid: 1, urls: [], paths: { tmp: '/tmp' } })
      return
    }
    if (request.url === '/api/event') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      response.write(': heartbeat\r\r')
      stream = response
      return
    }
    replyJson(response, 404, { _tag: 'NotFoundError' })
  })
  const events = createStream()
  const server = makeServer({ id: 'cr', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'open' && stream !== undefined })
    const idle = new Promise(function (resolve) { events.subscribeIdle(server, SES, resolve) })
    const succeeded = { id: 'evt_cr', created: 1, type: 'session.execution.succeeded', data: { sessionID: SES } }
    stream.write('data: ' + JSON.stringify(succeeded) + '\r\r')
    assert.equal(await idle, 'succeeded')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('v2: CRLF and mixed line endings frame the same events as LF', async function () {
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      replyJson(response, 200, { version: '2.3.0', pid: 1, urls: [], paths: { tmp: '/tmp' } })
      return
    }
    if (request.url === '/api/event') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      // The CRLF heartbeat also flushes the headers, so the stream can open.
      response.write(': heartbeat\r\n\r\n')
      stream = response
      return
    }
    replyJson(response, 404, { _tag: 'NotFoundError' })
  })
  const events = createStream()
  const server = makeServer({ id: 'crlf', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'open' && stream !== undefined })
    const idle = new Promise(function (resolve) { events.subscribeIdle(server, SES, resolve) })
    // CRLF ping, then a CRLF data frame: the old `indexOf('\n\n')` never matched
    // this stream and every event was silently dropped.
    stream.write(': heartbeat\r\n\r\n')
    const succeeded = { id: 'evt_crlf', created: 1, type: 'session.execution.succeeded', data: { sessionID: SES } }
    stream.write('data: ' + JSON.stringify(succeeded) + '\r\n\r\n')
    assert.equal(await idle, 'succeeded')
    assert.equal(server.progress.get(SES).status, 'idle')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('health: an oversized frame is dropped without killing the stream', async function () {
  let stream
  let eventRequests = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      eventRequests += 1
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      if (eventRequests === 1) {
        response.write(': heartbeat\n\n')
        // A frame larger than the (test-narrowed) ceiling, without its blank
        // line yet: the parser drops it and keeps skipping until the real frame
        // end, instead of tearing the whole stream down for every session.
        response.write('data: ' + 'x'.repeat(64 * 1024 + 32))
        stream = response
      } else {
        response.write(': heartbeat\n\n')
      }
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 20, backoffMs: 10, maxAttempts: 3, connectTimeoutMs: 500, maxBufferBytes: 32 * 1024 })
  const server = makeServer({ id: 'flood', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'open' && server.sse.droppedFrames === 1 }, 4000)
    assert.equal(server.sse.state, 'open', 'dropping a frame must not close the stream')
    assert.equal(eventRequests, 1, 'no reconnect was needed')

    // The oversized frame's own terminator ends the skip; the next event parses.
    const idle = new Promise(function (resolve) { events.subscribeIdle(server, SES, resolve) })
    stream.write('\n\n')
    writeEvent(stream, { id: 'evt_after', created: 2, type: 'session.execution.succeeded', data: { sessionID: SES } })
    assert.equal(await idle, 'succeeded')
    assert.equal(server.sse.droppedFrames, 1, 'the following frame is not dropped')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('v2: session.step.ended accumulates tokens and cost on the server', async function () {
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      openSse(response)
      stream = response
      return
    }
    replyJson(response, 404, { _tag: 'NotFoundError' })
  })
  const events = createStream()
  const server = makeServer({ id: 'v2-usage', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'open' && stream !== undefined })

    // Progress ticks must never count as steps (each streamed delta used to).
    writeEvent(stream, { id: 'p1', created: 1, type: 'session.step.started', data: { sessionID: SES } })
    writeEvent(stream, { id: 'p2', created: 2, type: 'session.step.first-token', data: { sessionID: SES } })
    writeEvent(stream, { id: 'p3', created: 3, type: 'session.step.streamed', data: { sessionID: SES } })
    writeEvent(stream, { id: 'p4', created: 4, type: 'session.step.streamed', data: { sessionID: SES } })
    writeEvent(stream, { id: 'u1', created: 5, type: 'session.step.ended', data: { sessionID: SES, finish: 'stop', tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 1 } }, cost: 0.25 } })
    writeEvent(stream, { id: 'u2', created: 6, type: 'session.step.ended', data: { sessionID: SES, finish: 'stop', tokens: { input: 50, output: 10 }, cost: 0.5 } })

    await waitFor(function () { return server.usageBySession !== undefined && (server.usageBySession.get(SES) || {}).steps === 2 })
    const usage = server.usageBySession.get(SES)
    assert.equal(usage.steps, 2, 'first-token / streamed ticks must not count as steps')
    assert.equal(usage.tokens.input, 150)
    assert.equal(usage.tokens.output, 30)
    assert.equal(usage.tokens.reasoning, 5)
    assert.equal(usage.tokens.cacheRead, 30)
    assert.equal(usage.tokens.cacheWrite, 1)
    assert.equal(usage.cost, 0.75)
    assert.equal(server.usageBySession.has('_unknown'), false, 'no unsessioned bucket was created')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('v2: the idle listener receives the execution.failed payload', async function () {
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      openSse(response)
      stream = response
      return
    }
    replyJson(response, 404, { _tag: 'NotFoundError' })
  })
  const events = createStream()
  const server = makeServer({ id: 'v2-idle-payload', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'open' && stream !== undefined })
    const seen = new Promise(function (resolve) { events.subscribeIdle(server, SES, function (kind, data) { resolve({ kind: kind, data: data }) }) })
    writeEvent(stream, { id: 'f1', created: 1, type: 'session.execution.failed', data: { sessionID: SES, error: { name: 'ProviderAuthError', message: 'invalid api key', data: { code: 'provider_auth' } } } })
    const outcome = await seen
    assert.equal(outcome.kind, 'failed')
    assert.equal(outcome.data.error.name, 'ProviderAuthError')
    assert.equal(outcome.data.error.data.code, 'provider_auth')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('health: a skip in progress is reset on reconnect (first new frame survives)', async function () {
  let connections = 0
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      connections += 1
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      if (connections === 1) {
        response.write(': heartbeat\n\n')
        // Oversized frame, then the connection dies before its blank line: the
        // parser is left in skip mode when the stream reconnects.
        response.write('data: ' + 'x'.repeat(64 * 1024))
        setTimeout(function () { response.destroy() }, 20)
        return
      }
      // Deliberately no heartbeat: the first bytes of the new stream are the
      // event itself, which is exactly the frame the stale skip state ate.
      stream = response
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 20, backoffMs: 10, maxAttempts: 3, connectTimeoutMs: 500, maxBufferBytes: 32 * 1024 })
  const server = makeServer({ id: 'skip-reconnect', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return connections >= 2 && stream !== undefined }, 4000)
    assert.equal(server.sse.skipping, false, 'skip state must not survive a reconnect')
    const idle = new Promise(function (resolve) { events.subscribeIdle(server, SES, resolve) })
    writeEvent(stream, { id: 'evt_reconnect', created: 3, type: 'session.execution.succeeded', data: { sessionID: SES } })
    const received = await Promise.race([
      idle,
      new Promise(function (_, reject) {
        const timer = setTimeout(function () { reject(new Error('the first frame of the new stream was swallowed')) }, 3000)
        timer.unref()
      }),
    ])
    assert.equal(received, 'succeeded', 'the first frame of the new stream must not be swallowed')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

// --- SDK Phase 2 (client.event.subscribe) supervisor -------------------------
// The wire is parsed by @opencode/client since 2.1.0; these pin the contract
// the plugin still owns: classify the iterator outcome, reconnect, dispose and
// keep the frame guard. See docs/plans/2026-12-01-sdk-phase2-event-subscribe-spike.md.

test('sdk: an event-stream error reconnects and restores the healthy state', async function () {
  let opens = 0
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      opens += 1
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      response.write(': heartbeat\n\n')
      if (opens === 1) {
        // The SDK iteration rejects (transport error); the supervisor must treat
        // a short-lived attempt as a failure streak and reconnect.
        setTimeout(function () { response.destroy() }, 15)
        return
      }
      stream = response
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 60, backoffMs: 10, idleTimeoutMs: 1000, connectTimeoutMs: 500 })
  const server = makeServer({ id: 'sdk-recover', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'open' && server.sse.connects === 1 }, 4000)
    assert.equal(opens, 2, 'one failed attempt, then a fresh subscribe')
    assert.equal(server.sse.attempts, 0, 'a healthy open clears the failure streak')
    assert.equal(server.sse.lastErrorCode, undefined, 'the recovery clears the last error')
    assert.ok(stream !== undefined)
    const idle = new Promise(function (resolve) { events.subscribeIdle(server, SES, resolve) })
    writeEvent(stream, { id: 'evt_after_recover', created: 1, type: 'session.execution.succeeded', data: { sessionID: SES } })
    assert.equal(await idle, 'succeeded')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('sdk: dispose cancels a scheduled reconnect and never opens a second stream', async function () {
  let opens = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      opens += 1
      // A 200 that ends before it can be trusted: the supervisor schedules a retry.
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      response.end('')
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 500, backoffMs: 40, maxAttempts: 10 })
  const server = makeServer({ id: 'sdk-dispose-retry', url: fake.url, apiVersion: '2' })
  try {
    const dispose = events.subscribeEvents(server)
    await waitFor(function () { return opens === 1 && server.sse.state === 'reconnecting' }, 3000)
    dispose()
    await new Promise(function (resolve) { setTimeout(resolve, 120) })
    assert.equal(opens, 1, 'the pending retry timer was cleared by dispose')
  } finally {
    await fake.close()
  }
})

test('sdk: dispose closes the live event connection', async function () {
  let opens = 0
  let active = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      opens += 1
      active += 1
      openSse(response)
      response.on('close', function () { active -= 1 })
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 20, backoffMs: 10, idleTimeoutMs: 1000, connectTimeoutMs: 500 })
  const server = makeServer({ id: 'sdk-dispose-open', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.connects === 1 && active === 1 }, 3000)
    dispose()
    await waitFor(function () { return active === 0 }, 2000)
    await new Promise(function (resolve) { setTimeout(resolve, 80) })
    assert.equal(opens, 1, 'dispose must not allow a reconnect')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('sdk: an HTTP 403 event stream ends in failed (unauthorized)', async function () {
  let opens = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      opens += 1
      replyJson(response, 403, { _tag: 'ForbiddenError', message: 'nope' })
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 40, backoffMs: 10 })
  const server = makeServer({ id: 'sdk-forbidden', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'failed' }, 3000)
    assert.equal(server.sse.lastErrorCode, 'unauthorized')
    assert.match(server.sse.lastError, /HTTP 403/)
    assert.equal(opens, 1, 'an auth rejection cannot be fixed by retrying')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('sdk: a non-SSE 200 is retried and recovers', async function () {
  let opens = 0
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      opens += 1
      if (opens === 1) {
        // Wrong port / proxy answering with an HTML page.
        response.writeHead(200, { 'content-type': 'text/html' })
        response.end('<html></html>')
        return
      }
      openSse(response)
      stream = response
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 30, backoffMs: 300, idleTimeoutMs: 1000, connectTimeoutMs: 500 })
  const server = makeServer({ id: 'sdk-html', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.lastErrorCode === 'bad-content-type' }, 3000)
    assert.equal(server.sse.connects, 0, 'a non-SSE 200 must never count as a healthy open')
    assert.equal(server.sse.state, 'reconnecting')
    await waitFor(function () { return server.sse.state === 'open' && server.sse.connects === 1 && stream !== undefined }, 4000)
    assert.ok(opens >= 2, 'the non-SSE answer was retried, not accepted')
    assert.equal(server.sse.lastErrorCode, undefined)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('sdk: a complete oversized frame is dropped without entering skip mode', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      // Heartbeat + one complete oversized frame + a valid event in a single
      // write, so the guard sees the oversized frame terminated in one chunk:
      // it must be dropped whole (no skip state) and the stream must continue.
      const succeeded = { id: 'evt_after_big', created: 2, type: 'session.execution.succeeded', data: { sessionID: SES } }
      response.write(': heartbeat\n\n' + 'data: ' + 'x'.repeat(2048) + '\n\n' + 'data: ' + JSON.stringify(succeeded) + '\n\n')
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 20, backoffMs: 10, maxAttempts: 3, connectTimeoutMs: 500, maxBufferBytes: 512 })
  const server = makeServer({ id: 'sdk-oversized', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    const idle = new Promise(function (resolve) { events.subscribeIdle(server, SES, resolve) })
    assert.equal(await idle, 'succeeded', 'the frame after the dropped one still arrives')
    assert.equal(server.sse.droppedFrames, 1)
    assert.equal(server.sse.skipping, false, 'a complete dropped frame must not set the skip state')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('sdk: a 200 without content-type is bad-content-type and recovers', async function () {
  let opens = 0
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      opens += 1
      if (opens === 1) {
        // No content-type header at all (old/odd proxy): same branch as HTML.
        response.writeHead(200)
        response.end('')
        return
      }
      openSse(response)
      stream = response
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 30, backoffMs: 300, idleTimeoutMs: 1000, connectTimeoutMs: 500 })
  const server = makeServer({ id: 'sdk-no-content-type', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.lastErrorCode === 'bad-content-type' }, 3000)
    assert.match(server.sse.lastError, /no content-type instead of text\/event-stream/)
    assert.equal(server.sse.connects, 0, 'a header-less 200 must never count as a healthy open')
    await waitFor(function () { return server.sse.state === 'open' && server.sse.connects === 1 && stream !== undefined }, 4000)
    assert.equal(server.sse.lastErrorCode, undefined)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('sdk: a 3xx redirect is not followed and backs off instead of failing', async function () {
  let opens = 0
  let redirectTarget = 0
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      opens += 1
      if (opens === 1) {
        // A cross-origin/proxy redirect that would land on a 401 if followed.
        response.writeHead(302, { location: '/api/event-auth-required' })
        response.end('')
        return
      }
      openSse(response)
      stream = response
      return
    }
    if (request.url === '/api/event-auth-required') {
      redirectTarget += 1
      replyJson(response, 401, { _tag: 'UnauthorizedError', message: 'Unauthorized' })
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 30, backoffMs: 150, idleTimeoutMs: 1000, connectTimeoutMs: 500 })
  const server = makeServer({ id: 'sdk-redirect', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    // The raw 3xx must be classified as a transient http-3xx (the old transport
    // did the same), never followed into the 401 → terminal "unauthorized".
    await waitFor(function () { return server.sse.lastErrorCode === 'http-302' }, 3000)
    assert.equal(redirectTarget, 0, 'the redirect target must not be requested')
    assert.notEqual(server.sse.state, 'failed')
    await waitFor(function () { return server.sse.state === 'open' && server.sse.connects === 1 && stream !== undefined }, 4000)
    assert.equal(redirectTarget, 0)
    assert.equal(server.sse.lastErrorCode, undefined)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('sdk: a near-limit frame followed by a small frame is not rejected by the SDK buffer cap', async function () {
  // Regression for the multi-frame enqueue bug: the SDK parser checks its read
  // buffer (>16 MiB) before splitting frames. Joining a near-limit frame and a
  // small one into one chunk exceeded that cap and killed the whole subscription
  // (without even counting a dropped frame). One enqueue per frame fixes it.
  const CAP = 16 * 1024 * 1024
  const bigPrefix = JSON.stringify({ id: 'evt_big', created: 1, type: 'session.text.delta', data: { sessionID: SES, delta: '' } })
  // Make the frame one small trailing frame away from the cap: a single chunk
  // holding both is over it, each frame alone is not.
  const padding = 'x'.repeat(CAP - 12 - bigPrefix.length)
  const big = { id: 'evt_big', created: 1, type: 'session.text.delta', data: { sessionID: SES, delta: padding } }
  const small = { id: 'evt_small', created: 2, type: 'session.execution.succeeded', data: { sessionID: SES } }
  let eventRequests = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      eventRequests += 1
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      response.write('data: ' + JSON.stringify(big) + '\n\ndata: ' + JSON.stringify(small) + '\n\n')
      return
    }
    replyJson(response, 404, {})
  })
  const events = createStream()
  const server = makeServer({ id: 'sdk-near-limit', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () {
      return (server.events || []).some(function (event) { return event.wireType === 'session.execution.succeeded' })
    }, 30000)
    assert.equal(eventRequests, 1, 'the stream must not reconnect: both frames arrived on the first connection')
    assert.equal(server.sse.state, 'open')
    assert.equal(server.sse.droppedFrames === undefined ? 0 : server.sse.droppedFrames, 0, 'neither frame is oversized on its own')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('sdk: a malformed frame reconnects instead of being silently skipped', async function () {
  let opens = 0
  let stream
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      opens += 1
      openSse(response)
      if (opens === 1) {
        // The SDK parser (not the plugin) owns JSON decoding; a corrupt frame
        // ends the iteration, so the supervisor reconnects with a fresh stream.
        response.write('data: {not json}\n\n')
        return
      }
      stream = response
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 20, backoffMs: 10, idleTimeoutMs: 1000, connectTimeoutMs: 500 })
  const server = makeServer({ id: 'sdk-malformed', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return opens >= 2 && stream !== undefined && server.sse.state === 'open' }, 4000)
    const idle = new Promise(function (resolve) { events.subscribeIdle(server, SES, resolve) })
    writeEvent(stream, { id: 'evt_after_parse', created: 3, type: 'session.execution.succeeded', data: { sessionID: SES } })
    assert.equal(await idle, 'succeeded')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})


test('sdk: a 404 event stream ends in failed (not-found)', async function () {
  let opens = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      opens += 1
      replyJson(response, 404, { _tag: 'NotFoundError' })
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 40, backoffMs: 10 })
  const server = makeServer({ id: 'sdk-not-found', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'failed' }, 3000)
    assert.equal(server.sse.lastErrorCode, 'not-found')
    assert.match(server.sse.lastError, /HTTP 404/)
    assert.equal(opens, 1, 'a missing endpoint cannot be fixed by retrying')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('sdk: a transport failure keeps the real cause code in the diagnostic', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      response.write(': heartbeat\n\n')
      setTimeout(function () { response.destroy() }, 25)
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 500, backoffMs: 10, maxAttempts: 2 })
  const server = makeServer({ id: 'sdk-transport-code', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return typeof server.sse.lastErrorCode === 'string' }, 3000)
    // The previous transport reported the socket code (e.g. ECONNRESET); the SDK
    // only exposes its class name `Transport`, so the cause chain is consulted.
    assert.notEqual(server.sse.lastErrorCode, 'Transport')
    assert.match(server.sse.lastErrorCode, /UND_ERR_SOCKET|ECONNRESET|EPIPE/)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('health: heartbeats inside the idle window keep a quiet stream open', async function () {
  let opens = 0
  let heartbeats = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      opens += 1
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      const timer = setInterval(function () {
        heartbeats += 1
        try { response.write(': heartbeat\n\n') } catch (error) {}
      }, 50)
      response.on('close', function () { clearInterval(timer) })
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 20, backoffMs: 10, idleTimeoutMs: 150, maxAttempts: 3 })
  const server = makeServer({ id: 'sdk-heartbeat', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.connects === 1 }, 3000)
    // More than two idle windows: a watchdog that keys off *events* instead of
    // keepalive chunks would have killed this stream already.
    await new Promise(function (resolve) { setTimeout(resolve, 340) })
    assert.equal(server.sse.state, 'open')
    assert.equal(server.sse.connects, 1)
    assert.equal(server.sse.attempts, 0)
    assert.equal(server.sse.lastErrorCode, undefined)
    assert.equal(opens, 1, 'heartbeats must not be mistaken for silence')
    assert.ok(heartbeats >= 5, 'the stream kept receiving heartbeats')
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('sdk: repeated malformed frames on healthy streams eventually stop retrying', async function () {
  let opens = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/event') {
      opens += 1
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      response.write(': heartbeat\n\n')
      // The stream is healthy past shortLivedMs before the corrupt frame arrives,
      // so the generic attempt streak is cleared — only the parse-failure
      // counter can still bound this loop.
      setTimeout(function () {
        try { response.write('data: {not json}\n\n') } catch (error) {}
      }, 50)
      return
    }
    replyJson(response, 404, {})
  })
  const events = healthStream({ shortLivedMs: 20, backoffMs: 10, idleTimeoutMs: 1000, maxAttempts: 3 })
  const server = makeServer({ id: 'sdk-parse-bounded', url: fake.url, apiVersion: '2' })
  let dispose
  try {
    dispose = events.subscribeEvents(server)
    await waitFor(function () { return server.sse.state === 'failed' }, 5000)
    assert.equal(server.sse.lastErrorCode, 'gave-up')
    assert.match(server.sse.lastError, /parse errors \(MalformedResponse\)/)
    assert.equal(server.sse.parseFailures, 3)
    assert.equal(opens, 3)
  } finally {
    if (dispose !== undefined) dispose()
    await fake.close()
  }
})

test('parse failure counts live in a sliding window instead of accumulating for the stream lifetime', function () {
  const now = Date.now()
  // Two corrupt frames now and one an hour ago: only the recent two count.
  const state = { parseFailureTimes: [now - 3600000, now - 5000, now], parseFailureWindowMs: PARSE_FAILURE_WINDOW_MS }
  assert.equal(recentParseFailures(state, now), 2)
  // A long healthy period ages the old failures out without needing an event.
  assert.equal(recentParseFailures(state, now + PARSE_FAILURE_WINDOW_MS + 1), 0)
  // Legacy/malformed state does not throw and reports no false failures.
  assert.equal(recentParseFailures({}, now), 0)
  assert.equal(recentParseFailures(null, now), 0)
})

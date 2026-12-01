/**
 * Read-marker path: dsh must not invent unread state. OpenCode keeps it on the
 * session (`time.idle` / `time.viewed`), so "looked at" is just its own
 * `POST /session/{id}/view {idle}` — asserted here against a fake v2 server.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { createObservation } from '../lib/observation.js'
import { createRoutes } from '../lib/routes.js'
import { summarizeSession, markSessionViewed, markSessionSeen } from '../lib/sessions.js'

function startServer(routes) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const path = request.url.split('?')[0]
      let body = ''
      request.on('data', function (chunk) { body += chunk })
      request.on('end', function () {
        requests.push({ method: request.method, path: path, body: body })
        const handler = routes[path]
        const result = handler === undefined ? {} : handler(request, body)
        const status = result !== null && typeof result === 'object' && typeof result.__status === 'number' ? result.__status : (handler === undefined ? 404 : 200)
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(status === 204 ? '' : JSON.stringify(result))
      })
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        views: function () { return requests.filter(function (item) { return item.path.indexOf('/view') !== -1 }) },
        close: function () { return new Promise(function (done) { server.close(done) }) },
      })
    })
  })
}

const IDLE = 1_760_000_000_000

function boardStub(observation) {
  return {
    observedById: function () { return new Map() },
    refreshAll: function () { return Promise.resolve() },
    snapshot: function (options) { return observation.board(options) },
    serverInfo: function () { return undefined },
  }
}

test('POST /seen marks the session viewed on the remote with the row idle', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.3.0' } },
    '/api/session/ses_1/view': function () { return { __status: 204 } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])
    const observation = createObservation()
    observation.observeIdentity('server-b', { id: 'ses_1', busyAt: IDLE - 5000, idleAt: IDLE, viewedAt: IDLE - 90000 })
    // Watch it run, then stop: that edge is what arms the reminder.
    observation.observeRunning('server-b', new Set(['ses_1']), true)
    observation.observeRunning('server-b', new Set(), true)
    const routes = createRoutes({ servers: servers, delegate: {}, observation: observation, board: boardStub(observation) })
    const seen = routes.find(function (route) { return route.path === '/api/opencode-client/seen' })

    // The row is in the unseen partition before the call.
    assert.equal(observation.board().unseen.length, 1)

    const response = await seen.fetch({ url: '/api/opencode-client/seen', json: function () { return Promise.resolve({ server: 'server-b', session: 'ses_1' }) } })
    const payload = await response.json()
    assert.equal(payload.ok, true)
    assert.equal(payload.supported, true)
    assert.equal(payload.idle, IDLE, 'the idle comes from the observed row, not the clock')
    assert.equal(fake.views().length, 1)
    assert.equal(fake.views()[0].method, 'POST')
    assert.equal(fake.views()[0].path, '/api/session/ses_1/view')
    assert.deepEqual(JSON.parse(fake.views()[0].body), { idle: IDLE })
  } finally {
    await fake.close()
  }
})

test('POST /seen prefers an explicit idle and refuses to guess one', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.3.0' } },
    '/api/session/ses_2/view': function () { return { __status: 204 } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])
    const observation = createObservation()
    const routes = createRoutes({ servers: servers, delegate: {}, observation: observation, board: boardStub(observation) })
    const seen = routes.find(function (route) { return route.path === '/api/opencode-client/seen' })

    const explicit = await seen.fetch({ url: '/api/opencode-client/seen', json: function () { return Promise.resolve({ server: 'server-b', session: 'ses_2', idle: 1234 }) } })
    assert.equal((await explicit.json()).ok, true)
    assert.deepEqual(JSON.parse(fake.views()[0].body), { idle: 1234 })

    // Unknown session and no idle: 400 and no remote write, never `Date.now()`
    // (which could run ahead of a live run and mark an in-flight turn read).
    const unknown = await seen.fetch({ url: '/api/opencode-client/seen', json: function () { return Promise.resolve({ server: 'server-b', session: 'ses_missing' }) } })
    assert.equal(unknown.status, 400)
    assert.match((await unknown.json()).error, /idle required/)
    assert.equal(fake.views().length, 1, 'no view request for the refused call')
  } finally {
    await fake.close()
  }
})

test("clicking a stale row's watermark does not clear a newer turn's local card", async function () {
  // The user clicks the unread dot of an old row while a newer turn has already
  // finished (the board row advanced): the stale `idle` they send must only mark
  // the remote up to that point and must not clear the newer turn's local card.
  const NEW_IDLE = IDLE + 60_000
  const fake = await startServer({
    '/api/info': function () { return { version: '2.3.0' } },
    '/api/session/ses_wm/view': function () { return { __status: 204 } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])
    const observation = createObservation()
    const arm = function (idleAt) {
      observation.observeIdentity('server-b', { id: 'ses_wm', busyAt: idleAt - 1000, idleAt: idleAt, viewedAt: idleAt - 90000 })
      observation.observeRunning('server-b', new Set(['ses_wm']), true)
      observation.observeRunning('server-b', new Set(), true)
    }
    arm(IDLE)
    assert.equal(observation.board().unseen.length, 1)
    // A newer turn finishes after the UI snapshot the click came from.
    arm(NEW_IDLE)
    assert.equal(observation.board().unseen.length, 1)

    const routes = createRoutes({ servers: servers, delegate: {}, observation: observation, board: boardStub(observation) })
    const seen = routes.find(function (route) { return route.path === '/api/opencode-client/seen' })
    const stale = await seen.fetch({ url: '/api/opencode-client/seen', json: function () { return Promise.resolve({ server: 'server-b', session: 'ses_wm', idle: IDLE }) } })
    assert.equal((await stale.json()).ok, true)
    assert.equal(fake.views().length, 1)
    assert.equal(observation.board().unseen.length, 1, 'the newer turn stays visible after a stale-watermark click')

    // The current row's watermark does clear it.
    const fresh = await seen.fetch({ url: '/api/opencode-client/seen', json: function () { return Promise.resolve({ server: 'server-b', session: 'ses_wm', idle: NEW_IDLE }) } })
    assert.equal((await fresh.json()).ok, true)
    assert.equal(observation.board().unseen.length, 0, 'the matching watermark clears the card')
  } finally {
    await fake.close()
  }
})

test('markSessionViewed reports v1 as unsupported without touching it', async function () {
  const fake = await startServer({ '/api/info': function () { return { version: '2.3.0' } } })
  try {
    // No password: the probe resolves v1, which this plugin now rejects.
    const server = normalizeServers([{ id: 'old', url: fake.url }])[0]
    const result = await markSessionViewed(server, 'ses_1', IDLE)
    assert.equal(result.supported, false)
    assert.equal(result.ok, false)
    assert.match(result.error, /OPENCODE_SERVER_PASSWORD|OpenCode 2/)
    assert.equal(fake.views().length, 0)
  } finally {
    await fake.close()
  }
})

test('summarizeSession carries busy/idle/viewed and outcome, and v1 simply lacks them', function () {
  const v2 = summarizeSession({
    id: 'ses_1',
    title: 't',
    outcome: 'succeeded',
    time: { created: 1, updated: 2, busy: 100, idle: 200, viewed: 50 },
  })
  assert.equal(v2.busyAt, 100)
  assert.equal(v2.idleAt, 200)
  assert.equal(v2.viewedAt, 50)
  assert.equal(v2.outcome, 'succeeded')
  // v1 sessions only carry time.created/updated.
  const v1 = summarizeSession({ id: 'ses_old', time: { created: 1, updated: 2 } })
  assert.equal(v1.busyAt, undefined)
  assert.equal(v1.idleAt, undefined)
  assert.equal(v1.viewedAt, undefined)
})
test('markSessionSeen pushes the captured idle watermark as the read marker', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.3.0' } },
    '/api/session/ses_seen/view': function () { return { __status: 204 } },
  })
  try {
    const server = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])[0]
    const result = await markSessionSeen(server, 'ses_seen', IDLE)
    assert.deepEqual(result, { supported: true, ok: true, idle: IDLE })
    assert.equal(fake.views().length, 1)
    // The body carries the watermark the wait captured: a wall clock is *later*
    // than `time.idle`, and upstream treats `input.idle > time.idle` as a no-op.
    assert.deepEqual(JSON.parse(fake.views()[0].body), { idle: IDLE })
    // The helper never re-reads the session: a newer idle after the wait lock is
    // released must not be marked by this (fire-and-forget) write.
    assert.equal(fake.requests.filter(function (item) { return item.path === '/api/session/ses_seen' }).length, 0)
  } finally {
    await fake.close()
  }
})

test('markSessionSeen honours autoSeenDelegations: false without touching the server', async function () {
  const fake = await startServer({ '/api/info': function () { return { version: '2.3.0' } } })
  try {
    const server = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw', autoSeenDelegations: false }])[0]
    const result = await markSessionSeen(server, 'ses_seen', IDLE)
    assert.deepEqual(result, { supported: true, ok: false, skipped: 'disabled' })
    assert.equal(fake.requests.length, 0, 'the opt-out skips the view write')
  } finally {
    await fake.close()
  }
})

test('markSessionSeen refuses to guess when there is no observed watermark', async function () {
  const fake = await startServer({ '/api/info': function () { return { version: '2.3.0' } } })
  try {
    const server = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])[0]
    const result = await markSessionSeen(server, 'ses_seen', undefined)
    assert.deepEqual(result, { supported: true, ok: false, skipped: 'unobserved' })
    assert.equal(fake.requests.length, 0, 'no view without an observed watermark')
  } finally {
    await fake.close()
  }
})

test('markSessionSeen resolves a failed marker write instead of rejecting', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.3.0' } },
    '/api/session/ses_gone/view': function () { return { __status: 404, _tag: 'SessionNotFoundError', message: 'not found' } },
  })
  try {
    const server = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])[0]
    const result = await markSessionSeen(server, 'ses_gone', IDLE)
    assert.equal(result.ok, false)
    assert.equal(typeof result.error, 'string')
    assert.equal(result.idle, IDLE)
  } finally {
    await fake.close()
  }
})

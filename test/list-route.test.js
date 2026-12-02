/**
 * `GET /api/opencode-client/list` is part of the 1.x compatibility promise, so
 * it stays after the 2.1.0 HTTP trim (the other tool-mirror routes are gone).
 * This pins the route-level response shape the promise covers: per-server
 * health/version, running count, active tool and sessions grouped by directory.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { createObservation } from '../lib/observation.js'
import { createRoutes } from '../lib/routes.js'

const SESSION = {
  id: 'ses_1',
  projectID: 'p1',
  title: 'demo session',
  time: { created: 100, updated: 200 },
  location: { directory: '/work' },
}

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

function startFake() {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const url = new URL(request.url, 'http://localhost')
      requests.push({ method: request.method, path: url.pathname, search: url.search })
      if (url.pathname === '/api/info') return json(response, 200, { version: '2.3.0' })
      if (url.pathname === '/api/project') return json(response, 200, [{ id: 'p1', canonical: '/work' }])
      if (url.pathname === '/api/session') return json(response, 200, { data: [SESSION], cursor: { next: null } })
      if (url.pathname === '/api/session/active') return json(response, 200, { data: { ses_9: { type: 'running' } } })
      json(response, 404, { _tag: 'NotFoundError' })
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

test('GET /list returns per-server health, running count and grouped sessions', async function () {
  const fake = await startFake()
  try {
    const servers = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])
    const observation = createObservation()
    const routes = createRoutes({
      servers: servers,
      observation: observation,
      board: { observedById: function () { return new Map() } },
    })
    const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/list' })
    assert.ok(route !== undefined, 'the /list route is registered')

    const response = await route.fetch({ url: '/api/opencode-client/list' })
    assert.equal(response.status, 200)
    const payload = await response.json()

    assert.equal(payload.servers.length, 1)
    const row = payload.servers[0]
    assert.equal(row.id, 'server-b')
    assert.equal(row.url, fake.url)
    assert.equal(row.state, 'online')
    assert.equal(row.version, '2.3.0')
    assert.equal(row.live, false, 'no SSE stream is registered in this fixture')
    assert.equal(row.running, 1, 'the active session makes the server count as running')
    assert.equal(row.activeTool, null, 'no SSE progress entry means no active tool')
    assert.equal(row.projects.length, 1)
    assert.equal(row.projects[0].worktree, '/work', 'sessions are grouped by location.directory')
    assert.equal(row.projects[0].sessions[0].id, 'ses_1')
    assert.equal(row.projects[0].sessions[0].status, 'unknown', 'unobserved rows are reported as unknown')
    // `/list` is a human-facing session browser: its default view must ask for
    // the server-side archived filter (2.4.2 includes archived rows when the
    // parameter is omitted), and the server row says whether it was applied.
    assert.equal(row.archivedFilter, 'applied')
    assert.equal(row.truncated, false, 'a complete default view says so with the additive field')
    const sessionRequests = fake.requests.filter(function (request) { return request.path === '/api/session' })
    assert.equal(sessionRequests.length, 1)
    assert.match(sessionRequests[0].search, /archived=false/, 'the /list request pins the default-visible filter')
  } finally {
    await fake.close()
  }
})
/**
 * Fake OpenCode 2 server that clamps the default-visible listing to `pageSize`
 * rows per page (a 2.4.x build/proxy that ignores `limit=500`) and pages by
 * numeric offset: the `/list` view aggregates cursor pages, so a clamped page
 * size must not end it at the first short page.
 */
function startClampedFake(total, pageSize) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const url = new URL(request.url, 'http://localhost')
      requests.push({ method: request.method, path: url.pathname, search: url.search })
      if (url.pathname === '/api/info') return json(response, 200, { version: '2.4.2' })
      if (url.pathname === '/api/project') return json(response, 200, [{ id: 'p1', canonical: '/work' }])
      if (url.pathname === '/api/session') {
        const cursor = url.searchParams.get('cursor')
        const start = cursor === null ? 0 : Number(cursor.slice('offset-'.length))
        const count = Math.max(0, Math.min(total, start + pageSize) - start)
        const data = []
        for (let index = 0; index < count; index += 1) {
          const global = start + index
          data.push({ id: 'ses_' + global, projectID: 'p1', title: 'session ' + global, time: { created: 1, updated: 10_000 - global }, location: { directory: '/work' } })
        }
        const end = start + data.length
        return json(response, 200, { data: data, cursor: { next: end < total ? 'offset-' + end : null } })
      }
      if (url.pathname === '/api/session/active') return json(response, 200, { data: {} })
      json(response, 404, { _tag: 'NotFoundError' })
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

test('GET /list says truncated when a clamped short page continues but the cap cuts the view', async function () {
  // Additive `servers[].truncated` (1.x shape unchanged): without it a caller
  // cannot tell a complete project tree from the 1500-row aggregation cap, and
  // the pre-tail short-page bug made the cut look complete.
  const fake = await startClampedFake(2000, 200)
  try {
    const servers = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])
    const routes = createRoutes({
      servers: servers,
      observation: createObservation(),
      board: { observedById: function () { return new Map() } },
    })
    const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/list' })
    const response = await route.fetch({ url: '/api/opencode-client/list' })
    assert.equal(response.status, 200)
    const payload = await response.json()
    const row = payload.servers[0]
    assert.equal(row.truncated, true, 'the additive field reports the cut instead of looking complete')
    assert.equal(row.projects[0].sessions.length, 1500, 'the clamped 200-row pages are still aggregated up to the row cap')
    const sessionRequests = fake.requests.filter(function (request) { return request.path === '/api/session' })
    assert.equal(sessionRequests.length, 8, 'three 500-row pages worth of clamped 200-row pages: ' + sessionRequests.length)
  } finally {
    await fake.close()
  }
})

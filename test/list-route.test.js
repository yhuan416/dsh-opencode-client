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
    const sessionRequests = fake.requests.filter(function (request) { return request.path === '/api/session' })
    assert.equal(sessionRequests.length, 1)
    assert.match(sessionRequests[0].search, /archived=false/, 'the /list request pins the default-visible filter')
  } finally {
    await fake.close()
  }
})
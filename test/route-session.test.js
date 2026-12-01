/**
 * `POST /api/opencode-client/session` must hand external callers a web-UI url
 * in the shape OpenCode 2's router accepts (`/server/<base64url(base)>/session/<id>`).
 * The v1 shape (`/session/<id>`) throws "Unrecognised route!" in the browser, so
 * the response field is pinned here at the route boundary.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { createRoutes } from '../lib/routes.js'
import { serverKey } from '../lib/links.js'

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

function startFake() {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const chunks = []
      request.on('data', function (chunk) { chunks.push(chunk) })
      request.on('end', function () {
        const url = new URL(request.url, 'http://localhost')
        requests.push({ method: request.method, path: url.pathname })
        if (url.pathname === '/api/info') return json(response, 200, { version: '2.4.2' })
        if (url.pathname === '/api/session' && request.method === 'POST') {
          return json(response, 200, { data: { id: 'ses_new', location: { directory: '/work' } } })
        }
        json(response, 404, { _tag: 'NotFoundError' })
      })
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

test('POST /session returns a v2 web sessionUrl, not the v1 shape', async function () {
  const fake = await startFake()
  try {
    const servers = normalizeServers([{ id: 'n100', url: fake.url, password: 'secret' }])
    const routes = createRoutes({ servers: servers, delegate: function () {}, observation: {}, board: {}, config: {} })
    const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/session' })
    assert.ok(route !== undefined, 'the session route is registered')
    const response = await route.fetch({
      url: '/api/opencode-client/session',
      method: 'POST',
      json: function () { return Promise.resolve({ server: 'n100', title: '  titled session  ' }) },
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.session.id, 'ses_new')
    assert.equal(body.session.title, 'titled session', 'the title reaches the remote normalized')
    const base = fake.url.replace(/\/+$/, '')
    assert.equal(body.sessionUrl, base + '/server/' + serverKey(base) + '/session/ses_new')
    assert.notEqual(body.sessionUrl, base + '/session/ses_new', 'the v1 shape throws "Unrecognised route!"')
  } finally {
    await fake.close()
  }
})

test('POST /prompt rejects bad delivery / wait+queue before touching the remote', async function () {
  const servers = normalizeServers([{ id: 'n100', url: 'http://127.0.0.1:1', password: 'secret' }])
  const routes = createRoutes({ servers: servers, delegate: function () {}, observation: {}, board: {}, config: {} })
  const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/prompt' })
  assert.ok(route !== undefined, 'the prompt route is registered')
  function call(body) {
    return route.fetch({ url: '/api/opencode-client/prompt', method: 'POST', json: function () { return Promise.resolve(body) } })
  }

  let response = await call({ server: 'n100', session: 'ses_1', message: 'hi', delivery: 'steer!' })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /delivery must be "steer" or "queue"/)

  response = await call({ server: 'n100', session: 'ses_1', message: 'hi', delivery: 'queue', wait: true })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /cannot be combined with delivery="queue"/)

  response = await call({ server: 'n100', session: '', message: '' })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /server, session and message required/)
})

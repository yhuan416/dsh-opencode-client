/**
 * `POST /api/opencode-client/probe` must fail for a server the plugin cannot
 * actually use. It used to report `ok:true` for v1/HTML/missing-password
 * servers (and for a probe whose follow-up /info call failed), so "Test
 * connection" told the user everything was fine and every later call failed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { createRoutes } from '../lib/routes.js'

function startServer(handler) {
  return new Promise(function (resolve) {
    const server = http.createServer(function (request, response) {
      handler(request, response)
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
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

function makeProbe() {
  const routes = createRoutes({
    servers: [],
    delegate: function () {},
    observation: {},
    board: {},
    config: {},
    normalizeServers: normalizeServers,
  })
  const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/probe' })
  assert.ok(route !== undefined, 'the probe route exists')
  return route
}

function probe(route, body) {
  return route.fetch({ url: '/api/opencode-client/probe', method: 'POST', json: function () { return Promise.resolve(body) } })
    .then(function (response) { return response.json() })
}

test('probe: a v2 server reports connected', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ version: '2.4.2', pid: 1, urls: [] }))
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end('{}')
  })
  try {
    const result = await probe(makeProbe(), { url: fake.url, password: 'secret' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.apiVersion, '2')
    assert.equal(result.version, '2.4.2')
  } finally {
    await fake.close()
  }
})

test('probe: a missing password is a failure, not "connected" (no request is made)', async function () {
  const result = await probe(makeProbe(), { url: 'http://127.0.0.1:1' })
  assert.equal(result.ok, false)
  assert.match(String(result.error), /password/i)
})

test('probe: a v1-looking server is rejected instead of reported as connected', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{}')
      return
    }
    if (request.url === '/global/health') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ healthy: true, version: '1.18.10' }))
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end('{}')
  })
  try {
    const result = await probe(makeProbe(), { url: fake.url, password: 'secret' })
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.match(String(result.error), /requires OpenCode 2|v1|unsupported/i)
  } finally {
    await fake.close()
  }
})

test('probe: the version comes from the single SDK probe (no second /info request)', async function () {
  let infoCalls = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      infoCalls += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ version: '2.4.2', pid: 1, urls: [] }))
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end('{}')
  })
  try {
    const result = await probe(makeProbe(), { url: fake.url, password: 'secret' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.version, '2.4.2')
    // Phase 1 made the probe use @opencode/client's `server.info`; the route used
    // to repeat it over the hand-written transport just to read the version.
    assert.equal(infoCalls, 1, 'the version is carried by the probe result, not a second request')
  } finally {
    await fake.close()
  }
})

test('probe: a v2-looking answer that is not /info (HTML) is still a failure', async function () {
  const fake = await startServer(function (request, response) {
    // A v2 SPA answering the API URL with HTML: the SDK probe rejects it.
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<html></html>')
  })
  try {
    const result = await probe(makeProbe(), { url: fake.url, password: 'secret' })
    assert.equal(result.ok, false, JSON.stringify(result))
  } finally {
    await fake.close()
  }
})
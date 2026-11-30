/**
 * Route cancellation (#98 E2): a browser request that goes away must abort the
 * remote calls it started instead of letting the scan run to completion.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { collectStats } from '../lib/sessions.js'
import { createObservation } from '../lib/observation.js'
import { createBoard } from '../lib/board.js'

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

/** `/api/info` answers immediately; `hangPaths` never answer (the caller aborts). */
function startServer(hangPaths) {
  return new Promise(function (resolve) {
    const server = http.createServer(function (request, response) {
      const path = new URL(request.url, 'http://localhost').pathname
      request.resume()
      if (path === '/api/info') return json(response, 200, { version: '2.4.2' })
      if (hangPaths.indexOf(path) >= 0) return
      return json(response, 200, { data: [] })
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

function makeServer(fake) {
  const servers = normalizeServers([{ id: 'cancel', url: fake.url, password: 'secret', apiVersion: '2' }])
  assert.equal(servers.length, 1)
  return servers[0]
}

function abortSoon(controller, ms) {
  const timer = setTimeout(function () { controller.abort() }, ms)
  timer.unref()
  return timer
}

test('collectStats stops a hanging /session/stats when the caller aborts', async function () {
  const fake = await startServer(['/api/experimental/session/stats'])
  try {
    const server = makeServer(fake)
    const controller = new AbortController()
    const started = Date.now()
    abortSoon(controller, 30)
    const value = await collectStats(server, { from: 1, signal: controller.signal })
    assert.equal(value.supported, false)
    assert.match(String(value.error), /abort|aborted/i)
    assert.ok(Date.now() - started < 1000, 'the remote call must not outlive the request')
  } finally {
    await fake.close()
  }
})

test('board.refreshAll stops its scan when the request signal aborts', async function () {
  const fake = await startServer(['/api/project', '/api/session'])
  try {
    const servers = [makeServer(fake)]
    const observation = createObservation()
    const board = createBoard({ servers: servers, observation: observation })
    const controller = new AbortController()
    const started = Date.now()
    abortSoon(controller, 30)
    // The board keeps its last known state on a failed refresh (a stale board
    // beats a blank one), so the observable contract is "the scan stops now",
    // not "the route rejects".
    const result = await board.refreshAll({ signal: controller.signal })
    assert.ok(Array.isArray(result))
    assert.ok(Date.now() - started < 1000, 'the board scan must stop with the request')
  } finally {
    await fake.close()
  }
})

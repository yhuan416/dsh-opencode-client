/**
 * Route cancellation (#98 E2): a browser request that goes away must abort the
 * remote calls it started instead of letting the scan run to completion.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { collectServer, collectStats, collectPending, collectCostByDirectory } from '../lib/sessions.js'
import { createObservation } from '../lib/observation.js'
import { createBoard } from '../lib/board.js'

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

/** `/api/info` answers immediately; `hangPaths` never answer (the caller aborts). */
function startServer(hangPaths, notFoundPaths, routes) {
  const missing = notFoundPaths === undefined ? [] : notFoundPaths
  const fixed = routes === undefined || routes === null ? {} : routes
  const requests = []
  return new Promise(function (resolve) {
    const server = http.createServer(function (request, response) {
      const path = new URL(request.url, 'http://localhost').pathname
      requests.push(path)
      request.resume()
      if (path === '/api/info') return json(response, 200, { version: '2.4.2' })
      if (Object.prototype.hasOwnProperty.call(fixed, path)) return json(response, 200, fixed[path])
      if (missing.indexOf(path) >= 0) return json(response, 404, { message: 'not found' })
      if (hangPaths.indexOf(path) >= 0) return
      return json(response, 200, { data: [] })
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

test('collectPending propagates an abort instead of reporting "unsupported"', async function () {
  const fake = await startServer(['/api/form', '/api/permission/request'])
  try {
    const server = makeServer(fake)
    const controller = new AbortController()
    abortSoon(controller, 30)
    await assert.rejects(
      collectPending(server, ['ses_1'], { signal: controller.signal }),
      function (error) { return /abort|aborted/i.test(String(error !== null && error.message !== undefined ? error.message : error)) },
    )
  } finally {
    await fake.close()
  }
})

test('an aborted board refresh keeps the pending "needs you" snapshot', async function () {
  // Listing/status/jobs answer immediately; only the pending lists hang, so the
  // abort lands while pending is being read.
  const fake = await startServer(['/api/form', '/api/permission/request'])
  try {
    const servers = [makeServer(fake)]
    const observation = createObservation()
    const entry = { sessionId: 'ses_old', kind: 'form', requestId: 'f1', detail: 'answer me', at: Date.now() }
    observation.observePendingSnapshot('cancel', [entry])
    const board = createBoard({ servers: servers, observation: observation })
    const controller = new AbortController()
    abortSoon(controller, 120)
    await board.refreshAll({ signal: controller.signal })
    const snapshot = observation.board({ idleLimit: 0 })
    assert.equal(
      snapshot.needsMe.some(function (row) { return row.sessionId === 'ses_old' }),
      true,
      'a cancelled refresh must not clear the pending snapshot',
    )
  } finally {
    await fake.close()
  }
})

test('collectPending per-session fallback honours the request signal', async function () {
  // Global pending endpoints are unsupported (404), so the per-session fallback
  // runs; those requests hang until the caller aborts.
  const fake = await startServer(['/api/session/ses_1/permission', '/api/session/ses_1/form'], ['/api/form', '/api/permission/request'])
  try {
    const server = makeServer(fake)
    const controller = new AbortController()
    abortSoon(controller, 50)
    await assert.rejects(
      collectPending(server, ['ses_1'], { signal: controller.signal }),
      function (error) { return /abort|aborted/i.test(String(error !== null && error.message !== undefined ? error.message : error)) },
    )
  } finally {
    await fake.close()
  }
})

test('directory attribution does not retry a read after the request was aborted', async function () {
  const now = Date.now()
  const fake = await startServer(['/api/session/ses_1/message'], [], {
    '/api/project': [{ id: 'p1', canonical: '/work' }],
    '/api/session': {
      data: [{ id: 'ses_1', projectID: 'p1', title: 'demo', cost: 5, time: { busy: now, updated: now }, location: { directory: '/work' } }],
      cursor: { next: null },
    },
  })
  try {
    const server = makeServer(fake)
    const controller = new AbortController()
    abortSoon(controller, 50)
    const result = await collectCostByDirectory(server, { from: now - 86400000, signal: controller.signal })
    assert.equal(result.total.partial, true)
    const reads = fake.requests.filter(function (path) { return path === '/api/session/ses_1/message' })
    assert.equal(reads.length, 1, 'the aborted read is not retried')
  } finally {
    await fake.close()
  }
})

/** Same fake as startServer, but every non-/api/info answer is delayed. */
function startSlowServer(delayMs, routes) {
  const requests = []
  return new Promise(function (resolve) {
    const server = http.createServer(function (request, response) {
      const path = new URL(request.url, 'http://localhost').pathname
      requests.push(path)
      request.resume()
      if (path === '/api/info') return json(response, 200, { version: '2.4.2' })
      const answer = routes[path] === undefined ? { data: [] } : routes[path]
      setTimeout(function () { try { json(response, 200, answer) } catch (error) {} }, delayMs)
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        close: function () {
          return new Promise(function (done) { server.closeAllConnections(); server.close(function () { done() }) })
        },
      })
    })
  })
}

test('single-flight: one collectServer caller aborting does not fail the concurrent caller', async function () {
  const fake = await startSlowServer(120, {
    '/api/project': [{ id: 'p1', canonical: '/work' }],
    '/api/session': { data: [{ id: 'ses_1', projectID: 'p1', title: 'demo', location: { directory: '/work' }, time: { updated: Date.now() } }] },
  })
  try {
    const server = makeServer(fake)
    const controller = new AbortController()
    const aborted = collectServer(server, { signal: controller.signal })
    const survivor = collectServer(server)
    abortSoon(controller, 30)
    await assert.rejects(aborted, function (error) { return /abort/i.test(String(error !== null && error.message !== undefined ? error.message : error)) })
    const value = await survivor
    assert.equal(value.state, 'online')
    assert.equal(value.projects[0].sessions[0].id, 'ses_1')
    // One shared fetch, not one aborted retry plus a fresh second round.
    assert.equal(fake.requests.filter(function (path) { return path === '/api/session' }).length, 1)
    assert.equal(fake.requests.filter(function (path) { return path === '/api/project' }).length, 1)
  } finally {
    await fake.close()
  }
})

test('single-flight: one collectStats caller aborting resolves its own sentinel but not the shared scan', async function () {
  const fake = await startSlowServer(120, {
    '/api/experimental/session/stats': { data: { sessions: 1, steps: 2, tokens: { input: 1, output: 2, reasoning: 0 }, cost: 0 } },
  })
  try {
    const server = makeServer(fake)
    const controller = new AbortController()
    const from = Date.now() - 86400000
    const aborted = collectStats(server, { from: from, signal: controller.signal })
    const survivor = collectStats(server, { from: from })
    abortSoon(controller, 30)
    const first = await aborted
    assert.equal(first.supported, false)
    assert.match(String(first.error), /abort/i)
    const second = await survivor
    assert.equal(second.supported, true, 'the surviving caller gets the real stats')
    assert.equal(fake.requests.filter(function (path) { return path === '/api/experimental/session/stats' }).length, 1, 'the shared scan runs once')
    // The aborted caller must not poison the cache for the next normal call.
    server.statsCache = new Map()
    const cached = await collectStats(server, { from: from })
    assert.equal(cached.supported, true)
  } finally {
    await fake.close()
  }
})

test('a caller whose signal is already aborted leaves no unhandled rejection and clears the single-flight slot', async function () {
  const fake = await startSlowServer(120, {
    '/api/project': [{ id: 'p1', canonical: '/work' }],
    '/api/session': { data: [] },
  })
  const unhandled = []
  const onUnhandled = function (reason) { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const server = makeServer(fake)
    const controller = new AbortController()
    controller.abort()
    const started = Date.now()
    await assert.rejects(
      collectServer(server, { signal: controller.signal }),
      function (error) { return /abort/i.test(String(error !== null && error.message !== undefined ? error.message : error)) },
    )
    // Let the aborted shared request settle before checking handlers/slots.
    await new Promise(function (resolve) { setTimeout(resolve, 300) })
    assert.equal(server.collecting, undefined, 'the single-flight slot is released')
    assert.equal(server.snapshot, undefined, 'an aborted scan is never cached')
    process.removeListener('unhandledRejection', onUnhandled)
    assert.equal(unhandled.length, 0, 'no unhandled rejection from the pre-aborted shared request')
    assert.ok(Date.now() - started < 1000, 'the aborted scan does not outlive the caller')
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
    await fake.close()
  }
})

test('a pre-aborted collectStats caller gets the sentinel, clears its slot, and caches nothing', async function () {
  const fake = await startSlowServer(120, {
    '/api/experimental/session/stats': { data: { sessions: 1 } },
  })
  const unhandled = []
  const onUnhandled = function (reason) { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const server = makeServer(fake)
    const controller = new AbortController()
    controller.abort()
    const value = await collectStats(server, { from: Date.now() - 86400000, signal: controller.signal })
    assert.equal(value.supported, false)
    assert.match(String(value.error), /abort/i)
    await new Promise(function (resolve) { setTimeout(resolve, 300) })
    assert.equal(server.statsInflight instanceof Map ? server.statsInflight.size : 0, 0, 'the single-flight slot is released')
    assert.equal(server.statsCache instanceof Map ? server.statsCache.size : 0, 0, 'an aborted scan is never cached')
    process.removeListener('unhandledRejection', onUnhandled)
    assert.equal(unhandled.length, 0, 'no unhandled rejection from the pre-aborted shared request')
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
    await fake.close()
  }
})

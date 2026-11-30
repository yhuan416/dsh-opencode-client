/**
 * Blocking delegation cancellation: giving up locally (timeout or a caller
 * cancel) must abort the remote turn and keep its session id in the error, so a
 * "opencode: timeout" never strands a run that keeps burning tokens.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { createDelegate } from '../lib/run.js'

function startServer(handlers) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const path = request.url.split('?')[0]
      requests.push({ method: request.method, path: path })
      const chunks = []
      request.on('data', function (chunk) { chunks.push(chunk) })
      request.on('end', function () {
        const handler = handlers[path]
        if (handler === undefined) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end('{"_tag":"NotFoundError"}')
          return
        }
        const value = handler(request)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(value))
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

function makeDelegate() {
  return createDelegate({ watchInteractions: function () {}, activeRuns: new Map(), subscribeIdle: function () { return function () {} } })
}

test('a cancelled blocking delegate aborts the remote turn and reports its session id', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session': function () { return { data: { id: 'ses_abort', title: 'delegate', location: { directory: '/tmp' } } } },
    '/api/session/ses_abort/prompt': function () { return { data: {} } },
    '/api/session/ses_abort/message': function () { return { data: [], cursor: { next: null } } },
    '/api/session/ses_abort/interrupt': function () { return { data: { interrupted: true } } },
  })
  const servers = normalizeServers([{ id: 'abort', url: fake.url, password: 'secret', apiVersion: '2' }])
  const server = servers[0]
  const controller = new AbortController()
  const timer = setTimeout(function () { controller.abort() }, 300)
  try {
    await assert.rejects(
      makeDelegate()(server, '/tmp', 'do something', undefined, { signal: controller.signal }),
      function (error) {
        assert.match(String(error.message), /remote session ses_abort, aborted/, 'the failure names the session it gave up on')
        return true
      },
    )
    const interrupted = fake.requests.filter(function (request) {
      return request.method === 'POST' && /\/interrupt$/.test(request.path)
    })
    assert.equal(interrupted.length >= 1, true, 'the remote turn was aborted: ' + JSON.stringify(fake.requests.map(function (item) { return item.method + ' ' + item.path })))
  } finally {
    clearTimeout(timer)
    await fake.close()
  }
})
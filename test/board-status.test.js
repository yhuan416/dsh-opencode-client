/**
 * Board liveness contract: a failed `/session/active` read is *unknown*, never
 * "nothing is running". The board must keep its previous running state instead
 * of flipping every live run to "finished, not looked at" on a transient 5xx.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { createObservation } from '../lib/observation.js'
import { createBoard } from '../lib/board.js'

/** Fake OpenCode v2 server; a handler may return `{ status, body }`. */
function startServer(handlers) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const path = request.url.split('?')[0]
      requests.push(path)
      const handler = handlers[path]
      if (handler === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end('{"_tag":"NotFoundError"}')
        return
      }
      const value = handler(request)
      const status = value !== null && typeof value === 'object' && typeof value.status === 'number' ? value.status : 200
      const body = status === 200 ? value : (value.body === undefined ? {} : value.body)
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(body))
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

test('a failed status read keeps the previous running state instead of reporting finished', async function () {
  let mode = 'busy'
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function () {
      return { data: [{ id: 'ses_run', title: 'run', directory: '/tmp', time: { updated: Date.now() - 1000 } }], cursor: { next: null } }
    },
    '/api/session/active': function () {
      if (mode === 'fail') return { status: 500, body: { error: 'boom' } }
      if (mode === 'empty') return { data: {} }
      return { data: { ses_run: { type: 'busy' } } }
    },
    '/api/permission/request': function () { return { data: [] } },
    '/api/form': function () { return { data: [] } },
  })
  const servers = normalizeServers([{ id: 'board-status', url: fake.url, password: 'secret' }])
  const server = servers[0]
  const observation = createObservation()
  const board = createBoard({ servers: servers, observation: observation })
  try {
    await board.refreshServer(server)
    let row = observation.rows(server.id).find(function (item) { return item.sessionId === 'ses_run' })
    assert.equal(row.status, 'running')
    assert.equal(board.snapshot().unseenCount, 0)

    // Transient 5xx on the liveness endpoint: unknown, not "finished".
    mode = 'fail'
    server.statusSnapshot = undefined
    server.snapshot = undefined
    await board.refreshServer(server)
    row = observation.rows(server.id).find(function (item) { return item.sessionId === 'ses_run' })
    assert.equal(row.status, 'running', 'running is preserved when the status read fails')
    assert.equal(board.snapshot().unseenCount, 0, 'a failed read must not create a false "finished, not looked at" row')

    // A successful empty answer is authoritative: now it really is idle.
    mode = 'empty'
    server.statusSnapshot = undefined
    await board.refreshServer(server)
    row = observation.rows(server.id).find(function (item) { return item.sessionId === 'ses_run' })
    assert.equal(row.status, 'idle', 'a successful empty status read is still authoritative')
  } finally {
    await fake.close()
  }
})
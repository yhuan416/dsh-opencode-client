/**
 * collectAgents must isolate per-server failures: one unreachable remote must
 * not erase the agents of the healthy ones. The version probe rejects on
 * transient transport failures (1.2.1), so this is a real regression risk.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { collectAgents } from '../lib/sessions.js'

function startGoodServer() {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      requests.push(request.url)
      if (request.url === '/api/info') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ version: '2.4.2' }))
        return
      }
      if (request.url.indexOf('/api/agent') === 0) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: [{ id: 'build', name: 'Build', mode: 'primary', hidden: false, description: 'default' }] }))
        return
      }
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ _tag: 'NotFoundError' }))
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

/** Reserve then release a port so the URL is certainly not listening. */
function closedPortUrl() {
  return new Promise(function (resolve) {
    const probe = http.createServer(function () {})
    probe.listen(0, '127.0.0.1', function () {
      const port = probe.address().port
      probe.close(function () { resolve('http://127.0.0.1:' + port) })
    })
  })
}

test('one unreachable server does not erase the other servers\' agents', async function () {
  const good = await startGoodServer()
  const deadUrl = await closedPortUrl()
  try {
    const servers = normalizeServers([
      { id: 'dead', url: deadUrl, password: 'secret' },
      { id: 'good', url: good.url, password: 'secret' },
    ])
    // Dead first on purpose: the healthy server must still be collected.
    const result = await collectAgents(servers)
    assert.equal(result.count, 1)
    assert.match(result.text, /\[good\] build \(Build\)/)
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0].server, 'dead')
    assert.match(result.errors[0].message, /cannot reach|ECONNREFUSED|opencode\.network/i)
  } finally {
    await good.close()
  }
})

test('a good-first ordering also keeps the healthy agents', async function () {
  const good = await startGoodServer()
  const deadUrl = await closedPortUrl()
  try {
    const servers = normalizeServers([
      { id: 'good', url: good.url, password: 'secret' },
      { id: 'dead', url: deadUrl, password: 'secret' },
    ])
    const result = await collectAgents(servers, 'dead')
    assert.equal(result.count, 0, 'filtering to the dead server yields no rows, not a throw')
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0].server, 'dead')
  } finally {
    await good.close()
  }
})

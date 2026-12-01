/**
 * 2.1.0 SDK Phase 1: the three low-risk OpenCode reads that used to be
 * hand-written HTTP calls now go through `@opencode/client`:
 *
 *  - version probe      `client.server.info()`            (`lib/http.js`)
 *  - usage attribution  `client.experimental.session.stats()` (`lib/sessions.js`)
 *  - active sessions    `client.session.active()`         (`lib/sessions.js`)
 *
 * The generated client unwraps the v2 envelopes itself, so these tests pin the
 * two things callers depend on: one request per read (paths/query unchanged)
 * and the normalized shape/failure behavior of the calling module.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { ensureApiVersion } from '../lib/http.js'
import { collectStats, collectStatus } from '../lib/sessions.js'

const BASIC = 'Basic ' + Buffer.from('opencode:secret').toString('base64')

function startFake(handlers) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const path = request.url.split('?')[0]
      requests.push({ url: request.url, headers: request.headers })
      const handler = handlers[path]
      if (handler === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end('{}')
        return
      }
      const payload = handler(request)
      response.writeHead(payload.status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(payload.body))
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        hits: function (needle) { return requests.filter(function (entry) { return entry.url.indexOf(needle) !== -1 }).length },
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

function serverOf(fake, id) {
  return normalizeServers([{ id: id === undefined ? 'server-b' : id, url: fake.url, password: 'secret' }])[0]
}

test('phase 1: the probe is one SDK server.info() call carrying Basic auth', async function () {
  const fake = await startFake({
    '/api/info': function () {
      return { status: 200, body: { version: '2.4.2', pid: 42, hostname: 'n100', urls: [], paths: { tmp: '/tmp' }, capabilities: {} } }
    },
  })
  try {
    const server = serverOf(fake, 'sdk-probe')
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '2')
    assert.equal(info.reason, 'probe-ok')
    assert.equal(info.detail, '2.4.2')
    assert.equal(fake.hits('/api/info'), 1)
    assert.equal(fake.requests[0].headers.authorization, BASIC)
    assert.equal(fake.requests[0].headers.accept, 'application/json', 'the probe asks for JSON like the hand-written transport did')
    // Cached: later calls reuse the probe instead of re-hitting /api/info.
    await ensureApiVersion(server)
    assert.equal(fake.hits('/api/info'), 1)
  } finally {
    await fake.close()
  }
})

test('phase 1: stats go through experimental.session.stats and keep the flat token shape', async function () {
  const fake = await startFake({
    '/api/info': function () { return { status: 200, body: { version: '2.4.2', pid: 1, urls: [] } } },
    '/api/experimental/session/stats': function () {
      return { status: 200, body: { data: {
        range: { from: 1000, to: 2000 },
        sessions: 3,
        subagents: 1,
        prompts: 4,
        steps: 9,
        tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 900, write: 10 } },
        cost: 1.5,
        tools: { mode: 'detail', totals: { calls: 2, succeeded: 2, failed: 0 }, usage: [{ name: 'read', calls: 2, succeeded: 2, failed: 0 }] },
        activeDays: 1,
        streak: 2,
        activity: [{ date: '2026-12-01', steps: 9 }],
        models: [],
      } } }
    },
  })
  try {
    const server = serverOf(fake, 'sdk-stats')
    const result = await collectStats(server, { from: 1000, to: 2000, tools: 'detail' })
    assert.equal(result.supported, true)
    assert.equal(result.sessions, 3)
    assert.equal(result.steps, 9)
    assert.deepEqual(result.tokens, { input: 100, output: 20, reasoning: 5, cacheRead: 900, cacheWrite: 10 }, 'tokens.cache flattened')
    assert.equal(result.cost, 1.5)
    assert.deepEqual(result.tools.usage.map(function (row) { return [row.name, row.calls] }), [['read', 2]])
    const statsCall = fake.requests.find(function (entry) { return entry.url.indexOf('/api/experimental/session/stats') === 0 })
    assert.ok(statsCall !== undefined, 'the generated client used the experimental path')
    assert.match(statsCall.url, /[?&]from=1000/)
    assert.match(statsCall.url, /[?&]to=2000/)
    assert.match(statsCall.url, /[?&]tools=detail/)
    assert.equal(statsCall.headers.authorization, BASIC)
  } finally {
    await fake.close()
  }
})

test('phase 1: active sessions go through session.active and never degrade a failure to empty', async function () {
  const healthy = await startFake({
    '/api/info': function () { return { status: 200, body: { version: '2.4.2', pid: 1, urls: [] } } },
    '/api/session/active': function () {
      return { status: 200, body: { data: { ses_running: { type: 'busy' }, ses_child: { type: 'busy' } } } }
    },
  })
  const broken = await startFake({
    '/api/info': function () { return { status: 200, body: { version: '2.4.2', pid: 1, urls: [] } } },
    '/api/session/active': function () { return { status: 500, body: { error: 'boom' } } },
  })
  try {
    const server = serverOf(healthy, 'sdk-active')
    const active = await collectStatus(server)
    assert.deepEqual(active, { ses_running: { type: 'busy' }, ses_child: { type: 'busy' } }, 'envelope unwrapped by the client, map preserved')
    // Cached briefly: a board refresh does not re-read every 5 s.
    await collectStatus(server)
    assert.equal(healthy.hits('/api/session/active'), 1)

    await assert.rejects(collectStatus(serverOf(broken, 'sdk-active-broken')), function (error) {
      // The shared SDK adapter maps generated-client failures to opencode.client;
      // what matters for the board is that the read rejects instead of looking
      // like "nothing is running".
      assert.equal(error.code, 'opencode.client')
      assert.match(error.message, /500/)
      return true
    })
  } finally {
    await healthy.close()
    await broken.close()
  }
})
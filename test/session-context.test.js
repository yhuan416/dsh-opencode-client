/**
 * `opencode_session_context`: the read-only model-context summary.
 *
 * The endpoint (`GET /api/session/{id}/context`, 2.4.2) returns the whole context
 * window — every user/assistant/tool message. The tool must only surface a
 * compact summary (counts, token sums, time range, a few ids) and never echo the
 * message bodies, so these tests assert both the normalized shape and that no
 * text/content leaks into the tool output.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { resetOcClients } from '../lib/oc-client.js'
import { OpenCodeError } from '../lib/http.js'
import { collectSessionContext, describeSessionContext, summarizeSessionContext } from '../lib/sessions.js'
import { registerTools } from '../lib/tools.js'

const CONTEXT = [
  { id: 'msg_u1', type: 'user', time: { created: 1000 }, text: 'the question body (must not be printed)' },
  {
    id: 'msg_a1', type: 'assistant', time: { created: 1100, completed: 1200 }, agent: 'build', model: { id: 'm1', providerID: 'p' },
    tokens: { input: 10000, output: 500, reasoning: 100, cache: { read: 200000, write: 0 } },
    cost: 0.5,
    content: [{ type: 'text', text: 'SECRET ANSWER TEXT' }],
  },
  { id: 'msg_idle', type: 'idle', time: { created: 1300 }, outcome: 'succeeded' },
  {
    id: 'msg_a2', type: 'assistant', time: { created: 1400 },
    tokens: { input: 20000, output: 250, reasoning: 0, cache: { read: 300000, write: 0 } },
    cost: 0.25,
    content: [{ type: 'tool', id: 'call_1', name: 'read', state: { status: 'completed', input: { path: 'a.txt' }, content: [{ type: 'text', text: 'TOOL OUTPUT' }] } }],
  },
]

function startServer(handler) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const chunks = []
      request.on('data', function (chunk) { chunks.push(chunk) })
      request.on('end', function () {
        const entry = { method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString('utf8') }
        requests.push(entry)
        handler(entry, response)
      })
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        close: function () { return new Promise(function (done) { server.closeAllConnections(); server.close(function () { done() }) }) },
      })
    })
  })
}

function reply(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(value === undefined ? '' : JSON.stringify(value))
}

function makeServer(url) {
  const servers = normalizeServers([{ id: 'v2', url: url, password: 'secret' }])
  assert.equal(servers.length, 1)
  return servers[0]
}

/** Register the real tool set with only the context collector wired (other tools are not executed). */
function contextTool(servers) {
  const definitions = []
  registerTools({
    servers: servers,
    collectSessionContext: collectSessionContext,
    toolsService: {
      register: function (definition) {
        definitions.push(definition)
        return function () {}
      },
    },
    dshTools: { defineTool: function (definition) { return definition } },
    effect: function (fn) {
      const dispose = fn()
      return function () { try { if (typeof dispose === 'function') dispose() } catch (error) {} }
    },
  })
  const tool = definitions.find(function (definition) { return definition.name === 'opencode_session_context' })
  assert.ok(tool !== undefined, 'opencode_session_context must be registered')
  return tool
}

test('collectSessionContext summarizes counts, tokens, cost and time range without message bodies', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return reply(response, 200, { version: '2.4.2' })
    return reply(response, 200, { data: CONTEXT })
  })
  try {
    const result = await collectSessionContext(makeServer(fake.url), 'ses_ctx')
    assert.equal(result.count, 4)
    assert.deepEqual(result.byType, { user: 1, assistant: 2, idle: 1 })
    assert.deepEqual(result.tokens, { input: 30000, output: 750, reasoning: 100, cacheRead: 500000, cacheWrite: 0 })
    assert.equal(result.tokenMessages, 2)
    assert.equal(result.cost, 0.75)
    assert.equal(result.costMessages, 2)
    assert.equal(result.earliest, 1000)
    assert.equal(result.latest, 1400)
    assert.deepEqual(result.ids, ['msg_u1', 'msg_a1', 'msg_idle', 'msg_a2'])
    assert.match(result.text, /session ses_ctx on v2 — context \(read-only\)/)
    assert.match(result.text, /messages: 4 — assistant 2, idle 1, user 1/)
    assert.match(result.text, /tokens: in 30\.0k, out 750, reasoning 100, cache read 500\.0k \(2\/4 messages; per-step sums/)
    assert.match(result.text, /cost: \$0\.75 \(2\/4 messages\)/)
    assert.match(result.text, /time: .* → .* \(span 400ms\)/)
    assert.match(result.text, /ids \(first 4 of 4\): msg_u1, msg_a1, msg_idle, msg_a2/)
    // The whole point: the window's text/tool output must not be echoed back.
    assert.doesNotMatch(result.text, /the question body/)
    assert.doesNotMatch(result.text, /SECRET ANSWER TEXT/)
    assert.doesNotMatch(result.text, /TOOL OUTPUT/)
    const request = fake.requests[fake.requests.length - 1]
    assert.equal(request.method, 'GET')
    assert.equal(request.url, '/api/session/ses_ctx/context')
    assert.match(request.headers.authorization, /^Basic /)
  } finally {
    await fake.close()
  }
})

test('collectSessionContext on an empty context reports zero messages and no token/time lines', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return reply(response, 200, { version: '2.4.2' })
    return reply(response, 200, { data: [] })
  })
  try {
    const result = await collectSessionContext(makeServer(fake.url), 'ses_empty')
    assert.equal(result.count, 0)
    assert.deepEqual(result.byType, {})
    assert.equal(result.tokens, undefined)
    assert.equal(result.cost, undefined)
    assert.equal(result.earliest, undefined)
    assert.deepEqual(result.ids, [])
    assert.match(result.text, /messages: 0 \(empty context\)/)
    assert.doesNotMatch(result.text, /tokens:/)
    assert.doesNotMatch(result.text, /ids \(/)
    assert.match(describeSessionContext('n100', 'ses_empty', summarizeSessionContext([])), /session ses_empty on n100 — context \(read-only\)/)
  } finally {
    await fake.close()
  }
})

test('a 404 from the context endpoint maps to a typed OpenCodeError and a failed tool text', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return reply(response, 200, { version: '2.4.2' })
    return reply(response, 404, { _tag: 'SessionNotFoundError', sessionID: 'ses_missing', message: 'Session not found: ses_missing' })
  })
  try {
    const server = makeServer(fake.url)
    const error = await collectSessionContext(server, 'ses_missing').then(function () {
      throw new Error('the 404 must reject')
    }, function (failure) { return failure })
    assert.ok(error instanceof OpenCodeError, 'the transport error keeps the OpenCodeError shape')
    assert.match(error.message, /UnexpectedStatus: 404|404/)
    const tool = contextTool([server])
    const text = await tool.execute({ server: 'v2', session: 'ses_missing' })
    assert.match(text, /^opencode_session_context failed: /)
    assert.match(text, /404/)
  } finally {
    await fake.close()
  }
})

test('a 401 probe maps to the credentials error instead of empty data', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) { reply(response, 401, { message: 'Unauthorized' }) })
  try {
    const tool = contextTool([makeServer(fake.url)])
    const text = await tool.execute({ server: 'v2', session: 'ses_1' })
    assert.match(text, /^opencode_session_context failed: /)
    assert.match(text, /401|credential/i)
    // The version probe must be the only request: no context call without auth.
    assert.equal(fake.requests.length, 1)
    assert.equal(fake.requests[0].url, '/api/info')
  } finally {
    await fake.close()
  }
})

test('session= is required and an unknown server= is rejected before any request', async function () {
  const tool = contextTool([{ id: 'n100', url: 'http://127.0.0.1:1', password: 'x' }, { id: 'e5', url: 'http://127.0.0.1:2', password: 'x' }])
  assert.match(await tool.execute({ server: 'n100', session: '' }), /opencode_session_context: session is required/)
  assert.match(await tool.execute({ session: 'ses_1' }), /server is required when several servers are configured/)
  assert.match(await tool.execute({ server: 'nope', session: 'ses_1' }), /unknown server nope/)
})
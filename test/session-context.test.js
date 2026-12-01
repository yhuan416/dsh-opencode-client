/**
 * `opencode_session_context`: the read-only model-context summary.
 *
 * The endpoint (`GET /api/session/{id}/context`, OpenCode >= 2.4) returns the
 * whole context window — every user/assistant/tool message. The tool must only
 * surface a compact summary (counts, token views, time range, a few recent ids)
 * and never echo the message bodies, so these tests assert both the normalized
 * shape and that no text/content leaks into the tool output.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { resetOcClients } from '../lib/oc-client.js'
import { OpenCodeError } from '../lib/http.js'
import { collectSessionContext, describeSessionContext, sessionContextVersionHint, summarizeSessionContext } from '../lib/sessions.js'
import { makeToolHarness } from './helpers/tool-harness.js'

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

function info(response) {
  return reply(response, 200, { version: '2.4.2' })
}

function makeServer(url) {
  const servers = normalizeServers([{ id: 'v2', url: url, password: 'secret' }])
  assert.equal(servers.length, 1)
  return servers[0]
}

/** The real tool, with its real transport, against the fake/real server. */
function contextTool(servers) {
  return makeToolHarness(servers, { collectSessionContext: collectSessionContext }).tool('opencode_session_context')
}

test('collectSessionContext summarizes counts, token views, cost and time range without message bodies', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    return reply(response, 200, { data: CONTEXT })
  })
  try {
    const result = await collectSessionContext(makeServer(fake.url), 'ses_ctx')
    assert.equal(result.count, 4)
    assert.deepEqual(result.byType, { user: 1, assistant: 2, idle: 1 })
    assert.deepEqual(result.tokens, { input: 30000, output: 750, reasoning: 100, cacheRead: 500000, cacheWrite: 0 })
    assert.equal(result.tokenMessages, 2)
    // Last assistant step (msg_a2): 20000 input + 300000 cache read.
    assert.equal(result.window, 320000)
    assert.equal(result.cost, 0.75)
    assert.equal(result.costMessages, 2)
    assert.equal(result.earliest, 1000)
    assert.equal(result.latest, 1400)
    assert.deepEqual(result.ids, ['msg_u1', 'msg_a1', 'msg_idle', 'msg_a2'])
    assert.match(result.text, /session ses_ctx on v2 — context \(read-only\)/)
    assert.match(result.text, /messages: 4 — assistant 2, idle 1, user 1/)
    assert.match(result.text, /tokens: in 30\.0k, out 750, reasoning 100, cache read 500\.0k \(sum over 2\/4 messages; per-step, cached context repeats\)/)
    assert.match(result.text, /window: ~320\.0k tokens \(last assistant input \+ cache read; approximate\)/)
    assert.match(result.text, /cost: \$0\.75 \(2\/4 messages\)/)
    assert.match(result.text, /time: .* → .* \(span 400ms\)/)
    assert.match(result.text, /ids \(last 4 of 4\): msg_u1, msg_a1, msg_idle, msg_a2/)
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

test('the id list keeps the newest messages, in chronological order, and maxIds=0 means none', function () {
  const messages = []
  for (let index = 0; index < 9; index += 1) messages.push({ id: 'msg_' + index, type: 'user', time: { created: 1000 + index } })
  assert.deepEqual(summarizeSessionContext(messages).ids, ['msg_4', 'msg_5', 'msg_6', 'msg_7', 'msg_8'])
  assert.deepEqual(summarizeSessionContext(messages, { maxIds: 2 }).ids, ['msg_7', 'msg_8'])
  assert.deepEqual(summarizeSessionContext(messages, { maxIds: 0 }).ids, [], 'maxIds=0 must not fall back to "all"')
})

test('summary order does not depend on the wire direction: reversed input still picks the newest ids/window', function () {
  const ascending = summarizeSessionContext(CONTEXT)
  const descending = summarizeSessionContext(CONTEXT.slice().reverse())
  assert.deepEqual(descending.byType, ascending.byType)
  assert.deepEqual(descending.tokens, ascending.tokens)
  assert.deepEqual(descending.ids, ascending.ids)
  assert.equal(descending.window, ascending.window, 'the last assistant step is chosen by time, not array position')
  assert.equal(descending.window, 320000)
  assert.equal(descending.earliest, ascending.earliest)
  assert.equal(descending.latest, ascending.latest)
  assert.equal(descending.text, ascending.text)
})

test('collectSessionContext on an empty context reports zero messages and no token/time lines', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    return reply(response, 200, { data: [] })
  })
  try {
    const result = await collectSessionContext(makeServer(fake.url), 'ses_empty')
    assert.equal(result.count, 0)
    assert.deepEqual(result.byType, {})
    assert.equal(result.tokens, undefined)
    assert.equal(result.window, undefined)
    assert.equal(result.cost, undefined)
    assert.equal(result.earliest, undefined)
    assert.deepEqual(result.ids, [])
    assert.match(result.text, /messages: 0 \(empty context\)/)
    assert.doesNotMatch(result.text, /tokens:/)
    assert.doesNotMatch(result.text, /window:/)
    assert.doesNotMatch(result.text, /ids \(/)
    assert.match(describeSessionContext('n100', 'ses_empty', summarizeSessionContext([])), /session ses_empty on n100 — context \(read-only\)/)
  } finally {
    await fake.close()
  }
})

test('a non-array context payload is a shape error, never a silent empty context', async function () {
  resetOcClients()
  let body = { data: {} }
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    return reply(response, 200, body)
  })
  try {
    const server = makeServer(fake.url)
    const error = await collectSessionContext(server, 'ses_1').then(function () {
      throw new Error('a non-array payload must reject')
    }, function (failure) { return failure })
    assert.ok(error instanceof OpenCodeError)
    assert.equal(error.code, 'opencode.malformed_response')
    assert.match(error.message, /must be a SessionMessageInfo\[\] array, got object/)
    const text = await contextTool([server]).execute({ server: 'v2', session: 'ses_1' })
    assert.match(text, /^opencode_session_context failed: .*must be a SessionMessageInfo\[\] array, got object/)
    assert.doesNotMatch(text, /messages: 0/)
    // null and undefined are named too.
    assert.throws(function () { summarizeSessionContext(null) }, /got null/)
    assert.throws(function () { summarizeSessionContext(undefined) }, /got undefined/)
    body = { data: 'nope' }
    const stringText = await contextTool([server]).execute({ server: 'v2', session: 'ses_1' })
    assert.match(stringText, /got string/)
  } finally {
    await fake.close()
  }
})

test('an unknown session (declared 404) maps to a typed not-found error with identity and status', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    return reply(response, 404, { _tag: 'SessionNotFoundError', sessionID: 'ses_missing', message: 'Session not found: ses_missing' })
  })
  try {
    const server = makeServer(fake.url)
    const error = await collectSessionContext(server, 'ses_missing').then(function () {
      throw new Error('the 404 must reject')
    }, function (failure) { return failure })
    assert.ok(error instanceof OpenCodeError, 'the transport error keeps the OpenCodeError shape')
    assert.equal(error.code, 'opencode.not_found')
    assert.equal(error.status, 404)
    assert.equal(error.opencodeName, 'SessionNotFoundError')
    assert.match(error.message, /opencode: session ses_missing not found on server v2 \(HTTP 404\) — Session not found: ses_missing\.?$/)
    assert.doesNotMatch(error.message, /If this server runs OpenCode < 2\.4/, 'a probed 2.4.2 server does not need the old-server caveat')
    const tool = contextTool([server])
    const text = await tool.execute({ server: 'v2', session: 'ses_missing' })
    assert.match(text, /^opencode_session_context failed: opencode: session ses_missing not found on server v2 \(HTTP 404\)/)
  } finally {
    await fake.close()
  }
})

test('a 404 on a server with no probe version keeps the "old server?" caveat', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    return reply(response, 404, { _tag: 'SessionNotFoundError', sessionID: 'ses_missing', message: 'Session not found: ses_missing' })
  })
  try {
    // `apiVersion: '2'` is configured, so no probe detail exists: the version is
    // unknown and the caveat is the only way to explain a missing endpoint.
    const server = normalizeServers([{ id: 'pinned', url: fake.url, password: 'secret', apiVersion: '2' }])[0]
    const error = await collectSessionContext(server, 'ses_missing').then(function () {
      throw new Error('the 404 must reject')
    }, function (failure) { return failure })
    assert.equal(error.code, 'opencode.not_found')
    assert.match(error.message, /If this server runs OpenCode < 2\.4/)
  } finally {
    await fake.close()
  }
})

test('an undeclared status (UnexpectedStatus) keeps its status without a fake declared name', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    return reply(response, 503, { message: 'temporarily unavailable' })
  })
  try {
    const server = makeServer(fake.url)
    const error = await collectSessionContext(server, 'ses_1').then(function () {
      throw new Error('the 503 must reject')
    }, function (failure) { return failure })
    assert.ok(error instanceof OpenCodeError)
    assert.equal(error.code, 'opencode.client')
    assert.equal(error.status, 503, 'UnexpectedStatus carries the HTTP status via cause.status')
    assert.equal(error.opencodeName, undefined, 'only declared SDK errors expose opencodeName')
    assert.equal(error.message.indexOf('503') >= 0, true)
    assert.equal(error.message.indexOf('status 503'), -1, 'the status is not repeated when the message already has it')
    const text = await contextTool([server]).execute({ server: 'v2', session: 'ses_1' })
    assert.match(text, /^opencode_session_context failed: .*503/)
  } finally {
    await fake.close()
  }
})

test('a 401 on the endpoint (after the probe is cached) gets the credentials hint and HTTP 401', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    return reply(response, 401, { _tag: 'UnauthorizedError', message: 'Unauthorized' })
  })
  try {
    const server = makeServer(fake.url)
    const error = await collectSessionContext(server, 'ses_1').then(function () {
      throw new Error('the 401 must reject')
    }, function (failure) { return failure })
    assert.ok(error instanceof OpenCodeError)
    assert.equal(error.code, 'opencode.unauthorized')
    assert.equal(error.status, 401)
    assert.equal(error.opencodeName, 'UnauthorizedError')
    assert.match(error.message, /HTTP 401/)
    assert.match(error.message, /OPENCODE_SERVER_PASSWORD/)
    const text = await contextTool([server]).execute({ server: 'v2', session: 'ses_1' })
    assert.match(text, /^opencode_session_context failed: .*HTTP 401/)
  } finally {
    await fake.close()
  }
})

test('a non-JSON answer on a pre-2.4 build carries the version gate instead of a bare content-type error', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    // Old OpenCode builds answer the missing endpoint with the web SPA page.
    response.writeHead(404, { 'content-type': 'text/html' })
    response.end('<!doctype html><html>opencode web</html>')
  })
  try {
    const server = makeServer(fake.url)
    const error = await collectSessionContext(server, 'ses_1').then(function () {
      throw new Error('the HTML 404 must reject')
    }, function (failure) { return failure })
    assert.ok(error instanceof OpenCodeError)
    assert.equal(error.code, 'opencode.non_json')
    assert.match(error.message, /UnsupportedContentType|text\/html/)
    assert.match(error.message, /requires >= 2\.4/)
    assert.match(error.message, /OPENCODE_SERVER_PASSWORD/, 'a non-JSON 401/proxy page is named too')
    const text = await contextTool([server]).execute({ server: 'v2', session: 'ses_1' })
    assert.match(text, /^opencode_session_context failed: .*requires >= 2\.4/)
  } finally {
    await fake.close()
  }
})

test('a probed 2.0–2.3 server gets the requires-OpenCode->=2.4 hint before any context call', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return reply(response, 200, { version: '2.3.1' })
    return reply(response, 404, { _tag: 'NotFoundError', message: 'not found' })
  })
  try {
    const text = await contextTool([makeServer(fake.url)]).execute({ server: 'v2', session: 'ses_1' })
    assert.match(text, /^opencode_session_context: server v2 requires OpenCode >= 2\.4 \(server reports 2\.3\.1\)/)
    assert.match(text, /session\.context endpoint is not available on this server/)
    assert.doesNotMatch(text, /added in 2\.4/)
    assert.equal(fake.requests.length, 1, 'only the version probe runs; the endpoint is not called')
    assert.equal(fake.requests[0].url, '/api/info')
  } finally {
    await fake.close()
  }
})

test('sessionContextVersionHint stays silent for unknown/newer/configured versions', function () {
  assert.match(sessionContextVersionHint('2.3.1', 'old'), /requires OpenCode >= 2\.4/)
  assert.equal(sessionContextVersionHint('2.4.0', 'new'), null)
  assert.equal(sessionContextVersionHint('2.4.2', 'new'), null)
  assert.equal(sessionContextVersionHint('3.0.0', 'future'), null)
  assert.equal(sessionContextVersionHint('1.18.0', 'legacy'), null)
  assert.equal(sessionContextVersionHint('', 'x'), null)
  assert.equal(sessionContextVersionHint(undefined, 'x'), null)
})

test('session= is required and an unknown server= is rejected before any request', async function () {
  const tool = contextTool([{ id: 'n100', url: 'http://127.0.0.1:1', password: 'x' }, { id: 'e5', url: 'http://127.0.0.1:2', password: 'x' }])
  assert.match(await tool.execute({ server: 'n100', session: '' }), /opencode_session_context: session is required/)
  assert.match(await tool.execute({ session: 'ses_1' }), /server is required when several servers are configured/)
  assert.match(await tool.execute({ server: 'nope', session: 'ses_1' }), /unknown server nope/)
})
/**
 * Blocking delegate outcome mapping: a remote turn that ends with `finish=error`
 * (or an assistant `error`) is a failed run — the tool must not return partial
 * text as success, and the ledger must record the failure with its identity.
 * A promised `schema` that the answer does not satisfy is a failure too.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { classifyFailure, createDelegate } from '../lib/run.js'
import { createLedger } from '../lib/ledger.js'

const IDLE = { id: 'idle_1', type: 'idle', outcome: 'succeeded', created: 1 }

function startServer(handlers) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const path = request.url.split('?')[0]
      requests.push({ method: request.method, path: path, url: request.url })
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

/** Fake server whose last assistant message and idle outcome are configurable. */
async function startSession(assistant) {
  let promptSent = false
  return startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session': function () { return { data: { id: 'ses_out', title: 'delegate', location: { directory: '/tmp' } } } },
    '/api/session/ses_out/prompt': function () { promptSent = true; return { data: {} } },
    '/api/session/ses_out/message': function (request) {
      if (request.url.indexOf('type=idle') !== -1) return { data: promptSent ? [IDLE] : [] }
      return { data: [assistant] }
    },
  })
}

function makeDelegate(ledger, validateJsonSchema) {
  return createDelegate({
    watchInteractions: function () {},
    activeRuns: new Map(),
    ledger: ledger,
    validateJsonSchema: validateJsonSchema,
    // The SSE stream is out of scope here: settle the turn as soon as it starts.
    subscribeIdle: function (server, sessionId, listener) {
      const timer = setTimeout(function () { listener('succeeded', { sessionID: sessionId }) }, 20)
      return function () { clearTimeout(timer) }
    },
  })
}

test('a remote turn ending with finish=error fails the tool and the ledger row', async function () {
  const assistant = {
    type: 'assistant',
    finish: 'error',
    error: { name: 'ProviderAuthError', message: 'invalid api key', data: { code: 'provider_auth' } },
    content: [{ type: 'text', text: 'partial answer' }],
  }
  const fake = await startSession(assistant)
  const servers = normalizeServers([{ id: 'out', url: fake.url, password: 'secret', apiVersion: '2' }])
  const ledger = createLedger()
  try {
    await assert.rejects(
      makeDelegate(ledger)(servers[0], '/tmp', 'do it', undefined, {}),
      /remote session failed .*ProviderAuthError/,
    )
    const rows = ledger.list().rows
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'failed', 'an errored turn must not be recorded as ok')
    assert.equal(rows[0].stopReason, 'error')
    assert.equal(rows[0].errorName, 'ProviderAuthError')
    assert.match(String(rows[0].error), /invalid api key/)
  } finally {
    await fake.close()
  }
})

test('a promised schema that the answer violates fails instead of returning prose', async function () {
  const assistant = { type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'not json at all' }] }
  const fake = await startSession(assistant)
  const servers = normalizeServers([{ id: 'out', url: fake.url, password: 'secret', apiVersion: '2' }])
  const ledger = createLedger()
  try {
    await assert.rejects(
      makeDelegate(ledger)(servers[0], '/tmp', 'do it', undefined, { jsonSchema: { type: 'object', required: ['word'] } }),
      /structured output did not match/,
    )
    const rows = ledger.list().rows
    assert.equal(rows[0].status, 'failed')
    assert.equal(rows[0].stopReason, 'error')
  } finally {
    await fake.close()
  }
})

test('the host JSON-schema validator is used when available (const / additionalProperties)', async function () {
  const assistant = { type: 'assistant', finish: 'stop', content: [{ type: 'text', text: '{"word":"ping","junk":true}' }] }
  const fake = await startSession(assistant)
  const servers = normalizeServers([{ id: 'out', url: fake.url, password: 'secret', apiVersion: '2' }])
  const ledger = createLedger()
  const validateJsonSchema = function (schema, value) {
    const errors = []
    if (value !== null && typeof value === 'object' && Object.hasOwn(value, 'junk')) errors.push('"value.junk" is not a declared property')
    if (value !== null && typeof value === 'object' && value.word !== 'pong') errors.push('"value.word" must be "pong"')
    return errors
  }
  try {
    await assert.rejects(
      makeDelegate(ledger, validateJsonSchema)(servers[0], '/tmp', 'do it', undefined, {
        jsonSchema: { type: 'object', required: ['word'], properties: { word: { const: 'pong' } }, additionalProperties: false },
      }),
      /structured output did not match/,
    )
    assert.equal(ledger.list().rows[0].status, 'failed')
  } finally {
    await fake.close()
  }
})

test('a remote failure whose text mentions "aborted" is still a failure, not a cancel', async function () {
  const assistant = {
    type: 'assistant',
    finish: 'error',
    error: { name: 'PolicyViolation', message: 'request aborted by policy' },
    content: [],
  }
  const fake = await startSession(assistant)
  const servers = normalizeServers([{ id: 'out', url: fake.url, password: 'secret', apiVersion: '2' }])
  const ledger = createLedger()
  try {
    await assert.rejects(makeDelegate(ledger)(servers[0], '/tmp', 'do it', undefined, {}), /remote session failed/)
    const row = ledger.list().rows[0]
    assert.equal(row.status, 'failed', 'the word "aborted" inside a remote error must not mark it cancelled')
    assert.equal(row.stopReason, 'error')
  } finally {
    await fake.close()
  }
})

test('classifyFailure: ocCall transport timeouts still abort the remote', function () {
  // The generated client reports `AbortSignal.timeout` as a transport abort; the
  // message does not start with "opencode: timeout", so it needs the code.
  const timeout = Object.assign(new Error('opencode: tm request failed: Transport: The operation was aborted due to timeout · Transport'), { name: 'OpenCodeError', code: 'opencode.timeout' })
  assert.deepEqual(classifyFailure(timeout, undefined).gaveUp, true)
  assert.deepEqual(classifyFailure(new Error('opencode: timeout'), undefined).gaveUp, true)
  assert.deepEqual(classifyFailure(new Error('opencode: slow request failed: timed out'), undefined).gaveUp, true)

  // A remote failure that merely mentions aborted/timeout must stay a failure.
  const remote = Object.assign(new Error('opencode: remote session failed (PolicyViolation): request aborted by policy'), { name: 'OpenCodeError', code: 'provider_auth' })
  const remoteClass = classifyFailure(remote, undefined)
  assert.equal(remoteClass.gaveUp, false)
  assert.equal(remoteClass.aborted, false)

  // Caller cancel and SSE's aborted marker are cancels.
  assert.equal(classifyFailure(new Error('opencode: aborted'), undefined).aborted, true)
  assert.equal(classifyFailure(new Error('opencode: whatever'), { aborted: true }).gaveUp, true)
})

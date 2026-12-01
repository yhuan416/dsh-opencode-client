/**
 * Subagent-provider mapping tests: OpenCode's `finish`/`error` must survive
 * extraction and land on dsh's `SubagentResult.stopReason` (completed /
 * aborted / max-tokens / refusal / error).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stopReasonFor, sessionOutputBlocks, applyOutputSchema, turnDiagnostic, createProvider } from '../lib/provider.js'
import { runKey } from '../lib/session-run.js'
import { extractAssistant } from '../lib/delegate.js'
import { createLedger } from '../lib/ledger.js'
import { normalizeServers } from '../lib/config.js'
import http from 'node:http'

test('extractAssistant keeps finish and error from v1 and v2 messages', function () {
  const v2 = extractAssistant({ type: 'assistant', finish: 'length', content: [{ type: 'text', text: 'partial' }] })
  assert.equal(v2.text, 'partial')
  assert.equal(v2.finish, 'length')

  const v2Error = extractAssistant({ type: 'assistant', finish: 'error', error: { message: 'boom' }, content: [] })
  assert.equal(v2Error.finish, 'error')
  assert.deepEqual(v2Error.error, { message: 'boom' })

  const v1 = extractAssistant({ info: { role: 'assistant', finish: 'content-filter' }, parts: [{ type: 'text', text: 'no' }] })
  assert.equal(v1.finish, 'content-filter')

  const empty = extractAssistant(undefined)
  assert.deepEqual(empty, { text: '', structured: undefined, finish: undefined, error: undefined })
})

test('stopReasonFor maps OpenCode finish reasons onto dsh stop reasons', function () {
  assert.equal(stopReasonFor({ finish: 'stop' }, false), 'completed')
  assert.equal(stopReasonFor({ finish: 'tool-calls' }, false), 'completed')
  assert.equal(stopReasonFor({ finish: 'length' }, false), 'max-tokens')
  assert.equal(stopReasonFor({ finish: 'content-filter' }, false), 'refusal')
  assert.equal(stopReasonFor({ finish: 'error' }, false), 'error')
  assert.equal(stopReasonFor({ finish: 'unknown' }, false), 'completed')
  assert.equal(stopReasonFor({}, false), 'completed')
  assert.equal(stopReasonFor({ error: { message: 'failed' } }, false), 'error')
  // Cancellation wins over any finish reason the remote reported.
  assert.equal(stopReasonFor({ finish: 'length' }, true), 'aborted')
  assert.equal(stopReasonFor(undefined, false), 'completed')
})

test('sessionOutputBlocks appends one provenance line with the web link', function () {
  const server = { id: 'n100', url: 'http://192.168.4.50:4096' }
  const blocks = sessionOutputBlocks(server, 'ses_abc', 'the answer', true)
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks[0], { type: 'text', text: 'the answer' })
  assert.match(blocks[1].text, /^\[opencode\] n100 · session ses_abc — \[Open in OpenCode\]\(<http:\/\/192\.168\.4\.50:4096\/server\//)
  assert.ok(blocks[1].text.indexOf('/session/ses_abc>') > 0)
})

test('sessionOutputBlocks can be disabled and degrades without a url', function () {
  const server = { id: 'n100', url: 'http://192.168.4.50:4096' }
  assert.deepEqual(sessionOutputBlocks(server, 'ses_abc', 'answer', false), [{ type: 'text', text: 'answer' }])
  // An empty answer with the link still yields the provenance line on its own.
  assert.equal(sessionOutputBlocks(server, 'ses_abc', '', true).length, 1)
  // No url (test/placeholder server): never emit an empty link block.
  assert.deepEqual(sessionOutputBlocks({ id: 'x' }, 'ses_abc', 'answer', true), [{ type: 'text', text: 'answer' }])
})
test('a provider start that never creates a session still lands a failed ledger row', async function () {
  const { createProvider } = await import('../lib/provider.js')
  const { createLedger } = await import('../lib/ledger.js')
  const { normalizeServers } = await import('../lib/config.js')
  // Nothing listens on port 1: ensureSession rejects before any session exists.
  const servers = normalizeServers([{ id: 'dead', url: 'http://127.0.0.1:1', password: 'secret', apiVersion: '2' }])
  const ledger = createLedger()
  const provider = createProvider(servers[0], { pathMap: [], ledger, activeRuns: new Map() })
  await assert.rejects(provider.start({ prompt: [{ type: 'text', text: 'never runs' }], label: 'dead-server' }))
  const rows = ledger.list().rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'failed')
  assert.equal(rows[0].sessionId, null, 'no session was created, so none is recorded')
  assert.equal(rows[0].tokens, null, 'no session means no usage to attribute')
  assert.equal(rows[0].steps, 0)
  assert.ok(typeof rows[0].error === 'string' && rows[0].error.length > 0, 'the failure keeps its message')
})

test('a start rejected by the duplicate-run guard leaves no failed ledger row', async function () {
  const fake = await startFakeServer(function (request, response) {
    if (request.path === '/api/info') return jsonReply(response, { version: '2.4.2', pid: 1, urls: [] })
    if (request.method === 'POST' && request.path === '/api/session') return jsonReply(response, { data: { id: 'ses_prov_busy', title: 'x', location: { directory: '/tmp' } } })
    return jsonReply(response, { _tag: 'NotFoundError' }, 404)
  })
  const servers = normalizeServers([{ id: 'busy', url: fake.url, password: 'secret', apiVersion: '2' }])
  const ledger = createLedger()
  // Another live run already owns this session id on this server: the guard
  // rejects the new start. It never became a run, so the ledger must not record
  // a misleading failed row.
  const activeRuns = new Map([[runKey({ id: 'busy' }, 'ses_prov_busy'), { serverId: 'busy', directory: '/tmp' }]])
  const provider = createProvider(servers[0], { pathMap: [], ledger: ledger, activeRuns: activeRuns })
  await assert.rejects(provider.start({ prompt: [{ type: 'text', text: 'dup' }], label: 'dup' }), /already has a run in flight/)
  assert.equal(ledger.list().rows.length, 0, 'a rejected duplicate start is not a failed delegation')
  assert.equal(ledger.size(), 0)
  await fake.close()
})

test('applyOutputSchema returns the value, or the failure the parent must see', function () {
  const schema = { type: 'object', required: ['word'], properties: { word: { type: 'string', enum: ['pong'] } } }
  assert.deepEqual(applyOutputSchema('{"word":"pong"}', schema), { structured: { word: 'pong' } })
  assert.deepEqual(applyOutputSchema('```json\n{"word":"pong"}\n```', schema), { structured: { word: 'pong' } })
  assert.match(applyOutputSchema('pong', schema).error, /did not match the requested schema/)
  assert.match(applyOutputSchema('{"word":"ping"}', schema).error, /did not match/)
  assert.match(applyOutputSchema('{"word":7}', schema).error, /did not match/)
})

test('turnDiagnostic keeps the remote error identity for an errored turn', function () {
  const errored = { finish: 'error', error: { name: 'ProviderAuthError', message: 'invalid api key', data: { code: 'provider_auth' } } }
  const diagnostic = turnDiagnostic(errored, 'error')
  assert.match(diagnostic, /ProviderAuthError/)
  assert.match(diagnostic, /invalid api key/)
  assert.match(turnDiagnostic({ finish: 'error' }, 'error'), /finish=error/)
  assert.match(turnDiagnostic({ finish: 'length' }, 'max-tokens'), /finish=length/)
  assert.match(turnDiagnostic({ finish: 'content-filter' }, 'refusal'), /finish=content-filter/)
  assert.equal(turnDiagnostic({ finish: 'stop' }, 'completed'), undefined)
  assert.equal(turnDiagnostic({ finish: 'error', error: { message: 'x'.repeat(9000) } }, 'error').length <= 4096, true, 'the diagnostic is bounded')
})

function startFakeServer(handler) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const chunks = []
      request.on('data', function (chunk) { chunks.push(chunk) })
      request.on('end', function () {
        const url = request.url.split('?')[0]
        const entry = { method: request.method, path: url, url: request.url, body: Buffer.concat(chunks).toString('utf8') }
        requests.push(entry)
        handler(entry, response)
      })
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

function jsonReply(response, value, status) {
  response.writeHead(status === undefined ? 200 : status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

test('provider applies opencodeSelection agent/model/title to the remote session', async function () {
  const promptSeen = Promise.withResolvers()
  const fake = await startFakeServer(function (request, response) {
    if (request.path === '/api/info') return jsonReply(response, { version: '2.4.2', pid: 1, urls: [] })
    if (request.path === '/api/agent') return jsonReply(response, { _tag: 'NotFoundError' }, 404)
    if (request.method === 'POST' && request.path === '/api/session') return jsonReply(response, { data: { id: 'ses_prov_1', title: 'x', location: { directory: '/tmp' } } })
    if (request.path === '/api/session/ses_prov_1/prompt') { promptSeen.resolve(); return jsonReply(response, { data: {} }) }
    // The completion baseline reads the previous idle message before prompting.
    if (request.path === '/api/session/ses_prov_1/message') return jsonReply(response, { data: [] })
    return jsonReply(response, { _tag: 'NotFoundError' }, 404)
  })
  const servers = normalizeServers([{ id: 'sel', url: fake.url, password: 'secret', apiVersion: '2' }])
  const ledger = createLedger()
  const provider = createProvider(servers[0], {
    pathMap: [],
    ledger: ledger,
    activeRuns: new Map(),
    subscribeIdle: function () { return function () {} },
  })
  const schema = { type: 'object', required: ['text'], properties: { text: { type: 'string' } } }
  const run = await provider.start({
    prompt: [{ type: 'text', text: 'do it' }],
    label: 'sel',
    outputSchema: schema,
    opencodeSelection: { agent: 'build', model: 'openai/gpt-5#high', title: '  Explicit title  ' },
  })
  try {
    assert.equal(run.id, 'ses_prov_1')
    const create = fake.requests.find(function (entry) { return entry.method === 'POST' && entry.path === '/api/session' })
    assert.ok(create !== undefined)
    const body = JSON.parse(create.body)
    assert.equal(body.title, 'Explicit title', 'an explicit title overrides the label/task derivation')
    assert.equal(body.agent, 'build', 'the remote agent reaches session creation')
    assert.deepEqual(body.model, { id: 'gpt-5', providerID: 'openai', variant: 'high' })
    const drained = await Promise.race([
      promptSeen.promise.then(function () { return true }),
      new Promise(function (resolve) { const timer = setTimeout(function () { resolve(false) }, 5000); timer.unref() }),
    ])
    assert.equal(drained, true, 'the prompt request was sent')
    const prompt = fake.requests.find(function (entry) { return entry.path === '/api/session/ses_prov_1/prompt' })
    assert.ok(prompt !== undefined)
    assert.match(prompt.body, /JSON schema/, 'the requested schema is appended to the task')
    assert.equal(ledger.list().rows[0].model, 'openai/gpt-5#high')
  } finally {
    await run.dispose()
    await fake.close()
  }
})

test('provider settles a structured-output mismatch as error with diagnostic + ledger reason', async function () {
  const state = { promptSeen: false }
  let idleListener
  const fake = await startFakeServer(function (request, response) {
    if (request.path === '/api/info') return jsonReply(response, { version: '2.4.2', pid: 1, urls: [] })
    if (request.path === '/api/agent') return jsonReply(response, { _tag: 'NotFoundError' }, 404)
    if (request.method === 'POST' && request.path === '/api/session') return jsonReply(response, { data: { id: 'ses_mis', title: 'x', location: { directory: '/tmp' } } })
    if (request.path === '/api/session/ses_mis/prompt') { state.promptSeen = true; return jsonReply(response, { data: {} }) }
    if (request.path === '/api/session/ses_mis/message') {
      if (String(request.url).indexOf('type=idle') !== -1) {
        return jsonReply(response, { data: state.promptSeen ? [{ id: 'idle_1', type: 'idle', outcome: 'succeeded', created: 1 }] : [] })
      }
      return jsonReply(response, { data: [{ type: 'assistant', finish: 'stop', content: [{ type: 'text', text: '{"name":"bob"}' }] }] })
    }
    return jsonReply(response, { _tag: 'NotFoundError' }, 404)
  })
  const servers = normalizeServers([{ id: 'mis', url: fake.url, password: 'secret', apiVersion: '2' }])
  const ledger = createLedger()
  const provider = createProvider(servers[0], {
    pathMap: [],
    ledger: ledger,
    activeRuns: new Map(),
    subscribeIdle: function (server, sessionId, listener) {
      idleListener = listener
      return function () {}
    },
  })
  // The remote answer lacks `nickname`: the local subset check must settle the
  // child as `stopReason: error` (not hand the prose back as a result), with the
  // diagnostic in the result and the ledger.
  const schema = { type: 'object', required: ['name', 'nickname'], properties: { name: { type: 'string' }, nickname: { type: 'string' } } }
  const run = await provider.start({ prompt: [{ type: 'text', text: 'return json' }], label: 'mis', outputSchema: schema })
  try {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && !(state.promptSeen && typeof idleListener === 'function')) {
      await new Promise(function (resolve) { setTimeout(resolve, 20) })
    }
    assert.ok(state.promptSeen, 'the prompt was sent')
    assert.equal(typeof idleListener, 'function', 'the provider subscribed to completion')
    idleListener('succeeded', { sessionID: run.id })
    const result = await Promise.race([
      run.result,
      new Promise(function (_, reject) { const timer = setTimeout(function () { reject(new Error('provider result timed out')) }, 5000); timer.unref() }),
    ])
    assert.equal(result.stopReason, 'error')
    assert.match(String(result.diagnostic), /did not match the requested schema/)
    const row = ledger.list().rows[0]
    assert.equal(row.status, 'failed')
    assert.match(String(row.error), /did not match the requested schema/)
  } finally {
    await run.dispose()
    await fake.close()
  }
})

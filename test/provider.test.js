/**
 * Subagent-provider mapping tests: OpenCode's `finish`/`error` must survive
 * extraction and land on dsh's `SubagentResult.stopReason` (completed /
 * aborted / max-tokens / refusal / error).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stopReasonFor, sessionOutputBlocks, applyOutputSchema, turnDiagnostic, createProvider, createRoutedProvider } from '../lib/provider.js'
import { runKey, sendSessionMessage } from '../lib/session-run.js'
import { extractAssistant, asyncPrompt, waitAssistant } from '../lib/delegate.js'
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

  // OpenCode 2.4.2 marks `finish` optional but exposes the adapter's raw reason:
  // a successful adapter turn must be normalized instead of read as "unknown".
  const rawText = extractAssistant({ type: 'assistant', rawFinish: 'end_turn', content: [{ type: 'text', text: 'ok' }] })
  assert.equal(rawText.finish, 'stop')
  assert.equal(rawText.rawFinish, 'end_turn')
  const rawTool = extractAssistant({ type: 'assistant', rawFinish: 'tool_use', content: [] })
  assert.equal(rawTool.finish, 'tool-calls')
  const rawUnknown = extractAssistant({ type: 'assistant', rawFinish: 'something-new', content: [] })
  assert.equal(rawUnknown.finish, undefined, 'an unrecognized raw finish stays unknown (never success)')

  const empty = extractAssistant(undefined)
  assert.deepEqual(empty, { text: '', structured: undefined, finish: undefined, rawFinish: undefined, error: undefined })
})

test('stopReasonFor maps OpenCode finish reasons onto dsh stop reasons', function () {
  // `completed` is a whitelist: only explicit normal finishes count.
  assert.equal(stopReasonFor({ finish: 'stop' }, false), 'completed')
  assert.equal(stopReasonFor({ finish: 'tool-calls' }, false), 'completed')
  assert.equal(stopReasonFor({ finish: 'length' }, false), 'max-tokens')
  assert.equal(stopReasonFor({ finish: 'content-filter' }, false), 'refusal')
  // `safety` is the same intercepted outcome as `content-filter` (the board
  // already labels both as 被拦截); it must not settle as completed either.
  assert.equal(stopReasonFor({ finish: 'safety' }, false), 'refusal')
  assert.equal(stopReasonFor({ finish: 'error' }, false), 'error')
  // Unknown / missing finish is not proof of a normal completion.
  assert.equal(stopReasonFor({ finish: 'unknown' }, false), 'error')
  assert.equal(stopReasonFor({}, false), 'error')
  assert.equal(stopReasonFor({ error: { message: 'failed' } }, false), 'error')
  // A remote error wins over a whitelisted finish.
  assert.equal(stopReasonFor({ finish: 'stop', error: { message: 'failed' } }, false), 'error')
  // Cancellation wins over any finish reason the remote reported.
  assert.equal(stopReasonFor({ finish: 'length' }, true), 'aborted')
  assert.equal(stopReasonFor(undefined, false), 'error')
  // Missing `finish` is normalized from the adapter's `rawFinish` first.
  assert.equal(stopReasonFor({ rawFinish: 'end_turn' }, false), 'completed')
  assert.equal(stopReasonFor({ rawFinish: 'tool_use' }, false), 'completed')
  assert.equal(stopReasonFor({ rawFinish: 'max_tokens' }, false), 'max-tokens')
  assert.equal(stopReasonFor({ rawFinish: 'safety' }, false), 'refusal')
  assert.equal(stopReasonFor({ rawFinish: 'something-new' }, false), 'error')
  // An explicit finish always wins over rawFinish.
  assert.equal(stopReasonFor({ finish: 'unknown', rawFinish: 'end_turn' }, false), 'error')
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

test('a provider start records the created session in the durable delegation registry', async function () {
  const fake = await startFakeServer(function (request, response) {
    if (request.path === '/api/info') return jsonReply(response, { version: '2.4.2', pid: 1, urls: [] })
    if (request.path === '/api/agent') return jsonReply(response, { _tag: 'NotFoundError' }, 404)
    if (request.method === 'POST' && request.path === '/api/session') return jsonReply(response, { data: { id: 'ses_reg_1', title: 'x', location: { directory: '/tmp' } } })
    if (request.path === '/api/session/ses_reg_1/message') return jsonReply(response, { data: [] })
    if (request.path === '/api/session/ses_reg_1/prompt') return jsonReply(response, { data: {} })
    return jsonReply(response, { _tag: 'NotFoundError' }, 404)
  })
  const servers = normalizeServers([{ id: 'reg', url: fake.url, password: 'secret', apiVersion: '2' }])
  const { createDelegationRegistry } = await import('../lib/delegation-registry.js')
  const registry = createDelegationRegistry()
  const provider = createProvider(servers[0], {
    pathMap: [],
    ledger: createLedger(),
    activeRuns: new Map(),
    subscribeIdle: function () { return function () {} },
    delegationRegistry: registry,
  })
  const run = await provider.start({ prompt: [{ type: 'text', text: 'register me' }], label: 'reg' })
  try {
    // The session id only exists after `ensureSession`; that is exactly where
    // the registry learns the session is plugin-created (archive eligibility).
    assert.equal(registry.has('reg', 'ses_reg_1'), true)
    assert.equal(registry.get('reg', 'ses_reg_1').stopReason, null, 'the run is still open')
    assert.equal(registry.has('reg', 'ses_handmade'), false)
  } finally {
    await run.dispose()
    await fake.close()
  }
})

test('a duplicate-guard rejection keeps the created session registered with the error outcome', async function () {
  const fake = await startFakeServer(function (request, response) {
    if (request.path === '/api/info') return jsonReply(response, { version: '2.4.2', pid: 1, urls: [] })
    if (request.path === '/api/agent') return jsonReply(response, { _tag: 'NotFoundError' }, 404)
    if (request.method === 'POST' && request.path === '/api/session') return jsonReply(response, { data: { id: 'ses_reg_busy', title: 'x', location: { directory: '/tmp' } } })
    return jsonReply(response, { _tag: 'NotFoundError' }, 404)
  })
  const servers = normalizeServers([{ id: 'regbusy', url: fake.url, password: 'secret', apiVersion: '2' }])
  const { createDelegationRegistry } = await import('../lib/delegation-registry.js')
  const registry = createDelegationRegistry()
  const activeRuns = new Map([[runKey({ id: 'regbusy' }, 'ses_reg_busy'), { serverId: 'regbusy', directory: '/tmp' }]])
  const provider = createProvider(servers[0], { pathMap: [], ledger: createLedger(), activeRuns: activeRuns, delegationRegistry: registry })
  try {
    await assert.rejects(provider.start({ prompt: [{ type: 'text', text: 'dup' }], label: 'dup' }), /already has a run in flight/)
    // The run never became a dsh child, but the remote session does exist and
    // was created by this plugin: the registry keeps it (with its real outcome).
    assert.equal(registry.has('regbusy', 'ses_reg_busy'), true)
    assert.equal(registry.get('regbusy', 'ses_reg_busy').stopReason, 'error')
  } finally {
    await fake.close()
  }
})

test('a start that never creates a session records nothing in the delegation registry', async function () {
  const servers = normalizeServers([{ id: 'deadreg', url: 'http://127.0.0.1:1', password: 'secret', apiVersion: '2' }])
  const { createDelegationRegistry } = await import('../lib/delegation-registry.js')
  const registry = createDelegationRegistry()
  const provider = createProvider(servers[0], { pathMap: [], ledger: createLedger(), activeRuns: new Map(), delegationRegistry: registry })
  await assert.rejects(provider.start({ prompt: [{ type: 'text', text: 'never runs' }], label: 'dead' }))
  assert.equal(registry.size(), 0, 'no session id, so there is nothing to archive and nothing to record')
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
  assert.match(turnDiagnostic({ finish: 'unknown' }, 'error'), /finish=unknown/)
  assert.equal(turnDiagnostic({ finish: 'stop' }, 'completed'), undefined)
  assert.equal(turnDiagnostic({ finish: 'error', error: { message: 'x'.repeat(9000) } }, 'error').length <= 4096, true, 'the diagnostic is bounded')
  // A failed assistant read is a local problem with its own wording; it must not
  // be reported as "the remote turn ended with finish=unreadable".
  const unreadable = turnDiagnostic({ finish: 'unreadable', unreadable: true, error: { name: 'AssistantUnreadable', message: 'HTTP 500 while reading messages' } }, 'error')
  assert.match(unreadable, /^opencode: assistant unreadable: HTTP 500 while reading messages/)
  assert.doesNotMatch(unreadable, /remote turn ended/)
  // A missing finish still reports the raw adapter reason when there is one.
  assert.match(turnDiagnostic({ rawFinish: 'something-new' }, 'error'), /finish=raw:something-new/)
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

// ---------------------------------------------------------------- auto-seen
// Async delegation must clear OpenCode's unread marker once dsh consumes the
// result, so a completed child does not land in the board's "finished, not
// looked at" section. Failures stay unread (that section exists for them), the
// write is fire-and-forget, and `autoSeenDelegations: false` opts out.

/** The finished run's remote idle transition the fake server reports. */
const SEEN_IDLE = 1_760_000_542_000

/** 204 with no body (OpenCode answers `session.view` without a payload). */
function endNoContent(response) {
  response.writeHead(204)
  response.end()
}

function viewsOf(fixture) {
  return fixture.fake.requests.filter(function (entry) { return entry.path === '/api/session/' + fixture.sessionId + '/view' })
}

/**
 * One fake OpenCode 2 server whose turn settles through the subscribed
 * completion listener (the same seam the provider and the synchronous wait use),
 * so read-marker writes can be counted. Shared by the provider fixture below
 * and the synchronous-wait tests.
 */
async function startAutoSeenServer(options) {
  const opts = options === undefined ? {} : options
  const sessionId = typeof opts.sessionId === 'string' ? opts.sessionId : 'ses_seen_1'
  const completion = opts.completion !== undefined ? opts.completion : { kind: 'succeeded', data: { sessionID: sessionId } }
  const state = { promptSeen: false, idleListener: undefined, viewPending: false }
  const fake = await startFakeServer(function (request, response) {
    const prefix = '/api/session/' + sessionId
    if (request.path === '/api/info') return jsonReply(response, { version: '2.4.2', pid: 1, urls: [] })
    if (request.path === '/api/agent') return jsonReply(response, { _tag: 'NotFoundError' }, 404)
    if (request.method === 'POST' && request.path === '/api/session') return jsonReply(response, { data: { id: sessionId, title: 'x', location: { directory: '/tmp' } } })
    // The marker path must NOT read the session's current idle (a turn can finish
    // after the wait lock is released). The handler still exists so a test can
    // count reads and prove the helper never issues one.
    if (request.method === 'GET' && request.path === prefix) {
      const time = { created: 1, updated: 2, busy: 3, idle: SEEN_IDLE + (typeof opts.idleOffset === 'number' ? opts.idleOffset : 0) }
      return jsonReply(response, { data: { id: sessionId, title: 'x', location: { directory: '/tmp' }, time: time } })
    }
    if (request.method === 'POST' && request.path === prefix + '/prompt') {
      state.promptSeen = true
      return jsonReply(response, { data: {} })
    }
    if (request.path === prefix + '/message') {
      if (String(request.url).indexOf('type=idle') !== -1) {
        // Baseline read (before the prompt) has no previous idle message.
        if (state.promptSeen !== true) return jsonReply(response, { data: [] })
        const outcome = completion.kind === 'succeeded' ? 'succeeded' : 'failed'
        // The idle message's `created` is the watermark the wait captures while it
        // still owns the session (equals `time.idle` on OpenCode 2.4.2).
        const idle = { id: 'idle_turn_1', type: 'idle', outcome: outcome }
        if (opts.omitIdleMessageTime !== true) idle.time = { created: SEEN_IDLE }
        return jsonReply(response, { data: [idle] })
      }
      // A turn whose assistant message cannot be fetched (transport/parse
      // failure): used to prove the wait reports "unreadable", not a remote failure.
      if (opts.assistantFails === true) return jsonReply(response, { _tag: 'UnknownError', message: 'assistant list failed' }, 500)
      // `time.created` before the idle watermark: the bounded assistant read needs
      // a provable turn membership (see `readLastAssistantMessage`).
      const assistant = { type: 'assistant', content: [{ type: 'text', text: 'done' }], time: { created: SEEN_IDLE - 1000 } }
      if (opts.omitFinish === true) assistant.rawFinish = typeof opts.rawFinish === 'string' ? opts.rawFinish : 'end_turn'
      else assistant.finish = typeof opts.finish === 'string' ? opts.finish : 'stop'
      return jsonReply(response, { data: [assistant] })
    }
    if (request.method === 'POST' && request.path === prefix + '/view') {
      if (opts.viewFails === true) return jsonReply(response, { _tag: 'UnknownError', message: 'view unavailable' }, 500)
      if (typeof opts.viewDelayMs === 'number' && opts.viewDelayMs > 0) {
        state.viewPending = true
        setTimeout(function () { state.viewPending = false; endNoContent(response) }, opts.viewDelayMs)
        return
      }
      return endNoContent(response)
    }
    if (request.method === 'POST' && request.path === prefix + '/interrupt') return jsonReply(response, { data: {} })
    return jsonReply(response, { _tag: 'NotFoundError' }, 404)
  })
  const serverConfig = Object.assign({ id: opts.serverId !== undefined ? opts.serverId : 'auto', url: fake.url, password: 'secret', apiVersion: '2' }, opts.serverConfig)
  const server = normalizeServers([serverConfig])[0]
  return {
    fake: fake,
    server: server,
    state: state,
    sessionId: sessionId,
    completion: completion,
    close: function () { return fake.close() },
  }
}

/** One provider run against the fake server above. */
async function startAutoSeenFixture(options) {
  const opts = options === undefined ? {} : options
  const base = await startAutoSeenServer(opts)
  const ledger = createLedger()
  const providerOptions = {
    pathMap: [],
    ledger: ledger,
    activeRuns: new Map(),
    subscribeIdle: function (s, id, listener) { base.state.idleListener = listener; return function () {} },
    observation: opts.observation,
  }
  // `build` lets a test drive the same fixture through another provider (the
  // routed `opencode-auto`), which is expected to inherit auto-seen unchanged.
  const provider = typeof opts.build === 'function' ? opts.build(base.server, providerOptions) : createProvider(base.server, providerOptions)
  const run = await provider.start({ prompt: [{ type: 'text', text: 'do it' }], label: 'auto-seen' })
  return {
    fake: base.fake,
    server: base.server,
    ledger: ledger,
    run: run,
    state: base.state,
    sessionId: base.sessionId,
    completion: base.completion,
    close: async function () {
      try { await run.dispose() } catch (error) {}
      await base.fake.close()
    },
  }
}

/** Drive the fake turn to completion and return the provider result. */
async function settleAutoSeenRun(fixture) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && !(fixture.state.promptSeen === true && typeof fixture.state.idleListener === 'function')) {
    await new Promise(function (resolve) { setTimeout(resolve, 20) })
  }
  assert.equal(fixture.state.promptSeen, true, 'the prompt was sent')
  assert.equal(typeof fixture.state.idleListener, 'function', 'the provider subscribed to completion')
  fixture.state.idleListener(fixture.completion.kind, fixture.completion.data, { at: Date.now() })
  return Promise.race([
    fixture.run.result,
    new Promise(function (_, reject) { const timer = setTimeout(function () { reject(new Error('provider result timed out')) }, 5000); timer.unref() }),
  ])
}

async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check() === true) return true
    await new Promise(function (resolve) { setTimeout(resolve, 20) })
  }
  return check() === true
}

/** Give a background marker chain a bounded chance and report whether it wrote. */
async function viewAppears(fixture, timeoutMs) {
  return waitFor(function () { return viewsOf(fixture).length > 0 }, timeoutMs === undefined ? 400 : timeoutMs)
}

test('normalizeServers defaults autoSeenDelegations on and keeps an explicit false', function () {
  assert.equal(normalizeServers([{ id: 's', url: 'http://x' }])[0].autoSeenDelegations, true)
  assert.equal(normalizeServers([{ id: 's', url: 'http://x', autoSeenDelegations: true }])[0].autoSeenDelegations, true)
  assert.equal(normalizeServers([{ id: 's', url: 'http://x', autoSeenDelegations: false }])[0].autoSeenDelegations, false)
})

test('a completed async delegation clears the remote unread marker exactly once', async function () {
  const fixture = await startAutoSeenFixture()
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'completed')
    assert.equal(await viewAppears(fixture, 5000), true, 'the read marker was pushed')
    const views = viewsOf(fixture)
    assert.equal(views.length, 1, 'one view write per completed turn (the shared wait hook is disabled for provider runs)')
    assert.equal(views[0].method, 'POST')
    assert.equal(views[0].path, '/api/session/' + fixture.sessionId + '/view')
    const body = JSON.parse(views[0].body)
    assert.equal(body.idle, SEEN_IDLE, 'the marker carries the observed idle watermark (a wall clock is a no-op upstream)')
    // Two invalidations: the tracked run ending, then the read-marker refresh
    // (which is what makes the next board poll re-read `time.viewed`).
    assert.equal(await waitFor(function () { return fixture.server.snapshotEpoch >= 2 }, 5000), true, 'the cached listing is invalidated so the board re-reads time.viewed')
  } finally {
    await fixture.close()
  }
})

test('an errored async delegation stays unread', async function () {
  const fixture = await startAutoSeenFixture({
    completion: { kind: 'failed', data: { error: { name: 'ProviderAuthError', message: 'invalid api key' } } },
  })
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'error')
    assert.equal(await viewAppears(fixture), false, 'a failed run must stay in the unread section')
  } finally {
    await fixture.close()
  }
})

test('an aborted async delegation stays unread', async function () {
  const fixture = await startAutoSeenFixture({ completion: { kind: 'interrupted', data: { sessionID: 'ses_seen_2' } } })
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'aborted')
    assert.equal(await viewAppears(fixture), false, 'an aborted run stays visible for the user')
  } finally {
    await fixture.close()
  }
})

test('an intercepted (safety / content-filter) async delegation stays unread', async function () {
  // `safety` and `content-filter` are both intercepted outputs: the board labels
  // them 被拦截, so `stopReasonFor` maps them to `refusal` and the run must stay
  // in the unread section instead of being silently marked as read.
  for (const finish of ['safety', 'content-filter']) {
    const fixture = await startAutoSeenFixture({ finish: finish })
    try {
      const result = await settleAutoSeenRun(fixture)
      assert.equal(result.stopReason, 'refusal', finish + ' maps to refusal')
      assert.match(String(result.diagnostic), new RegExp('finish=' + finish))
      assert.equal(await viewAppears(fixture), false, finish + ' must stay unread')
    } finally {
      await fixture.close()
    }
  }
})

test('an unknown finish is not treated as a completed async delegation', async function () {
  // The whitelist means an unknown finish is an explicit non-success: the
  // parent gets an `error` (with the finish in the diagnostic), not "completed".
  const fixture = await startAutoSeenFixture({ finish: 'unknown' })
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'error')
    assert.match(String(result.diagnostic), /finish=unknown/)
    assert.equal(await viewAppears(fixture), false, 'an unknown finish stays unread')
  } finally {
    await fixture.close()
  }
})

test('an adapter success reported only via rawFinish is completed and marked read', async function () {
  // OpenCode 2.4.2 marks the canonical `finish` optional while carrying the
  // adapter's own reason in `rawFinish`; a real `end_turn` success must not be
  // mistaken for an unknown/abnormal end.
  const fixture = await startAutoSeenFixture({ omitFinish: true, rawFinish: 'end_turn' })
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'completed')
    assert.equal(result.diagnostic, undefined)
    assert.equal(await viewAppears(fixture, 5000), true, 'a rawFinish-normalized success is marked read')
    assert.deepEqual(JSON.parse(viewsOf(fixture)[0].body), { idle: SEEN_IDLE })
  } finally {
    await fixture.close()
  }
})

test('an unreadable assistant is reported as unreadable, not as a remote failure', async function () {
  // The turn settled but fetching its assistant message failed (transport/500):
  // that is a local read failure, so the parent gets a distinct diagnostic
  // instead of "the remote turn ended with finish=undefined".
  const fixture = await startAutoSeenFixture({ assistantFails: true })
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'error')
    assert.match(String(result.diagnostic), /^opencode: assistant unreadable: /)
    assert.doesNotMatch(String(result.diagnostic), /remote turn ended|finish=undefined/)
    assert.equal(fixture.ledger.list().rows[0].status, 'failed')
    assert.equal(await viewAppears(fixture), false, 'an unreadable answer is not marked read')
  } finally {
    await fixture.close()
  }
})

test('autoSeenDelegations: false keeps a completed delegation unread', async function () {
  const fixture = await startAutoSeenFixture({ serverConfig: { autoSeenDelegations: false } })
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'completed')
    assert.equal(await viewAppears(fixture), false)
  } finally {
    await fixture.close()
  }
})

test('a failing view write never changes the run result', async function () {
  const fixture = await startAutoSeenFixture({ viewFails: true })
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'completed', 'the marker write failure is swallowed')
    assert.equal(result.output[0].text, 'done')
    assert.equal(await viewAppears(fixture, 5000), true, 'the marker write was attempted')
    assert.equal(await waitFor(function () { return fixture.server.snapshotEpoch >= 2 }, 5000), true, 'the listing is still invalidated after a failed write')
    assert.equal(fixture.ledger.list().rows[0].status, 'ok')
  } finally {
    await fixture.close()
  }
})

test('the routed provider inherits auto-seen through createProvider', async function () {
  // `opencode-auto` is just a router over per-server createProvider instances:
  // one server keeps the routing decision trivial while proving the flag and
  // the settle-time write travel with the per-server provider.
  const fixture = await startAutoSeenFixture({
    serverId: 'routed',
    build: function (server, providerOptions) {
      return createRoutedProvider([server], Object.assign({}, providerOptions, {
        routing: { policies: ['round-robin'], failover: false },
      }))
    },
  })
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'completed')
    assert.equal(await viewAppears(fixture, 5000), true, 'the routed provider marks the completed run read')
    assert.equal(viewsOf(fixture).length, 1)
  } finally {
    await fixture.close()
  }
})

test('a completed run with no observed idle watermark never writes a marker', async function () {
  // No watermark means the marker cannot be bounded to the consumed turn; the
  // helper must skip instead of reading the session's (possibly newer) idle.
  const fixture = await startAutoSeenFixture({ omitIdleMessageTime: true })
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'completed')
    assert.equal(await viewAppears(fixture), false, 'no marker without an observed watermark')
    const sessionReads = fixture.fake.requests.filter(function (entry) {
      return entry.method === 'GET' && entry.path === '/api/session/' + fixture.sessionId
    })
    assert.equal(sessionReads.length, 0, 'the current idle is never re-read')
  } finally {
    await fixture.close()
  }
})

test('the marker pushes the observed watermark, never a newer session idle', async function () {
  // A turn finishing after the wait lock was released would move `time.idle`
  // forward; the write must still carry the watermark of the turn dsh consumed.
  const fixture = await startAutoSeenFixture({ idleOffset: 5000 })
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'completed')
    assert.equal(await viewAppears(fixture, 5000), true)
    assert.deepEqual(JSON.parse(viewsOf(fixture)[0].body), { idle: SEEN_IDLE })
    const sessionReads = fixture.fake.requests.filter(function (entry) {
      return entry.method === 'GET' && entry.path === '/api/session/' + fixture.sessionId
    })
    assert.equal(sessionReads.length, 0, 'the helper never re-reads the current idle after the lock was released')
  } finally {
    await fixture.close()
  }
})

test('a completed run clears the local observation row too', async function () {
  const seen = []
  const observation = { markSeen: function (serverId, sessionId, idle) { seen.push([serverId, sessionId, idle]) } }
  const fixture = await startAutoSeenFixture({ observation: observation })
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(seen, [['auto', fixture.sessionId, SEEN_IDLE]], 'the local half gets the same idle watermark as the remote marker (so a newer turn is not cleared)')
  } finally {
    await fixture.close()
  }
})

test('a completed run without an observed watermark keeps the local observation row', async function () {
  // The local card and the remote marker must agree: `markSessionSeen` skips as
  // `unobserved` when the wait captured no idle watermark, so hiding the local
  // card immediately would make it reappear on the next listing. Leave the row
  // to the remote marker / polling instead.
  const seen = []
  const observation = { markSeen: function (serverId, sessionId) { seen.push([serverId, sessionId]) } }
  const fixture = await startAutoSeenFixture({ omitIdleMessageTime: true, observation: observation })
  try {
    const result = await settleAutoSeenRun(fixture)
    assert.equal(result.stopReason, 'completed')
    assert.equal(await viewAppears(fixture), false, 'no marker without an observed watermark')
    // Also give a (wrongly) asynchronous local clear a bounded chance to fire.
    await new Promise(function (resolve) { setTimeout(resolve, 100) })
    assert.deepEqual(seen, [], 'no watermark means no remote marker and no local clear')
  } finally {
    await fixture.close()
  }
})

test('failed / opted-out runs never touch the local observation row', async function () {
  const failedSeen = []
  const failed = await startAutoSeenFixture({
    observation: { markSeen: function (serverId, sessionId) { failedSeen.push(sessionId) } },
    completion: { kind: 'failed', data: { error: { message: 'boom' } } },
  })
  try {
    await settleAutoSeenRun(failed)
    assert.deepEqual(failedSeen, [])
  } finally {
    await failed.close()
  }
  const disabledSeen = []
  const disabled = await startAutoSeenFixture({
    observation: { markSeen: function (serverId, sessionId) { disabledSeen.push(sessionId) } },
    serverConfig: { autoSeenDelegations: false },
  })
  try {
    await settleAutoSeenRun(disabled)
    assert.deepEqual(disabledSeen, [], 'the opt-out also keeps the local reminder')
  } finally {
    await disabled.close()
  }
})

/** Drive one synchronous wait (the shared `finish()` path) to completion. */
async function runSyncTurn(base) {
  const pending = asyncPrompt(base.server, base.sessionId, { text: 'do it' }, undefined, undefined, function (srv, id, listener) {
    base.state.idleListener = listener
    return function () {}
  })
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && !(base.state.promptSeen === true && typeof base.state.idleListener === 'function')) {
    await new Promise(function (resolve) { setTimeout(resolve, 20) })
  }
  assert.equal(base.state.promptSeen, true, 'the prompt was sent')
  assert.equal(typeof base.state.idleListener, 'function', 'the wait subscribed to completion')
  base.state.idleListener(base.completion.kind, base.completion.data, { at: Date.now() })
  return pending
}

test('a synchronously awaited turn marks its own idle watermark read', async function () {
  // The delegate/wait completion hook (`waitAssistant.finish`) used to write
  // `Date.now()`, which OpenCode 2.4.2 accepts with 204 but records nothing; it
  // must now push the watermark captured while the wait still owns the session.
  const base = await startAutoSeenServer()
  try {
    const outcome = await runSyncTurn(base)
    assert.equal(outcome.finish, 'stop')
    assert.equal(await viewAppears(base, 5000), true, 'the read marker was pushed')
    assert.equal(viewsOf(base).length, 1)
    assert.deepEqual(JSON.parse(viewsOf(base)[0].body), { idle: SEEN_IDLE })
    assert.equal(await waitFor(function () { return base.server.snapshotEpoch > 0 }, 5000), true, 'the sync hook also drops the cached listing after writing')
  } finally {
    await base.close()
  }
})

test('a failed synchronous wait does not mark the session read', async function () {
  const base = await startAutoSeenServer({
    completion: { kind: 'failed', data: { error: { name: 'ProviderAuthError', message: 'invalid api key' } } },
  })
  try {
    await assert.rejects(runSyncTurn(base), /remote session failed/)
    assert.equal(await viewAppears(base), false, 'a failed turn stays unread')
  } finally {
    await base.close()
  }
})

test('autoSeenDelegations: false also disables the synchronous wait marker', async function () {
  const base = await startAutoSeenServer({ serverConfig: { autoSeenDelegations: false } })
  try {
    const outcome = await runSyncTurn(base)
    assert.equal(outcome.finish, 'stop')
    assert.equal(await viewAppears(base), false)
  } finally {
    await base.close()
  }
})

test('a tool-calls synchronous wait is a normal completion and marks the session read', async function () {
  // `tool-calls` is the other whitelisted finish (the model ended its turn to
  // call tools); the sync hook must mark it read just like `stop`.
  const base = await startAutoSeenServer({ finish: 'tool-calls' })
  try {
    const outcome = await runSyncTurn(base)
    assert.equal(outcome.finish, 'tool-calls')
    assert.equal(stopReasonFor(outcome, false), 'completed')
    assert.equal(await viewAppears(base, 5000), true, 'tool-calls is a normal completion')
    assert.deepEqual(JSON.parse(viewsOf(base)[0].body), { idle: SEEN_IDLE })
  } finally {
    await base.close()
  }
})

test('a max-tokens / refusal / errored / intercepted / unknown synchronous wait keeps the session unread', async function () {
  // `finish` is whitelisted: only `stop`/`tool-calls` are a completion. `length`
  // (max-tokens), `content-filter` and `safety` (intercepted), a bare `error`
  // ending and `unknown` are abnormal, so the shared finish hook must leave the
  // unread dot in place — same rule as the async provider's `stopReasonFor`,
  // asserted here on the same outcome object to prove the two paths agree.
  const expectedStopReason = {
    length: 'max-tokens',
    'content-filter': 'refusal',
    safety: 'refusal',
    error: 'error',
    unknown: 'error',
  }
  for (const finish of Object.keys(expectedStopReason)) {
    const base = await startAutoSeenServer({ finish: finish })
    try {
      const outcome = await runSyncTurn(base)
      assert.equal(outcome.finish, finish)
      assert.equal(stopReasonFor(outcome, false), expectedStopReason[finish], finish + ' maps consistently with the async provider')
      assert.notEqual(stopReasonFor(outcome, false), 'completed')
      assert.equal(await viewAppears(base), false, finish + ' must stay unread')
    } finally {
      await base.close()
    }
  }
})

test('the synchronous finish hook does not await the marker write', async function () {
  // A slow `view` response must not delay the awaited turn's result: dsh has
  // already consumed the output, so the marker is fire-and-forget.
  const base = await startAutoSeenServer({ viewDelayMs: 3000 })
  try {
    const started = Date.now()
    const outcome = await runSyncTurn(base)
    const elapsed = Date.now() - started
    assert.equal(outcome.finish, 'stop')
    assert.ok(elapsed < 1500, 'finish returned before the marker write completed (took ' + elapsed + 'ms)')
    assert.equal(await waitFor(function () { return viewsOf(base).length > 0 }, 5000), true)
  } finally {
    await base.close()
  }
})

function neverIdleServer(options) {
  const state = { interrupts: 0, sessionId: options.sessionId }
  const interruptSeen = Promise.withResolvers()
  return startFakeServer(function (request, response) {
    if (request.path === '/api/info') return jsonReply(response, { version: '2.4.2', pid: 1, urls: [] })
    if (request.path === '/api/agent') return jsonReply(response, { _tag: 'NotFoundError' }, 404)
    if (request.method === 'POST' && request.path === '/api/session') {
      return jsonReply(response, { data: { id: state.sessionId, title: 'x', location: { directory: '/tmp' } } })
    }
    // The never-idle turn: an empty message list means "still running", so only
    // the wait budget or an interrupt can settle it.
    if (request.path === '/api/session/' + state.sessionId + '/message') return jsonReply(response, { data: [] })
    if (request.method === 'POST' && request.path === '/api/session/' + state.sessionId + '/prompt') return jsonReply(response, { data: {} })
    if (request.method === 'POST' && request.path === '/api/session/' + state.sessionId + '/interrupt') {
      state.interrupts += 1
      interruptSeen.resolve()
      return jsonReply(response, { data: { interrupted: true } })
    }
    return jsonReply(response, { _tag: 'NotFoundError' }, 404)
  }).then(function (fake) {
    fake.state = state
    fake.interruptSeen = interruptSeen
    return fake
  })
}

test('a settled timeout does not interrupt the still-running remote turn', async function () {
  // The 15-minute (here: 120ms) wait budget expiring means "stop waiting", not
  // "kill the run": dsh disposes every settled activation, so dispose() must not
  // turn the timeout into POST /interrupt. The remote turn keeps working.
  const fake = await neverIdleServer({ sessionId: 'ses_wait_timeout' })
  const servers = normalizeServers([{ id: 'waittimeout', url: fake.url, password: 'secret', apiVersion: '2' }])
  const provider = createProvider(servers[0], { pathMap: [], ledger: createLedger(), activeRuns: new Map(), waitMs: 120 })
  try {
    const run = await provider.start({ prompt: [{ type: 'text', text: 'a long job' }], label: 'long' })
    const result = await run.result
    assert.equal(result.stopReason, 'error')
    assert.match(String(result.diagnostic), /timeout/)
    await run.dispose()
    assert.equal(fake.state.interrupts, 0, 'a timed-out but still running remote turn must not be interrupted')
  } finally {
    await fake.close()
  }
})

test('cancelling an unsettled delegation still interrupts the remote turn', async function () {
  // The opt-out is only for settled runs: an explicit cancel/dispose while the
  // turn is still being awaited is exactly when the remote must stop.
  const fake = await neverIdleServer({ sessionId: 'ses_wait_cancel' })
  const servers = normalizeServers([{ id: 'waitcancel', url: fake.url, password: 'secret', apiVersion: '2' }])
  const provider = createProvider(servers[0], { pathMap: [], ledger: createLedger(), activeRuns: new Map(), waitMs: 5000 })
  try {
    const run = await provider.start({ prompt: [{ type: 'text', text: 'cancel me' }], label: 'cancel' })
    const disposal = run.dispose()
    await fake.interruptSeen.promise
    const result = await run.result
    await disposal
    assert.equal(result.stopReason, 'aborted')
    assert.ok(fake.state.interrupts >= 1, 'cancelling an unsettled run must interrupt it')
  } finally {
    await fake.close()
  }
})

test('waitMs 0 disables the deadline (an abort still settles the wait)', async function () {
  // A zero budget used to mean `Date.now() + 0`, i.e. an immediate timeout. It is
  // now the explicit "wait as long as the remote turn takes" opt-in.
  const fake = await neverIdleServer({ sessionId: 'ses_no_deadline' })
  const servers = normalizeServers([{ id: 'nodeadline', url: fake.url, password: 'secret', apiVersion: '2' }])
  const server = servers[0]
  const controller = new AbortController()
  const started = Date.now()
  try {
    const pending = waitAssistant(server, 'ses_no_deadline', undefined, controller.signal, 0, undefined, { id: '', createdAt: undefined }, { lock: false })
    // Well past the 300ms first poll: a zero-deadline implementation would have
    // rejected with "opencode: timeout" before this abort.
    setTimeout(function () { controller.abort() }, 700)
    await assert.rejects(pending, /aborted/)
    assert.ok(Date.now() - started < 3000, 'the abort settled the wait instead of a deadline')
  } finally {
    await fake.close()
  }
})

test('a timed-out opencode_prompt wait leaves the remote turn running too', async function () {
  // `opencode_prompt(wait=true)` shares `delegate.waitMs`. Its timeout path has
  // no dispose at all (the tool is not an activation), so the only risk was the
  // wait itself interrupting: it must simply stop waiting.
  const fake = await neverIdleServer({ sessionId: 'ses_prompt_timeout' })
  const servers = normalizeServers([{ id: 'promptwait', url: fake.url, password: 'secret', apiVersion: '2' }])
  try {
    await assert.rejects(
      sendSessionMessage(servers[0], 'ses_prompt_timeout', { text: 'long prompt' }, { wait: true, waitMs: 120 }),
      /timeout/,
    )
    assert.equal(fake.state.interrupts, 0, 'timing out an awaited prompt must not interrupt the remote turn')
  } finally {
    await fake.close()
  }
})

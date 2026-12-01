/**
 * Inbox transport tests: the generated client must hit OpenCode's native
 * `/api/session/{id}/inbox` endpoints, and the prompt body must carry the
 * `delivery` / `resume` fields the server expects.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { resetOcClients } from '../lib/oc-client.js'
import { cancelInbox, describeInboxItem, inboxCompatibilityHint, inboxVersionHint, listInbox, updateInboxDelivery } from '../lib/inbox.js'
import { buildPrompt } from '../lib/delegate.js'
import { registerTools } from '../lib/tools.js'

const ITEM = { id: 'inbox_1', sessionID: 'ses_1', time: { created: 1 }, type: 'user', payload: { text: 'queue this' }, delivery: 'steer' }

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
  const servers = normalizeServers([{ id: 'v2', url: url, password: 'secret', apiVersion: '2' }])
  assert.equal(servers.length, 1)
  return servers[0]
}

test('listInbox reads GET /api/session/{id}/inbox with Basic auth', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) { reply(response, 200, { data: [ITEM] }) })
  try {
    const items = await listInbox(makeServer(fake.url), 'ses_1')
    assert.equal(items.length, 1)
    assert.equal(items[0].id, 'inbox_1')
    assert.equal(fake.requests[0].method, 'GET')
    assert.equal(fake.requests[0].url, '/api/session/ses_1/inbox')
    assert.match(fake.requests[0].headers.authorization, /^Basic /)
  } finally {
    await fake.close()
  }
})

test('updateInboxDelivery PATCHes the item delivery', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) { reply(response, 204) })
  try {
    await updateInboxDelivery(makeServer(fake.url), 'ses_1', 'inbox_1', 'queue')
    assert.equal(fake.requests[0].method, 'PATCH')
    assert.equal(fake.requests[0].url, '/api/session/ses_1/inbox/inbox_1')
    assert.deepEqual(JSON.parse(fake.requests[0].body), { delivery: 'queue' })
  } finally {
    await fake.close()
  }
})

test('updateInboxDelivery refuses an unknown delivery without calling the server', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) { reply(response, 204) })
  try {
    const server = makeServer(fake.url)
    await assert.rejects(updateInboxDelivery(server, 'ses_1', 'inbox_1', 'later'), /steer or queue/)
    assert.equal(fake.requests.length, 0)
  } finally {
    await fake.close()
  }
})

test('cancelInbox DELETEs the item', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) { reply(response, 204) })
  try {
    await cancelInbox(makeServer(fake.url), 'ses_1', 'inbox_1')
    assert.equal(fake.requests[0].method, 'DELETE')
    assert.equal(fake.requests[0].url, '/api/session/ses_1/inbox/inbox_1')
  } finally {
    await fake.close()
  }
})

test('describeInboxItem formats id / type / delivery / preview and tolerates junk', function () {
  assert.equal(describeInboxItem(ITEM), 'inbox_1 · user · steer — queue this')
  assert.equal(describeInboxItem({ id: 'x', type: 'synthetic', delivery: 'queue', payload: {} }), 'x · synthetic · queue')
  assert.equal(describeInboxItem(undefined), '(no id) · unknown · ?')
  const long = describeInboxItem({ id: 'y', type: 'user', delivery: 'steer', payload: { text: 'z'.repeat(500) } })
  assert.ok(long.length < 160)
})

test('buildPrompt carries delivery and resume into the prompt body', async function () {
  const server = { id: 'v2', url: 'http://127.0.0.1:1', apiVersion: '2' }
  const queued = await buildPrompt(server, 'hello', { delivery: 'queue', resume: false })
  assert.equal(queued.text, 'hello')
  assert.equal(queued.delivery, 'queue')
  assert.equal(queued.resume, false)
  const plain = await buildPrompt(server, 'hello', {})
  assert.equal(plain.delivery, undefined)
  assert.equal(plain.resume, undefined)
  const bogus = await buildPrompt(server, 'hello', { delivery: 'now' })
  assert.equal(bogus.delivery, undefined)
})

test('inboxVersionHint names the 2.0–2.3 gap and stays silent for known/newer versions', () => {
  assert.match(inboxVersionHint('2.3'), /requires OpenCode >= 2\.4/)
  assert.match(inboxVersionHint('2.3.1'), /requires OpenCode >= 2\.4/)
  assert.match(inboxVersionHint('2.0.0'), /requires OpenCode >= 2\.4/)
  assert.equal(inboxVersionHint('2.4.0'), null)
  assert.equal(inboxVersionHint('2.4.2'), null)
  assert.equal(inboxVersionHint('2.10.0'), null)
  assert.equal(inboxVersionHint('3.0.0'), null)
  assert.equal(inboxVersionHint('1.18.10'), null)
  assert.equal(inboxVersionHint(''), null)
  assert.equal(inboxVersionHint(undefined), null)
})

test('inboxCompatibilityHint probes an unprobed server and hints on a real 2.3 answer', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url !== undefined && request.url.indexOf('/api/info') === 0) return reply(response, 200, { version: '2.3.1' })
    return reply(response, 404, { _tag: 'NotFoundError' })
  })
  try {
    const server = normalizeServers([{ id: 'old', url: fake.url, password: 'secret' }])[0]
    const hint = await inboxCompatibilityHint(server)
    assert.match(hint, /requires OpenCode >= 2\.4/)
    assert.match(hint, /server old/, 'the hint names the server')
    assert.equal(server.versionProbe.reason, 'probe-ok')
  } finally {
    await fake.close()
  }
})

test('a failed probe (404) is never reported as an old OpenCode version', async function () {
  const fake = await startServer(function (request, response) {
    return reply(response, 404, { _tag: 'NotFoundError' })
  })
  try {
    const server = normalizeServers([{ id: 'bad', url: fake.url, password: 'secret' }])[0]
    // /api/info 404 says "wrong url / proxy / still starting", not "2.3".
    assert.equal(await inboxCompatibilityHint(server), null)
  } finally {
    await fake.close()
  }
})

/** Register the real tool set with no spies: opencode_prompt uses its real transport. */
function promptTool(servers) {
  const definitions = []
  registerTools({
    servers: servers,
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
  const tool = definitions.find(function (definition) { return definition.name === 'opencode_prompt' })
  assert.ok(tool !== undefined, 'opencode_prompt must be registered')
  return tool
}

test('fire-and-forget prompt prints the inbox id for steer and queue without another request', async function () {
  for (const delivery of ['steer', 'queue']) {
    resetOcClients()
    const fake = await startServer(function (request, response) {
      const body = request.body === '' ? {} : JSON.parse(request.body)
      return reply(response, 200, { data: { id: 'inbox_1', sessionID: 'ses_1', type: 'user', time: { created: 1 }, payload: { text: body.text }, delivery: body.delivery } })
    })
    try {
      const text = await promptTool([makeServer(fake.url)]).execute({ server: 'v2', session: 'ses_1', message: 'hello', delivery: delivery })
      assert.equal(fake.requests.length, 1, 'no list round-trip is needed to learn the id')
      assert.equal(JSON.parse(fake.requests[0].body).delivery, delivery)
      assert.match(text, new RegExp('inboxId=inbox_1, delivery=' + delivery))
      assert.match(text, /opencode_inbox\(action=steer\|queue\|cancel, id=inbox_1\)/)
      assert.match(text, /while the message is still unconsumed/)
      assert.match(text, /opencode_messages or opencode_progress/)
    } finally {
      await fake.close()
    }
  }
})

test('fire-and-forget prompt without an inbox id keeps the old output and says so', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) { reply(response, 200, { data: {} }) })
  try {
    const text = await promptTool([makeServer(fake.url)]).execute({ server: 'v2', session: 'ses_1', message: 'hello' })
    assert.match(text, /^sent to ses_1 on v2 \(no inbox id returned by this server\);/)
    assert.doesNotMatch(text, /inboxId=/)
    assert.match(text, /read the reply with opencode_messages or opencode_progress/)
  } finally {
    await fake.close()
  }
})

test('an inbox id without an echoed delivery does not invent a delivery or a cancel hint', async function () {
  resetOcClients()
  const fake = await startServer(function (request, response) {
    // No `delivery` in the payload: 2.4 echoes it, but never assume it.
    return reply(response, 200, { data: { id: 'inbox_2', sessionID: 'ses_1', type: 'user', time: { created: 1 }, payload: { text: 'x' } } })
  })
  try {
    const text = await promptTool([makeServer(fake.url)]).execute({ server: 'v2', session: 'ses_1', message: 'hello', delivery: 'queue' })
    assert.match(text, /inboxId=inbox_2/)
    assert.doesNotMatch(text, /delivery=/)
    assert.doesNotMatch(text, /opencode_inbox/)
    assert.match(text, /read the reply with opencode_messages or opencode_progress/)
  } finally {
    await fake.close()
  }
})

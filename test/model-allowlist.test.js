/**
 * Allowlist enforcement at the write chokepoints.
 *
 * The two functions that can write a remote model are `ensureSession` (session
 * creation) and `prepareTurn` (the v2 `POST /session/{id}/model` switch). A
 * refusal must happen **before** either issues a request: a rejected model that
 * still created a session (or switched the agent before failing on the model)
 * would leave remote side effects behind for a call that was supposed to be
 * refused locally.
 *
 * The tool layer is checked too: the `model` parameter advertises the allowed
 * refs as an `enum` when a policy exists, and a continuation without `model=`
 * is refused when the session's current model is not allowed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { ensureSession, prepareTurn } from '../lib/session-run.js'
import { makeToolHarness } from './helpers/tool-harness.js'

function startFake() {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const chunks = []
      request.on('data', function (chunk) { chunks.push(chunk) })
      request.on('end', function () {
        const entry = { method: request.method, url: request.url, body: Buffer.concat(chunks).toString('utf8') }
        requests.push(entry)
        const path = request.url.split('?')[0]
        const reply = function (status, value) {
          response.writeHead(status, { 'content-type': 'application/json' })
          response.end(JSON.stringify(value))
        }
        if (path === '/api/info') return reply(200, { version: '2.4.2' })
        if (path === '/api/session' && request.method === 'POST') return reply(200, { data: { id: 'ses_new' } })
        // A session a human re-pinned to a model outside the allowlist.
        if (path === '/api/session/ses_pin') return reply(200, { data: { id: 'ses_pin', model: { id: 'gpt-5', providerID: 'openai' } } })
        if (path === '/api/session/ses_ok') return reply(200, { data: { id: 'ses_ok', model: { id: 'flash', providerID: 'token-plan', variant: 'high' } } })
        if (path === '/api/session/ses_switch/model') {
          response.writeHead(204)
          response.end()
          return
        }
        if (path === '/api/session/ses_ok/prompt' && request.method === 'POST') return reply(200, { data: { id: 'inbox_1' } })
        return reply(404, {})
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

function policyServer(fake, allowlist, extra) {
  return normalizeServers([Object.assign({ id: 'n100', url: fake.url, password: 'secret', allowedModels: allowlist }, extra)])[0]
}

test('creating a session refuses an omitted model when a policy exists, before any request', async function () {
  const fake = await startFake()
  try {
    const server = policyServer(fake, ['token-plan/flash#high'])
    await assert.rejects(ensureSession(server, { title: 'x' }), /restricts delegation models \(servers\[\]\.allowedModels: token-plan\/flash#high\)/)
    assert.equal(fake.requests.length, 0, 'no session may be created for a rejected model')
  } finally {
    await fake.close()
  }
})

test('creating a session refuses a disallowed model, before any request', async function () {
  const fake = await startFake()
  try {
    const server = policyServer(fake, ['token-plan/flash#high'])
    await assert.rejects(
      ensureSession(server, { title: 'x', model: { providerID: 'openai', modelID: 'gpt-5' } }),
      /openai\/gpt-5 is not allowed on server n100/,
    )
    assert.equal(fake.requests.length, 0)
  } finally {
    await fake.close()
  }
})

test('an allowlisted model is created with its exact variant', async function () {
  const fake = await startFake()
  try {
    const server = policyServer(fake, ['token-plan/flash#high'])
    const id = await ensureSession(server, { title: 'x', model: { providerID: 'token-plan', modelID: 'flash', variant: 'high' } })
    assert.equal(id, 'ses_new')
    const created = fake.requests.filter(function (entry) { return entry.method === 'POST' && entry.url === '/api/session' })
    assert.equal(created.length, 1)
    assert.deepEqual(JSON.parse(created[0].body).model, { id: 'flash', providerID: 'token-plan', variant: 'high' }, 'the variant reaches session.create')
  } finally {
    await fake.close()
  }
})

test('a servers[].model default outside the allowlist is refused at creation', async function () {
  const fake = await startFake()
  try {
    const server = policyServer(fake, ['token-plan/flash#high'], { model: { providerID: 'openai', modelID: 'gpt-5' } })
    await assert.rejects(ensureSession(server, { title: 'x' }), /openai\/gpt-5 is not allowed on server n100/)
    assert.equal(fake.requests.length, 0, 'the configured default is checked, not trusted')
  } finally {
    await fake.close()
  }
})

test('a disallowed switch is refused before the agent is touched', async function () {
  const fake = await startFake()
  try {
    const server = policyServer(fake, ['token-plan/flash#high'])
    // The agent is part of the same turn: prepareTurn switches it first, so a
    // late model rejection would leave the session half-applied.
    await assert.rejects(
      prepareTurn(server, 'ses_switch', { agent: 'plan', model: { providerID: 'openai', modelID: 'gpt-5' } }),
      /openai\/gpt-5 is not allowed on server n100/,
    )
    assert.equal(fake.requests.length, 0, 'neither the agent nor the model may be written')
  } finally {
    await fake.close()
  }
})

test('an allowlisted switch reaches POST /session/{id}/model', async function () {
  const fake = await startFake()
  try {
    const server = policyServer(fake, ['token-plan/flash#high'])
    await prepareTurn(server, 'ses_switch', { model: { providerID: 'token-plan', modelID: 'flash', variant: 'high' } })
    const writes = fake.requests.filter(function (entry) { return entry.url === '/api/session/ses_switch/model' })
    assert.equal(writes.length, 1)
    assert.deepEqual(JSON.parse(writes[0].body), { model: { id: 'flash', providerID: 'token-plan', variant: 'high' } })
  } finally {
    await fake.close()
  }
})

test('the model parameter advertises an enum only when a policy exists', function () {
  const restricted = makeToolHarness(normalizeServers([
    { id: 'n100', url: 'http://127.0.0.1:1', allowedModels: ['token-plan/deepseek-v4.1-flash#high', 'xai/grok-4.7#high'] },
  ]))
  assert.deepEqual(restricted.tool('opencode_delegate').parameters.model.enum, ['token-plan/deepseek-v4.1-flash#high', 'xai/grok-4.7#high'])
  assert.deepEqual(restricted.tool('opencode_prompt').parameters.model.enum, ['token-plan/deepseek-v4.1-flash#high', 'xai/grok-4.7#high'])

  const unrestricted = makeToolHarness(normalizeServers([{ id: 'n100', url: 'http://127.0.0.1:1' }]))
  assert.equal('enum' in unrestricted.tool('opencode_delegate').parameters.model, false)
  assert.equal('enum' in unrestricted.tool('opencode_prompt').parameters.model, false)
})

test('a continuation without model= is refused when the session is pinned outside the list', async function () {
  const fake = await startFake()
  try {
    const servers = normalizeServers([{ id: 'n100', url: fake.url, password: 'secret', allowedModels: ['token-plan/flash#high'] }])
    const harness = makeToolHarness(servers)
    const text = await harness.tool('opencode_prompt').execute({ session: 'ses_pin', message: 'carry on' })
    assert.match(text, /^opencode_prompt: openai\/gpt-5 is not allowed on server n100/)
    const prompts = fake.requests.filter(function (entry) { return entry.url === '/api/session/ses_pin/prompt' })
    assert.equal(prompts.length, 0, 'the prompt must not be sent to a disallowed model')
  } finally {
    await fake.close()
  }
})

test('a continuation on an allowed session model still sends the prompt', async function () {
  const fake = await startFake()
  try {
    const servers = normalizeServers([{ id: 'n100', url: fake.url, password: 'secret', allowedModels: ['token-plan/flash#high'] }])
    const harness = makeToolHarness(servers)
    const text = await harness.tool('opencode_prompt').execute({ session: 'ses_ok', message: 'carry on' })
    assert.match(text, /^sent to ses_ok on n100/)
    assert.equal(fake.requests.filter(function (entry) { return entry.url === '/api/session/ses_ok/prompt' }).length, 1)
  } finally {
    await fake.close()
  }
})
test('an explicit disallowed model is refused in the prompt tool, before the switch', async function () {
  const fake = await startFake()
  try {
    const servers = normalizeServers([{ id: 'n100', url: fake.url, password: 'secret', allowedModels: ['token-plan/flash#high'] }])
    const harness = makeToolHarness(servers)
    const text = await harness.tool('opencode_prompt').execute({ session: 'ses_switch', message: 'go', model: 'openai/gpt-5' })
    assert.match(text, /^opencode_prompt: openai\/gpt-5 is not allowed on server n100/)
    assert.equal(fake.requests.length, 0, 'neither the session read nor the model switch may happen')
  } finally {
    await fake.close()
  }
})

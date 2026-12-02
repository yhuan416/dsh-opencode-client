/**
 * `GET|POST /api/opencode-client/policy`: the configuration path for the
 * delegation model allowlist (the settings page and external automation).
 *
 * The write is strict on purpose: the config loader drops unusable entries with
 * a startup warning, but a UI/API write must answer 400 instead of accepting
 * something that would silently not take effect.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createRoutes } from '../lib/routes.js'
import { normalizeAllowedModels, normalizeServers } from '../lib/config.js'
import { applyFleetAllowlist, describePolicy } from '../lib/model-policy.js'

const FLEET = normalizeAllowedModels(['fleet/model'])

function setup(extraPolicy) {
  const servers = applyFleetAllowlist(
    normalizeServers([
      { id: 'a', url: 'http://127.0.0.1:1', allowedModels: ['p/m#high'] },
      { id: 'b', url: 'http://127.0.0.1:2', allowedModels: [] },
      { id: 'c', url: 'http://127.0.0.1:3' },
    ]),
    FLEET,
  )
  const calls = []
  const policy = Object.assign({
    available: function () { return true },
    read: function () { return describePolicy(servers, FLEET) },
    write: function (patch) {
      calls.push(patch)
      return Promise.resolve({ ok: true })
    },
  }, extraPolicy)
  const routes = createRoutes({
    servers: servers,
    delegate: {},
    observation: {},
    board: {},
    config: {},
    policy: policy,
    normalizeServers: function (list) { return list },
  })
  return {
    calls: calls,
    get: function () { return routes.find(function (route) { return route.path === '/api/opencode-client/policy' && route.methods.includes('GET') }) },
    post: function () { return routes.find(function (route) { return route.path === '/api/opencode-client/policy' && route.methods.includes('POST') }) },
    routes: routes,
  }
}

function postJson(route, body) {
  return route.fetch(new Request('http://127.0.0.1:3080/api/opencode-client/policy', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), {})
}

test('GET reports the effective policy and where each server list comes from', async function () {
  const { get } = setup()
  const response = await get().fetch(new Request('http://127.0.0.1:3080/api/opencode-client/policy'), {})
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.editable, true)
  assert.deepEqual(body.fleet, ['fleet/model'])
  assert.deepEqual(body.servers.map(function (row) { return [row.id, row.mode] }), [
    ['a', 'server'],
    ['b', 'opt-out'],
    ['c', 'fleet'],
  ])
  assert.deepEqual(body.servers[0].allowedModels, ['p/m#high'])
  assert.equal(body.servers[1].allowedModels, null)
  assert.deepEqual(body.servers[2].allowedModels, ['fleet/model'], 'the inherited list is materialized for display')
})

test('GET answers 400 when no policy service is mounted', async function () {
  const routes = createRoutes({ servers: [], delegate: {}, observation: {}, board: {}, config: {}, normalizeServers: function (l) { return l } })
  const route = routes.find(function (item) { return item.path === '/api/opencode-client/policy' })
  const response = await route.fetch(new Request('http://127.0.0.1:3080/api/opencode-client/policy'), {})
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /policy 不可用/)
})

test('POST canonicalizes refs before writing (trim, #default folded, dedupe)', async function () {
  const { post, calls } = setup()
  const response = await postJson(post(), { fleet: [' p/m#default ', 'p/m', 'x/y#*'] })
  assert.equal(response.status, 200)
  assert.deepEqual(calls, [{ fleet: ['p/m', 'x/y#*'] }])
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.reloading, true, 'the plugin reloads; the caller re-reads GET /policy')
  assert.equal('policy' in body, false, 'the pre-reload view is not echoed as if it were the new state')
})

test('POST rejects an unusable ref instead of accepting a silent no-op', async function () {
  const { post, calls } = setup()
  const response = await postJson(post(), { fleet: ['not-a-ref'] })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /无法解析的模型 ref/)
  assert.deepEqual(calls, [], 'nothing is written')
})

test('POST maps a per-server patch, keeping [] as an explicit opt-out and null as "remove"', async function () {
  const { post, calls } = setup()
  const response = await postJson(post(), { servers: { a: ['p/m#low'], b: [], c: null } })
  assert.equal(response.status, 200)
  assert.deepEqual(calls, [{ servers: { a: ['p/m#low'], b: [], c: null } }])
})

test('POST rejects an empty patch and a malformed body', async function () {
  const { post } = setup()
  const empty = await postJson(post(), {})
  assert.equal(empty.status, 400)
  assert.match((await empty.json()).error, /没有要更新的字段/)

  const malformed = await post().fetch(new Request('http://127.0.0.1:3080/api/opencode-client/policy', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{oops',
  }), {})
  assert.equal(malformed.status, 400)
  assert.match((await malformed.json()).error, /invalid body/)
})

test('POST surfaces a write failure (e.g. an unknown server id) as 400', async function () {
  const { post } = setup({ write: function () { return Promise.resolve({ ok: false, error: 'unknown server z' }) } })
  const response = await postJson(post(), { servers: { z: [] } })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error, 'unknown server z')
})

test('POST is refused when the profile has no config editor', async function () {
  const { post } = setup({ available: function () { return false } })
  const response = await postJson(post(), { fleet: ['p/m'] })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /config-editor/)
})

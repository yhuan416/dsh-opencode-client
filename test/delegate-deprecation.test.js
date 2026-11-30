/**
 * The blocking delegation route is deprecated in 1.x (removal planned in 2.0):
 * it must keep working AND say so on every response, so callers can migrate
 * without reading the docs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createRoutes } from '../lib/routes.js'

test('POST /delegate keeps working and carries Deprecation headers', async function () {
  const routes = createRoutes({
    servers: [{ id: 's1', url: 'http://127.0.0.1:1' }],
    delegate: function () { return Promise.resolve({ sessionId: 'ses_dep', text: 'ok' }) },
    observation: {},
    board: {},
    config: {},
  })
  const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/delegate' })
  assert.ok(route !== undefined)
  const response = await route.fetch({
    url: '/api/opencode-client/delegate',
    method: 'POST',
    json: function () { return Promise.resolve({ server: 's1', task: 'do it' }) },
  })
  assert.equal(response.status, 200)
  // RFC 9745: a Structured Field Date, not the old draft's `true`.
  assert.match(String(response.headers.get('deprecation')), /^@\d+$/)
  assert.match(String(response.headers.get('sunset')), /GMT$/)
  assert.match(String(response.headers.get('link')), /rel="deprecation"/)
  const payload = await response.json()
  assert.deepEqual(payload, { ok: true, sessionId: 'ses_dep', text: 'ok' })
})

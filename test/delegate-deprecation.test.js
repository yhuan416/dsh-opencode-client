/**
 * The blocking delegation route is deprecated in 1.x (removal planned in 2.0):
 * it must keep working AND say so on every response, so callers can migrate
 * without reading the docs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { BLOCKING_ROUTE_DEPRECATION, createRoutes } from '../lib/routes.js'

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
  // RFC 9745: a Structured Field Date, not the old draft's `true`; both dates
  // are committed constants so a typo cannot pass unnoticed.
  assert.equal(response.headers.get('deprecation'), BLOCKING_ROUTE_DEPRECATION.since)
  assert.equal(response.headers.get('sunset'), BLOCKING_ROUTE_DEPRECATION.sunset)
  assert.equal(BLOCKING_ROUTE_DEPRECATION.since, '@1795996800', '2026-11-30T00:00:00Z: 1.4.1 release line')
  assert.equal(BLOCKING_ROUTE_DEPRECATION.sunset, 'Mon, 01 Mar 2027 00:00:00 GMT', '2.0.0 milestone target')
  assert.match(String(response.headers.get('link')), /rel="deprecation"/)
  const payload = await response.json()
  assert.deepEqual(payload, { ok: true, sessionId: 'ses_dep', text: 'ok' })
})

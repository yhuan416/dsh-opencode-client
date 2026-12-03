/**
 * `opencode_children` rendering (`lib/manage.js`): a child session row must show
 * what the child ran with and how it ended. A v2 session carries `agent` and no
 * `mode` (`mode` is an agent-definition field), so `agent` is what identifies it;
 * model/outcome/cost already come from `summarizeSession`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { sessionChildren } from '../lib/manage.js'

const CHILDREN = [
  // Distinct minutes on `updated` so a renderer that used `createdAt` (0 here)
  // would produce a different timestamp and fail the assertion below.
  { id: 'ses_c1', title: 'child one', parentID: 'ses_p', agent: 'build', model: { id: 'flash', providerID: 'token-plan', variant: 'high' }, outcome: 'succeeded', cost: 0.25, time: { created: 0, updated: 120000 } },
  // A bare child: no facts, and cost 0 must not print `$0.00`.
  { id: 'ses_c2', title: 'child two', parentID: 'ses_p', cost: 0, time: { created: 0, updated: 60000 } },
  // A legacy `mode` (agent-definition field) must never be rendered as `mode=`,
  // an unknown outcome prints as-is, and a sub-cent cost stays distinguishable
  // from free.
  { id: 'ses_c3', title: 'child three', parentID: 'ses_p', mode: 'primary', outcome: 'unknown-outcome', cost: 0.001, time: { created: 0, updated: 30000 } },
  // The other side of the half-cent boundary: 0.007 rounds to one cent and must
  // not be labelled "<$0.01".
  { id: 'ses_c4', title: 'child four', parentID: 'ses_p', cost: 0.007, time: { created: 0, updated: 90000 } },
]

function startFake(payload) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      requests.push(request.url)
      const path = request.url.split('?')[0]
      if (path === '/api/info') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ version: '2.4.2' }))
        return
      }
      if (path === '/api/session') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: payload, cursor: {} }))
        return
      }
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{}')
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        close: function () { return new Promise(function (done) { server.closeAllConnections(); server.close(done) }) },
      })
    })
  })
}

test('child rows carry model, agent, outcome and cost, with the time before the facts', async function () {
  const fake = await startFake(CHILDREN)
  try {
    const server = normalizeServers([{ id: 'n100', url: fake.url, password: 'secret' }])[0]
    const result = await sessionChildren(server, 'ses_p')
    assert.equal(result.count, 4)
    assert.equal(result.rows[0].agent, 'build')
    assert.equal(result.rows[0].model, 'token-plan/flash#high')

    assert.match(result.text, /^- ses_c1 \| child one \| 1970-01-01 00:02 \| token-plan\/flash#high · agent=build · succeeded · \$0\.25$/m)
    assert.match(result.text, /^- ses_c2 \| child two \| 1970-01-01 00:01$/m, 'a child without facts stays a plain row (and cost 0 is not printed)')
    assert.match(result.text, /^- ses_c3 \| child three \| 1970-01-01 00:00 \| unknown-outcome · <\$0\.01$/m, 'an unknown outcome prints as-is and a sub-cent cost is not "$0.00"')
    assert.match(result.text, /^- ses_c4 \| child four \| 1970-01-01 00:01 \| \$0\.01$/m, '0.007 rounds to one cent, not "<$0.01"')
    assert.doesNotMatch(result.text, /\bmode\b/i, 'agent is the v2 field; a legacy mode must not be rendered')
    assert.equal(result.rows.some(function (row) { return 'mode' in row }), false, 'the summary drops a legacy mode field entirely')
    assert.doesNotMatch(result.text, /\$0\.00/)

    const listings = fake.requests.filter(function (url) { return url === '/api/session' || url.indexOf('/api/session?') === 0 })
    assert.equal(listings.length, 1, 'one listing request')
    const query = new URL(listings[0], 'http://localhost').searchParams
    assert.equal(query.get('parentID'), 'ses_p')
    assert.equal(query.get('limit'), '200', 'the pagination cap is part of the contract')
  } finally {
    await fake.close()
  }
})

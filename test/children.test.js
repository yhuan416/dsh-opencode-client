/**
 * `opencode_children` rendering (`lib/manage.js`): a child session row must show
 * what the child ran with and how it ended. OpenCode 2 has no session `mode`
 * field (that was v1, removed in 1.0.0), so `agent` is the v2 equivalent; the
 * other facts already come from `summarizeSession`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { sessionChildren } from '../lib/manage.js'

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

test('child rows carry agent, model, outcome and cost; there is no v1 mode', async function () {
  const fake = await startFake([
    { id: 'ses_c1', title: 'child one', parentID: 'ses_p', agent: 'build', model: { id: 'flash', providerID: 'token-plan', variant: 'high' }, outcome: 'succeeded', cost: 0.25, time: { created: 1000, updated: 2000 } },
    { id: 'ses_c2', title: 'child two', parentID: 'ses_p', time: { created: 1000, updated: 1000 } },
  ])
  try {
    const server = normalizeServers([{ id: 'n100', url: fake.url, password: 'secret' }])[0]
    const result = await sessionChildren(server, 'ses_p')
    assert.equal(result.count, 2)
    assert.equal(result.rows[0].agent, 'build')
    assert.equal(result.rows[0].model, 'token-plan/flash#high')
    assert.match(result.text, /^- ses_c1 \| child one \| agent=build · token-plan\/flash#high · succeeded · \$0\.25 \| 1970-01-01 00:00$/m)
    assert.match(result.text, /^- ses_c2 \| child two \| 1970-01-01 00:00$/m, 'a child without facts stays a plain row')
    assert.doesNotMatch(result.text, /mode=/)
    assert.equal(fake.requests.filter(function (url) { return /parentID=ses_p/.test(url) }).length, 1)
  } finally {
    await fake.close()
  }
})

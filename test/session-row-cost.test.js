/**
 * `opencode_sessions` row cost (`lib/sessions.js` sessionRowLine): the sub-cent
 * boundary is shared with `opencode_children`, so it needs its own coverage —
 * a regression there would otherwise only surface on one of the two surfaces.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { collectSessionRows } from '../lib/sessions.js'

const NOW = 1_760_000_000_000

function startFake() {
  return new Promise(function (resolve) {
    const server = http.createServer(function (request, response) {
      const path = request.url.split('?')[0]
      const reply = function (value) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(value))
      }
      if (path === '/api/info') return reply({ version: '2.4.2', pid: 1, urls: [], paths: { tmp: '/tmp' } })
      if (path === '/api/project') return reply({ data: [{ id: 'p1', canonical: '/work' }] })
      if (path === '/api/session') {
        return reply({
          data: [
            { id: 'ses_sub', title: 'sub-cent', directory: '/work', agent: 'build', cost: 0.001, time: { created: NOW - 1000, updated: NOW - 1000 } },
            { id: 'ses_zero', title: 'free', directory: '/work', cost: 0, time: { created: NOW - 2000, updated: NOW - 2000 } },
            // The other side of the half-cent boundary, so a threshold regression
            // in this copy of the expression is caught here too.
            { id: 'ses_half', title: 'half-cent', directory: '/work', cost: 0.007, time: { created: NOW - 3000, updated: NOW - 3000 } },
          ],
          cursor: { next: null },
        })
      }
      if (path === '/api/session/active') return reply({ data: {} })
      if (path === '/api/permission/request') return reply({ data: [] })
      if (path === '/api/form') return reply({ data: [] })
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{}')
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        close: function () { return new Promise(function (done) { server.closeAllConnections(); server.close(done) }) },
      })
    })
  })
}

test('session rows render a sub-cent cost as "<$0.01" and omit a zero cost', async function () {
  const fake = await startFake()
  try {
    const servers = normalizeServers([{ id: 'n100', url: fake.url, password: 'secret' }])
    const rows = await collectSessionRows(servers)
    const lines = rows.text.split('\n').filter(function (line) { return line.indexOf('ses_sub') !== -1 || line.indexOf('ses_zero') !== -1 || line.indexOf('ses_half') !== -1 })
    assert.equal(lines.length, 3, 'all three session rows are rendered')
    const sub = lines.find(function (line) { return line.indexOf('ses_sub') !== -1 })
    const zero = lines.find(function (line) { return line.indexOf('ses_zero') !== -1 })
    const half = lines.find(function (line) { return line.indexOf('ses_half') !== -1 })
    assert.match(sub, /<\$0\.01$/)
    assert.doesNotMatch(sub, /\$0\.00/)
    // `$0.01$` would also match a line ending in `<$0.01`; pin the separator so
    // the assertion really proves the threshold side.
    assert.match(half, /\| \$0\.01$/, '0.007 rounds to one cent')
    assert.doesNotMatch(half, /<\$0\.01/, '0.007 is not "<$0.01"')
    assert.doesNotMatch(zero, /\$/, 'a zero cost prints no money at all')
  } finally {
    await fake.close()
  }
})

/**
 * Startup warmer (`lib/warm.js`) against the board read path: a page load that
 * arrives after the warm-up must be answered from the per-server snapshot (no
 * listing request), and the snapshot must still expire normally afterwards.
 *
 * This is the deterministic half of the "warm then cold load" claim in
 * `docs/plans/2026-11-28-opencode-observe-performance-design.md`; the live e2e
 * run asserts the same fact against a real server.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { collectServer } from '../lib/sessions.js'
import { warm } from '../lib/warm.js'

const NOW = 1_760_000_000_000
const SESSIONS = [
  { id: 'ses_running', title: 'api probe', directory: '/work', time: { created: NOW - 60000, updated: NOW - 1000 } },
  { id: 'ses_idle', title: '周报', directory: '/work', time: { updated: NOW - 86400000 } },
]

function startFake() {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      requests.push(request.url)
      const path = request.url.split('?')[0]
      const reply = function (value) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(value))
      }
      if (path === '/api/info') return reply({ version: '2.4.2', pid: 1, urls: [], paths: { tmp: '/tmp' } })
      if (path === '/api/project') return reply({ data: [{ id: 'p1', canonical: '/work' }] })
      if (path === '/api/session') return reply({ data: SESSIONS, cursor: { next: null } })
      if (path === '/api/session/active') return reply({ data: {} })
      if (path === '/api/permission/request') return reply({ data: [] })
      if (path === '/api/form') return reply({ data: [] })
      // insights/activity are part of `warm` but not of this assertion; a 404 is
      // swallowed by the warmer (best effort), like any failed warm step.
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{}')
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        listingRequests: function () {
          return requests.filter(function (url) { return url === '/api/session' || url.indexOf('/api/session?') === 0 }).length
        },
        close: function () { return new Promise(function (done) { server.closeAllConnections(); server.close(done) }) },
      })
    })
  })
}

test('the warm-up fills the board snapshot, so a later board load costs no listing request', async function () {
  const fake = await startFake()
  try {
    const server = normalizeServers([{ id: 'n100', url: fake.url, password: 'secret' }])[0]
    await warm([server])
    assert.notEqual(server.visibleSnapshot, undefined, 'warm() primes the archived:false listing the board reads')

    const afterWarm = fake.listingRequests()
    const first = await collectServer(server, { archived: false })
    assert.equal(fake.listingRequests(), afterWarm, 'the warm snapshot answers the board load without a request')
    const listed = (first.projects || []).reduce(function (count, group) {
      return count + (Array.isArray(group.sessions) ? group.sessions.length : 0)
    }, 0)
    assert.equal(listed, SESSIONS.length, 'the snapshot carries both sessions')

    const second = await collectServer(server, { archived: false })
    assert.equal(second, first, 'the same cached snapshot object is served again')

    // Just inside the 10 s TTL the snapshot is still served (a 1 s TTL would
    // otherwise keep this test green while the cache stopped helping), and only
    // past it does the read become a real miss — "warm once" must not mean
    // "never refresh".
    // Anchor the fake clock to the snapshot's own timestamp: a real-time offset
    // would flake whenever more than a second elapses between warm() and here.
    const snapshotAt = server.visibleSnapshot.at
    const realNow = Date.now
    Date.now = function () { return snapshotAt + 9000 }
    try {
      const stillWarm = await collectServer(server, { archived: false })
      assert.equal(stillWarm, first, 'a snapshot younger than the TTL is still served')
      assert.equal(fake.listingRequests(), afterWarm, 'no listing request inside the TTL')
    } finally {
      Date.now = realNow
    }
    Date.now = function () { return snapshotAt + 11000 }
    try {
      await collectServer(server, { archived: false })
    } finally {
      Date.now = realNow
    }
    assert.equal(fake.listingRequests(), afterWarm + 1, 'an expired snapshot is fetched again')
  } finally {
    await fake.close()
  }
})

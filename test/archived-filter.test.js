/**
 * The `archived` filter belongs to the caller, not to the shared collector.
 *
 * OpenCode 2.4.2 includes archived sessions when `archived` is omitted, so the
 * default-visible listing (board / `/list` / `opencode_sessions`) must pin
 * `archived:false`. The history aggregates (`/usage`, `collectCostByDirectory`,
 * insights, skills) must keep the 2.2.1 shape (parameter omitted) or archived
 * sessions silently disappear from totals that the server-side stats still
 * count.
 *
 * A 2.0–2.3 server or a strict validating proxy can answer 400 to the unknown
 * query parameter. That must not take the whole server snapshot offline: the
 * same request is retried once without the flag, the negative capability is
 * cached per server (with a TTL), and the default view falls back to the 2.2.1
 * listing with `archivedFilter: 'unsupported'` exposed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import {
  collectArchivedCount,
  collectServer,
  collectSessionRows,
  resetArchivedFilterCapability,
} from '../lib/sessions.js'
import { collectSessionArchiveStates, listSessionPartition } from '../lib/session-archive.js'

const NOW = 1_760_000_000_000

const ACTIVE = { id: 'ses_active', title: 'active', directory: '/tmp', time: { updated: NOW - 1000 } }
const ARCHIVED = { id: 'ses_archived', title: 'archived', directory: '/tmp', time: { updated: NOW - 2000, archived: NOW - 2000 } }

function isArchived(session) {
  return session.time !== null && typeof session.time === 'object' && typeof session.time.archived === 'number'
}

/**
 * Fake OpenCode 2 server: `/api/session` honours `archived` (`false` active-only,
 * `true` archived-only, omitted both) and answers 400 to the parameter when
 * `strict` is on, the way an old build or a validating proxy would.
 */
function startServer(options) {
  const opts = options === undefined || options === null ? {} : options
  const urls = []
  const statuses = []
  return new Promise(function (resolve) {
    const server = http.createServer(function (request, response) {
      const path = request.url.split('?')[0]
      const url = new URL(request.url, 'http://localhost')
      let value
      if (path === '/api/info') value = { version: '2.4.2', pid: 1, urls: [] }
      else if (path === '/api/project') value = { data: [{ id: 'proj_1', canonical: '/tmp' }] }
      else if (path === '/api/session') {
        urls.push(request.url)
        const archived = url.searchParams.get('archived')
        if (opts.strict === true && archived !== null) {
          statuses.push(400)
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'unknown query parameter: archived' }))
          return
        }
        // The stripped retry can fail too (a real outage behind the 400):
        // option for the cause-preservation test.
        if (typeof opts.withoutArchivedStatus === 'number' && archived === null) {
          statuses.push(opts.withoutArchivedStatus)
          response.writeHead(opts.withoutArchivedStatus, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'downstream boom' }))
          return
        }
        const rows = archived === 'false' ? [ACTIVE] : (archived === 'true' ? [ARCHIVED] : [ACTIVE, ARCHIVED])
        value = { data: rows, cursor: { next: null } }
      } else value = {}
      statuses.push(200)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(value))
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        urls: urls,
        statuses: statuses,
        close: function () { return new Promise(function (done) { server.close(done) }) },
        sessionUrls: function () { return urls.filter(function (url) { return url.indexOf('/api/session') === 0 }) },
        rejects: function () { return statuses.filter(function (status) { return status === 400 }).length },
      })
    })
  })
}

function serverFor(url) {
  const servers = normalizeServers([{ id: 'server-a', url: url, password: 'secret' }])
  assert.equal(servers.length, 1)
  return servers[0]
}

function idsOf(snapshot) {
  const ids = []
  for (const group of snapshot.projects) for (const session of group.sessions) ids.push(session.id)
  return ids.sort()
}

test('the default-visible listing excludes archived sessions while the default collector keeps them', async function () {
  resetArchivedFilterCapability()
  const fake = await startServer()
  try {
    const server = serverFor(fake.url)
    const all = await collectServer(server)
    assert.deepEqual(idsOf(all), ['ses_active', 'ses_archived'], 'the history aggregates must keep seeing archived sessions')
    assert.equal(all.archivedFilter, undefined)
    assert.equal(server.snapshot.value, all, 'the include-archived listing keeps the historical snapshot slot')

    const visible = await collectServer(server, { archived: false })
    assert.deepEqual(idsOf(visible), ['ses_active'], 'the board/`/list` default view must not list archived sessions')
    assert.equal(visible.archivedFilter, 'applied')
    assert.equal(server.visibleSnapshot.value, visible, 'the visible listing has its own snapshot slot')

    // Cache isolation: an aggregate caller asking again must not receive the
    // filtered snapshot (that would silently shrink usage/insights), and the
    // board asking again must not receive the unfiltered one.
    assert.equal(await collectServer(server), all)
    assert.equal(await collectServer(server, { archived: false }), visible)
    assert.deepEqual(idsOf(await collectServer(server)), ['ses_active', 'ses_archived'])

    const sessionUrls = fake.sessionUrls()
    assert.equal(sessionUrls.length, 2, 'both listings were requested once')
    assert.equal(sessionUrls[0].indexOf('archived=') < 0, true, 'the 2.2.1/default listing omits the parameter: ' + sessionUrls[0])
    assert.match(sessionUrls[1], /archived=false/, 'the default-visible listing pins the filter: ' + sessionUrls[1])
  } finally {
    await fake.close()
  }
})

test('a server that rejects archived=false falls back once, caches the capability, and says so', async function () {
  resetArchivedFilterCapability()
  const fake = await startServer({ strict: true })
  try {
    const server = serverFor(fake.url)
    const value = await collectServer(server, { archived: false })
    assert.equal(value.archivedFilter, 'unsupported', 'the fallback listing must be labelled, not silently unfiltered')
    assert.deepEqual(idsOf(value), ['ses_active', 'ses_archived'], 'the 2.2.1 fallback includes archived sessions')
    assert.equal(value.truncated, false, 'a fallback must not masquerade as truncation')
    assert.equal(fake.rejects(), 1, 'exactly one rejected probe: the retried request omits the parameter')
    let urls = fake.sessionUrls()
    assert.equal(urls.length, 2)
    assert.match(urls[0], /archived=false/)
    assert.equal(urls[1].indexOf('archived=') < 0, true, 'the retry is the same request without the unknown parameter: ' + urls[1])

    // A later poll must not pay the failed request again: the per-server
    // capability is cached, so the visible listing starts without the flag.
    server.visibleSnapshot = undefined
    const again = await collectServer(server, { archived: false })
    assert.equal(again.archivedFilter, 'unsupported')
    urls = fake.sessionUrls()
    assert.equal(urls.length, 3)
    assert.equal(urls[2].indexOf('archived=') < 0, true, 'the cached capability keeps the flag off: ' + urls[2])
    assert.equal(fake.rejects(), 1, 'no new 400 after the capability was learned')

    // The capability is a TTL cache: once forgotten, the next visible listing
    // probes the parameter again (the server may have been upgraded).
    resetArchivedFilterCapability()
    server.visibleSnapshot = undefined
    await collectServer(server, { archived: false })
    assert.equal(fake.rejects(), 2, 'after the TTL expires one probe is paid again')
  } finally {
    await fake.close()
  }
})

test('the include-archived collector never sends the parameter, so a strict server still serves the aggregates', async function () {
  resetArchivedFilterCapability()
  const fake = await startServer({ strict: true })
  try {
    const server = serverFor(fake.url)
    const value = await collectServer(server)
    assert.deepEqual(idsOf(value), ['ses_active', 'ses_archived'])
    assert.equal(value.archivedFilter, undefined)
    assert.equal(fake.rejects(), 0, 'the 2.2.1 request shape is accepted by a strict proxy')
    for (const url of fake.sessionUrls()) assert.equal(url.indexOf('archived=') < 0, true, url)
  } finally {
    await fake.close()
  }
})

test('opencode_sessions default view uses the visible listing and reports the fallback note', async function () {
  resetArchivedFilterCapability()
  const fake = await startServer({ strict: true })
  try {
    const server = serverFor(fake.url)
    const result = await collectSessionRows([server], 'server-a', undefined, undefined, 50, {})
    assert.equal(result.archivedFilterUnsupported, true, 'the tool can tell the model the list may include archived sessions')
    assert.deepEqual(result.text.split('\n').map(function (line) { return line.split(' | ').pop() }).sort(), ['ses_active', 'ses_archived'])
  } finally {
    await fake.close()
  }

  resetArchivedFilterCapability()
  const plain = await startServer()
  try {
    const server = serverFor(plain.url)
    const result = await collectSessionRows([server], 'server-a', undefined, undefined, 50, {})
    assert.equal(result.archivedFilterUnsupported, false)
    assert.equal(result.count, 1, 'a normal server returns only the default-visible session')
  } finally {
    await plain.close()
  }
})
test('archived=true shares the negative capability bit: a strict proxy degrades the count once, then fails fast', async function () {
  resetArchivedFilterCapability()
  const fake = await startServer({ strict: true })
  try {
    const server = serverFor(fake.url)
    const count = await collectArchivedCount(server)
    assert.equal(count.supported, false, 'the archived partition is unreadable, so the count degrades instead of throwing')
    assert.match(count.error, /does not support the `archived` session-list filter/)
    let urls = fake.sessionUrls()
    assert.equal(urls.length, 2, 'archived=true was probed once: the rejected request plus the stripped retry')
    assert.match(urls[0], /archived=true/)
    assert.equal(urls[1].indexOf('archived=') < 0, true, 'the retry omits the unknown parameter: ' + urls[1])
    assert.equal(fake.rejects(), 1)

    // The capability is now cached: the archived partition rejects without a
    // request instead of paying the 400 (and the retry) again.
    const before = fake.sessionUrls().length
    await assert.rejects(listSessionPartition(server, true), function (error) {
      assert.equal(error.code, 'opencode.archived-filter-unsupported')
      return true
    })
    assert.equal(fake.sessionUrls().length, before, 'no request once the capability is known unsupported')
    assert.equal(fake.rejects(), 1)

    // TTL reset probes again (the server may have been upgraded).
    resetArchivedFilterCapability()
    server.archivedCache = undefined
    const retried = await collectArchivedCount(server)
    assert.equal(retried.supported, false)
    assert.equal(fake.rejects(), 2, 'after the capability expires the archived request is probed again')
  } finally {
    await fake.close()
  }
})

test('on a strict proxy the archive-state list marks sessions unknown, never active', async function () {
  resetArchivedFilterCapability()
  const fake = await startServer({ strict: true })
  try {
    const result = await collectSessionArchiveStates(serverFor(fake.url), ['ses_active', 'ses_archived'])
    assert.equal(result.states.get('ses_active').archived, undefined, 'the unfiltered fallback cannot prove a session is active')
    // An explicit `time.archived` still wins when the response body carries it:
    // the proxy may validate the query parameter while a 2.4 server answers.
    assert.equal(result.states.get('ses_archived').archived, true, 'an explicit archived marker survives the fallback')
    assert.equal(result.notes.some(function (note) { return /archive state of these sessions is unknown, not active/.test(note) }), true,
      'the output explains why the state is unknown: ' + JSON.stringify(result.notes))
    const urls = fake.sessionUrls()
    assert.equal(urls.length, 2, 'only the active walk probes (400 + stripped retry); the archived partition is skipped')
    assert.match(urls[0], /archived=false/)
    assert.equal(urls[1].indexOf('archived=') < 0, true, 'the retry is the stripped active listing: ' + urls[1])
  } finally {
    await fake.close()
  }
})

test('a normal 2.4 server still reports real active/archived states (no unknown fallback)', async function () {
  resetArchivedFilterCapability()
  const fake = await startServer()
  try {
    const result = await collectSessionArchiveStates(serverFor(fake.url), ['ses_active', 'ses_archived'])
    assert.equal(result.states.get('ses_active').archived, false)
    assert.equal(result.states.get('ses_archived').archived, true)
    assert.equal(result.notes.some(function (note) { return /unknown/.test(note) }), false)
  } finally {
    await fake.close()
  }
})

test('a failed stripped retry keeps the original unknown-parameter 400 in its cause without changing classification', async function () {
  resetArchivedFilterCapability()
  const fake = await startServer({ strict: true, withoutArchivedStatus: 503 })
  try {
    const server = serverFor(fake.url)
    await assert.rejects(collectServer(server, { archived: false }), function (error) {
      assert.equal(error.code, 'opencode.client', 'the classification is the retry failure\'s, not the original 400\'s')
      assert.equal(error.status, 503)
      assert.match(error.message, /unknown query parameter: archived/, 'the original 400 reason stays visible in the merged message')
      assert.ok(error.cause, 'the original 400 is attached as cause')
      assert.match(String(error.cause.message), /unknown query parameter: archived/)
      return true
    })
    // The stripped retry failed, so the capability must NOT be cached: the next
    // visible listing pays the probe again instead of silently skipping it.
    const before = fake.sessionUrls().length
    await assert.rejects(collectServer(server, { archived: false }))
    const urls = fake.sessionUrls().slice(before)
    assert.equal(urls.length, 2, 'the probe + retry are attempted again')
    assert.match(urls[0], /archived=false/, 'the failed probe was not remembered as unsupported')
  } finally {
    await fake.close()
  }
})

test('removing a server clears its cached negative capability (id+url), so a re-add probes again', async function () {
  resetArchivedFilterCapability()
  const fake = await startServer({ strict: true })
  try {
    const server = serverFor(fake.url)
    await collectServer(server, { archived: false })
    assert.equal(fake.rejects(), 1, 'the first visible listing learns the capability')
    const { createRoutes } = await import('../lib/routes.js')
    const { createObservation } = await import('../lib/observation.js')
    const routes = createRoutes({
      servers: [server],
      delegate: {},
      observation: createObservation(),
      board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function () { return { needsMe: [], running: [], idle: [], idleCount: 0, unknown: [] } }, serverInfo: function () { return undefined } },
      config: { remove: function () { return Promise.resolve({ ok: true }) } },
      normalizeServers: normalizeServers,
    })
    const remove = routes.find(function (route) { return route.path === '/api/opencode-client/servers/remove' })
    assert.ok(remove, 'servers/remove route is registered')
    const response = await remove.fetch({ url: '/api/opencode-client/servers/remove', json: function () { return Promise.resolve({ id: 'server-a' }) } })
    assert.equal((await response.json()).ok, true)
    // Capability forgotten: the next visible listing probes archived=false again.
    server.visibleSnapshot = undefined
    await collectServer(server, { archived: false })
    assert.equal(fake.rejects(), 2, 'the removed server no longer has a cached capability')
  } finally {
    await fake.close()
  }
})

test('updating a server clears its cached negative capability (id+url), so a re-pointed remote probes again', async function () {
  // The key includes the url; `/servers/update` can rename or re-point a remote,
  // so a fact learned for the old url must not keep the new one on the fallback
  // path until the TTL expires. `/servers/remove` already forgot both caches.
  resetArchivedFilterCapability()
  const fake = await startServer({ strict: true })
  try {
    const server = serverFor(fake.url)
    await collectServer(server, { archived: false })
    assert.equal(fake.rejects(), 1, 'the first visible listing learns the capability')
    const { createRoutes } = await import('../lib/routes.js')
    const { createObservation } = await import('../lib/observation.js')
    const routes = createRoutes({
      servers: [server],
      delegate: {},
      observation: createObservation(),
      board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function () { return { needsMe: [], running: [], idle: [], idleCount: 0, unknown: [] } }, serverInfo: function () { return undefined } },
      config: { update: function () { return Promise.resolve({ ok: true }) } },
      normalizeServers: normalizeServers,
    })
    const update = routes.find(function (route) { return route.path === '/api/opencode-client/servers/update' })
    assert.ok(update, 'servers/update route is registered')
    const response = await update.fetch({ url: '/api/opencode-client/servers/update', json: function () { return Promise.resolve({ id: 'server-a', patch: { url: 'http://server-a-new:4096/' } }) } })
    assert.equal((await response.json()).ok, true)
    // Capability forgotten: the next visible listing probes archived=false again.
    server.visibleSnapshot = undefined
    await collectServer(server, { archived: false })
    assert.equal(fake.rejects(), 2, 'the updated server no longer has a cached capability')
  } finally {
    await fake.close()
  }
})

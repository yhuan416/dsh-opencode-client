/**
 * Collection-path test: one fake OpenCode v2 server feeding the real
 * `collect*` functions into the observation registry, then reading the board.
 * This is the offline stand-in for `scripts/probe-observation.mjs`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { collectServer, collectStatus, collectPending } from '../lib/sessions.js'
import { createObservation } from '../lib/observation.js'

const NOW = 1_760_000_000_000

function startServer(routes) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const path = request.url.split('?')[0]
      requests.push(path)
      const handler = routes[path]
      if (handler === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end('{}')
        return
      }
      Promise.resolve(handler(request)).then(function (value) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(value))
      })
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        close: function () { return new Promise(function (done) { server.close(done) }) },
      })
    })
  })
}

/** Fake `/api/session` route serving one array per cursor page (`cursor-N`). */
function pagedSessionRoute(pages) {
  return function (request) {
    const url = new URL(request.url, 'http://localhost')
    const cursor = url.searchParams.get('cursor')
    const index = cursor === null ? 0 : Number(cursor.slice('cursor-'.length))
    const page = pages[index]
    if (page === undefined) return { data: [], cursor: { next: null } }
    return { data: page, cursor: { next: index + 1 < pages.length ? 'cursor-' + (index + 1) : null } }
  }
}

/** `pages` newest-first fake session pages; updates decrease across the whole set. */
function sessionPages(count, idPrefix) {
  const pages = []
  for (let page = 0; page < count; page += 1) {
    const rows = []
    for (let index = 0; index < 500; index += 1) {
      const global = page * 500 + index
      rows.push({ id: idPrefix + global, title: 't', directory: '/tmp', time: { updated: NOW - global * 1000 } })
    }
    pages.push(rows)
  }
  return pages
}

/** Fake server whose routes control status/content-type (parse-first fallback tests). */
function startRawServer(routes) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const path = request.url.split('?')[0]
      requests.push(path)
      const route = routes[path]
      if (route === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end('{}')
        return
      }
      const value = typeof route === 'function' ? route(request) : route
      response.writeHead(value.status === undefined ? 200 : value.status, {
        'content-type': value.contentType === undefined ? 'application/json' : value.contentType,
      })
      response.end(typeof value.body === 'string' ? value.body : JSON.stringify(value.body))
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        close: function () { return new Promise(function (done) { server.close(done) }) },
      })
    })
  })
}

const SESSIONS = [
  { id: 'ses_running', title: 'api probe', directory: '/home/user/workspace', time: { created: NOW - 60000, updated: NOW - 1000 } },
  { id: 'ses_child', title: 'subagent', parentID: 'ses_running', directory: '/home/user/workspace', time: { updated: NOW - 500 } },
  { id: 'ses_idle', title: '周报', directory: '/home/user/workspace/gitlab', time: { updated: NOW - 86400000 } },
]

test('collectServer + collectStatus + collectPending fill the board', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [], paths: { tmp: '/tmp' } } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/home/user/workspace' }] } },
    '/api/session': function () { return { data: SESSIONS, cursor: { next: null } } },
    '/api/session/active': function () { return { data: { ses_running: { type: 'busy' }, ses_child: { type: 'busy' } } } },
    '/api/permission/request': function () {
      return { data: [{ id: 'perm_1', sessionID: 'ses_running', permission: 'bash', patterns: ['rm -rf /tmp/x'] }] }
    },
    '/api/form': function () { return { data: [] } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const server = servers[0]
    const observation = createObservation()

    const value = await collectServer(server)
    for (const group of value.projects) {
      for (const summary of group.sessions) observation.observeIdentity(server.id, summary)
    }
    const statuses = await collectStatus(server)
    const runningIds = new Set(Object.keys(statuses).filter(function (id) {
      return statuses[id] !== null && typeof statuses[id] === 'object' && statuses[id].type !== 'idle'
    }))
    assert.deepEqual(Array.from(runningIds).sort(), ['ses_child', 'ses_running'])
    observation.observeRunning(server.id, runningIds, true)

    const pending = await collectPending(server, Array.from(runningIds))
    assert.equal(pending.length, 1)
    assert.equal(pending[0].sessionId, 'ses_running')
    assert.equal(pending[0].kind, 'permission')
    assert.match(pending[0].detail, /bash/)
    observation.observePendingSnapshot(server.id, pending)

    const board = observation.board()
    assert.equal(board.needsMe.length, 1)
    assert.equal(board.needsMe[0].sessionId, 'ses_running')
    assert.equal(board.needsMe[0].status, 'waiting-permission')
    // The child folds into its parent; the idle session stays out of needs-me.
    assert.equal(board.idleCount, 1)
    assert.equal(board.idle[0].sessionId, 'ses_idle')
    assert.equal(board.needsMe[0].childCount, 1)
    // v2 uses the location-level pending endpoints, never the v1 globals.
    assert.ok(fake.requests.includes('/api/permission/request'))
    assert.ok(fake.requests.includes('/api/form'))
    assert.equal(fake.requests.includes('/permission'), false)
    assert.equal(fake.requests.includes('/question'), false)
  } finally {
    await fake.close()
  }
})

test('a fresh listing prunes sessions deleted while the stream was down', async function () {
  let sessions = [
    { id: 'ses_keep', title: 'keep', directory: '/tmp', time: { updated: NOW - 1000 } },
    { id: 'ses_vanish', title: 'deleted elsewhere', directory: '/tmp', time: { updated: NOW - 2000 } },
  ]
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function () { return { data: sessions, cursor: { next: null } } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const server = servers[0]
    const observation = createObservation()
    const sync = function (value) {
      for (const group of value.projects) for (const summary of group.sessions) observation.observeIdentity(server.id, summary)
    }
    const fresh = function (listing) {
      observation.retain(server.id, listing.ids, { since: listing.requestedAt, pageFloorUpdatedAt: listing.truncated === true ? listing.pageFloorUpdatedAt : undefined })
    }

    const first = await collectServer(server, { onListing: fresh })
    sync(first)
    observation.observeRunning(server.id, new Set(), true)
    assert.equal(observation.board().idleCount, 2)

    // A cached listing must not run the prune callback (it is not authoritative).
    let calls = 0
    const cached = await collectServer(server, { onListing: function (listing) { calls += 1; fresh(listing) } })
    assert.equal(calls, 0)
    assert.equal(cached, first, 'served from the snapshot cache')

    // Deleted out of band: the next fresh listing no longer contains it, and the
    // board drops the stale row instead of keeping it forever.
    sessions = sessions.filter(function (item) { return item.id !== 'ses_vanish' })
    server.snapshot = undefined
    const second = await collectServer(server, { onListing: fresh })
    sync(second)
    observation.observeRunning(server.id, new Set(), true)
    const board = observation.board()
    assert.equal(board.idleCount, 1)
    assert.deepEqual(board.idle.map(function (row) { return row.sessionId }), ['ses_keep'])
  } finally {
    await fake.close()
  }
})

test('a listing raced by a deletion is served but not cached', async function () {
  let serverRef
  let bumpEpoch = true
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function () {
      // Simulates `session.deleted` arriving while the listing request is in
      // flight: the response still contains the deleted session.
      if (bumpEpoch) {
        bumpEpoch = false
        serverRef.snapshotEpoch = (typeof serverRef.snapshotEpoch === 'number' ? serverRef.snapshotEpoch : 0) + 1
      }
      return { data: [{ id: 'ses_old', title: 'old', directory: '/tmp', time: { updated: NOW } }], cursor: { next: null } }
    },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    serverRef = servers[0]
    const raced = await collectServer(serverRef)
    assert.equal(raced.raced, true, 'raced listing is marked for the board')
    assert.equal(serverRef.snapshot, undefined, 'raced listing must not be cached')
    const before = fake.requests.filter(function (path) { return path === '/api/session' }).length
    await collectServer(serverRef)
    const after = fake.requests.filter(function (path) { return path === '/api/session' }).length
    assert.equal(after, before + 1, 'next call refetches instead of reusing a stale snapshot')
  } finally {
    await fake.close()
  }
})

test('createBoard prunes sessions the server listing dropped', async function () {
  const { createBoard } = await import('../lib/board.js')
  const { invalidateSnapshot } = await import('../lib/snapshot.js')
  let sessions = [
    { id: 'ses_a', title: 'a', directory: '/tmp', time: { updated: NOW - 1000 } },
    { id: 'ses_b', title: 'b', directory: '/tmp', time: { updated: NOW - 500 } },
  ]
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function () { return { data: sessions, cursor: { next: null } } },
    '/api/session/active': function () { return { data: {} } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const server = servers[0]
    const observation = createObservation()
    const board = createBoard({ servers: servers, observation: observation })
    await board.refreshServer(server)
    await board.refreshServer(server)
    assert.equal(board.snapshot().idleCount, 2)

    sessions = sessions.filter(function (item) { return item.id !== 'ses_a' })
    // The board reads the `archived:false` variant; invalidation clears both
    // listing caches (routing the raw assignment to the wrong slot would leave
    // the visible snapshot cached and mask the prune).
    invalidateSnapshot(server)
    await board.refreshServer(server)
    const after = board.snapshot()
    assert.equal(after.idleCount, 1)
    assert.deepEqual(after.idle.map(function (row) { return row.sessionId }), ['ses_b'])
  } finally {
    await fake.close()
  }
})

test('concurrent refreshes share one listing request', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function () { return { data: [{ id: 'ses_a', title: 'a', directory: '/tmp', time: { updated: NOW } }], cursor: { next: null } } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const server = servers[0]
    const seen = []
    const [first, second] = await Promise.all([
      collectServer(server, { onListing: function (listing) { seen.push(['first', listing.ids.length]) } }),
      collectServer(server, { onListing: function (listing) { seen.push(['second', listing.ids.length]) } }),
    ])
    assert.equal(first, second, 'both callers see the same snapshot')
    // Both waiting refreshes must hear about the shared listing; a listener that
    // joins mid-flight may not be dropped or the second board refresh loses its
    // prune opportunity.
    assert.deepEqual(seen.sort(), [['first', 1], ['second', 1]])
    const listings = fake.requests.filter(function (path) { return path === '/api/session' }).length
    assert.equal(listings, 1, 'concurrent refreshes must not fan out into duplicate list calls')
  } finally {
    await fake.close()
  }
})

test('a truncated listing reports the page boundary for safe pruning', async function () {
  // Four full pages exist; the cap aggregates three (~1500) and must say so.
  const pages = sessionPages(4, 'ses_')
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': pagedSessionRoute(pages),
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    let listing
    await collectServer(servers[0], { onListing: function (value) { listing = value } })
    assert.ok(listing, 'a capped aggregation still reports its listing metadata')
    assert.equal(listing.truncated, true)
    assert.equal(listing.ids.length, 1500)
    assert.equal(listing.pageFloorUpdatedAt, NOW - 1499 * 1000, 'the oldest aggregated row is the prune floor')
  } finally {
    await fake.close()
  }
})

test('a raced refresh applies none of the stale snapshots', async function () {
  const { createBoard } = await import('../lib/board.js')
  const { invalidateSnapshot } = await import('../lib/snapshot.js')
  let releaseListing
  const listingGate = new Promise(function (resolve) { releaseListing = resolve })
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function () {
      return listingGate.then(function () {
        return { data: [{ id: 'ses_gone', title: 'gone', directory: '/tmp', time: { updated: NOW } }], cursor: { next: null } }
      })
    },
    // Even the liveness snapshot still names the deleted session.
    '/api/session/active': function () { return { data: { ses_gone: { type: 'busy' } } } },
    '/api/form': function () { return { data: [] } },
    '/api/permission/request': function () { return { data: [] } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const server = servers[0]
    const observation = createObservation()
    const board = createBoard({ servers: servers, observation: observation })
    const refreshing = board.refreshServer(server)
    for (let i = 0; i < 100; i += 1) {
      if (fake.requests.includes('/api/session')) break
      await new Promise(function (resolve) { setTimeout(resolve, 10) })
    }
    // The session is deleted while the listing request is still in flight.
    invalidateSnapshot(server)
    releaseListing()
    await refreshing
    assert.equal(observation.rows().length, 0, 'raced identity/status/jobs/pending must all be skipped')
    assert.equal(board.snapshot().idleCount, 0)
  } finally {
    await fake.close()
  }
})

test('collectPending renders the v2 question text on the card detail', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/permission/request': function () { return { data: [] } },
    '/api/form': function () {
      return { data: [{ id: 'frm_1', sessionID: 'ses_q', title: 'Questions', fields: [{ key: 'q0', type: 'string', description: 'state-test：是否继续？' }] }] }
    },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const entries = await collectPending(servers[0], ['ses_q'])
    assert.equal(entries.length, 1)
    assert.equal(entries[0].detail, 'form: state-test：是否继续？')
  } finally {
    await fake.close()
  }
})

test('a truncated board page prunes only provably-deleted rows', async function () {
  const { createBoard } = await import('../lib/board.js')
  const pages = sessionPages(4, 'ses_page_')
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': pagedSessionRoute(pages),
    '/api/session/active': function () { return { data: {} } },
    '/api/form': function () { return { data: [] } },
    '/api/permission/request': function () { return { data: [] } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const observation = createObservation()
    // Above the cap's page floor -> would certainly have been listed -> deletion proven.
    observation.observeIdentity('server-a', { id: 'ses_deleted_recent', title: 'gone', updatedAt: NOW })
    // Below the floor -> could just be on an unaggregated page -> must be kept.
    observation.observeIdentity('server-a', { id: 'ses_off_page', title: 'page 4', updatedAt: NOW - 2 * 1000 * 1000 })
    const board = createBoard({ servers: servers, observation: observation })
    await board.refreshServer(servers[0])
    assert.equal(board.snapshot().idleCount, 1501)
    const ids = observation.rows('server-a').map(function (row) { return row.sessionId })
    assert.ok(ids.includes('ses_off_page'), 'an existing off-page session must survive')
    assert.equal(ids.includes('ses_deleted_recent'), false, 'a provably deleted recent session must go')
  } finally {
    await fake.close()
  }
})

test('a truncated page without a floor never prunes', async function () {
  const { createBoard } = await import('../lib/board.js')
  const pages = sessionPages(4, 'ses_page_')
  // Strip `time.updated`: a page without timestamps has no prune floor.
  for (const page of pages) for (const row of page) delete row.time
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': pagedSessionRoute(pages),
    '/api/session/active': function () { return { data: {} } },
    '/api/form': function () { return { data: [] } },
    '/api/permission/request': function () { return { data: [] } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const observation = createObservation()
    observation.observeIdentity('server-a', { id: 'ses_unproven', title: 'stale?' })
    const board = createBoard({ servers: servers, observation: observation })
    await board.refreshServer(servers[0])
    assert.equal(board.snapshot().idleCount, 1501, 'no page floor means no absence-based pruning')
  } finally {
    await fake.close()
  }
})

test('a stale pending snapshot cannot resurrect a deleted row beyond one cycle', async function () {
  const { createBoard } = await import('../lib/board.js')
  const { invalidateSnapshot } = await import('../lib/snapshot.js')
  let forms = [{ id: 'frm_1', sessionID: 'ses_gone', title: 'Questions', fields: [{ key: 'q0', type: 'string', description: '继续吗？' }] }]
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function () { return { data: [{ id: 'ses_keep', title: 'keep', directory: '/tmp', time: { updated: NOW } }], cursor: { next: null } } },
    '/api/session/active': function () { return { data: {} } },
    '/api/form': function () { return { data: forms } },
    '/api/permission/request': function () { return { data: [] } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const observation = createObservation()
    const board = createBoard({ servers: servers, observation: observation })
    await board.refreshServer(servers[0])
    // Pending evidence is newer than the listing, so the prune step must keep it.
    assert.equal(board.snapshot().needsMe.length, 1)
    // The form disappears; the next fresh listing cycle clears pending and prunes.
    // A second board instance stands in for the next cycle (the first one's 5 s
    // pending cache would otherwise serve the stale form again).
    forms = []
    invalidateSnapshot(servers[0])
    const nextBoard = createBoard({ servers: servers, observation: observation })
    await nextBoard.refreshServer(servers[0])
    assert.equal(nextBoard.snapshot().needsMe.length, 0)
    assert.deepEqual(observation.rows('server-a').map(function (row) { return row.sessionId }), ['ses_keep'])
  } finally {
    await fake.close()
  }
})

test('one suspicious empty listing does not wipe the board', async function () {
  const { createBoard } = await import('../lib/board.js')
  const { invalidateSnapshot } = await import('../lib/snapshot.js')
  let sessions = [
    { id: 'ses_a', title: 'a', directory: '/tmp', time: { updated: NOW } },
    { id: 'ses_b', title: 'b', directory: '/tmp', time: { updated: NOW - 1 } },
  ]
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function () { return { data: sessions, cursor: { next: null } } },
    '/api/session/active': function () { return { data: {} } },
    '/api/form': function () { return { data: [] } },
    '/api/permission/request': function () { return { data: [] } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const server = servers[0]
    const observation = createObservation()
    const board = createBoard({ servers: servers, observation: observation })
    await board.refreshServer(server)
    assert.equal(board.snapshot().idleCount, 2)
    sessions = []
    invalidateSnapshot(server)
    await board.refreshServer(server)
    assert.equal(board.snapshot().idleCount, 2, 'a sudden empty 200 is not trusted on the first sight')
    invalidateSnapshot(server)
    await board.refreshServer(server)
    assert.equal(board.snapshot().idleCount, 0, 'the second empty listing is believed')
  } finally {
    await fake.close()
  }
})

test('an unreachable server yields no pending and no throw', async function () {
  const servers = normalizeServers([{ id: 'dead', url: 'http://127.0.0.1:9' }])
  const observation = createObservation()
  const pending = await collectPending(servers[0], ['ses_x'])
  assert.deepEqual(pending, [])
  assert.equal(observation.rows().length, 0)
})
test('GET /board exposes per-server version/state/groups', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  const fakeServer = { id: 'server-a', label: 'server-a opencode', url: 'http://127.0.0.1:4096', sse: { state: 'open' } }
  const boardService = {
    observedById: function () { return new Map() },
    refreshAll: function () { return Promise.resolve() },
    snapshot: function (options) { return observation.board(options) },
    serverInfo: function () { return { version: '2.3.0', state: 'online', groups: 3, sessions: 1500, truncated: true } },
  }
  const routes = createRoutes({ servers: [fakeServer], delegate: {}, observation: observation, board: boardService })
  const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/board' })
  assert.ok(route, 'board route is registered')
  const response = await route.fetch({ url: '/api/opencode-client/board' })
  const payload = await response.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.servers.length, 1)
  assert.equal(payload.servers[0].version, '2.3.0')
  assert.equal(payload.servers[0].state, 'online')
  assert.equal(payload.servers[0].groups, 3)
  // The board must surface the aggregation cap instead of pretending the
  // listing is complete; the cap itself travels in the payload so the client
  // bundle does not hardcode it.
  assert.equal(payload.servers[0].truncated, true)
  assert.equal(payload.sessionLimit, 1500)
})

test('POST /servers and /probe drive the config editor and a real probe', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const { createObservation } = await import('../lib/observation.js')
  const { normalizeServers } = await import('../lib/config.js')
  const calls = []
  const configApi = {
    available: function () { return true },
    add: function (server) { calls.push(['add', server]); return Promise.resolve({ ok: true }) },
    update: function (id, fields) { calls.push(['update', id, fields]); return Promise.resolve({ ok: true }) },
    remove: function (id) { calls.push(['remove', id]); return Promise.resolve({ ok: true }) },
  }
  const routes = createRoutes({
    servers: [],
    delegate: {},
    observation: createObservation(),
    board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function () { return { needsMe: [], running: [], idle: [], idleCount: 0, unknown: [] } }, serverInfo: function () { return undefined } },
    config: configApi,
    normalizeServers: normalizeServers,
  })
  const serversRoute = routes.filter(function (route) { return route.path === '/api/opencode-client/servers' })
  const post = serversRoute.find(function (route) { return route.methods.includes('POST') })
  const del = routes.find(function (route) { return route.path === '/api/opencode-client/servers/remove' })

  const body = JSON.stringify({ server: { id: 'server-b', url: 'http://server-b:4096/', password: 'pw', label: 'server-b opencode' } })
  const created = await post.fetch({ url: '/api/opencode-client/servers', json: function () { return Promise.resolve(JSON.parse(body)) } })
  const createdPayload = await created.json()
  assert.equal(createdPayload.ok, true)
  assert.deepEqual(calls[0], ['add', { id: 'server-b', url: 'http://server-b:4096', label: 'server-b opencode', password: 'pw' }])

  const removed = await del.fetch({ url: '/api/opencode-client/servers/remove', json: function () { return Promise.resolve({ id: 'server-b' }) } })
  assert.equal((await removed.json()).ok, true)
  assert.deepEqual(calls[1], ['remove', 'server-b'])
})

test('POST /servers/update patches only the fields the form sent (password preserved)', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const { createObservation } = await import('../lib/observation.js')
  const { normalizeServers } = await import('../lib/config.js')
  const calls = []
  const configApi = {
    available: function () { return true },
    add: function () { return Promise.resolve({ ok: true }) },
    update: function (id, fields) { calls.push([id, fields]); return Promise.resolve({ ok: true }) },
    remove: function () { return Promise.resolve({ ok: true }) },
  }
  const routes = createRoutes({
    servers: [],
    delegate: {},
    observation: createObservation(),
    board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function () { return { needsMe: [], running: [], idle: [], idleCount: 0, unknown: [] } }, serverInfo: function () { return undefined } },
    config: configApi,
    normalizeServers: normalizeServers,
  })
  const update = routes.find(function (route) { return route.path === '/api/opencode-client/servers/update' })
  assert.ok(update, 'servers/update route is registered')

  // Rename + normalized url; an empty password means "keep the stored one".
  const renamed = await update.fetch({ url: '/api/opencode-client/servers/update', json: function () { return Promise.resolve({ id: 'server-b', patch: { label: 'server-b 新名', url: 'http://server-b:4096/', password: '' } }) } })
  assert.equal((await renamed.json()).ok, true)
  assert.deepEqual(calls[0], ['server-b', { label: 'server-b 新名', url: 'http://server-b:4096' }])

  // A new password is forwarded; no other field is invented.
  const rekey = await update.fetch({ url: '/api/opencode-client/servers/update', json: function () { return Promise.resolve({ id: 'server-b', patch: { password: 'new-pw' } }) } })
  assert.equal((await rekey.json()).ok, true)
  assert.deepEqual(calls[1], ['server-b', { password: 'new-pw' }])

  // Empty patch / bad url are rejected before touching the config.
  const empty = await update.fetch({ url: '/api/opencode-client/servers/update', json: function () { return Promise.resolve({ id: 'server-b', patch: { password: '' } }) } })
  assert.equal((await empty.json()).ok, false)
  const badUrl = await update.fetch({ url: '/api/opencode-client/servers/update', json: function () { return Promise.resolve({ id: 'server-b', patch: { url: 'ftp://nope' } }) } })
  assert.equal((await badUrl.json()).ok, false)
  assert.equal(calls.length, 2)
})

test('POST /probe reports the API generation of a live server', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const { createObservation } = await import('../lib/observation.js')
  const { normalizeServers } = await import('../lib/config.js')
  const fake = await startServer({
    '/api/info': function () { return { version: '2.3.0', urls: [] } },
  })
  try {
    const routes = createRoutes({
      servers: [],
      delegate: {},
      observation: createObservation(),
      board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function () { return { needsMe: [], running: [], idle: [], idleCount: 0, unknown: [] } }, serverInfo: function () { return undefined } },
      config: undefined,
      normalizeServers: normalizeServers,
    })
    const probe = routes.find(function (route) { return route.path === '/api/opencode-client/probe' })
    // v2 probing needs a password: without one the transport treats the server as v1.
    const response = await probe.fetch({ url: '/api/opencode-client/probe', json: function () { return Promise.resolve({ url: fake.url, password: 'pw' }) } })
    const payload = await response.json()
    assert.equal(payload.ok, true)
    assert.equal(payload.apiVersion, '2')
    assert.equal(payload.version, '2.3.0')
  } finally {
    await fake.close()
  }
})

test('route paths are unique (registration is keyed by path, not method)', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const { createObservation } = await import('../lib/observation.js')
  const routes = createRoutes({
    servers: [],
    delegate: {},
    observation: createObservation(),
    board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function () { return { needsMe: [], running: [], idle: [], idleCount: 0, unknown: [] } }, serverInfo: function () { return undefined } },
    config: undefined,
  })
  const paths = routes.map(function (route) { return route.path })
  assert.equal(new Set(paths).size, paths.length, 'duplicate route path: ' + paths.join(', '))
})

test('server-scoped routes resolve a server instead of throwing ReferenceError', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  const routes = createRoutes({
    servers: [{ id: 'server-a', url: 'http://127.0.0.1:4096' }],
    delegate: {},
    observation: observation,
    board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function (options) { return observation.board(options) }, serverInfo: function () { return undefined } },
  })
  // Handlers used to call an unbound `findServer`, so every one of them threw
  // ReferenceError. Validation errors (400) prove the lookup now resolves;
  // `/seen` is the server-scoped POST route left after the 2.1.0 HTTP trim.
  const seen = routes.find(function (route) { return route.path === '/api/opencode-client/seen' })
  const response = await seen.fetch({ url: '/api/opencode-client/seen', json: function () { return Promise.resolve({ server: 'server-a' }) } })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /session required/)
  // 2.1.1: the HTTP surface follows the same server contract as the tools — an
  // unknown id is rejected instead of silently falling back to the first
  // configured server (the old regression test pinned the fallback).
  const other = await seen.fetch({ url: '/api/opencode-client/seen', json: function () { return Promise.resolve({ server: 'nope' }) } })
  assert.equal(other.status, 400)
  assert.match((await other.json()).error, /unknown server nope \(configured: server-a\)/)
})

test('POST /seen requires an explicit server when several are configured, single server is implicit', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const { createObservation } = await import('../lib/observation.js')
  function routeFor(servers) {
    const observation = createObservation()
    const routes = createRoutes({
      servers: servers,
      delegate: {},
      observation: observation,
      board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function (options) { return observation.board(options) }, serverInfo: function () { return undefined } },
    })
    return routes.find(function (route) { return route.path === '/api/opencode-client/seen' })
  }
  function call(route, body) {
    return route.fetch({ url: '/api/opencode-client/seen', json: function () { return Promise.resolve(body) } })
  }
  const two = routeFor([{ id: 'a', url: 'http://127.0.0.1:4096' }, { id: 'b', url: 'http://127.0.0.1:4096' }])
  let response = await call(two, { session: 'ses_1', idle: 1 })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /server is required when several servers are configured \(configured: a, b\)/)

  // One configured server stays the implicit target: existing UI calls that
  // omit `server` must not regress.
  const single = routeFor([{ id: 'only', url: 'http://127.0.0.1:9' }])
  response = await call(single, { session: 'ses_1', idle: 1 })
  // It reaches the remote call and answers about `only` instead of a 400
  // server-resolution error, which proves the implicit single server was used.
  assert.notEqual(response.status, 400)
  const body = await response.json()
  assert.equal(body.server, 'only')
})

test('GET /board reports probe reason and current SSE health, not lifetime counts', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  const now = Date.now()
  const server = {
    id: 'old', label: 'old opencode', url: 'http://127.0.0.1:4096', detectedVersion: '1',
    versionProbe: { version: '1', reason: 'missing-password', at: 1700000000000, detail: undefined },
    sse: {
      state: 'open', attempts: 0, connects: 4, openedAt: 1700000001000,
      healthySince: now - 60000, lastError: undefined, reconnectAt: undefined,
      recentReconnectUntil: undefined, failedAt: undefined,
      // One recent corrupt frame plus one that already aged out of the window.
      parseFailureTimes: [now - 600000 * 2, now - 3000],
      lastParseError: 'Malformed JSON event', lastParseErrorCode: 'MalformedResponse', lastParseErrorAt: now - 3000,
    },
  }
  const routes = createRoutes({
    servers: [server],
    delegate: {},
    observation: observation,
    board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function (options) { return observation.board(options) }, serverInfo: function () { return { version: null, state: 'online', groups: 0 } } },
  })
  const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/board' })
  const payload = await (await route.fetch({ url: '/api/opencode-client/board' })).json()
  const row = payload.servers[0]
  assert.equal(row.apiVersion, '1', 'v1 instances stay visible so the board can flag them as frozen')
  assert.equal(row.probe.reason, 'missing-password')
  assert.equal(row.probe.at, 1700000000000)
  assert.equal(row.sse.state, 'open')
  assert.equal(row.sse.attempts, 0)
  assert.equal(row.sse.connects, 4, 'lifetime healthy opens stay available as diagnostics')
  assert.equal(row.sse.recentReconnect, false, 'a healthy stream shows no reconnect warning')
  assert.equal(row.sse.retryable, false)
  assert.equal(row.sse.healthySince, now - 60000)
  // Parse failures are windowed diagnostics, exposed on the /board health row
  // together with the last error so a field report can name the cause.
  assert.equal(row.sse.parseFailures, 1, 'only the in-window parse failure counts')
  assert.equal(row.sse.lastParseError, 'Malformed JSON event')
  assert.equal(row.sse.lastParseErrorCode, 'MalformedResponse')
  assert.equal(row.sse.parseFailureWindowMs, 600000)
})

test('GET /board drops a parse-error message once it falls out of the window', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  const now = Date.now()
  const server = {
    id: 'stale-parse', label: 'stale-parse', url: 'http://127.0.0.1:4096', detectedVersion: '2',
    sse: {
      state: 'open', attempts: 0, connects: 2, openedAt: now - 3600000,
      // The only failure is hours old: the count is 0, so the message must not
      // linger on the health row next to "0 failures".
      parseFailureTimes: [now - 3600000],
      lastParseError: 'Malformed JSON event', lastParseErrorCode: 'MalformedResponse', lastParseErrorAt: now - 3600000,
    },
  }
  const routes = createRoutes({
    servers: [server],
    delegate: {},
    observation: observation,
    board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function (options) { return observation.board(options) }, serverInfo: function () { return { version: null, state: 'online', groups: 0 } } },
  })
  const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/board' })
  const payload = await (await route.fetch({ url: '/api/opencode-client/board' })).json()
  const sse = payload.servers[0].sse
  assert.equal(sse.parseFailures, 0)
  assert.equal(sse.lastParseError, undefined, 'an out-of-window parse error is not exposed')
  assert.equal(sse.lastParseErrorAt, undefined)
})

test('GET /board exposes a failed stream reason and marks it retryable', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  const server = {
    id: 'dead', label: 'dead opencode', url: 'http://127.0.0.1:4096', detectedVersion: '2',
    versionProbe: { version: '2', reason: 'probe-ok', at: 1700000000000, detail: '2.4.2' },
    sse: {
      state: 'failed', attempts: 3, connects: 0, openedAt: undefined,
      lastError: 'event stream rejected with HTTP 401 (check the password)', lastErrorCode: 'unauthorized', lastErrorAt: 1700000002000,
      failedAt: 1700000002000, retry: function () { this.retried = true },
    },
  }
  const routes = createRoutes({
    servers: [server],
    delegate: {},
    observation: observation,
    board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function (options) { return observation.board(options) }, serverInfo: function () { return { version: '2.4.2', state: 'online', groups: 0 } } },
  })
  const boardRoute = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/board' })
  const row = (await (await boardRoute.fetch({ url: '/api/opencode-client/board' })).json()).servers[0]
  assert.equal(row.sse.state, 'failed')
  assert.equal(row.sse.retryable, true)
  assert.equal(row.sse.lastErrorCode, 'unauthorized')
  assert.match(row.sse.lastError, /HTTP 401/)

  // POST /sse/retry clears the terminal state through the same stream object.
  const retryRoute = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/sse/retry' })
  const response = await retryRoute.fetch({ url: '/api/opencode-client/sse/retry', json: function () { return Promise.resolve({ server: 'dead' }) } })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.server, 'dead')
  assert.equal(server.sse.retried, true)
})

test('POST /sse/retry validates the target and refuses duplicate work', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  function retryRoute(servers) {
    const routes = createRoutes({
      servers: servers,
      delegate: {},
      observation: observation,
      board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function (options) { return observation.board(options) }, serverInfo: function () { return undefined } },
    })
    return routes.find(function (candidate) { return candidate.path === '/api/opencode-client/sse/retry' })
  }
  function call(route, body) {
    return route.fetch({ url: '/api/opencode-client/sse/retry', json: function () { return Promise.resolve(body) } })
  }
  function server(id, sse) {
    return { id: id, url: 'http://127.0.0.1:4096', sse: sse }
  }

  // An unknown id with several servers configured must not silently fall back
  // to the default remote.
  let route = retryRoute([
    server('a', { state: 'failed', retry: function () { return true } }),
    server('b', { state: 'failed', retry: function () { return true } }),
  ])
  let response = await call(route, { server: 'nope' })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /unknown server nope/)
  response = await call(route, {})
  assert.equal(response.status, 400, 'a missing id needs an explicit choice when several servers exist')

  // No live stream at all: a conflict, but a different machine code than a
  // disposed or in-flight stream.
  route = retryRoute([server('a', undefined)])
  response = await call(route, { server: 'a' })
  assert.equal(response.status, 409)
  const notRunning = await response.json()
  assert.equal(notRunning.code, 'not-running')
  assert.match(notRunning.error, /not running/)

  // Disposed stream (plugin reloading) and an in-flight retry are both conflicts.
  route = retryRoute([server('a', { state: 'failed', disposed: true, retry: function () { return true } })])
  response = await call(route, { server: 'a' })
  assert.equal(response.status, 409)
  const disposed = await response.json()
  assert.equal(disposed.code, 'disposed')
  assert.match(disposed.error, /disposed/)

  route = retryRoute([server('a', { state: 'reconnecting', retry: function () { return false } })])
  response = await call(route, { server: 'a' })
  assert.equal(response.status, 409)
  const retrying = await response.json()
  assert.equal(retrying.code, 'retrying')
  assert.match(retrying.error, /already reconnecting/)

  // A single configured server can be retried without repeating its id.
  let retried = 0
  route = retryRoute([server('a', { state: 'failed', retry: function () { retried += 1 } })])
  response = await call(route, {})
  assert.equal(response.status, 200)
  assert.equal(retried, 1)
})

test('POST /seen answers 502 instead of rejecting when the probe cannot reach the server', async function () {
  const { createRoutes } = await import('../lib/routes.js')
  const { createObservation } = await import('../lib/observation.js')
  const deadUrl = await new Promise(function (resolve) {
    const probe = http.createServer(function () {})
    probe.listen(0, '127.0.0.1', function () {
      const port = probe.address().port
      probe.close(function () { resolve('http://127.0.0.1:' + port) })
    })
  })
  const observation = createObservation()
  const routes = createRoutes({
    servers: [{ id: 'dead', url: deadUrl, password: 'secret' }],
    delegate: {},
    observation: observation,
    board: { observedById: function () { return new Map() }, refreshAll: function () { return Promise.resolve() }, snapshot: function (options) { return observation.board(options) }, serverInfo: function () { return undefined } },
  })
  const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/seen' })
  const response = await route.fetch({ url: '/api/opencode-client/seen', json: function () { return Promise.resolve({ server: 'dead', session: 'ses_1', idle: 123 }) } })
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.supported, false)
  assert.match(body.error, /cannot reach|opencode\.network/i)
})

test('collectPending falls back to the per-session lists via the generated client', async function () {
  // Older v2 builds lack the location-level `/api/permission/request` and
  // `/api/form` lists (both 404 here). The fallback is now the SDK's
  // `permission.list` / `session.form.list`, not the hand-written transport.
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session/ses_running/permission': function () {
      return { data: [{ id: 'perm_fb', sessionID: 'ses_running', permission: 'bash', patterns: ['echo x'] }] }
    },
    '/api/session/ses_running/form': function () {
      return { data: [{ id: 'form_fb', sessionID: 'ses_running', title: 'Questions', fields: [{ key: 'q0', type: 'string', description: '继续吗？' }] }] }
    },
  })
  try {
    const servers = normalizeServers([{ id: 'fallback', url: fake.url, password: 'secret' }])
    const pending = await collectPending(servers[0], ['ses_running'])
    assert.equal(pending.length, 2)
    const byKind = {}
    for (const item of pending) byKind[item.kind] = item
    assert.equal(byKind.permission.requestId, 'perm_fb')
    assert.match(byKind.permission.detail, /bash/)
    assert.equal(byKind.form.requestId, 'form_fb')
    assert.equal(byKind.form.detail, 'form: 继续吗？')
    assert.ok(fake.requests.includes('/api/permission/request'), 'the global list is tried first')
    assert.ok(fake.requests.includes('/api/session/ses_running/permission'))
    assert.ok(fake.requests.includes('/api/session/ses_running/form'))
  } finally {
    await fake.close()
  }
})


test('collectPending fallback parses a bare array from an older per-session list', async function () {
  // The generated client unwraps a `{data}` envelope; an older build answering
  // with a bare array would make it resolve `undefined` (a silent "no pending").
  // The parse-first fallback keeps the old behaviour: one extra read.
  const permission = [{ id: 'perm_bare', sessionID: 'ses_x', permission: 'bash', patterns: ['echo bare'] }]
  const form = [{ id: 'form_bare', sessionID: 'ses_x', title: 'Questions', fields: [{ key: 'q0', type: 'string', description: '继续吗？' }] }]
  const fake = await startRawServer({
    '/api/info': { body: { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session/ses_x/permission': { body: permission },
    '/api/session/ses_x/form': { body: form },
  })
  try {
    const servers = normalizeServers([{ id: 'bare-array', url: fake.url, password: 'secret' }])
    const pending = await collectPending(servers[0], ['ses_x'])
    assert.equal(pending.length, 2, JSON.stringify(pending))
    const byKind = {}
    for (const item of pending) byKind[item.kind] = item
    assert.equal(byKind.permission.requestId, 'perm_bare')
    assert.match(byKind.permission.detail, /bash/)
    assert.equal(byKind.form.requestId, 'form_bare')
    assert.equal(byKind.form.detail, 'form: 继续吗？')
    // Generated client first, then the parse-first fallback on both paths.
    assert.equal(fake.requests.filter(function (path) { return path === '/api/session/ses_x/permission' }).length, 2)
    assert.equal(fake.requests.filter(function (path) { return path === '/api/session/ses_x/form' }).length, 2)
  } finally {
    await fake.close()
  }
})

test('collectPending fallback parses valid JSON under a non-JSON content type', async function () {
  // Old proxies/older builds serve JSON as text/plain. The generated client
  // refuses it (`UnsupportedContentType`); the old transport parsed the body, so
  // the fallback must too instead of reporting "no pending requests".
  const permission = [{ id: 'perm_text', sessionID: 'ses_x', permission: 'bash', patterns: ['echo text'] }]
  const form = [{ id: 'form_text', sessionID: 'ses_x', title: 'Questions', fields: [{ key: 'q0', type: 'string', description: '继续吗？' }] }]
  const fake = await startRawServer({
    '/api/info': { body: { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session/ses_x/permission': { body: permission, contentType: 'text/plain' },
    '/api/session/ses_x/form': { body: form, contentType: 'text/plain' },
  })
  try {
    const servers = normalizeServers([{ id: 'text-plain', url: fake.url, password: 'secret' }])
    const pending = await collectPending(servers[0], ['ses_x'])
    assert.equal(pending.length, 2, JSON.stringify(pending))
    const byKind = {}
    for (const item of pending) byKind[item.kind] = item
    assert.equal(byKind.permission.requestId, 'perm_text')
    assert.equal(byKind.form.requestId, 'form_text')
    assert.equal(byKind.form.detail, 'form: 继续吗？')
    assert.equal(fake.requests.filter(function (path) { return path === '/api/session/ses_x/permission' }).length, 2)
    assert.equal(fake.requests.filter(function (path) { return path === '/api/session/ses_x/form' }).length, 2)
  } finally {
    await fake.close()
  }
})

test('a truncated listing corrects archived rows that the page floor would otherwise keep forever', async function () {
  const { createBoard } = await import('../lib/board.js')
  const pages = sessionPages(4, 'ses_vis_')
  const ARCHIVED_OLD = { id: 'ses_archived_old', title: 'archived long ago', directory: '/tmp', time: { updated: NOW - 5000 * 1000 } }
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function (request) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('archived') === 'true') {
        // The archived partition is disjoint from the default-visible listing.
        return { data: [ARCHIVED_OLD], cursor: { next: null } }
      }
      const cursor = url.searchParams.get('cursor')
      const index = cursor === null ? 0 : Number(cursor.slice('cursor-'.length))
      const page = pages[index]
      if (page === undefined) return { data: [], cursor: { next: null } }
      return { data: page, cursor: { next: index + 1 < pages.length ? 'cursor-' + (index + 1) : null } }
    },
    '/api/session/active': function () { return { data: {} } },
    '/api/form': function () { return { data: [] } },
    '/api/permission/request': function () { return { data: [] } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const observation = createObservation()
    // The row was observed while still visible, then archived; its timestamp is
    // below the page floor, so the truncation-aware retain keeps it by design.
    observation.observeIdentity('server-a', { id: ARCHIVED_OLD.id, title: ARCHIVED_OLD.title, updatedAt: NOW - 5000 * 1000 })
    const board = createBoard({ servers: servers, observation: observation })
    await board.refreshServer(servers[0])
    const ids = observation.rows('server-a').map(function (row) { return row.sessionId })
    assert.equal(ids.includes(ARCHIVED_OLD.id), false, 'the archived row is dropped even though it sits below the page floor')
    assert.equal(ids.length, 1500, 'the visible listing itself is untouched')
    assert.equal(board.serverInfo('server-a').archivedFilter, 'applied')
  } finally {
    await fake.close()
  }
})

test('a failed truncated-listing archived scan is retried on the next cycle (the 60 s throttle rolls back)', async function () {
  const { createBoard } = await import('../lib/board.js')
  const { invalidateSnapshot } = await import('../lib/snapshot.js')
  const pages = sessionPages(4, 'ses_vis_')
  const ARCHIVED_OLD = { id: 'ses_archived_old', title: 'archived long ago', directory: '/tmp', time: { updated: NOW - 5000 * 1000 } }
  let archivedRequests = 0
  const fake = await startRawServer({
    '/api/info': { body: { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': { body: { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function (request) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('archived') === 'true') {
        archivedRequests += 1
        // First scan fails transiently: the board must not keep the 60 s
        // throttle armed, or the phantom row would survive a whole minute.
        if (archivedRequests === 1) return { status: 500, body: { error: 'boom' } }
        return { body: { data: [ARCHIVED_OLD], cursor: { next: null } } }
      }
      const cursor = url.searchParams.get('cursor')
      const index = cursor === null ? 0 : Number(cursor.slice('cursor-'.length))
      const page = pages[index]
      if (page === undefined) return { body: { data: [], cursor: { next: null } } }
      return { body: { data: page, cursor: { next: index + 1 < pages.length ? 'cursor-' + (index + 1) : null } } }
    },
    '/api/session/active': { body: { data: {} } },
    '/api/form': { body: { data: [] } },
    '/api/permission/request': { body: { data: [] } },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const server = servers[0]
    const observation = createObservation()
    observation.observeIdentity('server-a', { id: ARCHIVED_OLD.id, title: ARCHIVED_OLD.title, updatedAt: NOW - 5000 * 1000 })
    const board = createBoard({ servers: servers, observation: observation })
    await board.refreshServer(server)
    assert.equal(archivedRequests, 1, 'the first truncated cycle scanned once and failed')
    assert.equal(server.archivedScanAt, undefined, 'a failed scan must not burn the 60 s throttle window')
    assert.equal(observation.rows('server-a').some(function (row) { return row.sessionId === ARCHIVED_OLD.id }), true,
      'the failed scan could not correct the row yet')

    // Next cycle: the throttle is rolled back, so the scan runs again and drops
    // the archived ghost from the visible listing correction.
    invalidateSnapshot(server)
    await board.refreshServer(server)
    assert.equal(archivedRequests, 2, 'the next truncated cycle retries immediately instead of waiting 60 s')
    assert.equal(observation.rows('server-a').some(function (row) { return row.sessionId === ARCHIVED_OLD.id }), false,
      'the retried scan corrects the archived row')
    assert.equal(typeof server.archivedScanAt, 'number', 'a successful scan arms the throttle again')
  } finally {
    await fake.close()
  }
})

test('archiving a session flips the board on the next refresh, not just the cache fields (P2-7)', async function () {
  // The cache-clearing assertion alone does not prove the user-visible effect:
  // the next board read must actually drop the row (and get it back on unarchive).
  let archived = false
  const session = function (id, title, updated) {
    return { id: id, title: title, directory: '/tmp', time: { created: NOW - 200000, updated: updated } }
  }
  const fake = await startRawServer({
    '/api/info': { body: { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': { body: { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function () {
      const visible = [session('ses_keep', 'keep', NOW - 1000)]
      if (archived !== true) visible.push(session('ses_flip', 'flip', NOW - 2000))
      return { body: { data: visible, cursor: { next: null } } }
    },
    '/api/session/active': { body: { data: {} } },
    '/api/permission/request': { body: { data: [] } },
    '/api/form': { body: { data: [] } },
    '/api/session/ses_flip': function (request) {
      if (request.method === 'PATCH') {
        archived = !archived
        return { status: 204, body: '' }
      }
      return { body: { data: session('ses_flip', 'flip', NOW - 2000) } }
    },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const server = servers[0]
    const observation = createObservation()
    const { createBoard } = await import('../lib/board.js')
    const { setSessionArchived } = await import('../lib/session-archive.js')
    const board = createBoard({ servers: servers, observation: observation })

    await board.refreshAll()
    const before = board.snapshot({ idleLimit: 10 }).idle.map(function (row) { return row.sessionId }).sort()
    assert.deepEqual(before, ['ses_flip', 'ses_keep'], 'both sessions are on the board before archiving')

    await setSessionArchived(server, 'ses_flip', true)
    assert.equal(server.visibleSnapshot, undefined, 'the archive dropped the cached visible listing')
    await board.refreshAll()
    const afterArchive = board.snapshot({ idleLimit: 10 }).idle.map(function (row) { return row.sessionId }).sort()
    assert.deepEqual(afterArchive, ['ses_keep'], 'the next board read no longer shows the archived session')

    await setSessionArchived(server, 'ses_flip', false)
    await board.refreshAll()
    const afterRestore = board.snapshot({ idleLimit: 10 }).idle.map(function (row) { return row.sessionId }).sort()
    assert.deepEqual(afterRestore, ['ses_flip', 'ses_keep'], 'unarchive flips the row back on the following refresh')
  } finally {
    await fake.close()
  }
})

/**
 * Collection-path test for the bounded session-list aggregation: the board used
 * to read a single 500-row page, so a fleet above the page limit silently lost
 * its oldest sessions. These cases pin the fast path (a short page must not cost
 * a second request), the multi-page merge, the cap/`truncated` contract and the
 * failure semantics (a failed follow-up page must fail the snapshot, never be
 * cached as a complete one).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { collectServer, collectSessionRows, SESSION_MAX_SESSIONS } from '../lib/sessions.js'

const NOW = 1_760_000_000_000
const PAGE_LIMIT = 500

/** `count` newest-first rows starting at global index `start`; updates decrease. */
function rows(start, count) {
  const out = []
  for (let offset = 0; offset < count; offset += 1) {
    const index = start + offset
    out.push({ id: 'ses_' + index, title: 'session ' + index, directory: '/tmp', time: { updated: NOW - index * 1000 } })
  }
  return out
}

/**
 * Fake v2 server. A session route gets the full request URL so tests can route
 * by `cursor=`; `{ status, body }` lets a page fail on purpose.
 */
function startServer(routes) {
  return new Promise(function (resolve) {
    const requests = []
    const urls = []
    const server = http.createServer(function (request, response) {
      const path = request.url.split('?')[0]
      requests.push(path)
      urls.push(request.url)
      const handler = routes[path]
      if (handler === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end('{}')
        return
      }
      Promise.resolve(handler(request)).then(function (value) {
        const status = value !== null && typeof value === 'object' && typeof value.status === 'number' ? value.status : 200
        const body = value !== null && typeof value === 'object' && 'body' in value ? value.body : value
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body === undefined ? {} : body))
      }, function () {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end('{}')
      })
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        urls: urls,
        sessionRequests: function () { return requests.filter(function (path) { return path === '/api/session' }).length },
        close: function () { return new Promise(function (done) { server.close(done) }) },
      })
    })
  })
}

/** Serve `pages[i]` for the i-th request; every page but the last has a cursor. */
function pagedSessions(pages) {
  return function (request) {
    const url = new URL(request.url, 'http://localhost')
    const cursor = url.searchParams.get('cursor')
    const index = cursor === null ? 0 : Number(cursor.slice('cursor-'.length))
    const page = pages[index]
    if (page === undefined) return { data: [], cursor: { next: null } }
    return { data: page, cursor: { next: index + 1 < pages.length ? 'cursor-' + (index + 1) : null } }
  }
}

async function collect(fake) {
  const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
  return { server: servers[0], value: await collectServer(servers[0]) }
}

test('two pages (500+100) are aggregated, newest-first, without claiming truncation', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': pagedSessions([rows(0, PAGE_LIMIT), rows(PAGE_LIMIT, 100)]),
  })
  try {
    const { value } = await collect(fake)
    const sessions = value.projects[0].sessions
    assert.equal(sessions.length, 600)
    assert.equal(value.truncated, false, 'a walked-to-the-end listing is complete')
    assert.equal(value.pages, 2)
    assert.equal(new Set(sessions.map(function (row) { return row.id })).size, 600, 'no session rendered twice')
    assert.equal(sessions[0].id, 'ses_0', 'newest session first')
    assert.equal(sessions[599].id, 'ses_599', 'oldest page appended, not prepended')
    assert.equal(fake.sessionRequests(), 2)
    const cursorRequest = fake.urls.find(function (url) { return url.indexOf('cursor=') >= 0 })
    assert.ok(cursorRequest !== undefined, 'the second page is requested with the server cursor')
  } finally {
    await fake.close()
  }
})

test('the aggregation cap keeps the first pages and reports truncated', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    // Four full pages available: the walk must stop at the cap, not follow all.
    '/api/session': pagedSessions([rows(0, PAGE_LIMIT), rows(PAGE_LIMIT, PAGE_LIMIT), rows(PAGE_LIMIT * 2, PAGE_LIMIT), rows(PAGE_LIMIT * 3, PAGE_LIMIT)]),
  })
  try {
    let listing
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const value = await collectServer(servers[0], { onListing: function (candidate) { listing = candidate } })
    const sessions = value.projects[0].sessions
    assert.equal(sessions.length, SESSION_MAX_SESSIONS, 'capped at the documented total')
    assert.equal(SESSION_MAX_SESSIONS, 1500)
    assert.equal(value.truncated, true, 'more sessions exist than were aggregated')
    assert.equal(value.pages, 3)
    assert.equal(sessions[0].id, 'ses_0')
    assert.equal(sessions[1499].id, 'ses_1499')
    assert.equal(fake.sessionRequests(), 3, 'the 4th page is never requested')
    assert.ok(listing, 'a truncated aggregation still reports a listing')
    assert.equal(listing.truncated, true)
    assert.equal(listing.ids.length, SESSION_MAX_SESSIONS)
    // The prune floor is the oldest row actually aggregated, so a retained row
    // above it would have been listed if it still existed.
    assert.equal(listing.pageFloorUpdatedAt, NOW - 1499 * 1000)
  } finally {
    await fake.close()
  }
})

test('a short first page is the fast path: no cursor request at all', async function () {
  // n100's real shape (2026-12-02): 474 rows and a non-empty `cursor.next` even
  // though the listing is exhausted; following it would add a request per poll.
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function () { return { data: rows(0, 474), cursor: { next: 'cursor-1' } } },
  })
  try {
    const { value } = await collect(fake)
    assert.equal(value.projects[0].sessions.length, 474)
    assert.equal(value.truncated, false)
    assert.equal(value.pages, 1)
    assert.equal(fake.sessionRequests(), 1, 'a short page must not fan out')
  } finally {
    await fake.close()
  }
})

test('an empty follow-up page ends the walk without claiming truncation', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': pagedSessions([rows(0, PAGE_LIMIT), []]),
  })
  try {
    const { value } = await collect(fake)
    assert.equal(value.projects[0].sessions.length, PAGE_LIMIT)
    assert.equal(value.truncated, false)
    assert.equal(value.pages, 2)
    assert.equal(fake.sessionRequests(), 2)
  } finally {
    await fake.close()
  }
})

test('a repeated cursor stops the walk instead of looping', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function (request) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('cursor') === null) return { data: rows(0, PAGE_LIMIT), cursor: { next: 'cursor-1' } }
      // A broken server hands back the same cursor again; a naive loop would
      // keep requesting it forever.
      return { data: rows(PAGE_LIMIT, PAGE_LIMIT), cursor: { next: 'cursor-1' } }
    },
  })
  try {
    const { value } = await collect(fake)
    assert.equal(value.projects[0].sessions.length, PAGE_LIMIT * 2)
    assert.equal(value.truncated, false)
    assert.equal(fake.sessionRequests(), 2, 'the repeated cursor is not followed')
  } finally {
    await fake.close()
  }
})

test('a session that shifts across the page boundary is counted once', async function () {
  const second = rows(PAGE_LIMIT, 100)
  second[0] = { id: 'ses_' + (PAGE_LIMIT - 1), title: 'shifted', directory: '/tmp', time: { updated: NOW - 499 * 1000 } }
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': pagedSessions([rows(0, PAGE_LIMIT), second]),
  })
  try {
    const { value } = await collect(fake)
    const sessions = value.projects[0].sessions
    assert.equal(sessions.length, 599, 'the duplicate boundary row is not rendered twice')
    assert.equal(new Set(sessions.map(function (row) { return row.id })).size, 599)
  } finally {
    await fake.close()
  }
})

test('the default collectServer listing omits archived (2.2.1 shape: archived included for the history aggregates)', async function () {
  // `/usage`/`collectCostByDirectory`, insights and skills must keep seeing
  // archived sessions; pinning archived=false in the shared collector silently
  // dropped them and made those totals disagree with the server-side stats.
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [] } },
    '/api/session': pagedSessions([rows(0, PAGE_LIMIT), rows(PAGE_LIMIT, 100)]),
  })
  try {
    const { value } = await collect(fake)
    assert.equal(value.archivedFilter, undefined, 'the include-archived listing carries no filter annotation')
    const sessionUrls = fake.urls.filter(function (url) { return url.indexOf('/api/session') === 0 })
    assert.equal(sessionUrls.length, 2)
    for (const url of sessionUrls) {
      assert.doesNotMatch(url, /archived=/, 'the default (history-aggregate) listing must keep the 2.2.1 request: ' + url)
    }
  } finally {
    await fake.close()
  }
})

test('the default-visible listing pins archived=false on the first and every follow-up page', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [] } },
    '/api/session': pagedSessions([rows(0, PAGE_LIMIT), rows(PAGE_LIMIT, 100)]),
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const value = await collectServer(servers[0], { archived: false })
    assert.equal(value.archivedFilter, 'applied')
    const sessionUrls = fake.urls.filter(function (url) { return url.indexOf('/api/session') === 0 })
    assert.equal(sessionUrls.length, 2)
    for (const url of sessionUrls) {
      assert.match(url, /archived=false/, 'the board/`/list` listing must not silently include archived sessions: ' + url)
    }
  } finally {
    await fake.close()
  }
})

test('a failed follow-up page rejects the snapshot instead of caching a partial page', async function () {
  let failNext = true
  const second = rows(PAGE_LIMIT, 100)
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function (request) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('cursor') === null) return { data: rows(0, PAGE_LIMIT), cursor: { next: 'cursor-1' } }
      if (failNext) {
        failNext = false
        return { status: 500, body: { error: 'boom' } }
      }
      return { data: second, cursor: { next: null } }
    },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const server = servers[0]
    await assert.rejects(collectServer(server), /request failed/)
    assert.equal(server.snapshot, undefined, 'a partial aggregation must not be cached')
    // The failed page is retried by the next collection, and the complete
    // listing then replaces nothing stale.
    const value = await collectServer(server)
    assert.equal(value.projects[0].sessions.length, PAGE_LIMIT + 100)
    assert.equal(value.truncated, false)
  } finally {
    await fake.close()
  }
})
test('the default opencode_sessions view surfaces truncation and a continuation cursor (2000 sessions)', async function () {
  // P2-2: the default (aggregated) listing used to drop `truncated`/`pages` and
  // always returned `nextCursor: undefined`, so a >1500-session fleet looked
  // complete although README/COMPATIBILITY promised cursor paging.
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': pagedSessions([
      rows(0, PAGE_LIMIT),
      rows(PAGE_LIMIT, PAGE_LIMIT),
      rows(PAGE_LIMIT * 2, PAGE_LIMIT),
      rows(PAGE_LIMIT * 3, PAGE_LIMIT),
    ]),
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const result = await collectSessionRows(servers, 'server-a', undefined, undefined, 50)
    assert.equal(result.count, SESSION_MAX_SESSIONS, 'the aggregated walk stops at the cap')
    assert.equal(result.shown, 50)
    assert.equal(result.truncated, true, 'the tool must be able to say the listing was cut')
    assert.deepEqual(result.truncatedServers, ['server-a'])
    assert.equal(result.nextCursor, 'cursor-3', 'the continuation cursor of the truncated walk is handed out')
    // Every page of the default view pins archived=false (archived rows must not
    // leak into the default listing).
    const sessionUrls = fake.urls.filter(function (url) { return url.indexOf('/api/session') === 0 })
    assert.equal(sessionUrls.length, 3)
    for (const url of sessionUrls) assert.match(url, /archived=false/)

    // The continuation cursor really continues the walk: the next call serves
    // rows 1500+, i.e. the sessions the aggregated snapshot could not include.
    const next = await collectSessionRows(servers, 'server-a', undefined, undefined, 50, { cursor: result.nextCursor })
    assert.equal(next.count, 500, 'one 500-row page from the continuation cursor')
    assert.equal(next.text.split('\n')[0].indexOf('ses_1500'), next.text.split('\n')[0].length - 8, 'the continuation page starts at row 1500')
    assert.equal(next.truncated, undefined, 'the cursor path reports its own page, not the aggregation cap')
  } finally {
    await fake.close()
  }
})

test('a multi-server truncated listing has no cursor (the tool points at server= instead)', async function () {
  const fakeA = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': pagedSessions([rows(0, PAGE_LIMIT), rows(PAGE_LIMIT, PAGE_LIMIT), rows(PAGE_LIMIT * 2, PAGE_LIMIT), rows(PAGE_LIMIT * 3, PAGE_LIMIT)]),
  })
  const fakeB = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_2', canonical: '/tmp' }] } },
    '/api/session': pagedSessions([rows(10000, PAGE_LIMIT), rows(10500, PAGE_LIMIT), rows(11000, PAGE_LIMIT), rows(11500, PAGE_LIMIT)]),
  })
  try {
    const servers = normalizeServers([
      { id: 'server-a', url: fakeA.url, password: 'secret' },
      { id: 'server-b', url: fakeB.url, password: 'secret' },
    ])
    const result = await collectSessionRows(servers, undefined, undefined, undefined, 50)
    assert.equal(result.truncated, true)
    assert.deepEqual(result.truncatedServers, ['server-a', 'server-b'])
    assert.equal(result.nextCursor, undefined, 'a cursor only addresses one server')
  } finally {
    await fakeA.close()
    await fakeB.close()
  }
})

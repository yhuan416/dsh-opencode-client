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
/**
 * A fake `/api/session` page that **honours `limit`** (unlike `pagedSessions`,
 * which serves fixed 500-row board pages) and pages by numeric offset, returning
 * `cursor.next` = the offset of the first row not served. This is what natural
 * model-facing paging must follow: cursor N+1 starts exactly after the rows the
 * caller just printed.
 */
function offsetSessions(total, idPrefix) {
  const prefix = idPrefix === undefined ? 'ses_' : idPrefix
  return function (request) {
    const url = new URL(request.url, 'http://localhost')
    const limit = Number(url.searchParams.get('limit') || 50)
    const cursor = url.searchParams.get('cursor')
    const start = cursor === null ? 0 : Number(cursor.slice('offset-'.length))
    const data = []
    for (let index = start; index < Math.min(total, start + limit); index += 1) {
      data.push({ id: prefix + index, title: 'session ' + index, directory: '/tmp', time: { updated: NOW - index * 1000 } })
    }
    const end = start + data.length
    return { data: data, cursor: { next: end < total ? 'offset-' + end : null } }
  }
}

/** Session ids printed in one `collectSessionRows` text block, in order. */
function printedIds(result) {
  return result.text.split('\n').filter(function (line) { return line.indexOf('- [') === 0 })
    .map(function (line) { return line.split(' | ')[3] })
}

test('the default view pages a single server naturally: limit=50 → cursor continues at row 51', async function () {
  // The blocker this pins: the default listing used to hand out the *board
  // aggregation* cursor (row ~1500), so a model told to "page on" skipped rows
  // 51–1499. Natural paging must continue right after the printed rows.
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session': offsetSessions(2000),
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const first = await collectSessionRows(servers, 'server-a', undefined, undefined, 50)
    assert.equal(first.count, 50, 'one server page of the requested size')
    assert.equal(first.shown, 50)
    assert.equal(printedIds(first).length, 50)
    assert.equal(printedIds(first)[0], 'ses_0')
    assert.equal(printedIds(first)[49], 'ses_49')
    assert.equal(first.nextCursor, 'offset-50', 'the cursor points at row 50 (0-based), not at the 1500 aggregation cap')
    assert.equal(first.truncated, true, 'a next cursor means more pages exist')
    assert.deepEqual(first.truncatedServers, ['server-a'])
    assert.equal(fake.urls.filter(function (url) { return url.indexOf('/api/session') === 0 }).length, 1)
    const firstRequest = fake.urls.find(function (url) { return url.indexOf('/api/session') === 0 })
    assert.match(firstRequest, /limit=50/, 'the page size comes from the caller limit')
    assert.match(firstRequest, /order=desc/, 'newest-first is pinned so the cursor anchor is well defined')
    assert.match(firstRequest, /archived=false/, 'the default view still excludes archived sessions')

    // Page on: row 51 (ses_50) first, no gap, no duplicate.
    const second = await collectSessionRows(servers, 'server-a', undefined, undefined, 50, { cursor: first.nextCursor })
    assert.equal(second.nextCursor, 'offset-100')
    assert.deepEqual(printedIds(second), Array.from({ length: 50 }, function (_value, offset) { return 'ses_' + (offset + 50) }))
    const third = await collectSessionRows(servers, 'server-a', undefined, undefined, 50, { cursor: second.nextCursor })
    assert.deepEqual(printedIds(third), Array.from({ length: 50 }, function (_value, offset) { return 'ses_' + (offset + 100) }))
    const all = printedIds(first).concat(printedIds(second), printedIds(third))
    assert.equal(new Set(all).size, all.length, 'consecutive pages never repeat a row')
    assert.equal(all.length, 150, 'three pages show the first 150 rows')
  } finally {
    await fake.close()
  }
})

test('a single configured server hands out the cursor without an explicit server=', async function () {
  // A one-server profile has nothing ambiguous: `server=` must not be required to
  // page the list (the old guard only served a cursor when `server=` was passed).
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session': offsetSessions(120),
  })
  try {
    const servers = normalizeServers([{ id: 'only', url: fake.url, password: 'secret' }])
    const first = await collectSessionRows(servers, undefined, undefined, undefined, 50)
    assert.equal(first.nextCursor, 'offset-50')
    assert.equal(first.truncated, true)
    assert.deepEqual(first.truncatedServers, ['only'])
    const second = await collectSessionRows(servers, undefined, undefined, undefined, 50, { cursor: first.nextCursor })
    assert.equal(printedIds(second)[0], 'ses_50')
    assert.equal(second.nextCursor, 'offset-100')
  } finally {
    await fake.close()
  }
})

test('several servers without server= cannot page a cursor; the tool says to pass server=', async function () {
  const fakeA = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session': offsetSessions(2000, 'ses_a_'),
  })
  const fakeB = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session': offsetSessions(2000, 'ses_b_'),
  })
  try {
    const servers = normalizeServers([
      { id: 'server-a', url: fakeA.url, password: 'secret' },
      { id: 'server-b', url: fakeB.url, password: 'secret' },
    ])
    const result = await collectSessionRows(servers, undefined, undefined, undefined, 50)
    // One page per server: 50 + 50 fetched, the newest 50 printed.
    assert.equal(result.count, 100)
    assert.equal(result.shown, 50)
    assert.equal(result.nextCursor, undefined, 'a cursor only addresses one server')
    assert.equal(result.truncated, true, 'the listing is still incomplete')
    assert.deepEqual(result.truncatedServers.sort(), ['server-a', 'server-b'])
    assert.equal(printedIds(result).length, 50)
  } finally {
    await fakeA.close()
    await fakeB.close()
  }
})

test('a server that ignores limit does not get its cursor handed out (would skip unprinted rows)', async function () {
  // Defensive against a non-conforming server/proxy: it returns 200 rows for
  // `limit=50`. Printing the newest 50 and handing out the server cursor would
  // make the next page start after row 200, silently skipping rows 51–200.
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session': function () {
      // Deliberately ignores `limit` and always serves one 200-row page.
      const data = []
      for (let index = 0; index < 200; index += 1) {
        data.push({ id: 'ses_' + index, title: 'session ' + index, directory: '/tmp', time: { updated: NOW - index * 1000 } })
      }
      return { data: data, cursor: { next: 'server-cursor-after-200' } }
    },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const result = await collectSessionRows(servers, 'server-a', undefined, undefined, 50)
    assert.equal(result.shown, 50, 'only the requested 50 rows are printed')
    assert.equal(printedIds(result).length, 50)
    assert.equal(result.nextCursor, undefined, 'the overrunning server cursor is withheld, not handed out')
    assert.equal(result.cursorUnsafe, true, 'the tool can explain why there is no cursor')
    assert.equal(result.truncated, true, 'the listing is still visibly incomplete')
  } finally {
    await fake.close()
  }
})

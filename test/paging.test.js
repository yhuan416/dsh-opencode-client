/**
 * Collection-path test for the bounded session-list aggregation: the board used
 * to read a single 500-row page, so a fleet above the page limit silently lost
 * its oldest sessions. These cases pin the fast path (a short page without a
 * cursor must not cost a second request), the short-page probe (a short page
 * *with* a cursor may hide rows when the server/proxy clamps `limit=500`, so it
 * is followed once), the phantom-cursor capability (a probe that comes back
 * empty is remembered per server and the next poll takes the one-request fast
 * path), the multi-page merge, the cap/`truncated` contract and the failure
 * semantics (a failed follow-up/probe page must fail the snapshot, never be
 * cached as a complete one and never record a capability).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { collectServer, collectSessionRows, serverPhantomCursor, SESSION_MAX_PAGES, SESSION_MAX_SESSIONS, PHANTOM_CURSOR_TTL_MS, resetPhantomCursorCapability } from '../lib/sessions.js'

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

test('a short first page without a cursor is the fast path: no second request', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function () { return { data: rows(0, 474), cursor: { next: null } } },
  })
  try {
    const { value } = await collect(fake)
    assert.equal(value.projects[0].sessions.length, 474)
    assert.equal(value.truncated, false)
    assert.equal(value.pages, 1)
    assert.equal(fake.sessionRequests(), 1, 'a short page with no cursor must not fan out')
  } finally {
    await fake.close()
  }
})

/**
 * Fake `/api/session` that clamps the requested 500-row page to `pageSize` rows
 * (like a 2.4.x build or a proxy) and pages by numeric offset. `phantom` keeps
 * a non-empty `cursor.next` even after the last row, which is how OpenCode
 * 2.4.2 behaves on an exhausted listing.
 */
function clampedSessions(total, pageSize, phantom) {
  return function (request) {
    const url = new URL(request.url, 'http://localhost')
    const cursor = url.searchParams.get('cursor')
    const start = cursor === null ? 0 : Number(cursor.slice('offset-'.length))
    const data = rows(start, Math.max(0, Math.min(total, start + pageSize) - start))
    const end = start + data.length
    const next = end < total ? 'offset-' + end : (phantom === true ? 'offset-' + end : null)
    return { data: data, cursor: { next: next } }
  }
}

test('a server that clamps limit=500 to 200 is walked instead of silently ending at 200', async function () {
  // The P1 this test pins: the page is short (200 < 500) *and* has a cursor;
  // treating the short page as complete showed only the first 200 of 2000
  // sessions while claiming the listing was not truncated.
  resetPhantomCursorCapability()
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': clampedSessions(2000, 200, false),
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const value = await collectServer(servers[0], { archived: false })
    const sessions = value.projects[0].sessions
    assert.equal(sessions.length, SESSION_MAX_SESSIONS, 'the clamped page size still reaches the documented row cap')
    assert.equal(value.truncated, true, 'stopping at the cap with a next page is reported, never silently complete')
    assert.equal(value.pages, 8, '200-row pages: 8 requests reach 1500 rows')
    assert.equal(fake.sessionRequests(), 8, 'the walk neither stops at the first short page nor follows past the cap')
    assert.equal(sessions[0].id, 'ses_0')
    assert.equal(sessions[1499].id, 'ses_1499')
    assert.equal(new Set(sessions.map(function (row) { return row.id })).size, 1500, 'no duplicates')
    const sessionUrls = fake.urls.filter(function (url) { return url.indexOf('/api/session') === 0 })
    assert.equal(sessionUrls.length, 8)
    for (const url of sessionUrls) {
      assert.match(url, /archived=false/, 'the probe and every follow-up page repeat the first page filter: ' + url)
      assert.match(url, /limit=500/)
    }
  } finally {
    await fake.close()
  }
})

test('a clamped listing that ends before the cap is aggregated completely', async function () {
  resetPhantomCursorCapability()
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': clampedSessions(700, 200, false),
  })
  try {
    const { value } = await collect(fake)
    assert.equal(value.projects[0].sessions.length, 700, 'all clamped pages are merged')
    assert.equal(value.truncated, false, 'a listing walked to the end is complete')
    assert.equal(value.pages, 4)
    assert.equal(fake.sessionRequests(), 4)
  } finally {
    await fake.close()
  }
})

test('a phantom short-page cursor is probed once, then cached for the TTL', async function () {
  // n100's real shape (2026-12-02): 474 rows and a non-empty `cursor.next` even
  // though the listing is exhausted; the first poll pays one probe, later polls
  // within the TTL take the one-request fast path.
  resetPhantomCursorCapability()
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function (request) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('cursor') === null) return { data: rows(0, 474), cursor: { next: 'cursor-1' } }
      return { data: [], cursor: { next: null } }
    },
  })
  try {
    const first = await collect(fake)
    assert.equal(first.value.projects[0].sessions.length, 474)
    assert.equal(first.value.truncated, false, 'the empty probe page confirms the listing is complete')
    assert.equal(first.value.pages, 2, 'first poll: page 1 + the probe')
    assert.equal(fake.sessionRequests(), 2)

    // A fresh server object shares the id+url key but not the 10 s snapshot, so
    // this is a real second board poll.
    const second = await collect(fake)
    assert.equal(second.value.projects[0].sessions.length, 474)
    assert.equal(second.value.truncated, false)
    assert.equal(second.value.pages, 1, 'cached phantom cursor: one request, no probe')
    assert.equal(fake.sessionRequests(), 3, 'the TTL suppresses the second probe')

    // After the TTL the probe is paid again (a changed page-size behaviour must
    // not stay masked forever).
    const realNow = Date.now
    const base = realNow()
    try {
      Date.now = function () { return base + PHANTOM_CURSOR_TTL_MS + 1 }
      const third = await collect(fake)
      assert.equal(third.value.pages, 2, 'the expired capability is re-probed')
      assert.equal(fake.sessionRequests(), 5)
    } finally {
      Date.now = realNow
    }
  } finally {
    await fake.close()
  }
})

test('a failed probe page rejects the snapshot and records no phantom capability', async function () {
  resetPhantomCursorCapability()
  let failProbe = true
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function (request) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('cursor') === null) return { data: rows(0, 474), cursor: { next: 'cursor-1' } }
      if (failProbe) {
        failProbe = false
        return { status: 500, body: { error: 'boom' } }
      }
      return { data: [], cursor: { next: null } }
    },
  })
  try {
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const server = servers[0]
    await assert.rejects(collectServer(server), /request failed/)
    assert.equal(server.snapshot, undefined, 'a failed probe must not cache a partial listing')
    assert.equal(fake.sessionRequests(), 2)
    // No capability was recorded: the next poll probes again instead of
    // assuming the unreadable page was empty.
    const value = await collectServer(server)
    assert.equal(value.projects[0].sessions.length, 474)
    assert.equal(value.truncated, false)
    assert.equal(value.pages, 2)
    assert.equal(fake.sessionRequests(), 4)
  } finally {
    await fake.close()
  }
})

test('a short page deep in a clamped walk does not poison the phantom cache', async function () {
  // Clamped to 200 rows with a phantom cursor: the walk ends on an empty page
  // after the short 74-row page. Remembering "phantom" there would make the next
  // poll stop at the short first page (200 of 474 rows) — the original bug.
  resetPhantomCursorCapability()
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': clampedSessions(474, 200, true),
  })
  try {
    const first = await collect(fake)
    assert.equal(first.value.projects[0].sessions.length, 474)
    assert.equal(first.value.truncated, false)
    assert.equal(first.value.pages, 4)
    assert.equal(fake.sessionRequests(), 4)
    // Still 4 requests: no phantom capability was learned from the deep short page.
    const second = await collect(fake)
    assert.equal(second.value.projects[0].sessions.length, 474)
    assert.equal(second.value.pages, 4)
    assert.equal(fake.sessionRequests(), 8)
  } finally {
    await fake.close()
  }
})

test('a short page after a full page is probed once, then ended from the cached phantom cursor', async function () {
  resetPhantomCursorCapability()
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function (request) {
      const url = new URL(request.url, 'http://localhost')
      const cursor = url.searchParams.get('cursor')
      if (cursor === null) return { data: rows(0, PAGE_LIMIT), cursor: { next: 'page-2' } }
      if (cursor === 'page-2') return { data: rows(PAGE_LIMIT, 100), cursor: { next: 'page-3' } }
      return { data: [], cursor: { next: null } }
    },
  })
  try {
    const first = await collect(fake)
    assert.equal(first.value.projects[0].sessions.length, 600)
    assert.equal(first.value.truncated, false)
    assert.equal(first.value.pages, 3, 'full page → short page → empty probe')
    assert.equal(fake.sessionRequests(), 3)
    // A full page was seen, so "short page = end" is safe: the cached phantom
    // cursor saves the probe request on the next poll.
    const second = await collect(fake)
    assert.equal(second.value.projects[0].sessions.length, 600)
    assert.equal(second.value.truncated, false)
    assert.equal(second.value.pages, 2)
    assert.equal(fake.sessionRequests(), 5, 'the second poll stops at the short page')
  } finally {
    await fake.close()
  }
})

test('the request cap bounds a pathological tiny-page server and reports truncation', async function () {
  resetPhantomCursorCapability()
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': clampedSessions(10000, 10, false),
  })
  try {
    const { value } = await collect(fake)
    assert.equal(fake.sessionRequests(), SESSION_MAX_PAGES, 'a broken server cannot turn a poll into an unbounded walk')
    assert.equal(value.projects[0].sessions.length, 10 * SESSION_MAX_PAGES)
    assert.equal(value.truncated, true, 'the page cap cut a listing that still had a next page')
    assert.equal(value.pages, SESSION_MAX_PAGES)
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

test('a repeated cursor stops the walk and reports the listing as incomplete', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function (request) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('cursor') === null) return { data: rows(0, PAGE_LIMIT), cursor: { next: 'cursor-1' } }
      // A broken server hands back the same cursor again; a naive loop would
      // keep requesting it forever. Stopping is right, but the cursor cannot
      // prove the listing ended, so the view must not be reported as complete.
      return { data: rows(PAGE_LIMIT, PAGE_LIMIT), cursor: { next: 'cursor-1' } }
    },
  })
  try {
    const { value } = await collect(fake)
    assert.equal(value.projects[0].sessions.length, PAGE_LIMIT * 2)
    assert.equal(value.truncated, true, 'a cursor that repeats itself cannot prove the listing ended')
    assert.equal(value.limitReason, 'loop', 'the surfaces can explain the loop instead of blaming the row cap')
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

test('several servers with no cursor still report truncation when the merged page is cut', async function () {
  // The P1 this pins: three servers each served one 20-row page with an empty
  // `cursor.next`. The merge held 60 rows, printing was cut to 50, but
  // `truncated` stayed false because only cursors/overruns were considered — the
  // 10 tail rows vanished while the tool claimed the listing was complete.
  const fakeA = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session': offsetSessions(20, 'ses_a_'),
  })
  const fakeB = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session': offsetSessions(20, 'ses_b_'),
  })
  const fakeC = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/session': offsetSessions(20, 'ses_c_'),
  })
  try {
    const servers = normalizeServers([
      { id: 'server-a', url: fakeA.url, password: 'secret' },
      { id: 'server-b', url: fakeB.url, password: 'secret' },
      { id: 'server-c', url: fakeC.url, password: 'secret' },
    ])
    const result = await collectSessionRows(servers, undefined, undefined, undefined, 50)
    assert.equal(result.count, 60, 'the merged page holds every server row')
    assert.equal(result.shown, 50, 'only the requested 50 rows are printed')
    assert.equal(result.truncated, true, 'the cut tail must be reported as incomplete, never silently dropped')
    assert.deepEqual(result.truncatedServers, [], 'no server handed out a cursor')
    assert.equal(result.nextCursor, undefined, 'a multi-server call has no single cursor to hand out')
    assert.equal(result.cursorUnsafe, false)
    assert.equal(printedIds(result).length, 50)
  } finally {
    await fakeA.close()
    await fakeB.close()
    await fakeC.close()
  }
})

test('updating a server clears its cached phantom-cursor capability (key includes the url)', async function () {
  // A capability learned before the operator re-points a remote must not follow
  // the server to a new URL (or survive a rename): `/servers/remove` already
  // forgot both caches, but `/servers/update` did not.
  resetPhantomCursorCapability()
  const fake = await startServer({
    '/api/info': function () { return { version: '2.4.2', pid: 1, urls: [] } },
    '/api/project': function () { return { data: [{ id: 'proj_1', canonical: '/tmp' }] } },
    '/api/session': function (request) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('cursor') === null) return { data: rows(0, 474), cursor: { next: 'cursor-1' } }
      return { data: [], cursor: { next: null } }
    },
  })
  try {
    const { createRoutes } = await import('../lib/routes.js')
    const { createObservation } = await import('../lib/observation.js')
    const servers = normalizeServers([{ id: 'server-a', url: fake.url, password: 'secret' }])
    const server = servers[0]
    const first = await collectServer(server)
    assert.equal(first.truncated, false)
    assert.equal(serverPhantomCursor(server), true, 'the empty probe page learned the phantom cursor')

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
    assert.equal(serverPhantomCursor(server), false, 'the old id+url key was forgotten')

    // The next poll must probe again instead of taking the cached fast path.
    server.snapshot = undefined
    const before = fake.sessionRequests()
    const second = await collectServer(server)
    assert.equal(second.truncated, false)
    assert.equal(second.pages, 2, 'the probe is paid again after the capability was cleared')
    assert.equal(fake.sessionRequests() - before, 2)
  } finally {
    await fake.close()
  }
})

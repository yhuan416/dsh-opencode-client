/**
 * Usage path test: a fake OpenCode v2 server feeding `collectStats`, plus the
 * caching the board's 2-minute poll depends on (a stats call is a history scan
 * server-side, so a key that moves with `Date.now()` would refetch every poll).
 */
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { collectStats, collectCostByDirectory, summarizeStats, STATS_BUCKET_MS } from '../lib/sessions.js'
import { createObservation } from '../lib/observation.js'
import { createRoutes, bucketUsageFrom, USAGE_FROM_BUCKET_MS } from '../lib/routes.js'
import { swr as swrCache } from '../lib/swr.js'

// The route layer uses one process-wide SWR cache. Bucketed keys are stable on
// purpose, so two tests sharing a server id + window would read each other's
// entry; start every test cold.
beforeEach(function () { swrCache.clear() })

// Shape returned by OpenCode 2.3.0 (`/api/experimental/session/stats`), with the
// `models` array trimmed: the stats assertions below do not cover attribution.
const STATS = {
  range: { from: 0, to: 1_760_000_000_000 },
  sessions: 167,
  subagents: 9,
  prompts: 4142,
  steps: 46072,
  tokens: { input: 713293301, output: 12779134, reasoning: 19027199, cache: { read: 16662285424, write: 0 } },
  cost: 601.4825927438002,
  tools: { mode: 'summary', totals: { calls: 49504, succeeded: 49043, failed: 461, unfinished: 0 } },
  activeDays: 60,
  streak: 12,
  activity: [],
  models: [],
}

function boardStub(observation) {
  return {
    observedById: function () { return new Map() },
    refreshAll: function () { return Promise.resolve() },
    snapshot: function (options) { return observation.board(options) },
    serverInfo: function () { return undefined },
  }
}

function startServer(routes) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const path = request.url.split('?')[0]
      requests.push(request.url)
      const handler = routes[path]
      if (handler === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end('{}')
        return
      }
      const payload = handler(request)
      // Tests can answer a non-200 by returning `{ __status, body }`.
      if (payload !== null && typeof payload === 'object' && typeof payload.__status === 'number') {
        response.writeHead(payload.__status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(payload.body === undefined ? {} : payload.body))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(payload))
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        statsCalls: function () {
          return requests.filter(function (url) { return url.indexOf('/experimental/session/stats') !== -1 }).length
        },
        close: function () { return new Promise(function (done) { server.close(done) }) },
      })
    })
  })
}

test('collectStats normalizes a v2 stats payload', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.3.0' } },
    '/api/experimental/session/stats': function () { return { data: STATS } },
  })
  try {
    const server = normalizeServers([{ id: 'server-b', url: fake.url, password: 'x' }])[0]
    const usage = await collectStats(server, { from: 0 })
    assert.equal(usage.supported, true)
    assert.equal(usage.sessions, 167)
    assert.equal(usage.steps, 46072)
    assert.equal(usage.cost, STATS.cost)
    assert.deepEqual(usage.tokens, { input: 713293301, output: 12779134, reasoning: 19027199, cacheRead: 16662285424, cacheWrite: 0 })
    assert.deepEqual(usage.tools, { calls: 49504, succeeded: 49043, failed: 461, unfinished: 0 })
    assert.equal(usage.activeDays, 60)
    assert.equal(usage.streak, 12)
  } finally {
    await fake.close()
  }
})

test('collectStats caches by bucketed range start, not by `to`', async function () {
  const fake = await startServer({
    '/api/info': function () { return { version: '2.3.0' } },
    '/api/experimental/session/stats': function () { return { data: STATS } },
  })
  try {
    const server = normalizeServers([{ id: 'server-b', url: fake.url, password: 'x' }])[0]
    // Two polls inside one bucket: different `from` by 200 s, different `to`.
    const base = 1_760_000_000_000
    const bucketStart = Math.floor(base / STATS_BUCKET_MS) * STATS_BUCKET_MS
    const first = await collectStats(server, { from: bucketStart + 1000 })
    const second = await collectStats(server, { from: bucketStart + 201000 })
    assert.equal(first.sessions, second.sessions)
    assert.equal(fake.statsCalls(), 1, 'second poll inside the same bucket must hit the cache')

    // "All history" is its own key, so it cannot be served a 7-day result.
    await collectStats(server, { from: 0 })
    assert.equal(fake.statsCalls(), 2)
    const third = await collectStats(server, { from: 0 })
    assert.equal(third.sessions, 167)
    assert.equal(fake.statsCalls(), 2, 'repeat all-history call stays cached')

    // A later bucket refetches.
    await collectStats(server, { from: bucketStart + STATS_BUCKET_MS })
    assert.equal(fake.statsCalls(), 3)
  } finally {
    await fake.close()
  }
})

test('collectStats rejects v1 instead of reporting zeros', async function () {
  const fake = await startServer({ '/api/info': function () { return { version: '2.3.0' } } })
  try {
    // No password: the probe resolves v1, which this plugin now rejects.
    const server = normalizeServers([{ id: 'old', url: fake.url }])[0]
    const usage = await collectStats(server, { from: 0 })
    assert.equal(usage.supported, false)
    assert.match(usage.error, /OPENCODE_SERVER_PASSWORD|OpenCode 2/)
    assert.equal(fake.statsCalls(), 0)
  } finally {
    await fake.close()
  }
})

test('summarizeStats survives missing or malformed fields', function () {
  const empty = summarizeStats(null)
  assert.equal(empty.sessions, 0)
  assert.equal(empty.cost, 0)
  assert.deepEqual(empty.tokens, { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 })
  assert.deepEqual(empty.tools, { calls: 0, succeeded: 0, failed: 0 })
  const partial = summarizeStats({ tokens: { input: 5 }, tools: {} })
  assert.equal(partial.tokens.input, 5)
  assert.equal(partial.tokens.output, 0)
  assert.equal(partial.tools.calls, 0)
})
test('summarizeStats carries per-model attribution, cost-sorted and normalized', function () {
  const stats = summarizeStats({
    sessions: 1,
    models: [
      { model: { providerID: 'x', id: 'm2', variant: 'high' }, steps: 3, tokens: { input: 10 }, cost: 2 },
      { model: { providerID: 'y', id: 'm1' }, steps: 1, tokens: { input: 5, cache: { read: 7 } }, cost: 5 },
      { model: { id: '' }, steps: 0, cost: 0 },
    ],
  })
  assert.equal(stats.models.length, 2, 'entries without a usable model label are dropped')
  assert.equal(stats.models[0].model, 'y/m1', 'sorted by cost descending')
  assert.equal(stats.models[1].model, 'x/m2#high', 'variant is part of the label')
  assert.deepEqual(stats.models[0].tokens, { input: 5, cacheRead: 7 })
  assert.equal(stats.models[0].cost, 5)
  const empty = summarizeStats({})
  assert.deepEqual(empty.models, [])
})

// One fake v2 server with two priced sessions (one paginated) and a priced
// session that has not run inside the window. Message cost is the only
// window-scoped source, so the walk must sum messages, not lifetime session cost.
function attributionFixture(now) {
  return {
    '/api/info': function () { return { version: '2.3.0' } },
    '/api/project': function () {
      return { data: [{ id: 'p1', canonical: '/work/alpha' }, { id: 'p2', canonical: '/work/beta' }] }
    },
    '/api/session': function () {
      return {
        data: [
          { id: 's1', projectID: 'p1', title: 'a1', location: { directory: '/work/alpha' }, cost: 5, time: { created: now - 86400000, updated: now, busy: now - 1000 } },
          { id: 's2', projectID: 'p1', title: 'free', location: { directory: '/work/alpha' }, cost: 0, time: { created: now - 86400000, updated: now, busy: now - 2000 } },
          { id: 's3', projectID: 'p2', title: 'b1', location: { directory: '/work/beta' }, cost: 9, time: { created: now - 86400000, updated: now, busy: now - 3000 } },
          { id: 's4', projectID: 'p2', title: 'stale', location: { directory: '/work/beta' }, cost: 9, time: { created: now - 900000000, updated: now - 864000000, busy: now - 864000000 } },
          // `global` project sessions answer directory `/`, which must not become
          // the bucket that holds the fleet total.
          { id: 's5', projectID: 'p1', title: 'slash', location: { directory: '/' }, cost: 2, time: { created: now - 86400000, updated: now, busy: now - 4000 } },
        ],
      }
    },
    '/api/session/s1/message': function () {
      return { data: [
        { type: 'assistant', cost: 3, time: { created: now - 3600000 } },
        { type: 'assistant', cost: 2, time: { created: now - 7200000 } },
      ] }
    },
    '/api/session/s3/message': function (request) {
      if (request.url.indexOf('cursor=') !== -1) {
        return {
          data: [
            { type: 'assistant', cost: 0.5, time: { created: now - 10800000 } },
            { type: 'assistant', cost: 4, time: { created: now - 864000000 } },
          ],
          cursor: { next: null },
        }
      }
      return {
        data: [{ type: 'assistant', cost: 1.5, time: { created: now - 1800000 } }],
        cursor: { next: 's3-page-2' },
      }
    },
    '/api/session/s5/message': function () {
      return { data: [{ type: 'assistant', cost: 7, time: { created: now - 600000 } }] }
    },
  }
}

test('collectCostByDirectory sums in-window message cost, not lifetime session cost', async function () {
  const now = Date.now()
  const fake = await startServer(attributionFixture(now))
  try {
    const server = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])[0]
    const report = await collectCostByDirectory(server, { from: now - 7 * 86400000 })
    assert.equal(report.kind, 'windowed')
    // s1: 5 (two messages), s3: 2 (1.5 + 0.5, stops before the 10-day-old one),
    // s5: 7 (directory `/` falls back to the project worktree).
    assert.equal(report.total.cost, 14)
    assert.equal(report.total.sessions, 4, 'every session active in the window counts, priced or not')
    assert.equal(report.total.priced, 3, 'messages are only read for sessions with a priced lifetime cost')
    assert.equal(report.total.partial, false)
    assert.deepEqual(report.directories, [
      { directory: '/work/alpha', cost: 12, sessions: 3 },
      { directory: '/work/beta', cost: 2, sessions: 1 },
    ], 'the stale session (s4) and the `/` bucket are gone')
    const messageCalls = function (id) {
      return fake.requests.filter(function (url) { return url.indexOf('/api/session/' + id + '/message') === 0 }).length
    }
    assert.equal(messageCalls('s4'), 0, 'a session that did not run in the window is never read')
    assert.equal(messageCalls('s2'), 0, 'a session without priced cost is never read')
    assert.equal(messageCalls('s3'), 2, 'pagination stops as soon as a message predates the window')
  } finally {
    await fake.close()
  }
})

test('collectCostByDirectory marks a capped report partial instead of under-counting silently', async function () {
  const now = Date.now()
  const fake = await startServer(attributionFixture(now))
  try {
    const server = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])[0]
    const report = await collectCostByDirectory(server, { from: now - 7 * 86400000, maxSessions: 2 })
    assert.equal(report.total.priced, 2)
    assert.equal(report.total.skipped, 1)
    assert.equal(report.total.partial, true)
    assert.ok(report.total.cost < 14)
  } finally {
    await fake.close()
  }
})

test('collectCostByDirectory sums only the message type stats counts (compaction excluded)', async function () {
  const now = Date.now()
  const fake = await startServer({
    '/api/info': function () { return { version: '2.3.0' } },
    '/api/project': function () { return { data: [] } },
    '/api/session': function () {
      return { data: [{ id: 's1', location: { directory: '/work/alpha' }, cost: 2, time: { created: now - 3600000, updated: now, busy: now - 1000 } }] }
    },
    '/api/session/s1/message': function () {
      return { data: [
        { type: 'assistant', cost: 1.5, time: { created: now - 1000 } },
        { type: 'compaction', cost: 0.5, time: { created: now - 2000 } },
      ] }
    },
  })
  try {
    const server = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])[0]
    const report = await collectCostByDirectory(server, { from: now - 7 * 86400000 })
    assert.equal(report.total.cost, 1.5, 'compaction cost is outside the stats/session.cost definition and must not count')
  } finally {
    await fake.close()
  }
})

test('collectCostByDirectory stops at the request budget and flags the report partial', async function () {
  const now = Date.now()
  const fake = await startServer(attributionFixture(now))
  try {
    const server = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])[0]
    const report = await collectCostByDirectory(server, { from: now - 7 * 86400000, maxRequests: 1 })
    assert.equal(report.total.partial, true)
    assert.ok(report.total.cost < 14, 'a budget stop must not be reported as a complete total')
    assert.ok(fake.requests.filter(function (url) { return url.indexOf('/message') !== -1 }).length <= 1)
  } finally {
    await fake.close()
  }
})

test('collectCostByDirectory rejects v1 (no per-message cost)', async function () {
  const fake = await startServer({ '/api/info': function () { return { version: '2.3.0' } } })
  try {
    // No password: the probe resolves v1 without any HTTP call.
    const server = normalizeServers([{ id: 'old', url: fake.url }])[0]
    const report = await collectCostByDirectory(server, { from: Date.now() - 86400000 })
    assert.equal(report.kind, 'error')
    assert.match(report.error, /OPENCODE_SERVER_PASSWORD|OpenCode 2/)
    assert.equal(report.directories.length, 0)
    assert.equal(fake.requests.length, 0)
  } finally {
    await fake.close()
  }
})

test('collectCostByDirectory keeps totals un-truncated while the display list is top-10', async function () {
  const now = Date.now()
  const sessions = []
  const routes = {
    '/api/info': function () { return { version: '2.3.0' } },
    '/api/project': function () { return { data: [] } },
    '/api/experimental/session/stats': function () {
      return { data: { sessions: 12, steps: 12, cost: 12, tokens: { input: 1 }, tools: { totals: {} }, models: [] } }
    },
  }
  for (let index = 0; index < 12; index += 1) {
    const id = 's' + String(index)
    sessions.push({ id: id, location: { directory: '/work/d' + String(index) }, cost: 1, time: { created: now - 3600000, updated: now, busy: now - 1000 } })
    routes['/api/session/' + id + '/message'] = function () {
      return { data: [{ type: 'assistant', cost: 1, time: { created: now - 1000 } }] }
    }
  }
  routes['/api/session'] = function () { return { data: sessions } }
  const fake = await startServer(routes)
  try {
    const servers = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])
    const server = servers[0]
    const report = await collectCostByDirectory(server, { from: now - 7 * 86400000 })
    assert.equal(report.directories.length, 10, 'display list stays capped')
    assert.equal(report.total.directoryCount, 12, 'the count must see all priced directories')
    assert.equal(report.total.cost, 12, 'the total must not be cut with the display list')

    const observation = createObservation()
    const usage = createRoutes({ servers: servers, delegate: {}, observation: observation, board: boardStub(observation) })
      .find(function (route) { return route.path === '/api/opencode-client/usage' })
    const grouped = await (await usage.fetch({ url: '/api/opencode-client/usage?from=' + (now - 7 * 86400000) + '&group=directory' })).json()
    assert.equal(grouped.total.byDirectory.length, 10)
    assert.equal(grouped.total.byDirectoryCount, 12)
    assert.equal(grouped.total.byDirectoryDelta, 0, 'reconciliation must use the un-truncated total')
    assert.equal(grouped.total.reconciled, true)
  } finally {
    await fake.close()
  }
})

test('GET /usage exposes byModel and, on request, a reconciled byDirectory', async function () {
  const now = Date.now()
  const fixture = attributionFixture(now)
  const fake = await startServer({
    ...fixture,
    '/api/experimental/session/stats': function () {
      return {
        data: {
          sessions: 2, steps: 10, cost: 14,
          tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 40 } },
          tools: { totals: { calls: 3, succeeded: 3, failed: 0 } },
          models: [
            { model: { providerID: 'x', id: 'm1' }, steps: 6, tokens: { input: 60 }, cost: 9 },
            { model: { providerID: 'y', id: 'm2' }, steps: 4, tokens: { input: 40 }, cost: 5 },
          ],
        },
      }
    },
  })
  try {
    const observation = createObservation()
    const servers = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])
    const routes = createRoutes({ servers: servers, delegate: {}, observation: observation, board: boardStub(observation) })
    const usage = routes.find(function (route) { return route.path === '/api/opencode-client/usage' })

    const window = 'from=' + (now - 7 * 86400000)
    const plain = await (await usage.fetch({ url: '/api/opencode-client/usage?' + window })).json()
    assert.deepEqual(plain.total.byModel.map(function (entry) { return [entry.model, entry.cost] }), [['x/m1', 9], ['y/m2', 5]])
    assert.equal(plain.total.byDirectory, undefined, 'directory split is opt-in')

    const grouped = await (await usage.fetch({ url: '/api/opencode-client/usage?' + window + '&group=directory' })).json()
    assert.deepEqual(grouped.total.byDirectory.map(function (entry) { return [entry.directory, entry.cost] }), [['/work/alpha', 12], ['/work/beta', 2]])
    assert.equal(grouped.total.byDirectoryKind, 'windowed')
    assert.equal(grouped.total.byDirectoryPartial, false)
    assert.equal(grouped.total.byDirectoryDelta, 0)
    assert.equal(grouped.total.reconciled, true, 'directory cost must reconcile with the stats total')
    assert.deepEqual(grouped.servers[0].directories.map(function (entry) { return entry.directory }), ['/work/alpha', '/work/beta'])
  } finally {
    await fake.close()
  }
})

function singleSessionFixture(now, messageHandler) {
  return {
    '/api/info': function () { return { version: '2.3.0' } },
    '/api/project': function () { return { data: [] } },
    '/api/session': function () {
      return {
        data: [{
          id: 's1', location: { directory: '/work/a' }, cost: 2,
          time: { created: now - 3600000, updated: now, busy: now - 1000 },
        }],
      }
    },
    '/api/session/s1/message': messageHandler,
    '/api/experimental/session/stats': function () {
      return { data: { sessions: 1, steps: 1, cost: 2, tokens: { input: 1 }, tools: { totals: {} }, models: [] } }
    },
  }
}

test('collectCostByDirectory retries a failed read once and caches the complete report', async function () {
  const now = Date.now()
  let calls = 0
  const fake = await startServer(singleSessionFixture(now, function () {
    calls += 1
    return calls === 1
      ? { __status: 500, body: { error: 'boom' } }
      : { data: [{ type: 'assistant', cost: 2, time: { created: now - 1000 } }] }
  }))
  try {
    const server = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])[0]
    const from = now - 7 * 86400000
    const report = await collectCostByDirectory(server, { from: from })
    assert.equal(calls, 2, 'one failed page is retried from a fresh first page')
    assert.equal(report.total.cost, 2, 'the retry keeps the cost instead of dropping the session')
    assert.equal(report.total.partial, false)
    assert.equal(report.total.retried, 1)
    assert.equal(report.total.failed, 0)
    // A complete report is cached (no extra requests).
    await collectCostByDirectory(server, { from: from })
    assert.equal(calls, 2)
  } finally {
    await fake.close()
  }
})

test('collectCostByDirectory records the failure reason and does not cache a partial report', async function () {
  const now = Date.now()
  let calls = 0
  const fake = await startServer(singleSessionFixture(now, function () {
    calls += 1
    return { __status: 500, body: { error: 'storage unavailable' } }
  }))
  try {
    const server = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])[0]
    const from = now - 7 * 86400000
    const first = await collectCostByDirectory(server, { from: from })
    assert.equal(first.total.partial, true)
    assert.equal(first.total.failed, 1)
    assert.equal(first.total.failures.length, 1)
    assert.equal(first.total.failures[0].session, 's1')
    assert.match(first.total.failures[0].reason, /500|storage unavailable/)
    assert.equal(calls, 2, 'the single retry failed too')

    // Partial results are not cached, so the next poll retries immediately.
    await collectCostByDirectory(server, { from: from })
    assert.equal(calls, 4, 'second call must hit the server again, not the cache')
  } finally {
    await fake.close()
  }
})

test('GET /usage exposes directory failure details and retry counts', async function () {
  const now = Date.now()
  const fake = await startServer(singleSessionFixture(now, function () {
    return { __status: 503, body: { error: 'busy' } }
  }))
  try {
    const observation = createObservation()
    const servers = normalizeServers([{ id: 'server-b', url: fake.url, password: 'pw' }])
    const usage = createRoutes({ servers: servers, delegate: {}, observation: observation, board: boardStub(observation) })
      .find(function (route) { return route.path === '/api/opencode-client/usage' })
    const grouped = await (await usage.fetch({ url: '/api/opencode-client/usage?from=' + (now - 7 * 86400000) + '&group=directory' })).json()
    assert.equal(grouped.total.byDirectoryPartial, true)
    assert.equal(grouped.total.byDirectoryRetried, 0)
    assert.equal(grouped.total.byDirectoryFailures.length, 1)
    assert.equal(grouped.total.byDirectoryFailures[0].server, 'server-b')
    assert.equal(grouped.total.byDirectoryFailures[0].session, 's1')
    assert.match(grouped.total.byDirectoryFailures[0].reason, /503/)
    assert.equal(grouped.servers[0].directoryFailures.length, 1)
  } finally {
    await fake.close()
  }
})

test('GET /usage does not pay for a directory pull on an unsupported (v1) server', async function () {
  const fake = await startServer({ '/api/info': function () { return { version: '2.3.0' } } })
  try {
    const observation = createObservation()
    const servers = normalizeServers([{ id: 'old', url: fake.url }])
    const routes = createRoutes({ servers: servers, delegate: {}, observation: observation, board: boardStub(observation) })
    const usage = routes.find(function (route) { return route.path === '/api/opencode-client/usage' })
    const grouped = await (await usage.fetch({ url: '/api/opencode-client/usage?from=' + (Date.now() - 86400000) + '&group=directory' })).json()
    assert.deepEqual(grouped.total.byDirectory, [])
    assert.equal(grouped.total.byDirectoryKind, undefined)
    assert.equal(fake.requests.length, 0, 'v1 is known without a probe, so nothing is fetched')
  } finally {
    await fake.close()
  }
})

test('bucketUsageFrom: stable 10-minute buckets, 0 still means all history', function () {
  const aligned = Math.floor(1_760_000_000_000 / USAGE_FROM_BUCKET_MS) * USAGE_FROM_BUCKET_MS
  assert.equal(bucketUsageFrom(0), 0)
  assert.equal(bucketUsageFrom(-5), 0)
  assert.equal(bucketUsageFrom(undefined), 0)
  assert.equal(bucketUsageFrom('123'), 0, 'non-numbers are not windows')
  assert.equal(bucketUsageFrom(aligned), bucketUsageFrom(aligned + USAGE_FROM_BUCKET_MS - 1), 'millisecond jitter inside one bucket must not change the key')
  assert.equal(bucketUsageFrom(aligned + USAGE_FROM_BUCKET_MS), bucketUsageFrom(aligned) + USAGE_FROM_BUCKET_MS, 'the next bucket is a new key')
  assert.ok(bucketUsageFrom(1) > 0, 'a tiny positive `from` must not collapse into all-history')
})

test('GET /usage: a millisecond-different `from` inside one bucket reuses the SWR entry', async function () {
  const now = Date.now()
  const fake = await startServer({
    '/api/info': function () { return { version: '2.3.0' } },
    '/api/experimental/session/stats': function () { return { data: STATS } },
  })
  try {
    const servers = normalizeServers([{ id: 'usage-bucket-test', url: fake.url, password: 'pw' }])
    const observation = createObservation()
    const usage = createRoutes({ servers: servers, delegate: {}, observation: observation, board: boardStub(observation) })
      .find(function (route) { return route.path === '/api/opencode-client/usage' })
    const urlFor = function (from) { return '/api/opencode-client/usage?from=' + String(from) }
    const base = now - 7 * 86400000
    // Align to a bucket start so +1500 ms cannot cross it.
    const aligned = Math.floor(base / USAGE_FROM_BUCKET_MS) * USAGE_FROM_BUCKET_MS + 1000

    const first = await (await usage.fetch({ url: urlFor(aligned) })).json()
    assert.equal(first.ok, true)
    const callsAfterFirst = fake.statsCalls()
    assert.equal(callsAfterFirst, 1, 'the first poll scans once')

    const second = await (await usage.fetch({ url: urlFor(aligned + 1500) })).json()
    assert.equal(fake.statsCalls(), callsAfterFirst, 'a poll inside the same bucket must not rescan')
    assert.equal(second.stale, false, 'the entry is fresh, not a stale background refresh')
    assert.equal(second.total.steps, first.total.steps)
  } finally {
    await fake.close()
  }
})

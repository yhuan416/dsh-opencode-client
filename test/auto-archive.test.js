/**
 * Scope D: the `autoArchiveAfterHours` sweep.
 *
 * The sweep is the only place where the plugin archives a session without a
 * model/tool call, so the tests pin the safety rules rather than the plumbing:
 * `0` is inert, only `completed` rows past the threshold are candidates, an
 * `error`/`aborted` row is never touched, a repeated pass is idempotent (a
 * manual unarchive is respected), a session continued after completion is
 * deferred, a vanished session or an unconfirmed write never gets a false
 * `archivedAt`, a failure backs off instead of monopolising the quota, the
 * per-pass cap is honoured, `dispose()` stops an in-flight pass between rows,
 * the timer only runs while the plugin is mounted (with a first short pass), and
 * an in-memory registry pauses the sweep (it cannot prove pre-restart identity).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { resetOcClients } from '../lib/oc-client.js'
import { createDelegationRegistry } from '../lib/delegation-registry.js'
import {
  ACTIVITY_GRACE_MS,
  createAutoArchiver,
  DEFAULT_INITIAL_DELAY_MS,
  DEFAULT_INTERVAL_MS,
  DEFAULT_MAX_PER_SWEEP,
  describeAutoArchive,
  FAILURE_BACKOFF_BASE_MS,
  FAILURE_BACKOFF_MAX_MS,
  failureBackoffMs,
} from '../lib/auto-archive.js'
import { readSessionState, setSessionArchived } from '../lib/session-archive.js'
import { createRoutes } from '../lib/routes.js'
import { createObservation } from '../lib/observation.js'

const HOUR = 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0)

function startServer(handler) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const chunks = []
      request.on('data', function (chunk) { chunks.push(chunk) })
      request.on('end', function () {
        const entry = { method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString('utf8') }
        requests.push(entry)
        handler(entry, response)
      })
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        close: function () { return new Promise(function (done) { server.closeAllConnections(); server.close(function () { done() }) }) },
      })
    })
  })
}

function reply(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(value === undefined ? '' : JSON.stringify(value))
}

function sessionBody(id, options) {
  const value = options === undefined || options === null ? {} : options
  const time = { created: 1000, updated: value.updated === undefined ? 2000 : value.updated }
  if (value.archivedAt !== undefined) time.archived = value.archivedAt
  return { id: id, title: 'delegated ' + id, time: time }
}

/**
 * A fake OpenCode 2 server that archives/unarchives on PATCH and confirms
 * through GET. Options exercise the sweep safety branches:
 * `failPatch(id)`, `ignoreArchive(id)`, `gone(id)`, `preArchived(id)`,
 * `updatedAt(id)`, `onPatch(id)`.
 */
async function archiveServer(options) {
  const opts = options === undefined || options === null ? {} : options
  const archived = new Map()
  const vanished = new Set()
  const patched = new Set()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      // A server whose *startup probe* is rejected: `lib/http.js` records this as
      // a definitive "v1" answer, so every later call fails as
      // `opencode.v1_unsupported` (no HTTP status) before it is even sent.
      if (opts.probeStatus !== undefined) return reply(response, opts.probeStatus, { _tag: opts.probeStatus === 401 ? 'UnauthorizedError' : 'PermissionDeniedError', message: 'probe rejected' })
      // Definitive non-2.x probe answers: an HTML SPA, a non-JSON body, or a real
      // v1 build. `lib/http.js` records all of them as a v1 decision, so every
      // later call fails as status-less `opencode.v1_unsupported`.
      if (opts.probeVariant === 'html-response') {
        response.writeHead(200, { 'content-type': 'text/html' })
        response.end('<html><body>OpenCode web SPA</body></html>')
        return
      }
      if (opts.probeVariant === 'non-json') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('not json at all')
        return
      }
      if (opts.probeVariant === 'version-1') return reply(response, 200, { version: '1.18.3' })
      return reply(response, 200, { version: '2.4.2' })
    }
    const match = /^\/api\/session\/([^/?]+)$/.exec(request.url)
    if (match === null) return reply(response, 404, { error: 'not found' })
    const id = match[1]
    if (request.method === 'PATCH') {
      if (typeof opts.failPatch === 'function' && opts.failPatch(id)) return reply(response, 500, { error: 'boom ' + id })
      const patchStatus = typeof opts.patchStatus === 'function' ? opts.patchStatus(id) : undefined
      if (patchStatus !== undefined) {
        if (patchStatus === 404 && typeof opts.vanishesOn404 === 'function' && opts.vanishesOn404(id)) vanished.add(id)
        // Declared SDK errors need their `_tag`; bare statuses become a generic
        // transport error (401 is a declared error too, 405/501 are not).
        if (patchStatus === 404) return reply(response, 404, { _tag: 'SessionNotFoundError', sessionID: id, message: 'Session not found: ' + id })
        if (patchStatus === 401) return reply(response, 401, { _tag: 'UnauthorizedError', message: 'Authentication required' })
        if (patchStatus === 403) return reply(response, 403, { _tag: 'PermissionDeniedError', message: 'Permission denied' })
        return reply(response, patchStatus, { error: 'patch rejected with ' + String(patchStatus) })
      }
      if (typeof opts.onPatch === 'function') opts.onPatch(id)
      patched.add(id)
      let body = {}
      try { body = JSON.parse(request.body === '' ? '{}' : request.body) } catch (error) {}
      if (typeof opts.ignoreArchive === 'function' && opts.ignoreArchive(id)) return reply(response, 204)
      if (body.archived === false) archived.delete(id)
      else archived.set(id, Date.now())
      return reply(response, 204)
    }
    if (request.method === 'GET') {
      // A confirmation read that fails after the PATCH was accepted: transient
      // 5xx / network-ish failure, distinct from "GET says not archived".
      if (patched.has(id) && typeof opts.failGetAfterPatch === 'function' && opts.failGetAfterPatch(id)) {
        return reply(response, 500, { error: 'confirmation read failed for ' + id })
      }
      if (vanished.has(id)) return reply(response, 404, { _tag: 'SessionNotFoundError', sessionID: id, message: 'Session not found: ' + id })
      if (typeof opts.gone === 'function' && opts.gone(id)) return reply(response, 404, { _tag: 'SessionNotFoundError', sessionID: id, message: 'Session not found: ' + id })
      const preArchived = typeof opts.preArchived === 'function' && opts.preArchived(id) === true
      const archivedAt = archived.has(id) ? archived.get(id) : (preArchived ? 4242 : undefined)
      const updated = typeof opts.updatedAt === 'function' ? opts.updatedAt(id) : (archivedAt === undefined ? 2000 : archivedAt)
      return reply(response, 200, { data: sessionBody(id, { archivedAt: archivedAt, updated: updated }) })
    }
    return reply(response, 404, { error: 'not found' })
  })
  return fake
}

/** A server object pointing at the fake. */
function makeServer(url) {
  const servers = normalizeServers([{ id: 'v2', url: url, password: 'secret' }])
  assert.equal(servers.length, 1)
  return servers[0]
}

/** Registry with rows: {sessionId, serverId?, stopReason?, settledAt?, archivedAt?}. */
function makeRegistry(rows, options) {
  const opts = options === undefined || options === null ? {} : options
  const registry = createDelegationRegistry({ now: typeof opts.now === 'function' ? opts.now : function () { return NOW } })
  for (const row of rows) {
    const serverId = row.serverId === undefined ? 'v2' : row.serverId
    registry.recordStart({ serverId: serverId, sessionId: row.sessionId, createdAt: row.createdAt === undefined ? NOW - 200 * HOUR : row.createdAt })
    if (row.stopReason !== undefined || row.settledAt !== undefined) {
      registry.recordSettle(serverId, row.sessionId, { stopReason: row.stopReason, settledAt: row.settledAt })
    }
    if (row.archivedAt !== undefined) registry.markArchived(serverId, row.sessionId, row.archivedAt)
  }
  return registry
}

/** Archiver with a fake timer seam; returns the captured schedule/clear calls. */
function makeArchiver(options) {
  const opts = options === undefined || options === null ? {} : options
  const scheduled = []
  const cleared = []
  const archiver = createAutoArchiver({
    hours: opts.hours === undefined ? 72 : opts.hours,
    registry: opts.registry,
    servers: opts.servers,
    logger: opts.logger,
    now: opts.now === undefined ? function () { return NOW } : opts.now,
    intervalMs: opts.intervalMs,
    initialDelayMs: opts.initialDelayMs,
    maxPerSweep: opts.maxPerSweep,
    serverCooldownMs: opts.serverCooldownMs,
    isDurable: typeof opts.isDurable === 'function' ? opts.isDurable : function () { return true },
    setTimer: function (fn, ms) {
      const handle = { fn: fn, ms: ms, cleared: false }
      scheduled.push(handle)
      return handle
    },
    clearTimer: function (handle) { handle.cleared = true; cleared.push(handle) },
  })
  return { archiver: archiver, scheduled: scheduled, cleared: cleared }
}

function patchedIds(fake) {
  return fake.requests.filter(function (request) { return request.method === 'PATCH' })
    .map(function (request) { return /^\/api\/session\/([^/?]+)$/.exec(request.url)[1] })
    .sort()
}

function rowsById(registry) {
  const map = new Map()
  for (const row of registry.list().rows) map.set(row.sessionId, row)
  return map
}

function waitFor(predicate) {
  return new Promise(function (resolve, reject) {
    const deadline = Date.now() + 2000
    function poll() {
      if (predicate() === true) return resolve()
      if (Date.now() > deadline) return reject(new Error('condition not met in time'))
      setTimeout(poll, 5)
    }
    poll()
  })
}

test('0 (the default) makes the sweep inert: no timer, no request', async function () {
  resetOcClients()
  const fake = await archiveServer()
  try {
    const registry = makeRegistry([{ sessionId: 'ses_old', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const { archiver, scheduled } = makeArchiver({ hours: 0, registry: registry, servers: [makeServer(fake.url)] })
    assert.equal(archiver.enabled, false)
    assert.equal(archiver.start(), false)
    const snapshot = await archiver.sweepNow()
    assert.equal(snapshot.lastSweepAt, null, 'a disabled sweep does not even record a pass')
    assert.equal(fake.requests.length, 0, 'off means zero requests, not a cheap probe')
    assert.equal(scheduled.length, 0)
    assert.equal(registry.get('v2', 'ses_old').archivedAt, null)
  } finally {
    await fake.close()
  }
})

test('72 archives only completed rows finished at least 72h ago', async function () {
  resetOcClients()
  const fake = await archiveServer()
  try {
    const registry = makeRegistry([
      { sessionId: 'ses_old_completed', stopReason: 'completed', settledAt: NOW - 73 * HOUR },
      { sessionId: 'ses_boundary', stopReason: 'completed', settledAt: NOW - 72 * HOUR },
      { sessionId: 'ses_fresh', stopReason: 'completed', settledAt: NOW - 71 * HOUR },
      { sessionId: 'ses_error', stopReason: 'error', settledAt: NOW - 100 * HOUR },
      { sessionId: 'ses_aborted', stopReason: 'aborted', settledAt: NOW - 100 * HOUR },
      { sessionId: 'ses_maxtokens', stopReason: 'max-tokens', settledAt: NOW - 100 * HOUR },
      { sessionId: 'ses_running' },
      { sessionId: 'ses_archived', stopReason: 'completed', settledAt: NOW - 100 * HOUR, archivedAt: 4242 },
      { sessionId: 'ses_no_settle_time', stopReason: 'completed' },
    ])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    const snapshot = await archiver.sweepNow()
    assert.deepEqual(patchedIds(fake), ['ses_boundary', 'ses_old_completed'], 'error/aborted/max-tokens/fresh/already-archived/unsettled are skipped')
    assert.equal(snapshot.lastArchived, 2)
    assert.equal(snapshot.lastEligible, 2)
    assert.equal(snapshot.lastSelected, 2)
    assert.equal(snapshot.lastFailed, 0)
    assert.equal(snapshot.lastError, null)
    const rows = rowsById(registry)
    for (const id of ['ses_old_completed', 'ses_boundary']) {
      assert.equal(typeof rows.get(id).archivedAt, 'number', 'a verified archive records archivedAt')
      assert.equal(typeof rows.get(id).archiveHandledAt, 'number', 'and the once-only marker')
    }
    for (const id of ['ses_error', 'ses_aborted', 'ses_fresh', 'ses_archived']) {
      assert.equal(rows.get(id).archivedAt, id === 'ses_archived' ? 4242 : null, id + ' must not be archived by the sweep')
    }
    const patch = fake.requests.find(function (request) { return request.method === 'PATCH' })
    assert.deepEqual(JSON.parse(patch.body), { archived: true })
  } finally {
    await fake.close()
  }
})

test('a session continued after completion is deferred with a separate quota-free skip marker', async function () {
  resetOcClients()
  const updatedAt = NOW - 30 * HOUR
  const fake = await archiveServer({ updatedAt: function () { return updatedAt } })
  try {
    const registry = makeRegistry([{ sessionId: 'ses_continued', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    const snapshot = await archiver.sweepNow()
    assert.deepEqual(patchedIds(fake), [], 'a manually continued session must not be hidden automatically')
    assert.equal(snapshot.lastArchived, 0)
    assert.equal(snapshot.lastDeferred, 1)
    const row = registry.get('v2', 'ses_continued')
    assert.equal(row.archivedAt, null)
    assert.equal(row.archiveHandledAt, null, 'a deferred row is not "handled": the daily re-check may still archive it')
    assert.equal(row.activityDeferredAt, NOW, 'the independent skip marker keeps it out of the next pass quota')
    // A second pass inside the re-check window must not even read the session.
    const requestsBefore = fake.requests.length
    const second = await archiver.sweepNow()
    assert.equal(fake.requests.length, requestsBefore, 'a recently deferred row is not re-checked on every pass')
    assert.equal(second.lastSelected, 0)
    assert.match(String(second.lastSkipped), /activity-deferred:1/)
    // A session whose activity predates the settle time (or is within the 1 min
    // grace) is still eligible.
    const quiet = await archiveServer({ updatedAt: function () { return NOW - 100 * HOUR + ACTIVITY_GRACE_MS } })
    try {
      const quietRegistry = makeRegistry([{ sessionId: 'ses_quiet', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
      const quietArchiver = makeArchiver({ hours: 72, registry: quietRegistry, servers: [makeServer(quiet.url)] }).archiver
      assert.equal((await quietArchiver.sweepNow()).lastArchived, 1)
    } finally {
      await quiet.close()
    }
  } finally {
    await fake.close()
  }
})

test('a vanished session is retired with archiveHandledAt only (no PATCH, no archivedAt)', async function () {
  resetOcClients()
  const fake = await archiveServer({ gone: function (id) { return id === 'ses_gone' } })
  try {
    const registry = makeRegistry([{ sessionId: 'ses_gone', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    const snapshot = await archiver.sweepNow()
    assert.equal(patchedIds(fake).length, 0, 'a 404 pre-check must not PATCH')
    assert.equal(snapshot.lastMissing, 1)
    assert.equal(snapshot.lastArchived, 0)
    const row = registry.get('v2', 'ses_gone')
    assert.equal(row.archivedAt, null, 'a vanished session must never be recorded as archived')
    assert.equal(typeof row.archiveHandledAt, 'number', 'but the row is retired so it is not retried forever')
    assert.match(String(row.lastArchiveError), /404/)
  } finally {
    await fake.close()
  }
})

test('an unconfirmed PATCH never writes archivedAt or a permanent handled marker; the server cools down', async function () {
  resetOcClients()
  const fake = await archiveServer({ ignoreArchive: function (id) { return id === 'ses_unverified' } })
  try {
    const registry = makeRegistry([{ sessionId: 'ses_unverified', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    const snapshot = await archiver.sweepNow()
    assert.equal(patchedIds(fake).length, 1, 'the PATCH was sent')
    assert.equal(snapshot.lastArchived, 0)
    assert.equal(snapshot.lastFailed, 1, 'unverified counts as failed in the observable counters')
    assert.match(String(snapshot.lastError), /did not confirm time\.archived/)
    assert.equal(snapshot.pausedServers.length, 1, 'a server that ignores the archive field is paused instead of hit 50x/hour')
    const row = registry.get('v2', 'ses_unverified')
    assert.equal(row.archivedAt, null, 'only a session.get confirmation may write archivedAt')
    assert.equal(row.archiveHandledAt, null, 'a contradictory write must stay retryable (an upgraded server can archive it later)')
    assert.equal(row.archiveFailures, 1, 'the row carries the retry bookkeeping, not a permanent handled marker')
    // A second pass right away does not touch the paused server again.
    assert.equal((await archiver.sweepNow()).lastArchived, 0)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 1)
  } finally {
    await fake.close()
  }
})

test('a confirmation session.get that errors after the PATCH takes the failure + server-cooldown path', async function () {
  resetOcClients()
  const fake = await archiveServer({ failGetAfterPatch: function (id) { return id === 'ses_readfail' } })
  try {
    const registry = makeRegistry([{ sessionId: 'ses_readfail', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const warnings = []
    const { archiver } = makeArchiver({
      hours: 72,
      registry: registry,
      servers: [makeServer(fake.url)],
      logger: { info: function () {}, warn: function (message) { warnings.push(String(message)) } },
    })
    const snapshot = await archiver.sweepNow()
    assert.equal(snapshot.lastArchived, 0)
    assert.equal(snapshot.lastFailed, 1, 'the confirmation-read failure is observable as a failed attempt')
    assert.equal(snapshot.pausedServers.length, 1, 'it pauses the server rather than poisoning the row')
    const row = registry.get('v2', 'ses_readfail')
    assert.equal(row.archivedAt, null, 'no confirmation means no archivedAt')
    assert.equal(row.archiveHandledAt, null, 'and no permanent handled marker (retryable after the cooldown)')
    assert.equal(row.archiveFailures, 1, 'the row keeps a retry backoff')
    assert.match(String(row.lastArchiveError), /confirmation read failed|session.get failed/)
    assert.equal(warnings.some(function (message) { return /pausing v2/.test(message) }), true)
    // Paused: the next pass does not PATCH again.
    const before = fake.requests.filter(function (request) { return request.method === 'PATCH' }).length
    await archiver.sweepNow()
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, before)
  } finally {
    await fake.close()
  }
})

test('PATCH 404 with a session that still exists means "endpoint unsupported": pause, keep the row retryable', async function () {
  resetOcClients()
  const fake = await archiveServer({ patchStatus: function () { return 404 } })
  try {
    const registry = makeRegistry([{ sessionId: 'ses_notfound', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    const snapshot = await archiver.sweepNow()
    assert.equal(snapshot.lastArchived, 0)
    assert.equal(snapshot.pausedServers.length, 1)
    const row = registry.get('v2', 'ses_notfound')
    assert.equal(row.archivedAt, null)
    assert.equal(row.archiveHandledAt, null, 'the session still exists; it must not be retired as "gone"')
    assert.equal(row.archiveFailures, 0, 'a server-wide unsupported endpoint is not charged to the row')
    const before = fake.requests.length
    const second = await archiver.sweepNow()
    assert.equal(fake.requests.length, before, 'a paused server is not retried until the cooldown expires')
    assert.match(String(second.lastSkipped), /server-paused:1/)
  } finally {
    await fake.close()
  }
})

test('PATCH 404 followed by a 404 session.get retires the row (no archivedAt, no pause)', async function () {
  resetOcClients()
  const fake = await archiveServer({ patchStatus: function () { return 404 }, vanishesOn404: function () { return true } })
  try {
    const registry = makeRegistry([{ sessionId: 'ses_vanished', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    const snapshot = await archiver.sweepNow()
    assert.equal(snapshot.lastArchived, 0)
    assert.equal(snapshot.lastMissing, 1)
    assert.equal(snapshot.pausedServers.length, 0, 'a vanished session is a row-level outcome, not a server problem')
    const row = registry.get('v2', 'ses_vanished')
    assert.equal(row.archivedAt, null, 'a vanished session is gone, never "archived"')
    assert.equal(typeof row.archiveHandledAt, 'number', 'but it is retired so it is not retried forever')
  } finally {
    await fake.close()
  }
})

test('401/403/405/501 (auth or no archive endpoint) pause the server and leave rows retryable', async function () {
  for (const status of [401, 403, 405, 501]) {
    resetOcClients()
    const fake = await archiveServer({ patchStatus: function () { return status } })
    try {
      const registry = makeRegistry([
        { sessionId: 'ses_a', stopReason: 'completed', settledAt: NOW - 100 * HOUR },
        { sessionId: 'ses_b', stopReason: 'completed', settledAt: NOW - 99 * HOUR },
      ])
      const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
      const snapshot = await archiver.sweepNow()
      assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 1, 'HTTP ' + status + ': only the first row probes the endpoint; the rest are skipped')
      assert.equal(snapshot.pausedServers.length, 1, 'HTTP ' + status + ': the server is paused')
      for (const id of ['ses_a', 'ses_b']) {
        assert.equal(registry.get('v2', id).archivedAt, null)
        assert.equal(registry.get('v2', id).archiveHandledAt, null)
        assert.equal(registry.get('v2', id).archiveFailures, 0, 'HTTP ' + status + ': server-wide failures are not charged to rows')
      }
    } finally {
      await fake.close()
    }
  }
})

test('a bad server does not block a healthy server from its share of the pass', async function () {
  resetOcClients()
  const badFake = await archiveServer({ patchStatus: function () { return 405 } })
  const goodFake = await archiveServer()
  try {
    const bad = normalizeServers([{ id: 'bad', url: badFake.url, password: 'secret' }])[0]
    const good = normalizeServers([{ id: 'v2', url: goodFake.url, password: 'secret' }])[0]
    const registry = makeRegistry([
      { serverId: 'bad', sessionId: 'ses_bad1', stopReason: 'completed', settledAt: NOW - 103 * HOUR },
      { serverId: 'bad', sessionId: 'ses_bad2', stopReason: 'completed', settledAt: NOW - 102 * HOUR },
      { serverId: 'bad', sessionId: 'ses_bad3', stopReason: 'completed', settledAt: NOW - 101 * HOUR },
      { serverId: 'v2', sessionId: 'ses_good', stopReason: 'completed', settledAt: NOW - 90 * HOUR },
    ])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [bad, good], maxPerSweep: 2 })
    const snapshot = await archiver.sweepNow()
    assert.equal(badFake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 1, 'the bad server is probed once, then paused')
    assert.equal(goodFake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 1, 'the healthy server still gets its slot in the same pass')
    assert.equal(snapshot.lastArchived, 1)
    assert.equal(snapshot.lastFailed, 1)
    assert.equal(registry.get('v2', 'ses_good').archivedAt !== null, true)
    assert.equal(registry.get('bad', 'ses_bad2').archivedAt, null)
    assert.match(String(snapshot.lastSkipped), /server-paused:2/)
  } finally {
    await badFake.close()
    await goodFake.close()
  }
})

test('a server whose startup probe is rejected with 401 pauses the whole server instead of charging every row', async function () {
  // Regression: the probe 401 is short-circuited by `lib/http.js` into a
  // definitive "v1" answer, so `requireV2` throws `opencode.v1_unsupported` with
  // no HTTP status. The auth classifier only knew status/_tag, so every row of
  // the bad server was charged a private failure and a misconfigured remote could
  // eat the whole per-pass quota (50 rows) while the healthy servers waited.
  resetOcClients()
  const badFake = await archiveServer({ probeStatus: 401 })
  const goodFake = await archiveServer()
  try {
    const bad = normalizeServers([{ id: 'bad', url: badFake.url, password: 'wrong' }])[0]
    const good = normalizeServers([{ id: 'v2', url: goodFake.url, password: 'secret' }])[0]
    const registry = makeRegistry([
      { serverId: 'bad', sessionId: 'ses_bad1', stopReason: 'completed', settledAt: NOW - 103 * HOUR },
      { serverId: 'bad', sessionId: 'ses_bad2', stopReason: 'completed', settledAt: NOW - 102 * HOUR },
      { serverId: 'bad', sessionId: 'ses_bad3', stopReason: 'completed', settledAt: NOW - 101 * HOUR },
      { serverId: 'v2', sessionId: 'ses_good', stopReason: 'completed', settledAt: NOW - 90 * HOUR },
    ])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [bad, good], maxPerSweep: 2 })
    const snapshot = await archiver.sweepNow()
    // Probe 401 → no session request is ever sent to the bad server.
    assert.equal(badFake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 0, 'a probe-401 server is never PATCHed')
    assert.equal(snapshot.pausedServers.length, 1)
    assert.equal(snapshot.pausedServers[0].id, 'bad')
    // The bad server spends exactly one attempt (the first row's pre-check),
    // the remaining two rows are skipped as "server paused" without quota.
    assert.equal(snapshot.lastSelected, 2)
    assert.match(String(snapshot.lastSkipped), /server-paused:2/)
    // The healthy server still gets processed in the same pass.
    assert.equal(snapshot.lastArchived, 1)
    assert.equal(goodFake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 1)
    assert.notEqual(registry.get('v2', 'ses_good').archivedAt, null)
    // Server-wide failures are not charged to rows.
    for (const id of ['ses_bad1', 'ses_bad2', 'ses_bad3']) {
      assert.equal(registry.get('bad', id).archiveFailures, 0, id + ': the auth failure is server-wide, not per-row')
      assert.equal(registry.get('bad', id).archivedAt, null)
      assert.equal(registry.get('bad', id).archiveHandledAt, null)
    }
  } finally {
    await badFake.close()
    await goodFake.close()
  }
})

test('every definitive non-2.x probe answer (HTML / non-JSON / v1) pauses the whole server', async function () {
  // P2-1: the auth branch was only the 401/403 shape of the problem. Any probe
  // that definitively decides "not a usable OpenCode 2 server" reaches the sweep
  // as status-less `opencode.v1_unsupported`; charging that to rows would let a
  // bad remote eat the per-pass quota.
  for (const variant of ['html-response', 'non-json', 'version-1']) {
    resetOcClients()
    const fake = await archiveServer({ probeVariant: variant })
    try {
      const registry = makeRegistry([
        { sessionId: 'ses_a', stopReason: 'completed', settledAt: NOW - 100 * HOUR },
        { sessionId: 'ses_b', stopReason: 'completed', settledAt: NOW - 99 * HOUR },
      ])
      const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
      const snapshot = await archiver.sweepNow()
      assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 0, variant + ': a definitively-unusable server is never PATCHed')
      assert.equal(snapshot.pausedServers.length, 1, variant + ': the server is paused')
      assert.equal(snapshot.pausedServers[0].id, 'v2')
      assert.equal(snapshot.lastSelected, 1, variant + ': only the first row pays a pre-check attempt')
      assert.match(String(snapshot.lastSkipped), /server-paused:1/, variant + ': the remaining row is skipped without quota')
      for (const id of ['ses_a', 'ses_b']) {
        assert.equal(registry.get('v2', id).archiveFailures, 0, variant + ': the failure is server-wide, not per-row')
        assert.equal(registry.get('v2', id).archivedAt, null)
      }
    } finally {
      await fake.close()
    }
  }
})

test('a row loaded as stale/aborted is skipped by the sweep (it is no longer a running candidate)', async function () {
  // P2-3: a crashed process leaves `stopReason:null`; after the staleness window
  // the registry loads it as `aborted (stale)`. The sweep may only archive
  // completed rows, so such a row must never be attempted.
  resetOcClients()
  const fake = await archiveServer()
  try {
    const rows = [{
      serverId: 'v2',
      sessionId: 'ses_orphan',
      createdAt: NOW - 100 * HOUR,
      stopReason: 'aborted',
      settledAt: NOW - 100 * HOUR,
      archivedAt: null,
      archiveHandledAt: null,
      stale: true,
    }]
    const registry = {
      list: function () { return { rows: rows, total: rows.length } },
      describeStorage: function () { return { mode: 'storage-domain', rows: rows.length, lastPersistError: null } },
      markArchived: function () { throw new Error('a stale/aborted row must not be auto-archived') },
      markArchiveFailure: function () { throw new Error('must not be attempted') },
      markArchiveHandled: function () { throw new Error('must not be attempted') },
      markActivityDeferred: function () { throw new Error('must not be attempted') },
    }
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    const snapshot = await archiver.sweepNow()
    assert.equal(snapshot.lastEligible, 0)
    assert.equal(snapshot.lastSelected, 0)
    assert.equal(fake.requests.length, 0, 'a stale row is not even read on the remote')
  } finally {
    await fake.close()
  }
})

test('a completed row without settledAt is never guessed into the sweep', async function () {
  resetOcClients()
  const fake = await archiveServer()
  try {
    // Registry rows are normally written with settledAt, but a legacy/corrupt
    // record may say "completed" without a completion time; the sweep must skip
    // it instead of inventing a threshold.
    const rows = [{ serverId: 'v2', sessionId: 'ses_legacy', stopReason: 'completed', settledAt: null, archivedAt: null, archiveHandledAt: null }]
    const registry = {
      list: function () { return { rows: rows, total: 1 } },
      describeStorage: function () { return { mode: 'storage-domain', rows: 1, lastPersistError: null } },
      markArchived: function () { throw new Error('must not archive without a settle time') },
      markArchiveHandled: function () { throw new Error('must not handle without a settle time') },
      markArchiveFailure: function () { throw new Error('must not fail without a settle time') },
    }
    const archiver = createAutoArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)], isDurable: function () { return true }, now: function () { return NOW } })
    const snapshot = await archiver.sweepNow()
    assert.equal(fake.requests.length, 0)
    assert.equal(snapshot.lastEligible, 0)
    assert.equal(snapshot.lastArchived, 0)
  } finally {
    await fake.close()
  }
})

test('a session already archived on the server is marked handled without a PATCH', async function () {
  resetOcClients()
  const fake = await archiveServer({ preArchived: function (id) { return id === 'ses_pre' } })
  try {
    const registry = makeRegistry([{ sessionId: 'ses_pre', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    const snapshot = await archiver.sweepNow()
    assert.equal(patchedIds(fake).length, 0)
    assert.equal(snapshot.lastArchived, 0)
    const row = registry.get('v2', 'ses_pre')
    assert.equal(row.archivedAt, null, 'the sweep does not claim an archive it did not perform')
    assert.equal(typeof row.archiveHandledAt, 'number')
  } finally {
    await fake.close()
  }
})

test('an in-memory registry pauses the sweep (cannot prove pre-restart identity)', async function () {
  resetOcClients()
  const fake = await archiveServer()
  try {
    const registry = makeRegistry([{ sessionId: 'ses_old', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)], isDurable: function () { return false } })
    const snapshot = await archiver.sweepNow()
    assert.equal(fake.requests.length, 0, 'memory mode must not guess which sessions were delegated before a restart')
    assert.equal(snapshot.lastArchived, 0)
    assert.equal(snapshot.lastSkipped, 'memory-registry')
    assert.equal(registry.get('v2', 'ses_old').archivedAt, null)
    assert.equal(archiver.snapshot().active, false)
  } finally {
    await fake.close()
  }
})

test('the in-memory pause warns once, not once per pass', async function () {
  const warnings = []
  const registry = makeRegistry([{ sessionId: 'ses_old', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
  const archiver = createAutoArchiver({
    hours: 72,
    registry: registry,
    servers: [makeServer('http://127.0.0.1:1')],
    now: function () { return NOW },
    logger: { info: function () {}, warn: function (message) { warnings.push(String(message)) } },
  })
  await archiver.sweepNow()
  await archiver.sweepNow()
  assert.equal(warnings.length, 1, 'one clear warning per plugin lifetime is enough')
  assert.match(warnings[0], /in-memory/)
})

test('the default durability check reads the registry mode (a plain in-memory registry pauses)', async function () {
  resetOcClients()
  const fake = await archiveServer()
  try {
    const registry = makeRegistry([{ sessionId: 'ses_old', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    // No `isDurable` seam: the default must inspect registry.describeStorage().
    const archiver = createAutoArchiver({
      hours: 72,
      registry: registry,
      servers: [makeServer(fake.url)],
      now: function () { return NOW },
    })
    const snapshot = await archiver.sweepNow()
    assert.equal(fake.requests.length, 0, 'an unattached (memory) registry must pause the sweep')
    assert.equal(snapshot.storage, 'memory')
    assert.equal(snapshot.lastSkipped, 'memory-registry')
  } finally {
    await fake.close()
  }
})

test('a repeated sweep is idempotent and a manual unarchive is not chased', async function () {
  resetOcClients()
  const fake = await archiveServer()
  try {
    const registry = makeRegistry([
      { sessionId: 'ses_a', stopReason: 'completed', settledAt: NOW - 100 * HOUR },
      { sessionId: 'ses_b', stopReason: 'completed', settledAt: NOW - 90 * HOUR },
    ])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    await archiver.sweepNow()
    assert.deepEqual(patchedIds(fake), ['ses_a', 'ses_b'])
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 2)

    // Real manual unarchive (scope-B path): the remote flag goes back to false
    // and archivedAt is cleared, but the once-only marker survives so the sweep
    // must leave it alone even though it is no longer archived.
    await setSessionArchived(makeServer(fake.url), 'ses_a', false)
    registry.markArchived('v2', 'ses_a', null)
    assert.equal(registry.get('v2', 'ses_a').archivedAt, null)
    assert.equal(typeof registry.get('v2', 'ses_a').archiveHandledAt, 'number')

    const patchesAfterRestore = fake.requests.filter(function (request) { return request.method === 'PATCH' }).length
    const second = await archiver.sweepNow()
    assert.equal(second.lastArchived, 0)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, patchesAfterRestore, 'already-archived / unarchived rows are never PATCHed again')
    await archiver.sweepNow()
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, patchesAfterRestore)
  } finally {
    await fake.close()
  }
})

test('a per-pass cap bounds the fan-out and the rest drains on the next pass', async function () {
  resetOcClients()
  const fake = await archiveServer()
  try {
    const rows = []
    for (let index = 0; index < 60; index += 1) {
      rows.push({ sessionId: 'ses_' + String(index).padStart(3, '0'), stopReason: 'completed', settledAt: NOW - (100 + index) * HOUR })
    }
    const registry = makeRegistry(rows)
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    const first = await archiver.sweepNow()
    assert.equal(first.lastArchived, DEFAULT_MAX_PER_SWEEP, 'one pass archives at most the configured cap')
    assert.equal(first.lastEligible, 60)
    assert.equal(first.lastSelected, 50)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 50)
    assert.equal(first.lastSkipped, 'capped:10')
    const second = await archiver.sweepNow()
    assert.equal(second.lastArchived, 10)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 60)
  } finally {
    await fake.close()
  }
})

test('concurrent sweepNow calls share one in-flight pass', async function () {
  resetOcClients()
  const fake = await archiveServer()
  try {
    const registry = makeRegistry([
      { sessionId: 'ses_a', stopReason: 'completed', settledAt: NOW - 100 * HOUR },
      { sessionId: 'ses_b', stopReason: 'completed', settledAt: NOW - 99 * HOUR },
    ])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    const first = archiver.sweepNow()
    const second = archiver.sweepNow()
    assert.equal(first, second, 'the second caller shares the in-flight promise')
    const [left, right] = await Promise.all([first, second])
    assert.equal(left.lastArchived, 2)
    assert.equal(right.lastArchived, 2)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 2, 'no duplicated PATCHes')
  } finally {
    await fake.close()
  }
})

test('a failing row backs off so other rows are still scheduled', async function () {
  resetOcClients()
  const fake = await archiveServer({ failPatch: function (id) { return id === 'ses_fail' } })
  try {
    let clock = NOW
    const registry = makeRegistry([
      { sessionId: 'ses_fail', stopReason: 'completed', settledAt: NOW - 100 * HOUR },
      { sessionId: 'ses_ok', stopReason: 'completed', settledAt: NOW - 90 * HOUR },
    ])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)], now: function () { return clock } })
    const first = await archiver.sweepNow()
    assert.equal(first.lastArchived, 1)
    assert.equal(first.lastFailed, 1, 'the oldest row failed')
    assert.deepEqual(patchedIds(fake), ['ses_fail', 'ses_ok'], 'the failure did not block the newer row')
    assert.equal(registry.get('v2', 'ses_fail').archiveFailures, 1)
    assert.equal(registry.get('v2', 'ses_fail').archivedAt, null)

    // Immediately again: the failed row is in its 1h backoff, so the pass has
    // nothing to do instead of PATCHing it every hour.
    const patchesAfterFirst = fake.requests.filter(function (request) { return request.method === 'PATCH' }).length
    const second = await archiver.sweepNow()
    assert.equal(second.lastFailed, 0)
    assert.equal(second.lastSkipped, 'backoff:1')
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, patchesAfterFirst)

    // Exactly one hour later it is retried once (and fails again -> 2h backoff).
    clock += FAILURE_BACKOFF_BASE_MS
    await archiver.sweepNow()
    assert.equal(registry.get('v2', 'ses_fail').archiveFailures, 2)
    clock += FAILURE_BACKOFF_BASE_MS * 2 - 1
    assert.equal((await archiver.sweepNow()).lastSkipped, 'backoff:1')
    clock += 1
    await archiver.sweepNow()
    assert.equal(registry.get('v2', 'ses_fail').archiveFailures, 3)
    assert.match(String(registry.get('v2', 'ses_fail').lastArchiveError), /HTTP 500/)
  } finally {
    await fake.close()
  }
})

test('failureBackoffMs grows exponentially and is capped at 24h', function () {
  assert.equal(failureBackoffMs(1), FAILURE_BACKOFF_BASE_MS)
  assert.equal(failureBackoffMs(2), 2 * FAILURE_BACKOFF_BASE_MS)
  assert.equal(failureBackoffMs(3), 4 * FAILURE_BACKOFF_BASE_MS)
  assert.equal(failureBackoffMs(4), 8 * FAILURE_BACKOFF_BASE_MS)
  assert.equal(failureBackoffMs(5), 16 * FAILURE_BACKOFF_BASE_MS)
  assert.equal(failureBackoffMs(6), FAILURE_BACKOFF_MAX_MS)
  assert.equal(failureBackoffMs(1e9), FAILURE_BACKOFF_MAX_MS)
  assert.equal(failureBackoffMs(undefined), FAILURE_BACKOFF_BASE_MS, 'legacy rows start at the 1h step')
})

test('a failure is logged and does not block the other candidates', async function () {
  resetOcClients()
  const fake = await archiveServer({ failPatch: function (id) { return id === 'ses_bad' } })
  try {
    const registry = makeRegistry([
      { sessionId: 'ses_a', stopReason: 'completed', settledAt: NOW - 100 * HOUR },
      { sessionId: 'ses_bad', stopReason: 'completed', settledAt: NOW - 99 * HOUR },
      { sessionId: 'ses_b', stopReason: 'completed', settledAt: NOW - 98 * HOUR },
    ])
    const warnings = []
    const { archiver } = makeArchiver({
      hours: 72,
      registry: registry,
      servers: [makeServer(fake.url)],
      logger: { info: function () {}, warn: function (message) { warnings.push(String(message)) } },
    })
    const snapshot = await archiver.sweepNow()
    assert.equal(snapshot.lastArchived, 2)
    assert.equal(snapshot.lastFailed, 1)
    assert.match(String(snapshot.lastError), /HTTP 500/)
    assert.deepEqual(patchedIds(fake), ['ses_a', 'ses_b', 'ses_bad'], 'the pass continues after the failure')
    assert.equal(registry.get('v2', 'ses_bad').archivedAt, null, 'a failed PATCH stays unarchived for a later retry')
    assert.equal(registry.get('v2', 'ses_bad').archiveHandledAt, null)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /could not archive v2\/ses_bad/)
    assert.match(warnings[0], /retried with backoff/)
  } finally {
    await fake.close()
  }
})

test('a row for a server that is no longer configured is skipped without requests', async function () {
  resetOcClients()
  const fake = await archiveServer()
  try {
    const registry = makeRegistry([{ serverId: 'gone', sessionId: 'ses_orphan', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    const snapshot = await archiver.sweepNow()
    assert.equal(fake.requests.length, 0)
    assert.equal(snapshot.lastEligible, 0)
    assert.equal(snapshot.lastSkipped, 'server-not-configured:1')
    assert.equal(registry.get('gone', 'ses_orphan').archivedAt, null)
  } finally {
    await fake.close()
  }
})

test('dispose stops an in-flight pass between rows', async function () {
  resetOcClients()
  let archiver = null
  const fake = await archiveServer({
    onPatch: function () {
      // The profile reload/close lands while the first row is being written.
      if (archiver !== null) archiver.dispose()
    },
  })
  try {
    const rows = []
    for (let index = 0; index < 5; index += 1) {
      rows.push({ sessionId: 'ses_' + String(index), stopReason: 'completed', settledAt: NOW - (100 + index) * HOUR })
    }
    const registry = makeRegistry(rows)
    const made = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    archiver = made.archiver
    const snapshot = await archiver.sweepNow()
    assert.equal(snapshot.interrupted, true, 'the pass reports that dispose stopped it')
    const patches = fake.requests.filter(function (request) { return request.method === 'PATCH' })
    assert.equal(patches.length, 1, 'at most the one in-flight row completes; the backlog is not touched')
    assert.equal(snapshot.nextSweepAt, null, 'a disposed sweep never re-arms')
    // Candidates are ordered oldest-settled first: ses_4 is the in-flight row
    // when dispose lands, the rest of the backlog is untouched.
    assert.equal(registry.get('v2', 'ses_4').archivedAt !== null, true, 'the in-flight row still lands consistently')
    assert.equal(registry.get('v2', 'ses_0').archivedAt, null)
  } finally {
    await fake.close()
  }
})

test('the timer waits initialDelayMs first, then runs once per interval and is cleared on dispose', async function () {
  resetOcClients()
  const fake = await archiveServer()
  try {
    const registry = makeRegistry([{ sessionId: 'ses_old', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const { archiver, scheduled, cleared } = makeArchiver({
      hours: 72,
      registry: registry,
      servers: [makeServer(fake.url)],
      intervalMs: 60000,
      initialDelayMs: 5000,
    })
    assert.equal(archiver.start(), true)
    assert.equal(scheduled.length, 1)
    assert.equal(scheduled[0].ms, 5000, 'the first pass comes after the short initial delay (profile reloads still sweep)')
    assert.equal(scheduled[0].cleared, false)

    // Fire the timer: one sweep, then the next interval is armed.
    scheduled[0].fn()
    await waitFor(function () { return fake.requests.some(function (request) { return request.method === 'PATCH' }) })
    await waitFor(function () { return scheduled.length === 2 })
    assert.equal(scheduled.length, 2, 'a fired timer re-arms itself')
    assert.equal(scheduled[1].ms, 60000, 'follow-up passes use the hourly interval')
    assert.equal(archiver.snapshot().lastArchived, 1)

    const before = fake.requests.length
    archiver.dispose()
    assert.equal(cleared.length >= 1, true, 'dispose clears the pending timer')
    assert.equal(cleared[cleared.length - 1].cleared, true)
    // Even a stale callback that races the dispose must not sweep.
    scheduled[scheduled.length - 1].fn()
    await new Promise(function (done) { setTimeout(done, 30) })
    assert.equal(fake.requests.length, before, 'a disposed sweep issues no request')
    assert.equal(archiver.start(), false, 'start() after dispose is a no-op')
  } finally {
    await fake.close()
  }
})

test('start() is idempotent, including the window where the timer callback is running', async function () {
  resetOcClients()
  const fake = await archiveServer()
  try {
    const registry = makeRegistry([{ sessionId: 'ses_old', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const { archiver, scheduled } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)], intervalMs: 60000, initialDelayMs: 5000 })
    assert.equal(archiver.start(), true)
    assert.equal(archiver.start(), false, 'a second start() must not arm a second timer')
    assert.equal(scheduled.length, 1)
    // Fire the timer and race start() against the now-null timer handle: the
    // pass is still in flight, so a second timer must not be armed.
    scheduled[0].fn()
    assert.equal(archiver.start(), false, 'start() during an in-flight pass is a no-op')
    await waitFor(function () { return scheduled.length === 2 })
    assert.equal(scheduled.length, 2, 'exactly one follow-up timer is armed')
    archiver.dispose()
  } finally {
    await fake.close()
  }
})

test('the default timer is unref\'d so it never holds the process open', function () {
  const original = globalThis.setTimeout
  let unrefs = 0
  globalThis.setTimeout = function (fn, ms) {
    const handle = original(fn, ms)
    const originalUnref = handle.unref.bind(handle)
    handle.unref = function () { unrefs += 1; return originalUnref() }
    return handle
  }
  const registry = makeRegistry([{ sessionId: 'ses_old', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
  const archiver = createAutoArchiver({
    hours: 72,
    registry: registry,
    servers: [],
    now: function () { return NOW },
    initialDelayMs: 60 * 60 * 1000,
  })
  try {
    assert.equal(archiver.start(), true)
    assert.equal(unrefs, 1, 'the sweep timer handle is unref\'d')
  } finally {
    archiver.dispose()
    globalThis.setTimeout = original
  }
})

test('describeAutoArchive reports off/on/memory and the aligned last-pass counters', function () {
  assert.equal(describeAutoArchive({ enabled: false }), undefined, 'the default off state adds no tool line')
  const line = describeAutoArchive({
    enabled: true,
    afterHours: 72,
    storage: 'storage-domain',
    lastSweepAt: NOW,
    lastArchived: 2,
    lastSelected: 3,
    lastEligible: 5,
    lastFailed: 1,
    lastDeferred: 1,
    lastError: 'HTTP 500: boom',
  })
  assert.match(line, /completed delegations finished more than 72h ago/)
  assert.match(line, /swept at most hourly/)
  assert.match(line, /last sweep 2026-12-02 12:00 UTC: archived 2 of 3 selected \(5 eligible\)/)
  assert.match(line, /failed 1/)
  assert.match(line, /deferred \(recent activity\) 1/)
  assert.match(line, /last error: HTTP 500: boom/)
  const paused = describeAutoArchive({ enabled: true, afterHours: 1, storage: 'memory' })
  assert.match(paused, /paused: the delegation registry is in-memory/)
  assert.match(paused, /no sweep has run yet/)
})

test('/board exposes the last sweep status for operators (even when off)', async function () {
  const routes = createRoutes({
    servers: [],
    observation: createObservation(),
    board: { refreshAll: function () { return Promise.resolve() }, serverInfo: function () { return undefined } },
    autoArchive: { snapshot: function () { return { enabled: true, afterHours: 72, lastArchived: 2, lastError: null } } },
  })
  const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/board' })
  const payload = await (await route.fetch({ url: '/api/opencode-client/board' })).json()
  assert.deepEqual(payload.autoArchive, { enabled: true, afterHours: 72, lastArchived: 2, lastError: null })

  // Default install: the field is still present so the API shape is stable; it
  // just says disabled.
  const offRoutes = createRoutes({
    servers: [],
    observation: createObservation(),
    board: { refreshAll: function () { return Promise.resolve() }, serverInfo: function () { return undefined } },
    autoArchive: { snapshot: function () { return { enabled: false, afterHours: 0 } } },
  })
  const offRoute = offRoutes.find(function (candidate) { return candidate.path === '/api/opencode-client/board' })
  const offPayload = await (await offRoute.fetch({ url: '/api/opencode-client/board' })).json()
  assert.deepEqual(offPayload.autoArchive, { enabled: false, afterHours: 0 })
})

test('the default interval, initial delay and cap match the documented contract', function () {
  assert.equal(DEFAULT_INTERVAL_MS, HOUR, 'follow-up passes run at most once an hour')
  assert.equal(DEFAULT_INITIAL_DELAY_MS, 2 * 60 * 1000, 'first pass comes a couple of minutes after activation')
  assert.equal(DEFAULT_MAX_PER_SWEEP, 50)
  assert.equal(ACTIVITY_GRACE_MS, 60 * 1000)
})
test('many deferred rows do not consume the per-pass quota (50 deferred cannot starve the fleet)', async function () {
  resetOcClients()
  // 50 old rows whose sessions were continued after settling, and 10 quiet rows
  // that are all NEWER (a later settledAt) — the cap would only ever reach the
  // quiet rows if the deferred ones stop consuming attempts.
  const rows = []
  for (let index = 0; index < 50; index += 1) {
    rows.push({ sessionId: 'ses_defer_' + String(index).padStart(2, '0'), stopReason: 'completed', settledAt: NOW - (200 - index) * HOUR })
  }
  for (let index = 0; index < 10; index += 1) {
    rows.push({ sessionId: 'ses_quiet_' + String(index).padStart(2, '0'), stopReason: 'completed', settledAt: NOW - 100 * HOUR + index })
  }
  const registry = makeRegistry(rows)
  const fake = await archiveServer({
    updatedAt: function (id) {
      if (id.indexOf('ses_defer_') !== 0) return NOW - 100 * HOUR
      // Well past the 1 min activity grace after its settle time.
      const index = Number(id.slice('ses_defer_'.length))
      return NOW - (200 - index) * HOUR + ACTIVITY_GRACE_MS + 1
    },
  })
  try {
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)], maxPerSweep: 50 })
    const first = await archiver.sweepNow()
    assert.equal(first.lastArchived, 0)
    assert.equal(first.lastDeferred, 50, 'the entire first pass is spent deferring the old rows')
    assert.equal(first.lastSelected, 50)
    assert.equal(rowsById(registry).get('ses_defer_00').activityDeferredAt, NOW)

    const second = await archiver.sweepNow()
    assert.equal(second.lastArchived, 10, 'the deferred rows no longer occupy the quota; the quiet ones are archived')
    assert.equal(second.lastSelected, 10)
    assert.equal(second.lastDeferred, 0, 'recently deferred rows are excluded from candidates, not re-checked')
    assert.match(String(second.lastSkipped), /activity-deferred:50/)
    const patched = patchedIds(fake)
    assert.equal(patched.length, 10)
    assert.equal(patched.every(function (id) { return id.indexOf('ses_quiet_') === 0 }), true, JSON.stringify(patched))

    const third = await archiver.sweepNow()
    assert.equal(third.lastSelected, 0, 'nothing is left to attempt: archived rows are done, deferred ones wait for their daily re-check')
  } finally {
    await fake.close()
  }
})

test('a deferred row is re-checked once a day and stays deferred if the activity persists', async function () {
  resetOcClients()
  const fake = await archiveServer({ updatedAt: function () { return NOW - 10 * HOUR } })
  try {
    const registry = makeRegistry([{ sessionId: 'ses_daily', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    // The previous pass deferred it more than a day ago.
    registry.markActivityDeferred('v2', 'ses_daily', { at: NOW - 25 * HOUR })
    const { archiver } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)] })
    const snapshot = await archiver.sweepNow()
    assert.equal(snapshot.lastSelected, 1, 'the daily re-check does consume one attempt when it runs')
    assert.equal(snapshot.lastDeferred, 1)
    assert.equal(patchedIds(fake).length, 0)
    const row = registry.get('v2', 'ses_daily')
    assert.equal(row.activityDeferredAt, NOW, 'the marker is refreshed so the next 24h are quota-free again')
    assert.equal(row.archiveHandledAt, null)
  } finally {
    await fake.close()
  }
})

/**
 * Scope D: the `autoArchiveAfterHours` sweep.
 *
 * The sweep is the only place where the plugin archives a session without a
 * model/tool call, so the tests pin the safety rules rather than the plumbing:
 * `0` is inert, only `completed` rows past the threshold are candidates, an
 * `error`/`aborted` row is never touched, a repeated pass is idempotent (a
 * manual unarchive is respected), the per-pass cap is honoured, a failure does
 * not stop the other rows, the timer only runs while the plugin is mounted, and
 * an in-memory registry pauses the sweep (it cannot prove pre-restart identity).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { resetOcClients } from '../lib/oc-client.js'
import { createDelegationRegistry } from '../lib/delegation-registry.js'
import { createAutoArchiver, DEFAULT_INTERVAL_MS, DEFAULT_MAX_PER_SWEEP, describeAutoArchive } from '../lib/auto-archive.js'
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

function sessionBody(id, archivedAt) {
  const time = { created: 1000, updated: 2000 }
  if (archivedAt !== undefined) time.archived = archivedAt
  return { id: id, title: 'delegated ' + id, time: time }
}

/**
 * A fake OpenCode 2 server that archives on PATCH and confirms through GET.
 * `failPatch(id)` can veto a session to exercise failure isolation.
 */
async function archiveServer(options) {
  const opts = options === undefined || options === null ? {} : options
  const archived = new Map()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return reply(response, 200, { version: '2.4.2' })
    const patch = /^\/api\/session\/([^/?]+)$/.exec(request.url)
    if (patch !== null) {
      const id = patch[1]
      if (request.method === 'PATCH') {
        if (typeof opts.failPatch === 'function' && opts.failPatch(id)) return reply(response, 500, { error: 'boom ' + id })
        archived.set(id, Date.now())
        return reply(response, 204)
      }
      if (request.method === 'GET') {
        return reply(response, 200, { data: sessionBody(id, archived.has(id) ? archived.get(id) : undefined) })
      }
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

/** Registry with rows: {sessionId, stopReason, settledAt, archivedAt?}. */
function makeRegistry(rows, options) {
  const opts = options === undefined || options === null ? {} : options
  const registry = createDelegationRegistry({ now: typeof opts.now === 'function' ? opts.now : function () { return NOW } })
  for (const row of rows) {
    registry.recordStart({ serverId: row.serverId === undefined ? 'v2' : row.serverId, sessionId: row.sessionId, createdAt: row.createdAt === undefined ? NOW - 200 * HOUR : row.createdAt })
    if (row.stopReason !== undefined || row.settledAt !== undefined) {
      registry.recordSettle(row.serverId === undefined ? 'v2' : row.serverId, row.sessionId, {
        stopReason: row.stopReason,
        settledAt: row.settledAt,
      })
    }
    if (row.archivedAt !== undefined) registry.markArchived(row.serverId === undefined ? 'v2' : row.serverId, row.sessionId, row.archivedAt)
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
    now: function () { return NOW },
    intervalMs: opts.intervalMs,
    maxPerSweep: opts.maxPerSweep,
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
    assert.equal(snapshot.lastCandidates, 2)
    assert.equal(snapshot.lastFailed, 0)
    assert.equal(snapshot.lastError, null)
    // (`snapshot.storage` reflects the real registry mode; these unit tests inject
    // the durability seam, so the registry itself is still in-memory here.)
    const rows = rowsById(registry)
    for (const id of ['ses_old_completed', 'ses_boundary']) {
      assert.equal(typeof rows.get(id).archivedAt, 'number', 'a verified archive records archivedAt')
      assert.equal(typeof rows.get(id).archiveHandledAt, 'number', 'and the once-only marker')
    }
    for (const id of ['ses_error', 'ses_aborted', 'ses_fresh', 'ses_archived']) {
      assert.equal(rows.get(id).archivedAt, id === 'ses_archived' ? 4242 : null, id + ' must not be archived by the sweep')
    }
    // The PATCH carries exactly the archive flag.
    const patch = fake.requests.find(function (request) { return request.method === 'PATCH' })
    assert.deepEqual(JSON.parse(patch.body), { archived: true })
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

    // Manual unarchive through the scope-B path: archivedAt goes back to null,
    // but the once-only marker survives so the sweep must leave it alone.
    registry.markArchived('v2', 'ses_a', null)
    assert.equal(registry.get('v2', 'ses_a').archivedAt, null)
    assert.equal(typeof registry.get('v2', 'ses_a').archiveHandledAt, 'number')

    const second = await archiver.sweepNow()
    assert.equal(second.lastArchived, 0)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 2, 'already-archived / unarchived rows are never PATCHed again')
    await archiver.sweepNow()
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 2)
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
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 50)
    assert.equal(first.lastSkipped, 'capped:10')
    const second = await archiver.sweepNow()
    assert.equal(second.lastArchived, 10)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 60)
  } finally {
    await fake.close()
  }
})

test('a failing archive is logged and does not block the other candidates', async function () {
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
    assert.equal(registry.get('v2', 'ses_bad').archivedAt, null, 'a failed PATCH stays unarchived for the next sweep')
    assert.equal(registry.get('v2', 'ses_bad').archiveHandledAt, null)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /could not archive v2\/ses_bad/)
    assert.match(warnings[0], /continuing; retried next sweep/)
  } finally {
    await fake.close()
  }
})

test('the timer runs one sweep per interval and is cleared on dispose', async function () {
  resetOcClients()
  const fake = await archiveServer()
  try {
    const registry = makeRegistry([{ sessionId: 'ses_old', stopReason: 'completed', settledAt: NOW - 100 * HOUR }])
    const { archiver, scheduled, cleared } = makeArchiver({ hours: 72, registry: registry, servers: [makeServer(fake.url)], intervalMs: 60000 })
    assert.equal(archiver.start(), true)
    assert.equal(scheduled.length, 1)
    assert.equal(scheduled[0].ms, 60000, 'the interval is the configured one (one hour by default)')
    assert.equal(scheduled[0].cleared, false)

    // Fire the timer: one sweep, then the next interval is armed.
    scheduled[0].fn()
    await waitFor(function () { return fake.requests.some(function (request) { return request.method === 'PATCH' }) })
    await waitFor(function () { return scheduled.length === 2 })
    assert.equal(scheduled.length, 2, 'a fired timer re-arms itself')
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

test('describeAutoArchive reports off/on/memory and the last pass for model-facing output', function () {
  assert.equal(describeAutoArchive({ enabled: false }), undefined, 'the default off state adds no line anywhere')
  const line = describeAutoArchive({
    enabled: true,
    afterHours: 72,
    storage: 'storage-domain',
    lastSweepAt: NOW,
    lastArchived: 2,
    lastCandidates: 3,
    lastError: null,
  })
  assert.match(line, /completed delegations finished more than 72h ago/)
  assert.match(line, /swept at most hourly/)
  assert.match(line, /last sweep 2026-12-02 12:00 UTC, archived 2 of 3 candidate\(s\)/)
  const paused = describeAutoArchive({ enabled: true, afterHours: 1, storage: 'memory' })
  assert.match(paused, /paused: the delegation registry is in-memory/)
  assert.match(paused, /no sweep has run yet/)
})

test('/board exposes the last sweep status for operators', async function () {
  const routes = createRoutes({
    servers: [],
    observation: createObservation(),
    board: { refreshAll: function () { return Promise.resolve() }, serverInfo: function () { return undefined } },
    autoArchive: { snapshot: function () { return { enabled: true, afterHours: 72, lastArchived: 2, lastError: null } } },
  })
  const route = routes.find(function (candidate) { return candidate.path === '/api/opencode-client/board' })
  const payload = await (await route.fetch({ url: '/api/opencode-client/board' })).json()
  assert.deepEqual(payload.autoArchive, { enabled: true, afterHours: 72, lastArchived: 2, lastError: null })
})

test('the default interval and cap match the documented contract', function () {
  assert.equal(DEFAULT_INTERVAL_MS, HOUR, 'at most one sweep per hour')
  assert.equal(DEFAULT_MAX_PER_SWEEP, 50)
})
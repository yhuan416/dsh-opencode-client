/**
 * `opencode_session_archive`: reversible archive/unarchive of the sessions
 * this plugin created by delegation, plus the read-only list.
 *
 * The eligibility rule is the whole point: a session the registry does not
 * know is refused with a reason and **no request is sent** (the plugin must
 * never archive a session the user created by hand). The archive itself is
 * `PATCH /api/session/{id}` `{archived:true|false}` through the generated
 * client — these tests assert the wire body on a fake OpenCode 2 server.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { normalizeServers } from '../lib/config.js'
import { resetOcClients } from '../lib/oc-client.js'
import { createDelegationRegistry } from '../lib/delegation-registry.js'
import { resetPhantomCursorCapability, serverPhantomCursor } from '../lib/sessions.js'
import { archiveFailureInfo, collectArchivedSessionIds, collectSessionArchiveStates, listSessionPartition, LIST_MAX_PAGES, setSessionArchived } from '../lib/session-archive.js'
import { makeToolHarness } from './helpers/tool-harness.js'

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

function info(response) {
  return reply(response, 200, { version: '2.4.2' })
}

function sessionBody(id, title, options) {
  const value = options === undefined || options === null ? {} : options
  const time = { created: value.created === undefined ? 1000 : value.created, updated: 2000 }
  if (value.archived !== undefined) time.archived = value.archived
  return { id: id, title: title, time: time }
}

function makeServer(url) {
  const servers = normalizeServers([{ id: 'v2', url: url, password: 'secret' }])
  assert.equal(servers.length, 1)
  return servers[0]
}

function makeRegistry(options) {
  const opts = options === undefined || options === null ? {} : options
  const registry = createDelegationRegistry()
  for (const row of opts.rows === undefined ? [] : opts.rows) {
    registry.recordStart({ serverId: row.serverId, sessionId: row.sessionId, createdAt: row.createdAt })
    if (row.stopReason !== undefined) registry.recordSettle(row.serverId, row.sessionId, { stopReason: row.stopReason })
    if (row.archivedAt !== undefined) registry.markArchived(row.serverId, row.sessionId, row.archivedAt)
  }
  return registry
}

function archiveTool(servers, registry) {
  return makeToolHarness(servers, { delegationRegistry: registry }).tool('opencode_session_archive')
}

/** Minimal storage-domain vocabulary so the registry can load a fake medium offline. */
function fakeStorageModules() {
  const unit = { min: function () { return unit }, nullable: function () { return unit }, optional: function () { return unit } }
  return {
    defineDomain: function (spec) { return spec },
    domainTable: function (valueSchema) { return { valueSchema: valueSchema } },
    z: { object: function () { return {} }, string: function () { return unit }, number: function () { return unit }, boolean: function () { return unit } },
  }
}

/**
 * A registry loaded from a fake medium, so the orphan-row path (a row stored
 * with `stopReason:null` by a process that died before settling) is exercised
 * end to end instead of through a hand-written row object.
 */
async function loadedRegistry(entries, options) {
  const opts = options === undefined || options === null ? {} : options
  const registry = createDelegationRegistry({
    now: typeof opts.now === 'function' ? opts.now : function () { return Date.now() },
    loadStorageModules: async function () { return fakeStorageModules() },
  })
  const fakeDomain = {
    table: function () {
      return {
        entries: function () { return entries[Symbol.iterator]() },
        put: function () { return Promise.resolve() },
        delete: function () { return Promise.resolve(true) },
      }
    },
    close: function () { return Promise.resolve() },
  }
  await registry.attachStorage({ open: function () { return Promise.resolve(fakeDomain) } })
  return registry
}

test('archive sends PATCH /session/{id} {archived:true}, verifies session.get and records archivedAt in the registry', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_arch', createdAt: 1000, stopReason: 'completed' }] })
  let archived = false
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.method === 'PATCH' && request.url === '/api/session/ses_arch') {
      archived = JSON.parse(request.body).archived === true
      return reply(response, 204)
    }
    if (request.method === 'GET' && request.url === '/api/session/ses_arch') {
      return reply(response, 200, { data: sessionBody('ses_arch', 'dsh subagent: fix tests', { archived: archived ? 4242 : undefined, created: 1000 }) })
    }
    return reply(response, 404, { error: 'not found' })
  })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2', action: 'archive', session: 'ses_arch' })
    assert.match(text, /^archived ses_arch on v2 \(PATCH accepted; session\.get confirms time\.archived\)/)
    const patch = fake.requests.filter(function (request) { return request.method === 'PATCH' })
    assert.equal(patch.length, 1)
    assert.equal(patch[0].url, '/api/session/ses_arch')
    assert.deepEqual(JSON.parse(patch[0].body), { archived: true }, 'the wire body must carry exactly the archive flag')
    assert.match(patch[0].headers.authorization, /^Basic /)
    const row = registry.get('v2', 'ses_arch')
    assert.equal(row.archivedAt, 4242, 'the registry stores the server archive timestamp for the sweep (scope D)')
    assert.equal(row.stopReason, 'completed')
  } finally {
    await fake.close()
  }
})

test('a non-delegated session is refused with a reason and no request is sent', async function () {
  resetOcClients()
  const registry = makeRegistry()
  const fake = await startServer(function (request, response) {
    return info(response)
  })
  try {
    const tool = archiveTool([makeServer(fake.url)], registry)
    const text = await tool.execute({ server: 'v2', action: 'archive', session: 'ses_handmade' })
    assert.match(text, /not a session this plugin created by delegation; only delegated sessions can be archived \(refusing, no request was sent\)/)
    assert.equal(fake.requests.length, 0, 'an unknown session must not produce any remote request (not even the probe)')
    // unarchive is held to the same rule.
    const restore = await tool.execute({ server: 'v2', action: 'unarchive', session: 'ses_handmade' })
    assert.match(restore, /only delegated sessions can be unarchived \(refusing, no request was sent\)/)
    assert.equal(fake.requests.length, 0)
  } finally {
    await fake.close()
  }
})

test('unarchive sends {archived:false} and clears the registry archive mark', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_back', createdAt: 1000, stopReason: 'completed', archivedAt: 4242 }] })
  let archived = true
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.method === 'PATCH' && request.url === '/api/session/ses_back') {
      archived = JSON.parse(request.body).archived === true
      return reply(response, 204)
    }
    if (request.method === 'GET' && request.url === '/api/session/ses_back') {
      return reply(response, 200, { data: sessionBody('ses_back', 'dsh subagent: restore me', { archived: archived ? 4242 : undefined }) })
    }
    return reply(response, 404, {})
  })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2', action: 'unarchive', session: 'ses_back' })
    assert.match(text, /^unarchived ses_back on v2 \(PATCH accepted; session\.get confirms no time\.archived\)/)
    const patch = fake.requests.filter(function (request) { return request.method === 'PATCH' })
    assert.equal(patch.length, 1)
    assert.deepEqual(JSON.parse(patch[0].body), { archived: false })
    assert.equal(registry.get('v2', 'ses_back').archivedAt, null)
  } finally {
    await fake.close()
  }
})

test('list shows at most 50 registry rows with title/createdAt/stopReason/archive state', async function () {
  resetOcClients()
  const rows = []
  // 2026-12-01 00:00 UTC + one minute per row, so the newest row is 01:04.
  const base = Date.UTC(2026, 11, 1, 0, 0, 0)
  for (let index = 0; index < 65; index += 1) {
    rows.push({ serverId: 'v2', sessionId: 'ses_' + String(index).padStart(3, '0'), createdAt: base + index * 60000, stopReason: index % 2 === 0 ? 'completed' : 'error' })
  }
  const registry = makeRegistry({ rows: rows })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) {
      // Both partitions answer; the first page carries every delegated session.
      const archivedOnly = request.url.indexOf('archived=true') >= 0
      const data = rows.map(function (row) {
        return sessionBody(row.sessionId, 'title ' + row.sessionId, { created: row.createdAt, archived: archivedOnly ? 7777 : undefined })
      })
      return reply(response, 200, { data: data, cursor: {} })
    }
    return reply(response, 404, {})
  })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2', action: 'list' })
    const lines = text.split('\n')
    assert.match(lines[0], /^delegated sessions · v2 · 50 shown \/ 65 registered \(in-memory registry\)/)
    const rowsOut = lines.filter(function (line) { return line.startsWith('- ses_') })
    assert.equal(rowsOut.length, 50, 'the list is capped at 50 rows')
    assert.match(rowsOut[0], /^- ses_064 · "title ses_064" · 2026-12-01 01:04 UTC · completed · archived$/, 'newest registry row first, with title/time/stopReason/archive state')
    assert.match(rowsOut[1], /^- ses_063 · "title ses_063" · 2026-12-01 01:03 UTC · error · archived$/, 'stopReason is the recorded settle reason')
    const archivedRows = rowsOut.filter(function (line) { return line.endsWith('archived') })
    assert.equal(archivedRows.length, 50, 'archived=true listing marks the sessions archived')
    assert.doesNotMatch(text, /message body|content|assistant/i, 'the digest never includes message bodies')
  } finally {
    await fake.close()
  }
})

test('a session= filter on an unregistered id reports "not delegated" instead of an empty list', async function () {
  resetOcClients()
  const registry = makeRegistry()
  const fake = await startServer(function (request, response) { return info(response) })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2', action: 'list', session: 'ses_handmade' })
    assert.match(text, /not a session this plugin created by delegation \(the registry only knows plugin-delegated sessions; no request was sent\)/)
    assert.equal(fake.requests.length, 0)
  } finally {
    await fake.close()
  }
})

test('a registry row whose session was deleted shows "missing on server" without failing the list', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [
    { serverId: 'v2', sessionId: 'ses_alive', createdAt: 1000, stopReason: 'completed' },
    { serverId: 'v2', sessionId: 'ses_gone', createdAt: 1001, stopReason: 'error' },
  ] })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) {
      if (request.url.indexOf('archived=true') >= 0) return reply(response, 200, { data: [], cursor: {} })
      return reply(response, 200, { data: [sessionBody('ses_alive', 'still here')], cursor: {} })
    }
    if (request.method === 'GET' && request.url === '/api/session/ses_gone') return reply(response, 404, { _tag: 'SessionNotFoundError', sessionID: 'ses_gone', message: 'Session not found: ses_gone' })
    return reply(response, 404, {})
  })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2', action: 'list' })
    assert.match(text, /- ses_alive · "still here" · .* · completed · active/)
    assert.match(text, /- ses_gone · "\(missing on server\)" · .* · error · archived=\?/)
  } finally {
    await fake.close()
  }
})

test('404 on PATCH names both possible causes and never claims a change; 401 names the credentials', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_404', createdAt: 1000, stopReason: 'completed' }] })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.method === 'PATCH') return reply(response, 404, { _tag: 'SessionNotFoundError', sessionID: 'ses_404', message: 'Session not found: ses_404' })
    return reply(response, 404, {})
  })
  try {
    const tool = archiveTool([makeServer(fake.url)], registry)
    const text = await tool.execute({ server: 'v2', action: 'archive', session: 'ses_404' })
    assert.match(text, /opencode_session_archive failed: HTTP 404 — either the session no longer exists/)
    assert.match(text, /session archiving requires OpenCode >= 2\.4/)
    assert.doesNotMatch(text, /archived ses_404 on v2/)
    assert.equal(registry.get('v2', 'ses_404').archivedAt, null, 'a failed PATCH does not mark the registry')
  } finally {
    await fake.close()
  }

  resetOcClients()
  const registry401 = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_401', createdAt: 1000, stopReason: 'completed' }] })
  const unauthorized = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    return reply(response, 401, { _tag: 'UnauthorizedError', message: 'Authentication required' })
  })
  try {
    const text = await archiveTool([makeServer(unauthorized.url)], registry401).execute({ server: 'v2', action: 'archive', session: 'ses_401' })
    assert.match(text, /opencode_session_archive failed: the server rejected the credentials \(HTTP 401\)/)
  } finally {
    await unauthorized.close()
  }
})

test('an unreachable server degrades the list to one note instead of fifty per-session retries', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [
    { serverId: 'v2', sessionId: 'ses_a', createdAt: 1000, stopReason: 'completed' },
    { serverId: 'v2', sessionId: 'ses_b', createdAt: 1001, stopReason: 'completed' },
  ] })
  let listRequests = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) { listRequests += 1; return reply(response, 500, { error: 'boom' }) }
    return reply(response, 404, {})
  })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2', action: 'list' })
    assert.match(text, /- ses_a · "\(state unknown\)" · .* · completed · archived=\?/)
    assert.match(text, /note: archived session list unavailable:/)
    assert.equal(listRequests, 2, 'both partitions are tried once; no per-session fallback after a full listing failure')
    assert.equal(text.split('\n').filter(function (line) { return line.indexOf('state unavailable') >= 0 }).length, 0)
  } finally {
    await fake.close()
  }
})

test('an omitted action defaults to list (read-only, no remote write)', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_list', createdAt: 1000, stopReason: 'completed' }] })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) return reply(response, 200, { data: [sessionBody('ses_list', 'listed')], cursor: {} })
    return reply(response, 404, {})
  })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2' })
    assert.match(text, /delegated sessions · v2 · 1 shown \/ 1 registered/)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 0)
  } finally {
    await fake.close()
  }
})

test('server= follows the shared resolver: unknown ids fail and several remotes need an explicit pick', async function () {
  resetOcClients()
  const registry = makeRegistry()
  const fake = await startServer(function (request, response) { return info(response) })
  try {
    const tool = archiveTool([makeServer(fake.url)], registry)
    assert.match(await tool.execute({ server: 'nope', action: 'list' }), /opencode_session_archive: unknown server nope \(configured: v2\)/)
    const two = makeToolHarness([
      { id: 'n100', url: 'http://127.0.0.1:1', password: 'x' },
      { id: 'e5', url: 'http://127.0.0.1:1', password: 'x' },
    ], { delegationRegistry: registry }).tool('opencode_session_archive')
    assert.match(await two.execute({ action: 'list' }), /server is required when several servers are configured \(configured: n100, e5\)/)
    assert.equal(fake.requests.length, 0, 'resolution failures never reach a remote')
  } finally {
    await fake.close()
  }
})

test('an unknown action and a missing session= are rejected before any request', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_act', createdAt: 1000 }] })
  const fake = await startServer(function (request, response) { return info(response) })
  try {
    const tool = archiveTool([makeServer(fake.url)], registry)
    assert.match(await tool.execute({ server: 'v2', action: 'delete' }), /action must be list, archive or unarchive/)
    assert.match(await tool.execute({ server: 'v2', action: 'archive' }), /session is required for action=archive/)
    assert.equal(fake.requests.length, 0)
  } finally {
    await fake.close()
  }
})
test('archiving a still-running delegation is refused by default and allowed only with force=true', async function () {
  resetOcClients()
  // recordStart alone leaves stopReason null: the run has not settled yet.
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_running', createdAt: 1000 }] })
  let archived = false
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.method === 'PATCH' && request.url === '/api/session/ses_running') {
      archived = JSON.parse(request.body).archived === true
      return reply(response, 204)
    }
    if (request.method === 'GET' && request.url === '/api/session/ses_running') {
      return reply(response, 200, { data: sessionBody('ses_running', 'live delegation', { archived: archived ? 4242 : undefined }) })
    }
    return reply(response, 404, {})
  })
  try {
    const tool = archiveTool([makeServer(fake.url)], registry)
    const refused = await tool.execute({ server: 'v2', action: 'archive', session: 'ses_running' })
    assert.match(refused, /is still running \(the delegation has not settled\); a running session must not be archived — refusing/)
    assert.match(refused, /force=true/)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 0,
      'a refused running archive must not send a PATCH')
    assert.equal(registry.get('v2', 'ses_running').archivedAt, null)

    const forced = await tool.execute({ server: 'v2', action: 'archive', session: 'ses_running', force: true })
    assert.match(forced, /^archived ses_running on v2 \(PATCH accepted; session\.get confirms time\.archived\) \[forced while the delegation was still running\]/)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 1)
    assert.equal(registry.get('v2', 'ses_running').archivedAt, 4242, 'the forced archive is still confirmed and recorded')
  } finally {
    await fake.close()
  }
})

test('settled delegations archive regardless of stopReason (completed / error / aborted)', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [
    { serverId: 'v2', sessionId: 'ses_done', createdAt: 1000, stopReason: 'completed' },
    { serverId: 'v2', sessionId: 'ses_failed', createdAt: 1001, stopReason: 'error' },
    { serverId: 'v2', sessionId: 'ses_aborted', createdAt: 1002, stopReason: 'aborted' },
  ] })
  const archivedIds = new Set()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    const match = /^\/api\/session\/([^/?]+)$/.exec(request.url)
    if (match === null) return reply(response, 404, {})
    const id = match[1]
    if (request.method === 'PATCH') {
      const body = JSON.parse(request.body)
      if (body.archived === true) archivedIds.add(id)
      else archivedIds.delete(id)
      return reply(response, 204)
    }
    if (request.method === 'GET') {
      return reply(response, 200, { data: sessionBody(id, 'settled delegation', { archived: archivedIds.has(id) ? 4242 : undefined }) })
    }
    return reply(response, 404, {})
  })
  try {
    const tool = archiveTool([makeServer(fake.url)], registry)
    for (const id of ['ses_done', 'ses_failed', 'ses_aborted']) {
      const text = await tool.execute({ server: 'v2', action: 'archive', session: id })
      assert.match(text, new RegExp('^archived ' + id + ' on v2 .*confirms time\\.archived'))
    }
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 3, 'every settled stopReason is archivable')
  } finally {
    await fake.close()
  }
})

test('PATCH accepted but session.get 404 records archiveHandledAt only (never archivedAt)', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_vanished', createdAt: 1000, stopReason: 'completed' }] })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.method === 'PATCH') return reply(response, 204)
    if (request.method === 'GET') return reply(response, 404, { _tag: 'SessionNotFoundError', sessionID: 'ses_vanished', message: 'Session not found: ses_vanished' })
    return reply(response, 404, {})
  })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2', action: 'archive', session: 'ses_vanished' })
    assert.match(text, /session\.get returned 404 — archiveHandledAt recorded, archivedAt not written/)
    const row = registry.get('v2', 'ses_vanished')
    assert.equal(row.archivedAt, null, 'a PATCH accepted against a vanished session must never claim it was archived')
    assert.equal(typeof row.archiveHandledAt, 'number', 'the durable handled marker retires the row from retries')
  } finally {
    await fake.close()
  }
})

test('an unconfirmed session.get after the PATCH records retry bookkeeping, never a permanent marker', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_unconfirmed', createdAt: 1000, stopReason: 'completed' }] })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.method === 'PATCH') return reply(response, 204)
    if (request.method === 'GET') return reply(response, 500, { error: 'confirmation read failed' })
    return reply(response, 404, {})
  })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2', action: 'archive', session: 'ses_unconfirmed' })
    assert.match(text, /PATCH accepted; state not verified: .*retry bookkeeping recorded, archivedAt not written/)
    const row = registry.get('v2', 'ses_unconfirmed')
    assert.equal(row.archivedAt, null, 'an unconfirmed write must not be recorded as archived')
    assert.equal(row.archiveHandledAt, null, 'no permanent handled marker either: the server may be fixed later')
    assert.equal(typeof row.lastArchiveAttemptAt, 'number', 'the sweep retry bookkeeping mirrors markArchiveFailure')
    assert.equal(row.archiveFailures, 1)
  } finally {
    await fake.close()
  }
})

test('an unconfirmed unarchive leaves the registry untouched instead of claiming success', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_restore', createdAt: 1000, stopReason: 'completed', archivedAt: 4242 }] })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.method === 'PATCH') return reply(response, 204)
    if (request.method === 'GET') return reply(response, 500, { error: 'read failed' })
    return reply(response, 404, {})
  })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2', action: 'unarchive', session: 'ses_restore' })
    assert.match(text, /PATCH accepted; state not verified: .*registry not updated/)
    assert.equal(registry.get('v2', 'ses_restore').archivedAt, 4242, 'the previous archive mark stays authoritative until a read confirms the restore')
  } finally {
    await fake.close()
  }
})

test('list follows cursor pages per partition, so an older delegation is no longer hidden by one 500-row page', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_old', createdAt: 1000, stopReason: 'completed' }] })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('archived') === 'true') return reply(response, 200, { data: [], cursor: {} })
      const cursor = url.searchParams.get('cursor')
      if (cursor === null) {
        const fillers = []
        for (let index = 0; index < 500; index += 1) fillers.push(sessionBody('ses_filler_' + index, 'filler ' + index))
        return reply(response, 200, { data: fillers, cursor: { next: 'page-2' } })
      }
      return reply(response, 200, { data: [sessionBody('ses_old', 'older delegation')], cursor: {} })
    }
    return reply(response, 404, {})
  })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2', action: 'list' })
    assert.match(text, /- ses_old · "older delegation" · .* · completed · active/, 'the second cursor page resolves the older delegation')
    assert.equal(fake.requests.filter(function (request) { return request.url.indexOf('cursor=page-2') >= 0 }).length, 1)
    const activeUrls = fake.requests.filter(function (request) {
      return request.url.indexOf('archived=true') < 0 && request.url.indexOf('archived=false') >= 0
    }).map(function (request) { return request.url })
    assert.ok(activeUrls.length >= 2, 'more than one page of the active partition was read')
    assert.match(activeUrls[0], /order=desc/, 'newest-first ordering is pinned so the page walk is deterministic')
  } finally {
    await fake.close()
  }
})

test('a capped partition reports truncation instead of silently mislabelling older rows', async function () {
  resetOcClients()
  let pageCount = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) {
      pageCount += 1
      const page = []
      for (let index = 0; index < 500; index += 1) page.push(sessionBody('ses_page_' + pageCount + '_' + index, 'page'))
      // A server that always hands out a next cursor would make an unbounded
      // walk; the cap must stop it and say so.
      return reply(response, 200, { data: page, cursor: { next: 'cursor-' + (pageCount + 1) } })
    }
    // Declared 404 (the shape OpenCode sends); a bare 404 body loses its status
    // in the generated client and would be reported as "state unavailable".
    return reply(response, 404, { _tag: 'SessionNotFoundError', message: 'Session not found' })
  })
  try {
    const result = await collectSessionArchiveStates(makeServer(fake.url), ['ses_unlisted'])
    assert.ok(pageCount <= 2 * LIST_MAX_PAGES, 'the walk is bounded to the documented page cap: ' + pageCount + ' pages')
    assert.equal(result.notes.filter(function (note) { return /session list truncated after 1500 rows/.test(note) }).length, 2,
      'both partitions report the truncation: ' + JSON.stringify(result.notes))
    assert.equal(result.states.get('ses_unlisted').found, false, 'an id the lists did not return still falls back to session.get (404 here)')
  } finally {
    await fake.close()
  }
})

/**
 * One clamped, offset-paged `/api/session` reply.
 *
 * `cursorValue` is the request's `cursor` query (null/undefined for page 1).
 */
function clampedReply(response, cursorValue, total, pageSize, options) {
  const opts = options === undefined || options === null ? {} : options
  const prefix = typeof opts.prefix === 'string' ? opts.prefix : 'ses_'
  const start = typeof cursorValue === 'string' && cursorValue !== '' ? Number(cursorValue.slice('offset-'.length)) : 0
  const count = Math.max(0, Math.min(total, start + pageSize) - start)
  const data = []
  for (let index = 0; index < count; index += 1) data.push(sessionBody(prefix + (start + index), 'session ' + (start + index)))
  const end = start + data.length
  const next = end < total ? 'offset-' + end : (opts.phantom === true ? 'offset-' + end : null)
  return reply(response, 200, { data: data, cursor: { next: next } })
}

test('a server that clamps limit=500 to 200 is walked per archive partition instead of silently ending at 200', async function () {
  // The pre-tail P1, archive-partition half: `data.length < limit` was treated
  // as "the partition ended", so a 200-row clamp on a busy server silently hid
  // every archived delegation older than row 200 (and the truncated-board
  // correction scan stayed short).
  resetPhantomCursorCapability()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('archived') !== 'true') return reply(response, 200, { data: [], cursor: {} })
      return clampedReply(response, url.searchParams.get('cursor'), 450, 200)
    }
    return reply(response, 404, {})
  })
  try {
    const server = makeServer(fake.url)
    const partition = await listSessionPartition(server, true)
    assert.equal(partition.rows.length, 450, 'every archived row behind the clamped short page is aggregated')
    assert.equal(partition.truncated, false, 'a partition walked to its end is complete')
    assert.equal(partition.pages, 3, '200-row pages: 3 requests reach the real end')
    const ids = partition.rows.map(function (row) { return row.id })
    assert.equal(ids[0], 'ses_0')
    assert.equal(ids[449], 'ses_449', 'row 201+ is no longer lost')
    assert.equal(new Set(ids).size, 450, 'no duplicates across the clamped pages')
    const archivedUrls = fake.requests.filter(function (entry) {
      return entry.url.startsWith('/api/session?') && entry.url.indexOf('archived=true') >= 0
    }).map(function (entry) { return entry.url })
    assert.equal(archivedUrls.length, 3, 'the walk follows the short page with a cursor: ' + JSON.stringify(archivedUrls))
    for (const url of archivedUrls) assert.match(url, /limit=500/, 'the probe repeats the requested page size: ' + url)
  } finally {
    await fake.close()
  }
})

test('a clamped archive partition beyond the page cap reports truncated instead of hiding the tail', async function () {
  resetPhantomCursorCapability()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('archived') !== 'true') return reply(response, 200, { data: [], cursor: {} })
      return clampedReply(response, url.searchParams.get('cursor'), 5000, 200)
    }
    return reply(response, 404, {})
  })
  try {
    const result = await collectArchivedSessionIds(makeServer(fake.url), { maxPages: 2 })
    assert.equal(result.ids.length, 400, 'two clamped pages are aggregated, not just the first 200')
    assert.equal(result.truncated, true, 'a cap reached with a cursor left is reported')
    assert.equal(result.pages, 2)
  } finally {
    await fake.close()
  }
})

test('a phantom short-page cursor is probed once for the archive partition too, then cached', async function () {
  // n100 shape, archived partition: 479 rows + a non-empty cursor on an
  // exhausted listing. The board already probes/caches this; the archive walk
  // must share the capability, not pay a probe on every list.
  resetPhantomCursorCapability()
  let requests = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) {
      requests += 1
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('archived') !== 'true') return reply(response, 200, { data: [], cursor: {} })
      return clampedReply(response, url.searchParams.get('cursor'), 479, 479, { phantom: true })
    }
    return reply(response, 404, {})
  })
  try {
    const server = makeServer(fake.url)
    const first = await collectArchivedSessionIds(server)
    assert.equal(first.ids.length, 479)
    assert.equal(first.truncated, false, 'the empty probe page confirms the partition ended')
    assert.equal(first.pages, 2, 'first call: page 1 + the probe')
    assert.equal(serverPhantomCursor(server), true, 'the conclusive probe remembered the phantom cursor')

    // A fresh server object shares the id+url capability key but not a snapshot.
    const second = await collectArchivedSessionIds(makeServer(fake.url))
    assert.equal(second.ids.length, 479)
    assert.equal(second.truncated, false)
    assert.equal(second.pages, 1, 'cached phantom cursor: one request, no probe')
    assert.equal(requests, 3, 'the probe is paid only once inside the TTL')
  } finally {
    await fake.close()
  }
})

test('a failed archive probe page rejects the walk and records no phantom capability', async function () {
  resetPhantomCursorCapability()
  let failProbe = true
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('archived') !== 'true') return reply(response, 200, { data: [], cursor: {} })
      if (url.searchParams.get('cursor') !== null) {
        if (failProbe === true) return reply(response, 500, { error: 'probe failed' })
        return reply(response, 200, { data: [], cursor: { next: null } })
      }
      return reply(response, 200, { data: [sessionBody('ses_arch_a', 'archived a')], cursor: { next: 'archived-2' } })
    }
    return reply(response, 404, {})
  })
  try {
    const server = makeServer(fake.url)
    await assert.rejects(collectArchivedSessionIds(server), 'a failed probe must reject the whole walk')
    assert.equal(serverPhantomCursor(server), false, 'no capability is recorded from a failed probe')

    failProbe = false
    const recovered = await collectArchivedSessionIds(server)
    assert.equal(recovered.ids.length, 1)
    assert.equal(recovered.pages, 2, 'the next walk probes again instead of trusting a partial page')
  } finally {
    await fake.close()
  }
})

test('on a strict proxy the archive list marks state unknown and explains it, instead of calling sessions active', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [
    { serverId: 'v2', sessionId: 'ses_strict_active', createdAt: 1000, stopReason: 'completed' },
    { serverId: 'v2', sessionId: 'ses_strict_archived', createdAt: 1001, stopReason: 'error' },
  ] })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('archived') !== null) {
        return reply(response, 400, { error: 'unknown query parameter: archived' })
      }
      // A strict proxy: the stripped retry returns the unfiltered 2.2.1 shape.
      return reply(response, 200, {
        data: [
          sessionBody('ses_strict_active', 'active delegation'),
          sessionBody('ses_strict_archived', 'archived delegation'),
        ],
        cursor: {},
      })
    }
    return reply(response, 404, {})
  })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2', action: 'list' })
    assert.match(text, /- ses_strict_active · "active delegation" · .* · completed · archived=unknown/)
    assert.match(text, /- ses_strict_archived · "archived delegation" · .* · error · archived=unknown/)
    assert.doesNotMatch(text, /· active$/, 'an unfilterable listing must never label a row active')
    assert.match(text, /note: archived filter unsupported by this server .*unknown, not active/)
    const listRequests = fake.requests.filter(function (request) { return request.url.startsWith('/api/session?') })
    assert.equal(listRequests.length, 2, 'the active walk probes once (400 + stripped retry); the archived partition is skipped')
    assert.match(listRequests[0].url, /archived=false/)
    assert.equal(listRequests[1].url.indexOf('archived=') < 0, true, listRequests[1].url)
  } finally {
    await fake.close()
  }
})

test('a settled delegation whose remote is still running is refused by default and allowed with force=true', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_continued', createdAt: 1000, stopReason: 'completed' }] })
  let archived = false
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.method === 'PATCH' && request.url === '/api/session/ses_continued') {
      archived = JSON.parse(request.body).archived === true
      return reply(response, 204)
    }
    if (request.method === 'GET' && request.url === '/api/session/ses_continued') {
      // time.busy > time.idle: a turn was started after the last settle.
      return reply(response, 200, {
        data: { id: 'ses_continued', title: 'continued delegation', time: { created: 1000, busy: 2000, idle: 1500, archived: archived ? 4242 : undefined } },
      })
    }
    return reply(response, 404, {})
  })
  try {
    const tool = archiveTool([makeServer(fake.url)], registry)
    const refused = await tool.execute({ server: 'v2', action: 'archive', session: 'ses_continued' })
    assert.match(refused, /is still running on the remote \(the delegation settled, but session\.get \(time\.busy > time\.idle\) reports it busy\)/)
    assert.match(refused, /refusing \(pass force=true to archive anyway\)/)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 0,
      'a live remote must not be patched without force')
    assert.equal(registry.get('v2', 'ses_continued').archivedAt, null)

    const forced = await tool.execute({ server: 'v2', action: 'archive', session: 'ses_continued', force: true })
    assert.match(forced, /^archived ses_continued on v2 \(PATCH accepted; session\.get confirms time\.archived\)/)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 1)
    assert.equal(registry.get('v2', 'ses_continued').archivedAt, 4242)
  } finally {
    await fake.close()
  }
})

test('a fresh board observation row marks a settled delegation running without any remote request', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_obs', createdAt: 1000, stopReason: 'completed' }] })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    return reply(response, 404, {})
  })
  try {
    const observation = {
      rows: function () { return [{ sessionId: 'ses_obs', status: 'running', stale: false }] },
    }
    const tool = makeToolHarness([makeServer(fake.url)], { delegationRegistry: registry, board: { observation: observation } }).tool('opencode_session_archive')
    const refused = await tool.execute({ server: 'v2', action: 'archive', session: 'ses_obs' })
    assert.match(refused, /is still running on the remote .*the board observation reports it busy/)
    assert.equal(fake.requests.length, 0, 'a fresh observation row answers the liveness question for free')
    assert.equal(registry.get('v2', 'ses_obs').archivedAt, null)
  } finally {
    await fake.close()
  }
})

test('when the live state cannot be read, archive keeps the documented ledger-only behaviour', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_nolive', createdAt: 1000, stopReason: 'completed' }] })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.method === 'PATCH') return reply(response, 204)
    if (request.method === 'GET') return reply(response, 500, { error: 'live state unavailable' })
    return reply(response, 404, {})
  })
  try {
    const text = await archiveTool([makeServer(fake.url)], registry).execute({ server: 'v2', action: 'archive', session: 'ses_nolive' })
    assert.match(text, /PATCH accepted; state not verified: .*retry bookkeeping recorded/)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 1,
      'an unreadable live state must not turn into a refusal (ledger-only fallback is documented)')
  } finally {
    await fake.close()
  }
})

test('a confirmed archive/unarchive invalidates both cached listings so the default view refreshes immediately', async function () {
  resetOcClients()
  const registry = makeRegistry({ rows: [{ serverId: 'v2', sessionId: 'ses_refresh', createdAt: 1000, stopReason: 'completed' }] })
  let archived = false
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.method === 'PATCH' && request.url === '/api/session/ses_refresh') {
      archived = JSON.parse(request.body).archived === true
      return reply(response, 204)
    }
    if (request.method === 'GET' && request.url === '/api/session/ses_refresh') {
      return reply(response, 200, { data: sessionBody('ses_refresh', 'refresh me', { archived: archived ? 4242 : undefined }) })
    }
    return reply(response, 404, {})
  })
  try {
    const server = makeServer(fake.url)
    const tool = archiveTool([server], registry)
    const before = typeof server.snapshotEpoch === 'number' ? server.snapshotEpoch : 0
    await tool.execute({ server: 'v2', action: 'archive', session: 'ses_refresh' })
    assert.equal(server.snapshotEpoch, before + 1, 'archive must bump the snapshot epoch')
    assert.equal(server.snapshot, undefined, 'the include-archived slot is dropped')
    assert.equal(server.visibleSnapshot, undefined, 'the visible slot is dropped too (shared helper semantics)')

    server.snapshot = { at: Date.now(), value: {} }
    server.visibleSnapshot = { at: Date.now(), value: {} }
    await tool.execute({ server: 'v2', action: 'unarchive', session: 'ses_refresh' })
    assert.equal(server.snapshotEpoch, before + 2, 'unarchive bumps the epoch as well')
    assert.equal(server.snapshot, undefined)
    assert.equal(server.visibleSnapshot, undefined)
  } finally {
    await fake.close()
  }
})

test('the truncated-listing archived scan stops paging when the caller aborts', async function () {
  resetOcClients()
  const controller = new AbortController()
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) {
      const url = new URL(request.url, 'http://localhost')
      if (url.searchParams.get('archived') === 'true') {
        // Abort as soon as the first page arrives: the walk must not ask for a
        // second page (two pages would be the un-aborted default).
        controller.abort()
        const page = []
        for (let index = 0; index < 500; index += 1) page.push(sessionBody('ses_arch_' + index, 'archived'))
        return reply(response, 200, { data: page, cursor: { next: 'page-2' } })
      }
      return reply(response, 200, { data: [], cursor: {} })
    }
    return reply(response, 404, {})
  })
  try {
    const server = makeServer(fake.url)
    await assert.rejects(collectArchivedSessionIds(server, { signal: controller.signal }), function (error) {
      assert.equal(error.code, 'opencode.aborted')
      return true
    })
    const archivedRequests = fake.requests.filter(function (request) {
      return request.url.startsWith('/api/session?') && request.url.indexOf('archived=true') >= 0
    })
    assert.equal(archivedRequests.length, 1, 'the abort stopped the two-page walk after the first page')

    // An already-aborted signal must not buy a single request.
    const before = fake.requests.length
    const pre = new AbortController()
    pre.abort()
    await assert.rejects(collectArchivedSessionIds(server, { signal: pre.signal }))
    assert.equal(fake.requests.length, before, 'no request after the caller already went away')
  } finally {
    await fake.close()
  }
})

const ORPHAN_HOUR = 60 * 60 * 1000

test('an orphan row (process died before settling) is listed as aborted (stale) and archived without force', async function () {
  // P2-3: `recordStart` is the only writer of `stopReason`, so a stored row with
  // `stopReason:null` means the process died mid-run. It used to read "running"
  // forever: the sweep only touches completed rows and a manual archive was
  // refused unless `force=true`.
  resetOcClients()
  const now = Date.now()
  const registry = await loadedRegistry([
    ['k1', { serverId: 'v2', sessionId: 'ses_orphan', createdAt: now - 25 * ORPHAN_HOUR, stopReason: null, settledAt: null, archivedAt: null }],
  ], { now: function () { return now } })
  let archived = false
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.url.startsWith('/api/session?')) {
      if (request.url.indexOf('archived=true') >= 0) return reply(response, 200, { data: [], cursor: {} })
      return reply(response, 200, { data: [sessionBody('ses_orphan', 'orphaned delegation')], cursor: {} })
    }
    if (request.method === 'PATCH' && request.url === '/api/session/ses_orphan') {
      archived = true
      return reply(response, 204)
    }
    if (request.method === 'GET' && request.url === '/api/session/ses_orphan') {
      return reply(response, 200, { data: sessionBody('ses_orphan', 'orphaned delegation', { archived: archived ? 4242 : undefined }) })
    }
    return reply(response, 404, {})
  })
  try {
    const tool = archiveTool([makeServer(fake.url)], registry)
    const listed = await tool.execute({ server: 'v2', action: 'list' })
    assert.match(listed, /- ses_orphan · "orphaned delegation" · .* · aborted \(stale\) · active/)

    // No `force`: the ledger no longer claims the delegation is running.
    const text = await tool.execute({ server: 'v2', action: 'archive', session: 'ses_orphan' })
    assert.match(text, /^archived ses_orphan on v2 \(PATCH accepted; session\.get confirms time\.archived\)/)
    assert.doesNotMatch(text, /still running/)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 1)
    assert.equal(registry.get('v2', 'ses_orphan').archivedAt, 4242)
  } finally {
    await fake.close()
  }
})

test('a stale orphan whose live state cannot be read needs force=true (never hides a possibly-active session)', async function () {
  // A stale row's ledger says "aborted", but that is history: the remote session
  // could have been continued since. If the liveness read fails we cannot prove it
  // is idle, so the archive is refused unless the caller explicitly forces it.
  resetOcClients()
  const now = Date.now()
  const registry = await loadedRegistry([
    ['k1', { serverId: 'v2', sessionId: 'ses_orphan_live', createdAt: now - 25 * ORPHAN_HOUR, stopReason: null, settledAt: null, archivedAt: null }],
  ], { now: function () { return now } })
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.method === 'PATCH') return reply(response, 204)
    return reply(response, 500, { error: 'liveness read failed' })
  })
  try {
    const tool = archiveTool([makeServer(fake.url)], registry)
    const refused = await tool.execute({ server: 'v2', action: 'archive', session: 'ses_orphan_live' })
    assert.match(refused, /is a stale orphan \(its owning process died before settling\) and its live state could not be read/)
    assert.match(refused, /pass force=true to archive anyway/)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 0, 'no PATCH before the live state is known')
    const forced = await tool.execute({ server: 'v2', action: 'archive', session: 'ses_orphan_live', force: true })
    assert.match(forced, /PATCH accepted; state not verified/)
    assert.equal(fake.requests.filter(function (request) { return request.method === 'PATCH' }).length, 1, 'force=true is the explicit override')
  } finally {
    await fake.close()
  }
})

test('a malformed failure with no status/_tag recovers its HTTP class from the message (P2-8)', function () {
  // A bare 404 / non-JSON 401 can reach the archive tool without `status` or a
  // declared `_tag`: e.g. an error rebuilt by a wrapper, or an SDK bare-status
  // message. The message is the only remaining evidence.
  assert.equal(archiveFailureInfo(new Error('opencode: v2 request failed: UnexpectedStatus: 404')).kind, 'not-found')
  assert.equal(archiveFailureInfo(new Error('opencode: live request failed: UnexpectedStatus: 404')).status, 404)
  assert.equal(archiveFailureInfo(new Error('opencode: v2 request failed: HTTP 401 Unauthorized')).kind, 'auth')
  assert.equal(archiveFailureInfo(new Error('HTTP 403 from the proxy in front of v2')).kind, 'auth')
  assert.equal(archiveFailureInfo(new Error('UnexpectedStatus: 501')).kind, 'unsupported')
  assert.equal(archiveFailureInfo(new Error('boom')).kind, 'unknown', 'an unrelated message is still unknown')
  // The fallback is deliberately narrow: prose/wrapper text that merely mentions
  // a status number must NOT pause a whole server in the sweep.
  assert.equal(archiveFailureInfo(new Error('wrapper: batch finished; the report lists status 500 for 3 rows')).kind, 'unknown')
  assert.equal(archiveFailureInfo(new Error('status 401 rows were skipped by the caller')).kind, 'unknown')
  assert.equal(archiveFailureInfo(new Error('UnexpectedStatus detail: 404 without colon form')).kind, 'unknown')
  // The normal declared-error path is unchanged and always wins.
  assert.equal(archiveFailureInfo({ _tag: 'SessionNotFoundError', message: 'HTTP 500 in prose' }).kind, 'not-found')
  assert.equal(archiveFailureInfo({ _tag: 'UnauthorizedError' }).kind, 'auth')
  // The startup probe short circuit: `v1_unsupported` has no status; its reason
  // (or the server's cached probe) identifies a credential failure.
  assert.equal(archiveFailureInfo({ code: 'opencode.v1_unsupported', reason: 'unauthorized' }).kind, 'auth')
  assert.equal(archiveFailureInfo({ code: 'opencode.v1_unsupported', reason: 'forbidden' }).status, 403)
  assert.equal(archiveFailureInfo({ code: 'opencode.v1_unsupported' }, { versionProbe: { reason: 'unauthorized' } }).kind, 'auth')
  // `error.reason` missing → fall back to the server's cached probe reason.
  assert.equal(archiveFailureInfo({ code: 'opencode.v1_unsupported' }, { versionProbe: { reason: 'forbidden' } }).kind, 'auth')
  assert.equal(archiveFailureInfo({ code: 'opencode.v1_unsupported' }, { versionProbe: { reason: 'forbidden' } }).status, 403)
  // Neither reason nor probe cache: still a server-wide "unsupported", never a
  // per-row unknown (the server is definitively not a usable v2 target).
  assert.equal(archiveFailureInfo({ code: 'opencode.v1_unsupported' }).kind, 'unsupported')
  assert.equal(archiveFailureInfo({ code: 'opencode.v1_unsupported', reason: 'version-1' }).kind, 'unsupported')
})

test('a successful archive/unarchive clears the archived-partition caches too (P2-7)', async function () {
  resetOcClients()
  const server = makeServer('http://127.0.0.1:1')
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return info(response)
    if (request.method === 'PATCH') return reply(response, 204)
    return reply(response, 404, {})
  })
  server.url = fake.url
  server.snapshot = { at: 1, value: { projects: [] } }
  server.visibleSnapshot = { at: 1, value: { projects: [] } }
  server.archivedCache = { at: 1, value: { supported: true, count: 3 } }
  server.archivedScanAt = Date.now()
  server.archivedScanIds = ['ses_old']
  const epoch = server.snapshotEpoch === undefined ? 0 : server.snapshotEpoch
  try {
    await setSessionArchived(server, 'ses_arch', true)
    assert.equal(server.snapshot, undefined, 'the include-archived listing is dropped')
    assert.equal(server.visibleSnapshot, undefined, 'the default-visible listing is dropped')
    assert.equal(server.snapshotEpoch, epoch + 1)
    assert.equal(server.archivedCache, undefined, 'the 300 s archive count cannot keep lying after an archive')
    assert.equal(server.archivedScanAt, undefined, 'the 60 s truncated-board correction scan is re-armed')
    assert.equal(server.archivedScanIds, undefined)
  } finally {
    await fake.close()
  }
})

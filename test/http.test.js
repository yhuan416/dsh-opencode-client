/**
 * Transport-layer tests for lib/http.js: v1/v2 routing, API version probing,
 * Basic auth, and loud failures (401, HTML/SPA, non-JSON, HTTP/network errors).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { apiPath, describeApiVersion, ensureApiVersion, OpenCodeError, opencodeRequest, readJsonBody, resetApiVersion } from '../lib/http.js'
import { normalizeApiVersion, normalizeServers } from '../lib/config.js'
import { withInvalidBody } from '../lib/routes.js'

const BASIC = 'Basic ' + Buffer.from('opencode:secret').toString('base64')

/** Start a local fake OpenCode server and record every request it receives. */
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
        close: function () {
          return new Promise(function (done) {
            server.closeAllConnections()
            server.close(function () { done() })
          })
        },
      })
    })
  })
}

function reply(response, status, value, contentType) {
  const body = typeof value === 'string' ? value : JSON.stringify(value)
  response.writeHead(status, { 'content-type': contentType === undefined ? 'application/json' : contentType })
  response.end(body)
}

function replyJson(response, status, value) {
  reply(response, status, value, 'application/json')
}

function makeServer(input) {
  const servers = normalizeServers([input])
  assert.equal(servers.length, 1)
  return servers[0]
}

function rejectWith(promise, expected) {
  return assert.rejects(promise, function (error) {
    assert.ok(error instanceof OpenCodeError, 'expected OpenCodeError, got ' + String(error))
    assert.equal(error.code, expected.code)
    assert.equal(error.name, 'OpenCodeError')
    if (expected.status !== undefined) assert.equal(error.status, expected.status)
    if (expected.serverId !== undefined) assert.equal(error.serverId, expected.serverId)
    if (expected.messageMatch !== undefined) assert.match(error.message, expected.messageMatch)
    return true
  })
}

test('apiPath always targets the v2 /api surface', function () {
  assert.equal(apiPath('2', '/session'), '/api/session')
  assert.equal(apiPath('2', '/session/ses_1/message?limit=2'), '/api/session/ses_1/message?limit=2')
  assert.equal(apiPath('2', '/api/reference'), '/api/reference')
  assert.equal(apiPath('2', '/api'), '/api')
  assert.equal(apiPath('1', '/session'), '/api/session', 'v1 is no longer routed')
})

test('normalizeApiVersion only keeps auto/2; v1 config falls back to auto', function () {
  assert.equal(normalizeApiVersion(undefined), 'auto')
  assert.equal(normalizeApiVersion('auto'), 'auto')
  assert.equal(normalizeApiVersion('1'), 'auto')
  assert.equal(normalizeApiVersion(1), 'auto')
  assert.equal(normalizeApiVersion('2'), '2')
  assert.equal(normalizeApiVersion(2), '2')
  assert.equal(normalizeApiVersion('v2'), 'auto')
})

test('auto mode detects v2, prefixes /api and sends Basic auth', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      replyJson(response, 200, { version: '2.3.0', pid: 42, urls: [], paths: { tmp: '/tmp' } })
      return
    }
    if (request.url === '/api/session?limit=1') {
      replyJson(response, 200, { data: [], cursor: { previous: null, next: null } })
      return
    }
    replyJson(response, 404, { _tag: 'NotFoundError' })
  })
  try {
    const server = makeServer({ id: 'v2', url: fake.url, password: 'secret' })
    const result = await opencodeRequest(server, '/session?limit=1')
    assert.equal(result.status, 200)
    assert.deepEqual(result.value, { data: [], cursor: { previous: null, next: null } })
    assert.equal(server.versionProbe.version, '2')
    assert.equal(server.versionProbe.reason, 'probe-ok')
    assert.equal(server.versionProbe.detail, '2.3.0')
    assert.equal(server.detectedVersion, '2')
    assert.equal(fake.requests[0].url, '/api/info')
    const sessionRequest = fake.requests.find(function (entry) { return entry.url === '/api/session?limit=1' })
    assert.ok(sessionRequest !== undefined)
    assert.equal(sessionRequest.headers.authorization, BASIC)
    // The probe result is cached: a second call makes no additional /api/info request.
    await opencodeRequest(server, '/session?limit=1')
    assert.equal(fake.requests.filter(function (entry) { return entry.url === '/api/info' }).length, 1)
  } finally {
    await fake.close()
  }
})

test('a probe answered 404 is a transport failure, not a cached v1 decision', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info' || request.url === '/global/health') {
      replyJson(response, 404, { _tag: 'NotFoundError' })
      return
    }
    replyJson(response, 404, { _tag: 'NotFoundError' })
  })
  try {
    const server = makeServer({ id: 'no-api', url: fake.url, password: 'secret' })
    await rejectWith(opencodeRequest(server, '/api/session'), {
      code: 'opencode.probe_http',
      status: 404,
      serverId: 'no-api',
      messageMatch: /HTTP 404/,
    })
    // A gateway 404 (wrong url, proxy, server still starting) must not be
    // remembered as 'this server is v1': that pinned the whole server until a
    // restart, and the SSE layer went straight to its terminal state. The v1
    // health fallback is asked once, then the diagnosis stays transient.
    assert.equal(server.versionProbe, undefined)
    assert.equal(server.detectedVersion, undefined)
    assert.equal(fake.requests.filter(function (entry) { return entry.url === '/api/info' }).length, 1)
    assert.equal(fake.requests.filter(function (entry) { return entry.url === '/global/health' }).length, 1)

    resetApiVersion(server)
    await assert.rejects(opencodeRequest(server, '/api/session'), function (error) {
      assert.equal(error.code, 'opencode.probe_http')
      return true
    })
    assert.equal(fake.requests.filter(function (entry) { return entry.url === '/api/info' }).length, 2, 'a reset forces a fresh probe')
  } finally {
    await fake.close()
  }
})

test('a v1 server is still detected through its /global/health fallback', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      replyJson(response, 404, { _tag: 'NotFoundError' })
      return
    }
    if (request.url === '/global/health') {
      replyJson(response, 200, { healthy: true, version: '1.18.10' })
      return
    }
    replyJson(response, 404, {})
  })
  try {
    const server = makeServer({ id: 'legacy', url: fake.url, password: 'secret' })
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '1')
    assert.equal(info.reason, 'version-1')
    assert.equal(info.detail, '1.18.10')
    await rejectWith(opencodeRequest(server, '/api/session'), {
      code: 'opencode.v1_unsupported',
      messageMatch: /OpenCode v1/,
    })
  } finally {
    await fake.close()
  }
})

test('a probe answered 403 is a credentials problem, not a transient outage', async function () {
  const fake = await startServer(function (request, response) {
    replyJson(response, 403, { _tag: 'ForbiddenError' })
  })
  try {
    const server = makeServer({ id: 'forbidden', url: fake.url, password: 'wrong' })
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '1')
    assert.equal(info.reason, 'forbidden')
    await rejectWith(opencodeRequest(server, '/api/session'), {
      code: 'opencode.v1_unsupported',
      messageMatch: /HTTP 403/,
    })
    assert.equal(fake.requests.length, 1, 'a definitive 403 is not retried')
  } finally {
    await fake.close()
  }
})

test('a transient probe failure is cached briefly, then re-probed', async function () {
  let probes = 0
  const fake = await startServer(function (request, response) {
    probes += 1
    replyJson(response, 503, { _tag: 'UnavailableError' })
  })
  try {
    const server = makeServer({ id: 'flaky', url: fake.url, password: 'secret' })
    await assert.rejects(ensureApiVersion(server, { transientTtlMs: 40 }), function (error) {
      assert.equal(error.code, 'opencode.probe_http')
      return true
    })
    assert.equal(probes, 1)
    // Cached failure: the burst does not pay the probe again ...
    await assert.rejects(ensureApiVersion(server), function (error) {
      assert.equal(error.code, 'opencode.probe_http')
      return true
    })
    assert.equal(probes, 1)
    // The SSE loop opts out: its own backoff must see a recovery immediately.
    await assert.rejects(ensureApiVersion(server, { ignoreTransientCache: true, transientTtlMs: 40 }), function (error) {
      assert.equal(error.code, 'opencode.probe_http')
      return true
    })
    assert.equal(probes, 2)
    // ... and the TTL expires, so the server is picked up without a reload.
    await new Promise(function (resolve) { setTimeout(resolve, 60) })
    await assert.rejects(ensureApiVersion(server, { transientTtlMs: 40 }), function (error) {
      assert.equal(error.code, 'opencode.probe_http')
      return true
    })
    assert.equal(probes, 3)
    resetApiVersion(server)
    await assert.rejects(ensureApiVersion(server), function () { return true })
    assert.equal(probes, 4, 'manual reset clears the transient cache too')
  } finally {
    await fake.close()
  }
})

test('a 401 probe is reported as v1 unsupported, not retried as v1', async function () {
  const fake = await startServer(function (request, response) {
    replyJson(response, 401, { _tag: 'UnauthorizedError', message: 'Authentication required' })
  })
  try {
    const server = makeServer({ id: 'v1-401', url: fake.url, password: 'wrong' })
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '1')
    assert.equal(info.reason, 'unauthorized')
    assert.equal(info.status, 401)
    await rejectWith(opencodeRequest(server, '/session'), { code: 'opencode.v1_unsupported', serverId: 'v1-401' })
  } finally {
    await fake.close()
  }
})

test('a missing password is rejected without probing', async function () {
  let hits = 0
  const fake = await startServer(function (request, response) {
    hits += 1
    replyJson(response, 404, { _tag: 'NotFoundError' })
  })
  try {
    const server = makeServer({ id: 'no-password', url: fake.url })
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '1')
    assert.equal(info.reason, 'missing-password')
    assert.equal(hits, 0, 'a missing password must not trigger a network probe')
    await rejectWith(opencodeRequest(server, '/session'), { code: 'opencode.v1_unsupported', serverId: 'no-password' })
    assert.equal(fake.requests.length, 0)
  } finally {
    await fake.close()
  }
})

test('apiVersion=1 in config is treated as auto and rejected after the probe', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      replyJson(response, 200, { version: '1.18.10' })
      return
    }
    replyJson(response, 404, { _tag: 'NotFoundError' })
  })
  try {
    const server = makeServer({ id: 'forced-v1', url: fake.url, password: 'secret', apiVersion: '1' })
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '1')
    assert.equal(info.reason, 'version-1')
    await rejectWith(opencodeRequest(server, '/session'), { code: 'opencode.v1_unsupported', messageMatch: /OpenCode v1/ })
    assert.equal(fake.requests.some(function (entry) { return entry.url === '/api/info' }), true)
  } finally {
    await fake.close()
  }
})

test('explicit apiVersion=2 skips the probe and uses /api + Basic', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/session') {
      replyJson(response, 200, { data: [] })
      return
    }
    replyJson(response, 404, { _tag: 'NotFoundError' })
  })
  try {
    const server = makeServer({ id: 'forced-v2', url: fake.url, password: 'secret', apiVersion: '2' })
    const result = await opencodeRequest(server, '/session')
    assert.deepEqual(result.value, { data: [] })
    assert.equal(fake.requests.length, 1)
    assert.equal(fake.requests[0].url, '/api/session')
    assert.equal(fake.requests[0].headers.authorization, BASIC)
  } finally {
    await fake.close()
  }
})

test('401 raises opencode.unauthorized with a password hint', async function () {
  const fake = await startServer(function (request, response) {
    replyJson(response, 401, { _tag: 'UnauthorizedError', message: 'Authentication required' })
  })
  try {
    const server = makeServer({ id: 'v2-401', url: fake.url, password: 'wrong', apiVersion: '2' })
    await rejectWith(opencodeRequest(server, '/session'), {
      code: 'opencode.unauthorized',
      status: 401,
      serverId: 'v2-401',
      messageMatch: /OPENCODE_SERVER_PASSWORD/,
    })
  } finally {
    await fake.close()
  }
})

test('HTML/SPA responses raise opencode.html_response, never empty data', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      replyJson(response, 200, { version: '2.4.2' })
      return
    }
    reply(response, 200, '<!doctype html><html lang="en"><head><title>OpenCode</title></head></html>', 'text/html')
  })
  try {
    const server = makeServer({ id: 'spa', url: fake.url, password: 'secret', apiVersion: '2' })
    await assert.rejects(opencodeRequest(server, '/session'), function (error) {
      assert.ok(error instanceof OpenCodeError)
      assert.equal(error.code, 'opencode.html_response')
      assert.equal(error.status, 200)
      assert.match(error.contentType, /text\/html/)
      assert.match(String(error.bodySnippet), /doctype html/i)
      return true
    })
  } finally {
    await fake.close()
  }
})

test('non-JSON responses raise opencode.non_json', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      replyJson(response, 200, { version: '2.4.2' })
      return
    }
    reply(response, 200, 'not json', 'text/plain')
  })
  try {
    const server = makeServer({ id: 'text', url: fake.url, password: 'secret', apiVersion: '2' })
    await rejectWith(opencodeRequest(server, '/session'), { code: 'opencode.non_json', status: 200 })
  } finally {
    await fake.close()
  }
})

test('non-2xx JSON responses raise opencode.http_error', async function () {
  const fake = await startServer(function (request, response) {
    replyJson(response, 500, { _tag: 'UnknownError', message: 'boom' })
  })
  try {
    const server = makeServer({ id: 'boom', url: fake.url, password: 'secret', apiVersion: '2' })
    await rejectWith(opencodeRequest(server, '/session'), { code: 'opencode.http_error', status: 500 })
  } finally {
    await fake.close()
  }
})

test('an unreachable server is a transport failure, never cached as a version decision', async function () {
  const fake = await startServer(function (request, response) { replyJson(response, 200, {}) })
  const url = fake.url
  await fake.close()
  const server = makeServer({ id: 'dead', url: url, password: 'secret' })
  await assert.rejects(ensureApiVersion(server), function (error) {
    assert.ok(error instanceof OpenCodeError)
    assert.equal(error.code, 'opencode.network')
    return true
  })
  // Not cached as v1: the next call probes again and fails on the transport again.
  assert.equal(server.versionProbe, undefined)
  await assert.rejects(opencodeRequest(server, '/session'), function (error) {
    assert.equal(error.code, 'opencode.network')
    return true
  })
})

test('a timed-out probe is a transient failure, not a v1 decision', async function () {
  const fake = await startServer(function () { /* never respond */ })
  try {
    const server = makeServer({ id: 'slow', url: fake.url, password: 'secret' })
    await assert.rejects(ensureApiVersion(server, { timeoutMs: 120 }), function (error) {
      assert.ok(error instanceof OpenCodeError)
      assert.equal(error.code, 'opencode.timeout')
      return true
    })
    assert.equal(server.versionProbe, undefined)
  } finally {
    await fake.close()
  }
})

test('a v2 probe answering an unexpected version number falls back to v1', async function () {
  const fake = await startServer(function (request, response) {
    replyJson(response, 200, { version: '1.18.10' })
  })
  try {
    const server = makeServer({ id: 'odd', url: fake.url, password: 'secret' })
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '1')
    assert.equal(info.reason, 'version-1')
    assert.equal(info.detail, '1.18.10')
  } finally {
    await fake.close()
  }
})

test('204 responses resolve with an undefined value', async function () {
  const fake = await startServer(function (request, response) {
    response.writeHead(204)
    response.end()
  })
  try {
    const server = makeServer({ id: 'v2-204', url: fake.url, password: 'secret', apiVersion: '2' })
    const result = await opencodeRequest(server, '/session/ses_1/interrupt', { method: 'POST', body: {} })
    assert.equal(result.status, 204)
    assert.equal(result.value, undefined)
  } finally {
    await fake.close()
  }
})

test('resetApiVersion forces a fresh probe', async function () {
  let probes = 0
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      probes += 1
      replyJson(response, 200, { version: '2.3.0' })
      return
    }
    replyJson(response, 200, { data: [] })
  })
  try {
    const server = makeServer({ id: 'reprobe', url: fake.url, password: 'secret' })
    await ensureApiVersion(server)
    assert.equal(probes, 1)
    await ensureApiVersion(server, { force: true })
    assert.equal(probes, 2)
    resetApiVersion(server)
    assert.equal(server.versionProbe, undefined)
    await ensureApiVersion(server)
    assert.equal(probes, 3)
  } finally {
    await fake.close()
  }
})

test('describeApiVersion renders a diagnosable one-liner', function () {
  assert.equal(describeApiVersion({ version: '2', reason: 'probe-ok', status: 200 }), 'v2 (probe-ok, status 200)')
  assert.equal(describeApiVersion({ version: '1', reason: 'missing-password' }), 'v1 (missing-password)')
  assert.equal(describeApiVersion(undefined), 'unknown')
})

test('readJsonBody rejects malformed JSON and withInvalidBody answers 400', async function () {
  const bad = function () { return { json: function () { return Promise.reject(new Error('not json')) } } }
  await assert.rejects(readJsonBody(bad()), function (error) { return error.status === 400 })
  const [guarded] = withInvalidBody([{ path: '/x', fetch: function () { return readJsonBody(bad()) } }])
  const response = await guarded.fetch({})
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { ok: false, error: 'invalid body' })
})

test('withInvalidBody does not rewrite unrelated 400 errors', async function () {
  const other = new Error('server-side validation')
  other.status = 400
  const [guarded] = withInvalidBody([{ path: '/x', fetch: function () { return Promise.reject(other) } }])
  await assert.rejects(guarded.fetch({}), function (error) { return error === other })
})

test('a healthy v1 fallback without an explicit 1.x version stays transient', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 404, { _tag: 'NotFoundError' })
    if (request.url === '/global/health') return replyJson(response, 200, { healthy: true })
    return replyJson(response, 404, {})
  })
  try {
    const server = makeServer({ id: 'ambiguous', url: fake.url, password: 'secret' })
    // `{healthy:true}` alone is not proof of v1: a future v2 build could serve
    // the same shape here, and pinning it to v1 would be permanent.
    await assert.rejects(ensureApiVersion(server), function (error) { return error.code === 'opencode.probe_http' })
    assert.equal(server.versionProbe, undefined)
    assert.equal(fake.requests.filter(function (entry) { return entry.url === '/global/health' }).length, 1)
  } finally {
    await fake.close()
  }
})

test('the v1 fallback skips an HTML response (a v2 SPA is not a health payload)', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 404, { _tag: 'NotFoundError' })
    if (request.url === '/global/health') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<!doctype html><html></html>')
      return
    }
    return replyJson(response, 404, {})
  })
  try {
    const server = makeServer({ id: 'spa', url: fake.url, password: 'secret' })
    await assert.rejects(ensureApiVersion(server), function (error) { return error.code === 'opencode.probe_http' })
    assert.equal(server.versionProbe, undefined)
  } finally {
    await fake.close()
  }
})

test('the v1 fallback has its own short timeout budget', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 404, { _tag: 'NotFoundError' })
    // /global/health never answers: the fallback must not double the probe budget.
  })
  try {
    const server = makeServer({ id: 'blackhole', url: fake.url, password: 'secret' })
    const started = Date.now()
    await assert.rejects(ensureApiVersion(server), function (error) { return error.code === 'opencode.probe_http' })
    assert.ok(Date.now() - started < 3500, 'the 2 s fallback budget bounds the total probe time')
  } finally {
    await fake.close()
  }
})

// 2.1.0 SDK Phase 1: the probe is issued by `client.server.info()`. The
// generated client hides the HTTP status inside typed errors, so the probe keeps
// its behavior contract by mapping the status it saw (fetch wrapper), never by
// matching the generated client's error messages.

test('a probe answered HTML is recorded as html-response, not a version decision', async function () {
  const fake = await startServer(function (request, response) {
    reply(response, 200, '<!doctype html><html><head><title>OpenCode</title></head></html>', 'text/html')
  })
  try {
    const server = makeServer({ id: 'probe-spa', url: fake.url, password: 'secret' })
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '1')
    assert.equal(info.reason, 'html-response')
    assert.equal(info.status, 200)
    await rejectWith(opencodeRequest(server, '/session'), { code: 'opencode.v1_unsupported', messageMatch: /HTML/ })
    assert.equal(fake.requests.length, 1, 'a definitive diagnosis is not retried')
  } finally {
    await fake.close()
  }
})

test('a probe answered a non-JSON 200 is recorded as non-json', async function () {
  const fake = await startServer(function (request, response) {
    reply(response, 200, 'not json', 'text/plain')
  })
  try {
    const server = makeServer({ id: 'probe-text', url: fake.url, password: 'secret' })
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '1')
    assert.equal(info.reason, 'non-json')
    assert.equal(info.status, 200)
    await rejectWith(opencodeRequest(server, '/session'), { code: 'opencode.v1_unsupported', messageMatch: /non-JSON/ })
  } finally {
    await fake.close()
  }
})

test('a probe answered JSON without a version string is invalid-response', async function () {
  const fake = await startServer(function (request, response) {
    replyJson(response, 200, { pid: 42, urls: [] })
  })
  try {
    const server = makeServer({ id: 'probe-shape', url: fake.url, password: 'secret' })
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '1')
    assert.equal(info.reason, 'invalid-response')
    assert.equal(info.status, 200)
  } finally {
    await fake.close()
  }
})

test('a 401 probe is classified by status even when the body is not JSON', async function () {
  // The generated client parses declared 401 errors as JSON; a proxy that
  // returns an HTML login page must still read as a credentials problem.
  const fake = await startServer(function (request, response) {
    reply(response, 401, '<!doctype html><html>login</html>', 'text/html')
  })
  try {
    const server = makeServer({ id: 'probe-401-html', url: fake.url, password: 'wrong' })
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '1')
    assert.equal(info.reason, 'unauthorized')
    assert.equal(info.status, 401)
    await rejectWith(opencodeRequest(server, '/session'), {
      code: 'opencode.v1_unsupported',
      messageMatch: /401|OPENCODE_SERVER_PASSWORD/,
    })
  } finally {
    await fake.close()
  }
})

test('an unparseable server url is a loud invalid_url, not a version decision', async function () {
  const server = makeServer({ id: 'bad-url', url: 'http://[::1', password: 'secret' })
  await assert.rejects(ensureApiVersion(server), function (error) {
    assert.ok(error instanceof OpenCodeError)
    assert.equal(error.code, 'opencode.invalid_url')
    return true
  })
  assert.equal(server.versionProbe, undefined)
})

test('a 3xx probe answer is a transient failure and never writes versionProbe', async function () {
  // The generated client default would follow the redirect and could land on the
  // OpenCode web SPA (200 HTML) — pinning a permanent v1 decision for a server
  // that merely answered a transient redirect.
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      response.writeHead(302, { location: '/spa' })
      response.end('')
      return
    }
    reply(response, 200, '<!doctype html><html><title>OpenCode</title></html>', 'text/html')
  })
  try {
    const server = makeServer({ id: 'redirected', url: fake.url, password: 'secret' })
    await assert.rejects(ensureApiVersion(server), function (error) {
      assert.ok(error instanceof OpenCodeError)
      assert.equal(error.code, 'opencode.probe_http')
      assert.equal(error.status, 302)
      return true
    })
    assert.equal(server.versionProbe, undefined, 'a redirect must not become a cached version decision')
    assert.equal(server.detectedVersion, undefined)
    assert.equal(server.versionProbeTransient.code, 'opencode.probe_http')
    assert.equal(fake.requests.filter(function (entry) { return entry.url === '/api/info' }).length, 1)
    assert.equal(fake.requests.some(function (entry) { return entry.url === '/spa' }), false, 'redirects are not followed')
  } finally {
    await fake.close()
  }
})

test('a valid JSON probe body with no content-type is accepted (parse-first)', async function () {
  // Real request: `writeHead(200)` adds no content-type, so the generated
  // client's `json()` would raise UnsupportedContentType. The hand-written probe
  // parsed the body itself, so a valid 2.4.2 answer must still be detected.
  const fake = await startServer(function (request, response) {
    response.writeHead(200)
    response.end(JSON.stringify({ version: '2.4.2', pid: 42 }))
  })
  try {
    const server = makeServer({ id: 'no-content-type', url: fake.url, password: 'secret' })
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '2')
    assert.equal(info.reason, 'probe-ok')
    assert.equal(info.detail, '2.4.2')
  } finally {
    await fake.close()
  }
})

test('a valid JSON probe body served as text/plain is accepted (parse-first)', async function () {
  const fake = await startServer(function (request, response) {
    reply(response, 200, JSON.stringify({ version: '2.4.2', pid: 42 }), 'text/plain')
  })
  try {
    const server = makeServer({ id: 'text-plain-json', url: fake.url, password: 'secret' })
    const info = await ensureApiVersion(server)
    assert.equal(info.version, '2')
    assert.equal(info.reason, 'probe-ok')
    assert.equal(info.detail, '2.4.2')
  } finally {
    await fake.close()
  }
})

test('a non-http(s) server url is an invalid_url before any request', async function () {
  const server = makeServer({ id: 'ftp', url: 'ftp://127.0.0.1:2121', password: 'secret' })
  await assert.rejects(ensureApiVersion(server), function (error) {
    assert.ok(error instanceof OpenCodeError)
    assert.equal(error.code, 'opencode.invalid_url')
    assert.match(error.message, /only http:\/\/ and https:\/\//)
    return true
  })
  assert.equal(server.versionProbe, undefined)
})

test('a network failure keeps the underlying cause in the message', async function () {
  const fake = await startServer(function (request, response) { replyJson(response, 200, {}) })
  const url = fake.url
  await fake.close()
  const server = makeServer({ id: 'refused', url: url, password: 'secret' })
  await assert.rejects(ensureApiVersion(server), function (error) {
    assert.equal(error.code, 'opencode.network')
    // `fetch failed` alone is useless for diagnosis; the ECONNREFUSED detail of
    // the inner cause must survive into the OpenCodeError message.
    assert.match(error.message, /ECONNREFUSED/)
    return true
  })
})

test('a probe whose response body hangs is a timeout, not a version decision', async function () {
  const fake = await startServer(function (request, response) {
    response.writeHead(200, { 'content-type': 'application/json' })
    if (typeof response.flushHeaders === 'function') response.flushHeaders()
    // Headers arrive, the body never does: the wall-clock deadline must win.
  })
  try {
    const server = makeServer({ id: 'body-hang', url: fake.url, password: 'secret' })
    const started = Date.now()
    await assert.rejects(ensureApiVersion(server, { timeoutMs: 150 }), function (error) {
      assert.ok(error instanceof OpenCodeError)
      assert.equal(error.code, 'opencode.timeout')
      return true
    })
    assert.ok(Date.now() - started < 1800, 'the deadline bounds the body read')
    assert.equal(server.versionProbe, undefined)
  } finally {
    await fake.close()
  }
})

test('an oversized chunked probe body is cancelled at the cap, not buffered whole', async function () {
  // No Content-Length: Node answers with chunked encoding. The probe must count
  // chunks as they arrive, cancel the reader at 8 MiB and never buffer the whole
  // (here 64 MiB) body. `finished` would flip only if the body were read to the end.
  const chunk = 'x'.repeat(256 * 1024)
  let finished = false
  let cancelled = false
  const fake = await startServer(function (request, response) {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.on('error', function () {})
    response.on('finish', function () { finished = true })
    response.on('close', function () { if (finished !== true) cancelled = true })
    response.write('{"version":"2.4.2","pid":1,"pad":"')
    let sent = 0
    function pump() {
      while (sent < 64 * 1024 * 1024) {
        sent += chunk.length
        if (response.write(chunk) !== true) {
          response.once('drain', pump)
          return
        }
      }
      response.end('"}')
    }
    pump()
  })
  try {
    const server = makeServer({ id: 'chunked-oversized', url: fake.url, password: 'secret' })
    await assert.rejects(ensureApiVersion(server), function (error) {
      assert.ok(error instanceof OpenCodeError)
      assert.equal(error.code, 'opencode.response_too_large')
      return true
    })
    await new Promise(function (resolve) { setTimeout(resolve, 100) })
    assert.equal(finished, false, 'the oversized body was not read to completion')
    assert.equal(cancelled, true, 'the client cancelled the body at the cap')
    assert.equal(server.versionProbe, undefined)
    assert.equal(server.versionProbeTransient.code, 'opencode.response_too_large')
  } finally {
    await fake.close()
  }
})

test('an oversized Content-Length is rejected before reading the body', async function () {
  const fake = await startServer(function (request, response) {
    // Declare 9 MiB, send only a prefix: the header alone must reject the probe,
    // and the body stream is cancelled instead of being read.
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(9 * 1024 * 1024) })
    response.write('{"version":"2.4.2"')
  })
  try {
    const server = makeServer({ id: 'declared-oversized', url: fake.url, password: 'secret' })
    await assert.rejects(ensureApiVersion(server), function (error) {
      assert.ok(error instanceof OpenCodeError)
      assert.equal(error.code, 'opencode.response_too_large')
      return true
    })
    assert.equal(server.versionProbe, undefined)
  } finally {
    await fake.close()
  }
})

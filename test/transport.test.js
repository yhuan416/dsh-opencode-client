/**
 * Transport hardening for lib/http.js: scheme handling (an https:// server must
 * never be silently downgraded to plaintext :80), response streams that die
 * after the headers, the absolute deadline that the socket `timeout` cannot
 * provide, and the response size ceiling.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { OpenCodeError, opencodeRequest, transportFor } from '../lib/http.js'
import { normalizeServers } from '../lib/config.js'

function startServer(handler) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      requests.push({ method: request.method, url: request.url })
      handler(request, response)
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

function makeServer(input) {
  const servers = normalizeServers([input])
  assert.equal(servers.length, 1)
  return servers[0]
}

function rejectWith(promise, expected) {
  return assert.rejects(promise, function (error) {
    assert.ok(error instanceof OpenCodeError, 'expected OpenCodeError, got ' + String(error))
    assert.equal(error.code, expected.code)
    if (expected.message !== undefined) assert.match(error.message, expected.message)
    return true
  })
}

test('transportFor: https is TLS on 443, http is plain on 80, other schemes are refused', function () {
  assert.equal(transportFor(new URL('http://host/api/info')).transport, http)
  assert.equal(transportFor(new URL('http://host/api/info')).port, 80)
  assert.equal(transportFor(new URL('http://host:4096/api/info')).port, 4096)
  const secure = transportFor(new URL('https://host/api/info'))
  assert.notEqual(secure, undefined)
  assert.notEqual(secure.transport, http, 'https must not use the plain http transport')
  assert.equal(secure.port, 443)
  assert.equal(transportFor(new URL('https://host:8443/x')).port, 8443)
  assert.equal(transportFor(new URL('ftp://host/x')), undefined)
  assert.equal(transportFor(new URL('file:///tmp/x')), undefined)
  assert.equal(transportFor(undefined), undefined)
})

test('an unsupported server url scheme is refused instead of downgraded to plain http', async function () {
  const server = makeServer({ id: 'odd', url: 'ftp://127.0.0.1:21', apiVersion: '2' })
  await rejectWith(opencodeRequest(server, '/session'), { code: 'opencode.invalid_url', message: /http:\/\/ and https:\/\// })
})

test('a response that dies after the headers rejects instead of leaving the request pending', async function () {
  const fake = await startServer(function (request, response) {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.write('{"data":')
    // Headers (and one body write) are out; now the peer vanishes mid-body.
    setTimeout(function () { response.destroy() }, 20)
  })
  const server = makeServer({ id: 'flaky', url: fake.url, apiVersion: '2' })
  try {
    await rejectWith(opencodeRequest(server, '/session'), { code: 'opencode.network' })
  } finally {
    await fake.close()
  }
})

test('a response larger than maxBodyBytes is refused instead of buffered', async function () {
  const fake = await startServer(function (request, response) {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ data: 'x'.repeat(200) }))
  })
  const server = makeServer({ id: 'fat', url: fake.url, apiVersion: '2' })
  try {
    await rejectWith(opencodeRequest(server, '/session', { maxBodyBytes: 64 }), { code: 'opencode.response_too_large' })
  } finally {
    await fake.close()
  }
})

test('a slowly dripping response hits the absolute deadline (the socket timeout never fires)', async function () {
  const fake = await startServer(function (request, response) {
    response.writeHead(200, { 'content-type': 'application/json' })
    const timer = setInterval(function () { response.write('.') }, 20)
    response.on('close', function () { clearInterval(timer) })
  })
  const server = makeServer({ id: 'drip', url: fake.url, apiVersion: '2' })
  const startedAt = Date.now()
  try {
    await rejectWith(opencodeRequest(server, '/session', { absoluteTimeoutMs: 120, timeoutMs: 60000 }), { code: 'opencode.timeout' })
    assert.ok(Date.now() - startedAt < 2000, 'the absolute deadline must fire long before the inactivity timeout')
  } finally {
    await fake.close()
  }
})

test('a normal small response still resolves through the same path', async function () {
  const fake = await startServer(function (request, response) {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ data: { id: 'ses_1' } }))
  })
  const server = makeServer({ id: 'ok', url: fake.url, apiVersion: '2' })
  try {
    const result = await opencodeRequest(server, '/session')
    assert.equal(result.status, 200)
    assert.deepEqual(result.value, { data: { id: 'ses_1' } })
  } finally {
    await fake.close()
  }
})
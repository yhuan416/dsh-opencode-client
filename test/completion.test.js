/**
 * Tests for v2 completion handling in delegate.waitAssistant: `succeeded`
 * resolves (with polling extraction), `failed` and `interrupted` reject
 * instead of hanging. v1 is no longer supported.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { waitAssistant } from '../lib/delegate.js'
import { normalizeServers } from '../lib/config.js'

const ASSISTANT_MESSAGE = [{
  type: 'assistant',
  id: 'msg_1',
  content: [{ type: 'text', text: 'DONE' }],
  time: { created: 1, completed: 2 },
}]
const IDLE_MESSAGE = [{ type: 'idle', id: 'idle_1', outcome: 'succeeded', time: { created: 3, completed: 3 } }]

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

function replyJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

function makeServer(input) {
  const servers = normalizeServers([input])
  assert.equal(servers.length, 1)
  return servers[0]
}

/** Fake subscribeIdle that reports one completion kind shortly after subscribing. */
function idleSubscriber(kind) {
  return function (server, sessionId, listener) {
    const timer = setTimeout(function () { listener(kind) }, 10)
    return function () { clearTimeout(timer) }
  }
}

async function runWith(kind, subscriber, baseline) {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') {
      replyJson(response, 200, { version: '2.4.2' })
      return
    }
    if (request.url.indexOf('type=idle') !== -1) {
      replyJson(response, 200, { data: IDLE_MESSAGE, cursor: { next: null } })
      return
    }
    replyJson(response, 200, { data: ASSISTANT_MESSAGE, cursor: { next: null } })
  })
  try {
    const server = makeServer({ id: 'done', url: fake.url, password: 'secret', apiVersion: '2' })
    return await waitAssistant(server, 'ses_1', undefined, undefined, 5000, subscriber === undefined ? idleSubscriber(kind) : subscriber, baseline)
  } finally {
    await fake.close()
  }
}

test('v2 succeeded completion resolves after the polling extraction', async function () {
  const outcome = await runWith('succeeded')
  assert.equal(outcome.text, 'DONE')
})

test('v2 failed completion rejects with a failed-run error', async function () {
  await assert.rejects(runWith('failed'), /remote session failed/)
})

test('v2 interrupted completion rejects as aborted', async function () {
  await assert.rejects(runWith('interrupted'), /aborted/)
})

test('a transport error kind still rejects instead of polling forever', async function () {
  await assert.rejects(runWith('error'), /remote session failed/)
})

test('a completion event created before the baseline idle is a late previous-turn event: it must not settle this turn', async function () {
  // Wire reality check: `session.execution.*` carries no turn/message id, so the
  // only discriminator is the remote `created` clock. Compare it with the
  // previous idle message's remote `time.created` (both from the same server, so
  // host↔remote skew does not matter). The late failed event must be ignored and
  // the current turn settled by the id-baselined idle poll.
  const baseline = { id: 'idle_0', createdAt: 1000 }
  const outcome = await runWith('failed', function (server, sessionId, listener) {
    const timer = setTimeout(function () {
      listener('failed', { error: { message: 'the previous turn failed' } }, { at: 500 })
    }, 10)
    return function () { clearTimeout(timer) }
  }, baseline)
  assert.equal(outcome.text, 'DONE')
})

test('a completion event created after the baseline idle still settles the turn', async function () {
  const subscriber = function (server, sessionId, listener) {
    const timer = setTimeout(function () {
      listener('failed', { error: { message: 'this turn failed' } }, { at: 2000 })
    }, 10)
    return function () { clearTimeout(timer) }
  }
  await assert.rejects(runWith('failed', subscriber, { id: 'idle_0', createdAt: 1000 }), /remote session failed/)
})

test('the wait lock is released after a timeout, so the same session can be awaited again', async function () {
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 200, { version: '2.4.2' })
    if (request.url.indexOf('type=idle') !== -1) return replyJson(response, 200, { data: IDLE_MESSAGE, cursor: { next: null } })
    return replyJson(response, 200, { data: ASSISTANT_MESSAGE, cursor: { next: null } })
  })
  try {
    const server = makeServer({ id: 'lock-timeout', url: fake.url, password: 'secret', apiVersion: '2' })
    // Baseline is the idle message that is already there, so polling never
    // settles and the wait hits its deadline.
    await assert.rejects(waitAssistant(server, 'ses_1', undefined, undefined, 80, undefined, { id: 'idle_1', createdAt: 3 }), /timeout/)
    // A leaked lock would reject this with "already being awaited".
    const outcome = await waitAssistant(server, 'ses_1', undefined, undefined, 5000, undefined, { id: '', createdAt: undefined })
    assert.equal(outcome.text, 'DONE')
  } finally {
    await fake.close()
  }
})
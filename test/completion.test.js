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
/** An assistant message that is an explicit normal completion (read-marker whitelist). */
const DONE_MESSAGE = [{
  type: 'assistant',
  id: 'msg_done',
  finish: 'stop',
  content: [{ type: 'text', text: 'DONE' }],
  time: { created: 1, completed: 2 },
}]

/** Bounded poll helper for background (fire-and-forget) assertions. */
async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check() === true) return true
    await new Promise(function (resolve) { setTimeout(resolve, 20) })
  }
  return check() === true
}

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

/**
 * Fake subscribeIdle that reports one completion kind shortly after subscribing.
 * A fresh wire `created` (remote clock slightly ahead of the local wait start)
 * is passed so the fast path settles; stale/timestamp-less events are covered by
 * their own tests below, which must fall back to the poll.
 */
function idleSubscriber(kind, at) {
  return function (server, sessionId, listener) {
    const timer = setTimeout(function () { listener(kind, undefined, { at: at === undefined ? Date.now() + 1000 : at }) }, 10)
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

test('a failed event created just before the wait starts is dropped, not settled', async function () {
  // grok review: the old `at < waitStartedAt - 5000` window accepted a failed /
  // interrupted event created up to 5s BEFORE the wait began and settled the
  // wrong turn. The conservative filter must drop it and let the id-baselined
  // poll settle the current (successful) turn.
  const now = Date.now()
  const baseline = { id: 'idle_0', createdAt: now - 60000 }
  const outcome = await runWith('failed', function (server, sessionId, listener) {
    const timer = setTimeout(function () {
      listener('failed', { error: { message: 'the previous turn failed' } }, { at: now - 1000 })
    }, 10)
    return function () { clearTimeout(timer) }
  }, baseline)
  assert.equal(outcome.text, 'DONE')
})

test('a failed event created before the baseline idle is dropped too', async function () {
  const now = Date.now()
  const baseline = { id: 'idle_0', createdAt: now - 5000 }
  const outcome = await runWith('failed', function (server, sessionId, listener) {
    const timer = setTimeout(function () {
      listener('failed', { error: { message: 'older than the baseline' } }, { at: now - 6000 })
    }, 10)
    return function () { clearTimeout(timer) }
  }, baseline)
  assert.equal(outcome.text, 'DONE')
})

test('a completion event from a remote clock 2s behind is dropped, and the poll settles instead', async function () {
  // If the remote clock lags the local one, a genuinely current event can still
  // carry `created < waitStartedAt`. That is the heuristic guard: drop it and
  // settle through the id-baselined poll. The delay is the designed cost; the
  // real same-clock criterion is `baseline.createdAt`.
  const now = Date.now()
  const outcome = await runWith('failed', function (server, sessionId, listener) {
    const timer = setTimeout(function () {
      listener('failed', { error: { message: 'remote clock 2s behind' } }, { at: now - 2000 })
    }, 10)
    return function () { clearTimeout(timer) }
  }, { id: 'idle_0', createdAt: now - 60000 })
  assert.equal(outcome.text, 'DONE', 'dropping only defers to the poll, it does not fail the turn')
})

test('a late event that is newer than the local wait start but not newer than the baseline is dropped', async function () {
  // Remote clock running ahead: the stale event's `created` is still in the
  // future relative to the local `waitStartedAt`, so only the same-clock
  // `created <= baseline.createdAt` rule can reject it. This is the test that
  // fails if that rule is removed (the poll then settles the current turn).
  const now = Date.now()
  const outcome = await runWith('failed', function (server, sessionId, listener) {
    const timer = setTimeout(function () {
      listener('failed', { error: { message: 'previous turn, remote clock ahead' } }, { at: now + 5000 })
    }, 10)
    return function () { clearTimeout(timer) }
  }, { id: 'idle_0', createdAt: now + 60000 })
  assert.equal(outcome.text, 'DONE', 'an event created before the baseline is stale even when it looks recent locally')
})

test('a completion event without a wire timestamp is dropped (poll settles)', async function () {
  const outcome = await runWith('failed', function (server, sessionId, listener) {
    const timer = setTimeout(function () {
      listener('failed', { error: { message: 'no created field' } }, {})
    }, 10)
    return function () { clearTimeout(timer) }
  }, { id: 'idle_0', createdAt: Date.now() - 5000 })
  assert.equal(outcome.text, 'DONE', 'a fabricated/missing timestamp must not settle the turn')
})

test('a completion event created after the wait starts still settles the turn', async function () {
  const subscriber = function (server, sessionId, listener) {
    const timer = setTimeout(function () {
      listener('failed', { error: { message: 'this turn failed' } }, { at: Date.now() + 1000 })
    }, 10)
    return function () { clearTimeout(timer) }
  }
  await assert.rejects(runWith('failed', subscriber, { id: 'idle_0', createdAt: Date.now() - 60000 }), /remote session failed/)
})

test('a failure while reading the selected turn is reported as unreadable, not as a remote failure', async function () {
  // The wait selected the first new idle message, then `readLastAssistant` fails.
  // That is a local transport/read failure, not "the remote turn ended
  // abnormally": the fallback carries a synthetic `finish: 'unreadable'` +
  // `unreadable: true` (provider maps it to a distinct "assistant unreadable"
  // diagnostic, never `finish=undefined`), and is not whitelisted, so no read
  // marker is pushed (the unread dot stays).
  const WATERMARK = 1_760_000_003_000
  let viewBody
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 200, { version: '2.4.2' })
    if (request.url.indexOf('type=idle') !== -1) {
      replyJson(response, 200, { data: [{ id: 'idle_turn_1', type: 'idle', outcome: 'succeeded', time: { created: WATERMARK } }] })
      return
    }
    if (request.url.indexOf('/view') !== -1) {
      let body = ''
      request.on('data', function (chunk) { body += chunk })
      request.on('end', function () {
        viewBody = body
        response.writeHead(204)
        response.end()
      })
      return
    }
    replyJson(response, 500, { _tag: 'UnknownError', message: 'assistant read failed' })
  })
  try {
    const server = makeServer({ id: 'readfail', url: fake.url, password: 'secret', apiVersion: '2' })
    const outcome = await waitAssistant(server, 'ses_readfail', undefined, undefined, 5000, idleSubscriber('succeeded'), { id: 'idle_0', createdAt: 1 })
    assert.equal(outcome.text, '')
    assert.equal(outcome.finish, 'unreadable', 'a read failure gets a distinguishable cause, not a missing finish')
    assert.equal(outcome.unreadable, true)
    assert.match(String(outcome.error !== undefined && outcome.error !== null ? outcome.error.message : ''), /assistant read failed/)
    // Give a wrongly-fired marker a bounded chance; the unread dot must stay.
    assert.equal(await waitFor(function () { return viewBody !== undefined }, 400), false, 'a turn with no verifiable finish is not marked read')
  } finally {
    await fake.close()
  }
})

test('a true unknown finish stays distinguishable from an unreadable assistant', async function () {
  // `finish: 'unknown'` is a real wire value (the remote turn ended in a way
  // this client cannot classify); it must not be conflated with the local
  // "could not fetch the assistant message" case above.
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 200, { version: '2.4.2' })
    if (request.url.indexOf('type=idle') !== -1) {
      replyJson(response, 200, { data: [{ id: 'idle_turn_1', type: 'idle', outcome: 'succeeded', time: { created: 1_760_000_004_000 } }] })
      return
    }
    // `time.created` before the idle watermark: the bounded read must still find it.
    replyJson(response, 200, { data: [{ type: 'assistant', id: 'msg_unknown', finish: 'unknown', content: [{ type: 'text', text: 'hmm' }], time: { created: 1_760_000_003_999 } }] })
  })
  try {
    const server = makeServer({ id: 'unknownfinish', url: fake.url, password: 'secret', apiVersion: '2' })
    const outcome = await waitAssistant(server, 'ses_unknown', undefined, undefined, 5000, idleSubscriber('succeeded'), { id: 'idle_0', createdAt: 1 })
    assert.equal(outcome.finish, 'unknown')
    assert.equal(outcome.unreadable, undefined, 'a remote unknown finish is not a read failure')
    assert.equal(outcome.text, 'hmm')
  } finally {
    await fake.close()
  }
})

test('a completion event arriving while the idle read is in flight is dropped (the read settles the turn)', async function () {
  // `polling` is set while `readLastIdle` is in flight; a completion event in
  // that window must not start a second read. The in-flight read still settles
  // the turn, exactly once.
  const WATERMARK = 1_760_000_005_000
  let idleReads = 0
  let viewBody
  let listenerRef
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 200, { version: '2.4.2' })
    if (request.url.indexOf('type=idle') !== -1) {
      idleReads += 1
      // The request has arrived, so `polling` is true. Fire the completion event
      // now and keep the response in flight so the event provably lands while the
      // idle read is outstanding (no reliance on cross-timer scheduling).
      if (idleReads === 1 && typeof listenerRef === 'function') listenerRef('succeeded', {}, { at: Date.now() + 1000 })
      setTimeout(function () {
        replyJson(response, 200, { data: [{ id: 'idle_turn_1', type: 'idle', outcome: 'succeeded', time: { created: WATERMARK } }] })
      }, idleReads === 1 ? 150 : 0)
      return
    }
    if (request.url.indexOf('/view') !== -1) {
      let body = ''
      request.on('data', function (chunk) { body += chunk })
      request.on('end', function () {
        viewBody = body
        response.writeHead(204)
        response.end()
      })
      return
    }
    replyJson(response, 200, { data: DONE_MESSAGE, cursor: { next: null } })
  })
  try {
    const server = makeServer({ id: 'inflight', url: fake.url, password: 'secret', apiVersion: '2' })
    const outcome = await waitAssistant(server, 'ses_inflight', undefined, undefined, 5000, function (srv, id, listener) {
      listenerRef = listener
      return function () {}
    }, { id: 'idle_0', createdAt: 1 })
    assert.equal(outcome.text, 'DONE')
    assert.equal(idleReads, 1, 'the in-flight idle read settles the turn; the event does not start a second')
    assert.equal(await waitFor(function () { return viewBody !== undefined }, 5000), true)
    assert.deepEqual(JSON.parse(viewBody), { idle: WATERMARK })
  } finally {
    await fake.close()
  }
})

test('a slow assistant read past the wait deadline rejects as timeout', async function () {
  // Once the idle is selected `poll()` is frozen, so only the assistant read can
  // still settle. A hung read must honour the caller's `timeoutMs` instead of
  // waiting for `ocCall`'s transport timeout (and must not settle "completed"
  // after the deadline).
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 200, { version: '2.4.2' })
    if (request.url.indexOf('type=idle') !== -1) {
      replyJson(response, 200, { data: [{ id: 'idle_turn_1', type: 'idle', outcome: 'succeeded', time: { created: 1_760_000_006_000 } }] })
      return
    }
    // The assistant read outlives the 500ms wait deadline.
    setTimeout(function () { replyJson(response, 200, { data: DONE_MESSAGE, cursor: { next: null } }) }, 800)
  })
  try {
    const server = makeServer({ id: 'slowread', url: fake.url, password: 'secret', apiVersion: '2' })
    const started = Date.now()
    await assert.rejects(
      waitAssistant(server, 'ses_slowread', undefined, undefined, 500, idleSubscriber('succeeded'), { id: 'idle_0', createdAt: 1 }),
      /timeout/,
    )
    assert.ok(Date.now() - started < 1500, 'the deadline is checked after the assistant read settles, not left to the transport timeout')
  } finally {
    await fake.close()
  }
})

test('a frozen turn times out on schedule when the assistant read never returns', async function () {
  // `settleSelected` only re-checks the deadline when the read returns; a read
  // that never returns would otherwise stretch the wait to `ocCall`'s 15s
  // transport timeout. The frozen selection arms the deadline itself.
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 200, { version: '2.4.2' })
    if (request.url.indexOf('type=idle') !== -1) {
      replyJson(response, 200, { data: [{ id: 'idle_turn_1', type: 'idle', outcome: 'succeeded', time: { created: 1_760_000_009_000 } }] })
      return
    }
    // Deliberately never answer the assistant read.
  })
  try {
    const server = makeServer({ id: 'neverread', url: fake.url, password: 'secret', apiVersion: '2' })
    const started = Date.now()
    await assert.rejects(
      waitAssistant(server, 'ses_neverread', undefined, undefined, 500, idleSubscriber('succeeded'), { id: 'idle_0', createdAt: 1 }),
      /timeout/,
    )
    assert.ok(Date.now() - started < 1200, 'the deadline fires without waiting for the assistant read (took ' + (Date.now() - started) + 'ms)')
  } finally {
    await fake.close()
  }
})

// Regression for TODO §8 P3 (2.1.2 review): `pollV2` captured the idle watermark
// on every poll. A completion event arriving between the selection and `finish`
// (while `readLastAssistant` was in flight) could run a second poll, see a newer
// turn's idle message and overwrite the watermark — pushing a read marker for a
// turn dsh never consumed. The selection must freeze after the first capture.
test('a second completion event cannot replace the idle watermark a wait selected', async function () {
  const WATERMARK_1 = 1_760_000_001_000
  const WATERMARK_2 = 1_760_000_002_000
  let idleReads = 0
  let assistantReads = 0
  let listenerRef
  let viewBody
  let observed
  let secondEventFired = false
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 200, { version: '2.4.2' })
    if (request.url.indexOf('type=idle') !== -1) {
      idleReads += 1
      // A real instance would return the *same* idle on a re-poll; answering a
      // newer one here is the adversarial case: it must never win.
      const idle = idleReads === 1
        ? { id: 'idle_turn_1', type: 'idle', outcome: 'succeeded', time: { created: WATERMARK_1 } }
        : { id: 'idle_turn_2', type: 'idle', outcome: 'succeeded', time: { created: WATERMARK_2 } }
      replyJson(response, 200, { data: [idle], cursor: { next: null } })
      return
    }
    if (request.url.indexOf('/view') !== -1) {
      let body = ''
      request.on('data', function (chunk) { body += chunk })
      request.on('end', function () {
        viewBody = body
        response.writeHead(204)
        response.end()
      })
      return
    }
    assistantReads += 1
    // The assistant request is issued only *after* the idle selection froze, so
    // firing the second completion event here is deterministic — no wall-clock
    // race. The delayed reply keeps that read in flight while the event lands.
    if (secondEventFired !== true && typeof listenerRef === 'function') {
      secondEventFired = true
      listenerRef('succeeded', {}, { at: Date.now() + 1000 })
    }
    setTimeout(function () { replyJson(response, 200, { data: DONE_MESSAGE, cursor: { next: null } }) }, assistantReads === 1 ? 200 : 0)
  })
  try {
    const server = makeServer({ id: 'freeze', url: fake.url, password: 'secret', apiVersion: '2' })
    const outcome = await waitAssistant(server, 'ses_freeze', undefined, undefined, 5000, function (srv, id, listener) {
      listenerRef = listener
      return function () {}
    }, { id: 'idle_0', createdAt: 1 }, { onObserved: function (at) { observed = at } })
    assert.equal(outcome.text, 'DONE')
    assert.equal(observed, WATERMARK_1, 'the wait keeps the watermark of the idle it selected')
    assert.equal(idleReads, 1, 'a selected idle stops later polls')
    assert.equal(assistantReads, 1, 'no second assistant read after the selection froze')
    assert.equal(await waitFor(function () { return viewBody !== undefined }, 5000), true, 'the read marker was pushed')
    assert.deepEqual(JSON.parse(viewBody), { idle: WATERMARK_1 }, 'the marker never carries a later turn watermark')
  } finally {
    await fake.close()
  }
})

test('a later turn failure event after the idle freeze does not reject the consumed turn', async function () {
  // The wait froze turn A (readLastAssistant still in flight). A *later* turn
  // finishing with `failed` must not reject the turn dsh already consumed: its
  // wire `created` is after the frozen idle watermark. A failure created before
  // that watermark would still belong to the selected turn.
  const WATERMARK_1 = 1_760_000_007_000
  let listenerRef
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 200, { version: '2.4.2' })
    if (request.url.indexOf('type=idle') !== -1) {
      replyJson(response, 200, { data: [{ id: 'idle_turn_1', type: 'idle', outcome: 'succeeded', time: { created: WATERMARK_1 } }] })
      return
    }
    if (request.url.indexOf('/view') !== -1) {
      response.writeHead(204)
      response.end()
      return
    }
    // Assistant request proves the selection froze; fire a future-turn failure
    // while the read is in flight, then answer. The wire `created` is in the
    // future relative to the local wait start so `staleCompletion` accepts it —
    // only the frozen-watermark guard can reject it.
    if (typeof listenerRef === 'function') listenerRef('failed', { error: { message: 'a later turn failed' } }, { at: Date.now() + 60000 })
    setTimeout(function () { replyJson(response, 200, { data: DONE_MESSAGE, cursor: { next: null } }) }, 150)
  })
  try {
    const server = makeServer({ id: 'latefail', url: fake.url, password: 'secret', apiVersion: '2' })
    const outcome = await waitAssistant(server, 'ses_latefail', undefined, undefined, 5000, function (srv, id, listener) {
      listenerRef = listener
      return function () {}
    }, { id: 'idle_0', createdAt: 1 })
    assert.equal(outcome.text, 'DONE', 'the later turn failure is ignored; the frozen turn settles normally')
  } finally {
    await fake.close()
  }
})

test('a failure event at or before the frozen idle watermark rejects the consumed turn', async function () {
  // The complementary direction of the guard: a failed/interrupted event created
  // just before the selected idle transition belongs to the frozen turn and must
  // still reject (frozen selection must not turn every later event into
  // "ignore"). The watermark is captured *after* `waitStartedAt` (inside
  // `subscribeIdle`, which waitAssistant calls at setup) so the event also
  // passes `staleCompletion` and actually reaches the frozen-watermark guard.
  const PROMPT_A = { kind: 'failed', data: { error: { message: 'the consumed turn failed' } }, expected: /remote session failed/ }
  const PROMPT_B = { kind: 'interrupted', data: {}, expected: /aborted/ }
  for (const scenario of [PROMPT_A, PROMPT_B]) {
    let watermark
    let waitStartedAt
    let listenerRef
    const fake = await startServer(function (request, response) {
      if (request.url === '/api/info') return replyJson(response, 200, { version: '2.4.2' })
      if (request.url.indexOf('type=idle') !== -1) {
        replyJson(response, 200, { data: [{ id: 'idle_turn_1', type: 'idle', outcome: 'succeeded', time: { created: watermark } }] })
        return
      }
      if (request.url.indexOf('/view') !== -1) {
        response.writeHead(204)
        response.end()
        return
      }
      // Assistant read is in flight (selection already froze). The event was
      // created one ms before the idle watermark: this turn's own failure.
      if (typeof listenerRef === 'function') listenerRef(scenario.kind, scenario.data, { at: watermark - 1 })
      setTimeout(function () { replyJson(response, 200, { data: DONE_MESSAGE, cursor: { next: null } }) }, 200)
    })
    try {
      const server = makeServer({ id: 'ownfail', url: fake.url, password: 'secret', apiVersion: '2' })
      await assert.rejects(waitAssistant(server, 'ses_ownfail', undefined, undefined, 5000, function (srv, id, listener) {
        listenerRef = listener
        waitStartedAt = Date.now()
        watermark = Date.now() + 60_000
        return function () {}
      }, { id: 'idle_0', createdAt: 1 }), scenario.expected)
      assert.ok(watermark > waitStartedAt, 'the fixture watermark is after the local wait start (otherwise staleCompletion eats the event)')
    } finally {
      await fake.close()
    }
  }
})

test('the assistant read is bounded to the frozen turn watermark', async function () {
  // If a later turn's messages land before this wait's `readLastAssistant` is
  // processed, the newest assistant message belongs to that later turn. The read
  // must be bounded by the frozen idle watermark so the parent gets the answer
  // dsh actually consumed. A timestamp-less entry cannot be proven to belong to
  // the frozen turn, so with a bound it is skipped too (fail-closed).
  const WATERMARK_1 = 1_760_000_008_000
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 200, { version: '2.4.2' })
    if (request.url.indexOf('type=idle') !== -1) {
      replyJson(response, 200, { data: [{ id: 'idle_turn_1', type: 'idle', outcome: 'succeeded', time: { created: WATERMARK_1 } }] })
      return
    }
    if (request.url.indexOf('/view') !== -1) {
      response.writeHead(204)
      response.end()
      return
    }
    // Newest first, as OpenCode 2 answers: a timestamp-less message and a later
    // turn's message are both unprovable; the consumed turn's answer is the only
    // bounded match.
    replyJson(response, 200, {
      data: [
        { type: 'assistant', id: 'msg_no_time', finish: 'stop', content: [{ type: 'text', text: 'NO TIMESTAMP' }] },
        { type: 'assistant', id: 'msg_later', finish: 'stop', content: [{ type: 'text', text: 'LATER TURN' }], time: { created: WATERMARK_1 + 10_000 } },
        { type: 'assistant', id: 'msg_consumed', finish: 'stop', content: [{ type: 'text', text: 'CONSUMED' }], time: { created: WATERMARK_1 - 10 } },
      ],
      cursor: { next: null },
    })
  })
  try {
    const server = makeServer({ id: 'bound', url: fake.url, password: 'secret', apiVersion: '2' })
    const outcome = await waitAssistant(server, 'ses_bound', undefined, undefined, 5000, idleSubscriber('succeeded'), { id: 'idle_0', createdAt: 1 })
    assert.equal(outcome.text, 'CONSUMED', 'the answer matches the consumed turn, not a later/timestamp-less one')
  } finally {
    await fake.close()
  }
})


test('a budget above the setTimeout ceiling is not clamped into an immediate timeout', async function () {
  // Node clamps a setTimeout delay above 2^31-1 ms (~24.8 days) to 1 ms. The
  // frozen-turn deadline timer re-arms in chunks instead, so a long `waitMs`
  // must still wait for the assistant read.
  const fake = await startServer(function (request, response) {
    if (request.url === '/api/info') return replyJson(response, 200, { version: '2.4.2' })
    if (request.url.indexOf('type=idle') !== -1) return replyJson(response, 200, { data: IDLE_MESSAGE, cursor: { next: null } })
    // Delay the assistant read so the deadline timer is the only thing that can
    // settle the wait before it returns.
    setTimeout(function () {
      replyJson(response, 200, { data: ASSISTANT_MESSAGE, cursor: { next: null } })
    }, 150)
  })
  try {
    const server = makeServer({ id: 'big-budget', url: fake.url, password: 'secret', apiVersion: '2' })
    // 2^31 + 60s: finite, but far beyond what one setTimeout can express.
    const outcome = await waitAssistant(server, 'ses_big_budget', undefined, undefined, 2 ** 31 + 60000, undefined, { id: '', createdAt: undefined })
    assert.equal(outcome.text, 'DONE')
  } finally {
    await fake.close()
  }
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
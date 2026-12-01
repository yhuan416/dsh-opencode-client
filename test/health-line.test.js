/**
 * `sseHealthBits` is the model-facing health line of `opencode_board`. It must
 * describe the *current* state, never a lifetime count: a stream that
 * reconnected once an hour ago is healthy, and one legal oversized frame must
 * not leave a permanent "dropped N frames" warning.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DROPPED_FRAMES_WINDOW_MS, sseHealthBits } from '../lib/tools.js'
import { PARSE_FAILURE_WINDOW_MS } from '../lib/sse.js'

test('health bits describe the current state, with a reason', function () {
  assert.deepEqual(sseHealthBits({ state: 'open', attempts: 0 }), [])
  assert.deepEqual(sseHealthBits({ state: 'failed', lastError: 'boom' }), ['reconnect stopped (boom)'])
  assert.deepEqual(sseHealthBits({ state: 'reconnecting', attempts: 2, lastError: 'boom' }), ['reconnecting (try 2) (boom)'])
  assert.deepEqual(
    sseHealthBits({ state: 'open', recentReconnectUntil: Date.now() + 1000, lastError: 'boom' }),
    ['just reconnected (boom)'],
  )
})

test('dropped oversized frames are reported only for a recent window', function () {
  const now = 1_000_000_000
  const recent = sseHealthBits({ state: 'open', droppedFrames: 2, lastDroppedAt: now - 5000 }, now)
  assert.equal(recent.length, 1)
  assert.match(recent[0], /dropped 2 oversized SSE frames \(last 5s ago\)/)

  const stale = sseHealthBits({ state: 'open', droppedFrames: 2, lastDroppedAt: now - DROPPED_FRAMES_WINDOW_MS - 1 }, now)
  assert.deepEqual(stale, [], 'an old drop must not stay in front of the model forever')

  // A legacy state without lastDroppedAt is treated as stale, not as "just now".
  assert.deepEqual(sseHealthBits({ state: 'open', droppedFrames: 1 }, now), [])
})
test('recent parse failures are reported with the last error, and old ones are not', function () {
  const now = 1_000_000_000
  const recent = sseHealthBits({
    state: 'open',
    parseFailureTimes: [now - 5000, now - 2000],
    lastParseError: 'Malformed JSON event',
    parseFailureWindowMs: PARSE_FAILURE_WINDOW_MS,
  }, now)
  assert.equal(recent.length, 1)
  assert.match(recent[0], /2 SSE parse failures in the last 10m \(Malformed JSON event\)/)

  const stale = sseHealthBits({
    state: 'open',
    parseFailureTimes: [now - PARSE_FAILURE_WINDOW_MS - 1],
    lastParseError: 'Malformed JSON event',
  }, now)
  assert.deepEqual(stale, [], 'a long healthy stream must not keep reporting old parse failures')
})

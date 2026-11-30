import test from 'node:test'
import assert from 'node:assert/strict'

import { addStepUsage, deleteSessionUsage, diffUsage, emptyUsage, hasUsage, snapshotUsage, usageOf } from '../lib/run-usage.js'

test('step.ended payloads accumulate tokens, cost and steps on the server', function () {
  const server = {}
  addStepUsage(server, 'ses_1', { tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 40, write: 2 } }, cost: 0.25 })
  addStepUsage(server, 'ses_1', { tokens: { input: 50 }, cost: 0.5 })
  const usage = usageOf(server, 'ses_1')
  assert.equal(usage.steps, 2)
  assert.equal(usage.tokens.input, 150)
  assert.equal(usage.tokens.output, 10)
  assert.equal(usage.tokens.reasoning, 5)
  assert.equal(usage.tokens.cacheRead, 40)
  assert.equal(usage.tokens.cacheWrite, 2)
  assert.equal(usage.cost, 0.75)
})

test('a malformed step payload counts the step but adds nothing else', function () {
  const server = {}
  addStepUsage(server, 'ses_1', undefined)
  addStepUsage(server, 'ses_1', { tokens: null, cost: 'free' })
  const usage = usageOf(server, 'ses_1')
  assert.equal(usage.steps, 2)
  assert.equal(usage.cost, 0)
  assert.equal(usage.tokens.input, 0)
})

test('diffUsage reports only what a run added and never goes negative', function () {
  const server = {}
  addStepUsage(server, 'ses_1', { tokens: { input: 100 }, cost: 1 })
  const before = snapshotUsage(server, 'ses_1')
  addStepUsage(server, 'ses_1', { tokens: { input: 30 }, cost: 0.5 })
  const after = snapshotUsage(server, 'ses_1')
  const delta = diffUsage(before, after)
  assert.equal(delta.tokens.input, 30)
  assert.equal(delta.cost, 0.5)
  assert.equal(delta.steps, 1)
  assert.deepEqual(diffUsage(after, before), { tokens: emptyUsage().tokens, cost: 0, steps: 0 })
})

test('hasUsage distinguishes "no steps reported" from "a zero-cost priced run"', function () {
  assert.equal(hasUsage(null), false)
  assert.equal(hasUsage(emptyUsage()), false)
  assert.equal(hasUsage({ tokens: { input: 1 }, cost: 0, steps: 1 }), true)
  assert.equal(hasUsage({ tokens: { input: 0 }, cost: 0, steps: 0 }), false)
})

test('snapshotUsage is a copy: later steps do not mutate the baseline', function () {
  const server = {}
  addStepUsage(server, 'ses_1', { tokens: { input: 7 } })
  const baseline = snapshotUsage(server, 'ses_1')
  addStepUsage(server, 'ses_1', { tokens: { input: 7 } })
  assert.equal(baseline.tokens.input, 7)
})

test('sessions on the same server never share counters', function () {
  const server = {}
  addStepUsage(server, 'ses_a', { tokens: { input: 100 }, cost: 1 })
  addStepUsage(server, 'ses_b', { tokens: { input: 7 }, cost: 0.5 })
  assert.equal(usageOf(server, 'ses_a').tokens.input, 100)
  assert.equal(usageOf(server, 'ses_b').tokens.input, 7)
  const delta = diffUsage(snapshotUsage(server, 'ses_a'), snapshotUsage(server, 'ses_a'))
  assert.equal(delta.steps, 0)
})

test('the same step.ended payload does not leak into another run on the same session', function () {
  const server = {}
  addStepUsage(server, 'ses_1', { tokens: { input: 10 }, cost: 0.1 })
  const firstRun = snapshotUsage(server, 'ses_1')
  addStepUsage(server, 'ses_1', { tokens: { input: 5 }, cost: 0.2 })
  const secondRun = snapshotUsage(server, 'ses_1')
  assert.equal(diffUsage(firstRun, secondRun).tokens.input, 5)
  assert.equal(diffUsage(firstRun, secondRun).steps, 1)
})

test('deleteSessionUsage forgets one session without touching the others', function () {
  const server = { id: 's1' }
  addStepUsage(server, 'ses_keep', { tokens: { input: 5 }, cost: 0.1 })
  addStepUsage(server, 'ses_drop', { tokens: { input: 7 }, cost: 0.2 })
  assert.equal(server.usageBySession.size, 2)

  deleteSessionUsage(server, 'ses_drop')
  assert.equal(server.usageBySession.size, 1)
  assert.equal(server.usageBySession.has('ses_drop'), false)
  assert.equal(usageOf(server, 'ses_keep').tokens.input, 5, 'another session is untouched')
})

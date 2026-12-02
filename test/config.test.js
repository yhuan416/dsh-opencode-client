/**
 * Scope D: `delegate.autoArchiveAfterHours` normalization.
 *
 * The safe default is "off": a missing, negative, non-numeric or non-finite
 * value must collapse to `0`, never to "archive now". The option is nested under
 * `delegate` because it is fleet-wide, not a per-remote setting.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AUTO_ARCHIVE_DEFAULT_HOURS, AUTO_ARCHIVE_MAX_HOURS, AUTO_ARCHIVE_MIN_HOURS, normalizeAllowedModels, normalizeAutoArchiveHours, parseAllowedModels, normalizeDelegateOptions, normalizeServers, normalizeVariant, normalizeWaitMs, WAIT_MS_DEFAULT } from '../lib/config.js'

test('autoArchiveAfterHours defaults to 0 (off) for missing / invalid values', function () {
  assert.equal(AUTO_ARCHIVE_DEFAULT_HOURS, 0)
  for (const raw of [undefined, null, 0, -1, -72, '72', 'abc', true, {}, [], NaN, Infinity, -Infinity, 1e-9, 1e-6]) {
    assert.equal(normalizeAutoArchiveHours(raw), 0, 'invalid value ' + String(raw) + ' must mean off')
  }
})

test('autoArchiveAfterHours keeps a positive number of hours (fractional allowed) and caps absurd values', function () {
  assert.equal(normalizeAutoArchiveHours(72), 72)
  assert.equal(normalizeAutoArchiveHours(1), 1)
  assert.equal(normalizeAutoArchiveHours(0.5), 0.5)
  assert.equal(normalizeAutoArchiveHours(AUTO_ARCHIVE_MIN_HOURS), AUTO_ARCHIVE_MIN_HOURS, 'one minute is the smallest accepted threshold')
  assert.equal(normalizeAutoArchiveHours(AUTO_ARCHIVE_MIN_HOURS / 2), 0, 'a sub-minute positive value would mean "archive immediately", so it falls back to off')
  assert.equal(normalizeAutoArchiveHours(AUTO_ARCHIVE_MAX_HOURS + 1), AUTO_ARCHIVE_MAX_HOURS, 'a typo must not overflow the threshold arithmetic')
})

test('delegate options normalize to an explicit default block', function () {
  assert.deepEqual(normalizeDelegateOptions(undefined), { autoArchiveAfterHours: 0, waitMs: WAIT_MS_DEFAULT, allowedModels: undefined })
  assert.deepEqual(normalizeDelegateOptions(null), { autoArchiveAfterHours: 0, waitMs: WAIT_MS_DEFAULT, allowedModels: undefined })
  assert.deepEqual(normalizeDelegateOptions('nope'), { autoArchiveAfterHours: 0, waitMs: WAIT_MS_DEFAULT, allowedModels: undefined })
  assert.deepEqual(normalizeDelegateOptions({ autoArchiveAfterHours: 72 }), { autoArchiveAfterHours: 72, waitMs: WAIT_MS_DEFAULT, allowedModels: undefined })
  assert.deepEqual(normalizeDelegateOptions({ autoArchiveAfterHours: '72' }), { autoArchiveAfterHours: 0, waitMs: WAIT_MS_DEFAULT, allowedModels: undefined }, 'YAML strings are not numbers here')
})

test('waitMs defaults to 15 minutes, accepts a positive number, and 0 means no deadline', function () {
  assert.equal(WAIT_MS_DEFAULT, 900000)
  // A typo must keep the known default, never "wait forever" and never "time out now".
  for (const raw of [undefined, null, -1, 0.5 * -1, '900000', 'abc', true, {}, [], NaN, Infinity, -Infinity]) {
    assert.equal(normalizeWaitMs(raw), WAIT_MS_DEFAULT, 'invalid value ' + String(raw) + ' must keep the default')
  }
  assert.equal(normalizeWaitMs(0), 0, '0 is the explicit no-deadline opt-in')
  assert.equal(normalizeWaitMs('0'), WAIT_MS_DEFAULT, 'a quoted "0" is a string, not the no-deadline opt-in')
  assert.equal(normalizeWaitMs(1500), 1500)
  assert.equal(normalizeWaitMs(3600000), 3600000)
})
test('allowedModels parses per server and as a fleet default', function () {
  const servers = normalizeServers([
    { id: 'a', url: 'http://a', allowedModels: ['p/m#high', 'broken'] },
    { id: 'b', url: 'http://b' },
  ])
  assert.deepEqual(servers[0].allowedModels, [{ providerID: 'p', modelID: 'm', variant: 'high' }], 'an invalid sibling narrows the list instead of widening it')
  assert.equal(servers[0].allowedModelsSource, 'servers[].allowedModels')
  assert.equal(servers[1].allowedModels, undefined)
  assert.equal(servers[1].allowedModelsSource, undefined, 'the source stays truthful for fleet-filled lists')

  assert.deepEqual(normalizeDelegateOptions({ allowedModels: ['p/m'] }).allowedModels, [{ providerID: 'p', modelID: 'm' }])
  assert.equal(normalizeDelegateOptions({ allowedModels: 'p/m' }).allowedModels, undefined, 'a string instead of a list is ignored')
})

test('variant normalization folds #default into "no variant" and keeps #* intact', function () {
  assert.equal(normalizeVariant(undefined), undefined)
  assert.equal(normalizeVariant(''), undefined)
  assert.equal(normalizeVariant('default'), undefined)
  assert.equal(normalizeVariant('high'), 'high')
  assert.equal(normalizeVariant('*'), '*')
})

test('normalizeAllowedModels is exported for the policy and never mutates its input', function () {
  const raw = ['p/m#high']
  const first = normalizeAllowedModels(raw)
  assert.deepEqual(raw, ['p/m#high'])
  assert.deepEqual(first, [{ providerID: 'p', modelID: 'm', variant: 'high' }])
})

test('allowlist entries are trimmed before parsing', function () {
  assert.deepEqual(normalizeAllowedModels([' p/m#high ', 'a/b#*']), [
    { providerID: 'p', modelID: 'm', variant: 'high' },
    { providerID: 'a', modelID: 'b', variant: '*' },
  ])
})

test('a declared per-server list stays declared when it is empty or invalid', function () {
  const servers = normalizeServers([
    { id: 'a', url: 'http://a', allowedModels: [] },
    { id: 'b', url: 'http://b', allowedModels: ['broken'] },
    { id: 'c', url: 'http://c' },
  ])
  assert.equal(servers[0].allowedModelsDeclared, true, 'an empty list is a declaration')
  assert.equal(servers[0].allowedModelsOptOut, true, 'an explicit empty list opts out of the fleet list')
  assert.equal(servers[0].allowedModels, undefined)
  assert.equal(servers[1].allowedModelsDeclared, true)
  assert.equal(servers[1].allowedModelsOptOut, undefined, 'all-invalid is a typo, not an opt-out: the fleet list still applies')
  assert.equal(servers[1].allowedModels, undefined)
  assert.deepEqual(servers[1].allowedModelsInvalid, ['broken'], 'the dropped entry is reported for the startup warning')
  assert.equal(servers[2].allowedModelsDeclared, undefined)
})

test('parseAllowedModels reports dropped entries instead of hiding them', function () {
  assert.deepEqual(parseAllowedModels(undefined), { entries: undefined, invalid: [] })
  assert.deepEqual(parseAllowedModels('p/m'), { entries: undefined, invalid: ['p/m'] }, 'a string instead of a list is one bad entry')
  assert.deepEqual(parseAllowedModels(['p/m', 'nope', null]), {
    entries: [{ providerID: 'p', modelID: 'm' }],
    invalid: ['nope', null],
  })
})

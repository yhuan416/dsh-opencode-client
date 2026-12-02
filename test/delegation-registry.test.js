/**
 * Durable delegation registry (scope C): the plugin-created-session identity
 * that archive eligibility rests on.
 *
 * The integration tests at the bottom use the real host packages
 * (`@deepseek-ai/dsh-storage-domain` + the JSON backend) when this host ships
 * them, so the declared domain spec, the per-record layout, the schema
 * validation and the restart reload are exercised end to end rather than
 * against a hand-written fake. They skip on a host without dsh installed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  DEFAULT_MAX,
  DOMAIN_NAME,
  TABLE_NAME,
  buildDomainSpec,
  createDelegationRegistry,
  loadHostStorageModules,
  registryKey,
  registryKeyParts,
} from '../lib/delegation-registry.js'

const hostStorage = await loadHostStorageModules()

/** Resolve the host storage runtime (facility + JSON backend) for integration tests. */
async function loadHostStorageRuntime() {
  const anchors = []
  const globalPrefix = join(dirname(process.execPath), '..', 'lib', 'node_modules', '@deepseek-ai')
  anchors.push(join(globalPrefix, 'dsh', 'package.json'))
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '') anchors.push(join(process.env.DSH_HOME, 'profiles', 'web', 'package.json'))
  for (const anchor of anchors) {
    try {
      const require = createRequire(anchor)
      const domainEntry = require.resolve('@deepseek-ai/dsh-storage-domain')
      const jsonEntry = require.resolve('@deepseek-ai/dsh-storage-json')
      const domainModule = await import(pathToFileURL(domainEntry).href)
      const jsonModule = await import(pathToFileURL(jsonEntry).href)
      return { DomainFacility: domainModule.DomainFacility, JsonStorageBackend: jsonModule.JsonStorageBackend }
    } catch (error) {
      // next anchor
    }
  }
  return null
}

/** Minimal duck-typed storage-domain vocabulary (the real one is used in the integration tests). */
function fakeModules() {
  // Scope D's optional marker exercises `.optional()` too.
  const schema = function () {
    const unit = { min: function () { return unit }, nullable: function () { return unit }, optional: function () { return unit } }
    return unit
  }
  return {
    defineDomain: function (spec) { return spec },
    domainTable: function (valueSchema) { return { valueSchema: valueSchema } },
    z: { object: function () { return {} }, string: schema, number: schema, boolean: schema },
  }
}

/** Poll until `predicate()` is truthy: the durable write chain settles off the event loop. */
async function waitFor(predicate, timeoutMs) {
  const limit = timeoutMs === undefined ? 2000 : timeoutMs
  const startedAt = Date.now()
  for (;;) {
    let value
    try { value = predicate() } catch (error) { value = undefined }
    if (value) return value
    if (Date.now() - startedAt > limit) throw new Error('timed out waiting for condition')
    await new Promise(function (done) { setTimeout(done, 10) })
  }
}

function fakeCtx(backend, events) {
  return {
    storage: { backend: { get: function () { return backend } } },
    logger: { warn: function () {}, info: function () {}, error: function () {} },
    emit: function () { if (Array.isArray(events)) events.push(Array.prototype.slice.call(arguments)) },
  }
}

test('registryKey is a path-safe per-record document key and round-trips the pair', function () {
  const key = registryKey('n100', 'ses_AbC-123')
  assert.match(key, /^[A-Za-z0-9_-]+$/, 'the JSON backend only accepts [A-Za-z0-9_-]+ document keys')
  assert.deepEqual(registryKeyParts(key), { serverId: 'n100', sessionId: 'ses_AbC-123' })
  assert.notEqual(registryKey('a', 'b\u0000c'), registryKey('a', 'b'), 'NUL joining stays unambiguous')
  // A foreign/garbage key is never decoded into a phantom pair.
  assert.equal(registryKeyParts('!!!!'), undefined)
})

test('recordStart/recordSettle/markArchived keep the minimal row shape and list newest first', function () {
  const registry = createDelegationRegistry({ now: function () { return 5000 } })
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_a' })
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_b' })
  registry.recordSettle('n100', 'ses_b', { stopReason: 'completed' })
  assert.equal(registry.markArchived('n100', 'ses_b', 4242), true)
  assert.deepEqual(registry.get('n100', 'ses_b'), {
    serverId: 'n100',
    sessionId: 'ses_b',
    createdAt: 5000,
    stopReason: 'completed',
    settledAt: 5000,
    archivedAt: 4242,
    archiveHandledAt: 4242,
    activityDeferredAt: null,
    lastArchiveAttemptAt: null,
    archiveFailures: 0,
    lastArchiveError: null,
    stale: false,
  })
  assert.equal(registry.get('n100', 'ses_a').stopReason, null, 'a started-but-unsettled row reads as running')
  assert.equal(registry.markArchived('n100', 'ses_unknown', 1), false, 'never invent a row from an archive action')
  // Scope D: a manual unarchive clears archivedAt but not the once-only marker,
  // so the automatic sweep cannot chase a session the user restored.
  assert.equal(registry.markArchived('n100', 'ses_b', null), true)
  assert.equal(registry.get('n100', 'ses_b').archivedAt, null)
  assert.equal(registry.get('n100', 'ses_b').archiveHandledAt, 4242)
  const listed = registry.list()
  assert.equal(listed.total, 2)
  assert.deepEqual(listed.rows.map(function (row) { return row.sessionId }), ['ses_a', 'ses_b'], 'equal createdAt: ties keep insertion (creation) order')
  const filtered = registry.list({ serverId: 'e5' })
  assert.equal(filtered.total, 0)
  assert.equal(registry.has('n100', 'ses_a'), true)
  assert.equal(registry.has('e5', 'ses_a'), false, 'session ids are only unique per server')
})

test('markArchiveHandled / markArchiveFailure never claim archivedAt, and a success resets retries', function () {
  const registry = createDelegationRegistry({ now: function () { return 5000 } })
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_sweep' })
  registry.recordSettle('n100', 'ses_sweep', { stopReason: 'completed' })
  // A vanished session (or one already archived): handled marker + diagnostic only.
  // An unconfirmed PATCH never uses this entry point (it goes through markArchiveFailure).
  assert.equal(registry.markArchiveHandled('n100', 'ses_sweep', { at: 6000, error: 'session.get 404' }), true)
  let row = registry.get('n100', 'ses_sweep')
  assert.equal(row.archiveHandledAt, 6000)
  assert.equal(row.archivedAt, null, 'markArchiveHandled must never write archivedAt')
  assert.match(String(row.lastArchiveError), /session.get 404/)
  // A failed PATCH: retry bookkeeping only, the row stays a candidate.
  assert.equal(registry.markArchiveFailure('n100', 'ses_sweep', { at: 7000, error: 'HTTP 500: boom' }), true)
  row = registry.get('n100', 'ses_sweep')
  assert.equal(row.lastArchiveAttemptAt, 7000)
  assert.equal(row.archiveFailures, 1)
  assert.equal(row.archivedAt, null)
  assert.match(String(row.lastArchiveError), /HTTP 500/)
  registry.markArchiveFailure('n100', 'ses_sweep', { at: 8000, error: 'HTTP 500: boom again' })
  assert.equal(registry.get('n100', 'ses_sweep').archiveFailures, 2)
  // Neither helper invents a row from an unknown session.
  assert.equal(registry.markArchiveHandled('n100', 'ses_unknown', { at: 1 }), false)
  assert.equal(registry.markArchiveFailure('n100', 'ses_unknown', { at: 1 }), false)
  // A confirmed archive clears the retry bookkeeping.
  registry.markArchived('n100', 'ses_sweep', 4242)
  row = registry.get('n100', 'ses_sweep')
  assert.equal(row.archivedAt, 4242)
  assert.equal(row.archiveHandledAt, 4242)
  assert.equal(row.archiveFailures, 0)
  assert.equal(row.lastArchiveAttemptAt, null)
  assert.equal(row.lastArchiveError, null)
})

test('a settle without a start still registers the session, classified as error (never completed)', function () {
  const registry = createDelegationRegistry({ now: function () { return 7000 } })
  registry.recordSettle('n100', 'ses_late', {})
  const row = registry.get('n100', 'ses_late')
  assert.equal(row.stopReason, 'error')
  assert.equal(registry.has('n100', 'ses_late'), true)
})

test('capacity is bounded: the oldest rows are evicted first', function () {
  let clock = 1000
  const registry = createDelegationRegistry({ max: 3, now: function () { return clock++ } })
  for (let index = 0; index < 5; index += 1) registry.recordStart({ serverId: 'n100', sessionId: 'ses_' + index })
  assert.equal(registry.size(), 3)
  assert.deepEqual(registry.list().rows.map(function (row) { return row.sessionId }), ['ses_4', 'ses_3', 'ses_2'])
  assert.equal(DEFAULT_MAX, 2000)
})

test('a duplicate start keeps the original row (session identity does not change)', function () {
  let clock = 1000
  const registry = createDelegationRegistry({ now: function () { return clock++ } })
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_dup' })
  registry.recordSettle('n100', 'ses_dup', { stopReason: 'completed' })
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_dup' })
  assert.equal(registry.get('n100', 'ses_dup').createdAt, 1000)
  assert.equal(registry.get('n100', 'ses_dup').stopReason, 'completed')
  assert.equal(registry.size(), 1)
})

test('writes made before the storage attaches are buffered and flushed afterwards', async function () {
  const puts = []
  const fakeDomain = {
    table: function () {
      return {
        entries: function () { return [][Symbol.iterator]() },
        put: function (key, value) { puts.push({ key: key, value: value }); return Promise.resolve() },
        delete: function () { return Promise.resolve(true) },
      }
    },
    close: function () { return Promise.resolve() },
  }
  const registry = createDelegationRegistry({
    loadStorageModules: async function () { return fakeModules() },
  })
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_early' })
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_early_2' })
  const facility = { open: function () { return Promise.resolve(fakeDomain) } }
  await registry.attachStorage(facility)
  assert.equal(registry.describeStorage().mode, 'storage-domain')
  // The durable writes are queued on the domain's write chain, not synchronous.
  await new Promise(function (done) { setTimeout(done, 10) })
  // The two buffered rows were written once each, with the minimal shape.
  assert.equal(puts.length, 2)
  assert.deepEqual(puts.map(function (entry) { return registryKeyParts(entry.key).sessionId }).sort(), ['ses_early', 'ses_early_2'])
  assert.deepEqual(Object.keys(puts[0].value).sort(), ['activityDeferredAt', 'archiveFailures', 'archiveHandledAt', 'archivedAt', 'createdAt', 'lastArchiveAttemptAt', 'lastArchiveError', 'serverId', 'sessionId', 'settledAt', 'stale', 'stopReason'])
  // Writes after the attach go straight through the domain handle.
  registry.recordSettle('n100', 'ses_early', { stopReason: 'completed' })
  await new Promise(function (done) { setTimeout(done, 10) })
  assert.equal(puts.length, 3)
  assert.equal(puts[2].value.stopReason, 'completed')
})

test('a failing durable write is fail-open: the registry keeps working and records the failure', async function () {
  const fakeDomain = {
    table: function () {
      return {
        entries: function () { return [][Symbol.iterator]() },
        put: function () { return Promise.reject(new Error('disk full')) },
        delete: function () { return Promise.resolve(true) },
      }
    },
    close: function () { return Promise.resolve() },
  }
  const registry = createDelegationRegistry({
    loadStorageModules: async function () { return fakeModules() },
  })
  await registry.attachStorage({ open: function () { return Promise.resolve(fakeDomain) } })
  // Neither call may throw: a lost registry row must never fail a delegation.
  assert.doesNotThrow(function () { registry.recordStart({ serverId: 'n100', sessionId: 'ses_fail' }) })
  assert.doesNotThrow(function () { registry.recordSettle('n100', 'ses_fail', { stopReason: 'completed' }) })
  await new Promise(function (done) { setTimeout(done, 10) })
  assert.equal(registry.has('n100', 'ses_fail'), true, 'memory stays authoritative even when the medium fails')
  assert.match(String(registry.describeStorage().lastPersistError), /disk full/)
})

test('a storage domain that cannot open degrades to an in-memory registry instead of failing the plugin', async function () {
  const registry = createDelegationRegistry()
  const opened = await registry.attachStorage({ open: function () { return Promise.reject(new Error('version-mismatch')) } })
  assert.equal(opened, null)
  assert.equal(registry.describeStorage().mode, 'memory')
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_mem' })
  assert.equal(registry.has('n100', 'ses_mem'), true)
})

test('a host without the storage package keeps an in-memory registry', async function () {
  const registry = createDelegationRegistry({ loadStorageModules: async function () { return null } })
  const opened = await registry.attachStorage({ open: function () { throw new Error('must not be called') } })
  assert.equal(opened, null)
  assert.equal(registry.describeStorage().mode, 'memory')
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_offline' })
  assert.equal(registry.size(), 1)
})

test('the declared domain spec is accepted by the host vocabulary and validates the minimal schema', function (t) {
  if (hostStorage === null) return t.skip('host @deepseek-ai/dsh-storage-domain is not resolvable')
  const spec = buildDomainSpec(hostStorage)
  assert.equal(spec.name, DOMAIN_NAME)
  assert.equal(spec.version, 1)
  assert.equal(spec.layout, 'per-record')
  assert.equal(spec.invalidRecords, 'backup-and-skip')
  assert.deepEqual(Object.keys(spec.tables), [TABLE_NAME])
  const schema = spec.tables[TABLE_NAME].valueSchema
  assert.deepEqual(schema.parse({ serverId: 'n100', sessionId: 'ses_a', createdAt: 1, stopReason: null, settledAt: null, archivedAt: null }), {
    serverId: 'n100',
    sessionId: 'ses_a',
    createdAt: 1,
    stopReason: null,
    settledAt: null,
    archivedAt: null,
  })
  assert.throws(function () { schema.parse({ serverId: 'n100', sessionId: 'ses_a', createdAt: 'yesterday', stopReason: null, settledAt: null, archivedAt: null }) })
  // Scope D's marker is additive/optional: rows written before it still parse,
  // and a new row keeps its value.
  assert.deepEqual(schema.parse({ serverId: 'n100', sessionId: 'ses_a', createdAt: 1, stopReason: 'completed', settledAt: 2, archivedAt: null }), {
    serverId: 'n100',
    sessionId: 'ses_a',
    createdAt: 1,
    stopReason: 'completed',
    settledAt: 2,
    archivedAt: null,
  })
  assert.equal(schema.parse({ serverId: 'n100', sessionId: 'ses_a', createdAt: 1, stopReason: 'completed', settledAt: 2, archivedAt: 3, archiveHandledAt: 3 }).archiveHandledAt, 3)
})

test('integration: real domain + JSON backend — rows survive a registry restart (new instance reloads them)', async function (t) {
  if (hostStorage === null) return t.skip('host storage packages are not resolvable')
  const runtime = await loadHostStorageRuntime()
  if (runtime === null) return t.skip('host storage runtime is not resolvable')
  const root = mkdtempSync(join(tmpdir(), 'dsh-oc-registry-'))
  try {
    const backend = new runtime.JsonStorageBackend(root)
    const facility = new runtime.DomainFacility(fakeCtx(backend), { backend: 'json' })
    const first = createDelegationRegistry({ loadStorageModules: async function () { return hostStorage } })
    const domain = await first.attachStorage(facility)
    assert.notEqual(domain, null, 'the declared domain opens over the real JSON backend')
    assert.equal(first.describeStorage().mode, 'storage-domain')
    first.recordStart({ serverId: 'n100', sessionId: 'ses_keep' })
    first.recordSettle('n100', 'ses_keep', { stopReason: 'completed' })
    first.markArchived('n100', 'ses_keep', 4242)
    first.recordStart({ serverId: 'e5', sessionId: 'ses_err' })
    first.recordSettle('e5', 'ses_err', { stopReason: 'error' })
    await first.close()

    // A new plugin process opens the same domain: the archive eligibility and
    // the outcome must still be there (this is what "restart survived" means).
    const second = createDelegationRegistry({ loadStorageModules: async function () { return hostStorage } })
    await second.attachStorage(facility)
    assert.equal(second.has('n100', 'ses_keep'), true)
    assert.equal(second.has('e5', 'ses_err'), true)
    assert.equal(second.has('n100', 'ses_handmade'), false)
    const rows = second.list().rows
    assert.equal(rows.length, 2)
    const keep = second.get('n100', 'ses_keep')
    assert.equal(keep.stopReason, 'completed')
    assert.equal(keep.archivedAt, 4242)
    assert.equal(second.get('e5', 'ses_err').stopReason, 'error')
    await second.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('integration: a corrupt per-record document is skipped, not fatal (fail-open)', async function (t) {
  if (hostStorage === null) return t.skip('host storage packages are not resolvable')
  const runtime = await loadHostStorageRuntime()
  if (runtime === null) return t.skip('host storage runtime is not resolvable')
  const root = mkdtempSync(join(tmpdir(), 'dsh-oc-registry-'))
  try {
    const backend = new runtime.JsonStorageBackend(root)
    const facility = new runtime.DomainFacility(fakeCtx(backend), { backend: 'json' })
    const first = createDelegationRegistry({ loadStorageModules: async function () { return hostStorage } })
    await first.attachStorage(facility)
    first.recordStart({ serverId: 'n100', sessionId: 'ses_good' })
    first.recordSettle('n100', 'ses_good', { stopReason: 'completed' })
    await first.close()

    const tableDir = join(root, DOMAIN_NAME, TABLE_NAME)
    mkdirSync(tableDir, { recursive: true })
    writeFileSync(join(tableDir, 'garbage.json'), '{not json', 'utf8')
    // A structurally valid document whose record fails the schema is moved
    // aside by `invalidRecords: backup-and-skip` instead of rejecting the open.
    const badKey = registryKey('n100', 'ses_badschema')
    writeFileSync(join(tableDir, badKey + '.json'), JSON.stringify({ version: 1, record: { serverId: 'n100', sessionId: 'ses_badschema', createdAt: 'not-a-number', stopReason: null, settledAt: null, archivedAt: null } }), 'utf8')

    const second = createDelegationRegistry({ loadStorageModules: async function () { return hostStorage } })
    const opened = await second.attachStorage(facility)
    assert.notEqual(opened, null, 'a corrupt record must not make the registry unavailable')
    assert.equal(second.has('n100', 'ses_good'), true, 'healthy rows are still loaded')
    assert.equal(second.has('n100', 'ses_badschema'), false, 'the invalid record is skipped, not guessed')
    await second.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('integration: the JSON root holds one inspectable document per delegation (no repo/user-home paths)', async function (t) {
  if (hostStorage === null) return t.skip('host storage packages are not resolvable')
  const runtime = await loadHostStorageRuntime()
  if (runtime === null) return t.skip('host storage runtime is not resolvable')
  const root = mkdtempSync(join(tmpdir(), 'dsh-oc-registry-'))
  try {
    const backend = new runtime.JsonStorageBackend(root)
    const facility = new runtime.DomainFacility(fakeCtx(backend), { backend: 'json' })
    const registry = createDelegationRegistry({ loadStorageModules: async function () { return hostStorage } })
    await registry.attachStorage(facility)
    registry.recordStart({ serverId: 'n100', sessionId: 'ses_doc' })
    registry.recordSettle('n100', 'ses_doc', { stopReason: 'completed' })
    const docPath = join(root, DOMAIN_NAME, TABLE_NAME, registryKey('n100', 'ses_doc') + '.json')
    await waitFor(function () { return existsSync(docPath) })
    const doc = JSON.parse(readFileSync(docPath, 'utf8'))
    assert.equal(doc.version, 1)
    assert.deepEqual(doc.record, {
      serverId: 'n100',
      sessionId: 'ses_doc',
      createdAt: doc.record.createdAt,
      stopReason: 'completed',
      settledAt: doc.record.settledAt,
      archivedAt: null,
      archiveHandledAt: null,
      activityDeferredAt: null,
      lastArchiveAttemptAt: null,
      archiveFailures: 0,
      lastArchiveError: null,
      stale: false,
    })
    // Rollback compatibility: an older build's schema (the scope-B/C fields
    // only) must still parse a document written by this build — it strips the
    // additive scope-D fields instead of rejecting the record. That is why the
    // domain version stays 1 instead of bumping with `compatibleVersions`.
    const oldSchema = hostStorage.z.object({
      serverId: hostStorage.z.string().min(1),
      sessionId: hostStorage.z.string().min(1),
      createdAt: hostStorage.z.number(),
      stopReason: hostStorage.z.string().nullable(),
      settledAt: hostStorage.z.number().nullable(),
      archivedAt: hostStorage.z.number().nullable(),
    })
    assert.doesNotThrow(function () { oldSchema.parse(doc.record) })
    assert.equal(oldSchema.parse(doc.record).sessionId, 'ses_doc')
    assert.ok(typeof doc.record.settledAt === 'number' && doc.record.settledAt >= doc.record.createdAt, 'the completion time is stored for the scope D threshold')
    assert.doesNotMatch(JSON.stringify(doc.record), /prompt|message|token|password/i, 'only the minimal identity fields are stored')
    await registry.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('markActivityDeferred records an independent skip marker, never a handled/archived claim', function () {
  const registry = createDelegationRegistry({ now: function () { return 9000 } })
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_defer' })
  registry.recordSettle('n100', 'ses_defer', { stopReason: 'completed', settledAt: 8000 })
  assert.equal(registry.markActivityDeferred('n100', 'ses_defer', { at: 8500 }), true)
  const row = registry.get('n100', 'ses_defer')
  assert.equal(row.activityDeferredAt, 8500)
  assert.equal(row.archiveHandledAt, null, 'a daily re-check may still archive the row later')
  assert.equal(row.archivedAt, null)
  assert.equal(registry.markActivityDeferred('n100', 'ses_unknown', { at: 1 }), false, 'only registered rows can be marked')
  // The marker is visible to the registry list (the sweep reads it as a candidate filter).
  assert.equal(registry.list({ sessionId: 'ses_defer' }).rows[0].activityDeferredAt, 8500)
})

test('close() is idempotent: a second disposer call does not close the domain again', async function () {
  let closes = 0
  const fakeDomain = {
    table: function () {
      return {
        entries: function () { return [][Symbol.iterator]() },
        put: function () { return Promise.resolve() },
        delete: function () { return Promise.resolve(true) },
      }
    },
    close: function () { closes += 1; return Promise.resolve() },
  }
  const registry = createDelegationRegistry({
    loadStorageModules: async function () { return fakeModules() },
  })
  await registry.attachStorage({ open: function () { return Promise.resolve(fakeDomain) } })
  assert.equal(registry.describeStorage().mode, 'storage-domain')
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_close' })
  await registry.close()
  await registry.close()
  assert.equal(closes, 1, 'the domain handle is closed exactly once')
  assert.equal(registry.describeStorage().mode, 'memory')
})

const HOUR_MS = 60 * 60 * 1000

test('a row whose owning process died before settling is loaded as stale + aborted (P2-3)', async function () {
  const now = 1_000_000_000_000
  const entries = [
    ['k1', { serverId: 'n100', sessionId: 'ses_orphan', createdAt: now - 25 * HOUR_MS, stopReason: null, settledAt: null, archivedAt: null }],
    ['k2', { serverId: 'n100', sessionId: 'ses_fresh', createdAt: now - 1 * HOUR_MS, stopReason: null, settledAt: null, archivedAt: null }],
    ['k3', { serverId: 'n100', sessionId: 'ses_done', createdAt: now - 50 * HOUR_MS, stopReason: 'completed', settledAt: now - 49 * HOUR_MS, archivedAt: null }],
  ]
  const puts = []
  const fakeDomain = {
    table: function () {
      return {
        entries: function () { return entries[Symbol.iterator]() },
        put: function (key, value) { puts.push({ key: key, value: value }); return Promise.resolve() },
        delete: function () { return Promise.resolve(true) },
      }
    },
    close: function () { return Promise.resolve() },
  }
  const registry = createDelegationRegistry({
    now: function () { return now },
    loadStorageModules: async function () { return fakeModules() },
  })
  try {
    await registry.attachStorage({ open: function () { return Promise.resolve(fakeDomain) } })
    const orphan = registry.get('n100', 'ses_orphan')
    assert.equal(orphan.stale, true, 'a >24 h unsettled row is marked stale')
    assert.equal(orphan.stopReason, 'aborted', 'and treated as aborted, not running')
    assert.equal(orphan.settledAt, now - 25 * HOUR_MS, 'settled at its creation time')
    assert.equal(orphan.archiveHandledAt, null, 'stale is not "handled": it can still be archived')
    const fresh = registry.get('n100', 'ses_fresh')
    assert.equal(fresh.stale, false, 'a recent unsettled row is a live run, not an orphan')
    assert.equal(fresh.stopReason, null)
    assert.equal(registry.get('n100', 'ses_done').stale, false, 'a settled row is never stale')
    // The corrected row is written back so the next restart does not depend on
    // the clock window again.
    await waitFor(function () {
      return puts.some(function (entry) {
        return entry.key === registryKey('n100', 'ses_orphan') && entry.value.stale === true && entry.value.stopReason === 'aborted'
      })
    })
  } finally {
    await registry.close()
  }
})

test('capacity eviction keeps archived/handled rows (tombstones) so unarchive still works (P2-4)', function () {
  // Live rows are capped at `max`; tombstones get their own larger bound. Before
  // this, an archived row was evicted by `createdAt` like any other and the
  // session became "not a delegation" (unarchive refused) after ~18 more days.
  const registry = createDelegationRegistry({ max: 2, tombstoneMax: 2 })
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_a', createdAt: 1000 })
  registry.markArchived('n100', 'ses_a', 1500)
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_b', createdAt: 2000 })
  registry.markArchived('n100', 'ses_b', 2500)
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_c', createdAt: 3000 })
  registry.markArchived('n100', 'ses_c', 3500)
  // Three tombstones against a cap of two: only the oldest tombstone goes.
  assert.equal(registry.has('n100', 'ses_a'), false, 'the oldest tombstone is evicted beyond the tombstone cap')
  assert.equal(registry.has('n100', 'ses_b'), true)
  assert.equal(registry.has('n100', 'ses_c'), true)
  // Live rows do not evict tombstones: add three live rows against max=2.
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_d', createdAt: 4000 })
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_e', createdAt: 5000 })
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_f', createdAt: 6000 })
  assert.equal(registry.has('n100', 'ses_d'), false, 'the oldest live row is evicted at the live cap')
  assert.equal(registry.has('n100', 'ses_e'), true)
  assert.equal(registry.has('n100', 'ses_f'), true)
  assert.equal(registry.has('n100', 'ses_b'), true, 'live-row eviction never touches an archived tombstone')
  assert.equal(registry.has('n100', 'ses_c'), true)
  assert.equal(registry.size(), 4)
})

test('concurrent close() calls share one drain/close promise and never report storage-domain while draining (P2-6)', async function () {
  let closes = 0
  let resolveClose
  const fakeDomain = {
    table: function () {
      return {
        entries: function () { return [][Symbol.iterator]() },
        put: function () { return Promise.resolve() },
        delete: function () { return Promise.resolve(true) },
      }
    },
    close: function () {
      closes += 1
      return new Promise(function (resolve) { resolveClose = resolve })
    },
  }
  const registry = createDelegationRegistry({ loadStorageModules: async function () { return fakeModules() } })
  await registry.attachStorage({ open: function () { return Promise.resolve(fakeDomain) } })
  registry.recordStart({ serverId: 'n100', sessionId: 'ses_close2' })
  assert.equal(registry.describeStorage().mode, 'storage-domain')
  const first = registry.close()
  // While the drain/close is in flight the registry is no longer a durable store:
  // the bogus `phase='domain'` window used to report `storage-domain` here.
  assert.equal(registry.describeStorage().mode, 'memory', 'draining reports memory, not a false storage-domain')
  const second = registry.close()
  assert.equal(second, first, 'the second close returns the in-flight drain promise')
  await new Promise(function (done) { setTimeout(done, 10) })
  assert.equal(closes, 1)
  resolveClose()
  await Promise.all([first, second])
  assert.equal(closes, 1, 'the domain is still closed exactly once')
  assert.equal(registry.describeStorage().mode, 'memory')
})

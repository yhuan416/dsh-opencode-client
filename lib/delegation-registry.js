/**
 * Durable registry of the OpenCode sessions this plugin created by delegation.
 *
 * The process-local run ledger (`lib/ledger.js`) answers "what did I delegate
 * in this process"; it is deliberately not persisted. Archive eligibility is a
 * different question that must survive a restart: "did *this plugin* create
 * that remote session?" — the only safe basis for `opencode_session_archive`,
 * because archiving a session the user created by hand is not ours to do.
 *
 * Storage follows the dsh host contract, not the plugin's own file handling:
 * the registry opens an own schema-validated domain through `ctx.storageDomain`
 * (mounted by the shared dsh base over the JSON backend). Nothing is written to
 * the repository, to an arbitrary path under the user's home, or into session
 * events. The profile may not mount `storage-domain`; then the registry keeps
 * working in memory and reports that mode, so the archive tool can say that
 * sessions delegated before the restart are unknown instead of guessing.
 *
 * Rows are minimal on purpose — server id, session id, createdAt, stopReason,
 * settledAt, archivedAt, archiveHandledAt, and scope D's retry bookkeeping
 * (`lastArchiveAttemptAt`, `archiveFailures`, `lastArchiveError`). No message
 * bodies, no prompts, no task text, no credentials.
 *
 * `archiveHandledAt` is the scope-D "dealt with once" marker: it is set whenever
 * this plugin archives the session (manual tool or automatic sweep) and is never
 * cleared. A manual `unarchive` clears `archivedAt` (the session is active
 * again) but keeps `archiveHandledAt`, so the automatic sweep does not chase a
 * session the user deliberately restored. `archivedAt` is only written when a
 * `session.get` confirmed `time.archived`; only a session that vanished (or one
 * already archived on the server) records `archiveHandledAt` alone (see
 * `markArchiveHandled`). An unconfirmed/failed write is **not** handled: it is
 * recorded as a retry through `markArchiveFailure` (row backoff + server
 * cooldown), so it can still be archived after the server is fixed/upgraded.
 *
 * `lastArchiveAttemptAt`/`archiveFailures`/`lastArchiveError` gate retries of a
 * failed automatic archive attempt with exponential backoff, so a permanently
 * failing oldest row cannot occupy the per-pass quota every hour.
 *
 * `activityDeferredAt` is a separate, independent skip marker for a row the
 * sweep left alone because the session showed activity after its settle time (a
 * human continued or viewed it). It is neither `archivedAt` nor a permanent
 * `archiveHandledAt`: the sweep re-checks a deferred row once a day, but a
 * recently deferred row does not consume the per-pass quota, so fifty deferred
 * rows cannot starve the rest of the fleet.
 *
 * All of these are additive optional fields, so rows written by earlier builds
 * still validate and the domain version stays 1 (a version bump would make an
 * older build fall back to a memory registry on rollback).
 */
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

/** Domain/table names must match the host's `UNIT_NAME_RE` (`[a-z][a-z0-9_]*`). */
export const DOMAIN_NAME = 'opencode_client_delegations'
export const TABLE_NAME = 'delegations'
/** Bounded: the 2000 newest live delegations; the oldest rows are evicted first. */
export const DEFAULT_MAX = 2000
/**
 * Tombstones (`archivedAt`/`archiveHandledAt` set) get their own, larger bound.
 *
 * Evicting them together with live rows by `createdAt` used to make a session
 * unrecoverable: at ~2000 delegations per 21 days, an automatically archived row
 * (72 h after completion) only had its `archivedAt` for another ~18 days, and a
 * manual unarchive of an evicted row is refused ("not a session this plugin
 * created"). Keeping archived/handled rows until {@link DEFAULT_TOMBSTONE_MAX}
 * (the oldest tombstone is evicted beyond that) preserves the restore window
 * without letting the ledger grow unbounded. Note that `unarchive` only clears
 * `archivedAt`: the row keeps `archiveHandledAt` and therefore stays a tombstone
 * in this pool, competing for the 5000 slots by `createdAt`. A restored row can
 * still eventually be evicted once 5000 newer tombstones exist — the pool is
 * bounded, not a permanent ledger.
 */
export const DEFAULT_TOMBSTONE_MAX = 5000
/**
 * Orphan-row staleness window: a row loaded from storage with `stopReason:null`
 * is one whose process died between `recordStart` and `recordSettle` (there is
 * no other writer of that field). Such a row would otherwise read "running"
 * forever: the sweep only touches completed rows and a manual archive needs
 * `force=true`. Older than this threshold it is loaded as `stale:true` and
 * treated as `aborted` (settled at its creation time).
 */
export const DEFAULT_STALE_ORPHAN_MS = 24 * 60 * 60 * 1000

function positiveInt(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function text(value, max) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function errorText(error) {
  return String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
}

/**
 * Path-safe record key for one `(server, session)` pair.
 *
 * The JSON backend's `per-record` layout only accepts `[A-Za-z0-9_-]+` as a
 * document key, while a server id may contain dots or a session id other
 * characters; base64url of the NUL-joined pair is safe for every id and keeps
 * the key derived rather than opaque.
 */
export function registryKey(serverId, sessionId) {
  return Buffer.from(String(serverId) + '\u0000' + String(sessionId), 'utf8').toString('base64url')
}

/** The `(serverId, sessionId)` pair behind a record key, or undefined for a foreign key. */
export function registryKeyParts(key) {
  try {
    const decoded = Buffer.from(String(key), 'base64url').toString('utf8')
    const index = decoded.indexOf('\u0000')
    if (index <= 0) return undefined
    const serverId = decoded.slice(0, index)
    const sessionId = decoded.slice(index + 1)
    if (serverId === '' || sessionId === '') return undefined
    return { serverId: serverId, sessionId: sessionId }
  } catch (error) {
    return undefined
  }
}

/** One stored record, copied so callers cannot mutate the authoritative row. */
function snapshot(row) {
  return {
    serverId: row.serverId,
    sessionId: row.sessionId,
    createdAt: row.createdAt,
    stopReason: row.stopReason === undefined ? null : row.stopReason,
    settledAt: row.settledAt === undefined ? null : row.settledAt,
    archivedAt: row.archivedAt === undefined ? null : row.archivedAt,
    archiveHandledAt: row.archiveHandledAt === undefined ? null : row.archiveHandledAt,
    activityDeferredAt: row.activityDeferredAt === undefined ? null : row.activityDeferredAt,
    lastArchiveAttemptAt: row.lastArchiveAttemptAt === undefined ? null : row.lastArchiveAttemptAt,
    archiveFailures: row.archiveFailures === undefined ? 0 : row.archiveFailures,
    lastArchiveError: row.lastArchiveError === undefined ? null : row.lastArchiveError,
    // Loaded as an orphan (see DEFAULT_STALE_ORPHAN_MS): rendered as
    // "aborted (stale)" and no longer requiring `force=true` to archive.
    stale: row.stale === true,
  }
}

/**
 * The domain declaration handed to `ctx.storageDomain.open`.
 *
 * `per-record` keeps each delegation its own small document (point writes, and
 * a corrupt document reads as absent instead of rejecting the whole unit);
 * `backup-and-skip` then moves a record that fails the schema aside rather than
 * making the registry unavailable. Both are hints the host may not support:
 * a host that ignores them still stores the rows (possibly in one document),
 * which is why the code never reads the medium directly.
 */
export function buildDomainSpec(modules) {
  const z = modules.z
  const record = z.object({
    serverId: z.string().min(1),
    sessionId: z.string().min(1),
    createdAt: z.number(),
    stopReason: z.string().nullable(),
    // Completion time is what scope D's `autoArchiveAfterHours` threshold reads;
    // created/archived alone cannot answer "completed three days ago".
    settledAt: z.number().nullable(),
    archivedAt: z.number().nullable(),
    // Scope D: set when any plugin archive action touched the session and never
    // cleared, so a manual unarchive (which clears `archivedAt`) cannot make the
    // automatic sweep archive the session again. Optional so rows written before
    // scope D still validate (additive schema change, domain version unchanged).
    archiveHandledAt: z.number().nullable().optional(),
    // Scope D: independent skip marker for a row deferred because the session
    // showed activity after its settle time. Not a "handled" marker: the sweep
    // re-checks it after a day without spending the per-pass quota meanwhile.
    activityDeferredAt: z.number().nullable().optional(),
    // Scope D retry bookkeeping for failed automatic archive attempts (PATCH or
    // pre-check failure). `archiveFailures` drives the exponential backoff.
    lastArchiveAttemptAt: z.number().nullable().optional(),
    archiveFailures: z.number().nullable().optional(),
    lastArchiveError: z.string().nullable().optional(),
    // Additive: a row whose owning process died before settling is loaded as
    // stale + aborted so it converges instead of reading "running" forever.
    stale: z.boolean().nullable().optional(),
  })
  return modules.defineDomain({
    name: DOMAIN_NAME,
    version: 1,
    layout: 'per-record',
    invalidRecords: 'backup-and-skip',
    tables: { [TABLE_NAME]: modules.domainTable(record) },
  })
}

/**
 * Candidate `require()` anchors for host packages.
 *
 * This plugin is installed into a dsh profile, so `@deepseek-ai/*` host
 * packages are not its own dependencies: they resolve from the running dsh
 * installation (`lib/dsh-tools.js` uses the same anchors) or from the profile
 * (when `DSH_HOME` names it, and from the process entry point in tests).
 */
function hostAnchors() {
  const anchors = []
  const globalPrefix = path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', '@deepseek-ai')
  anchors.push(path.join(globalPrefix, 'dsh', 'package.json'))
  anchors.push(path.join(globalPrefix, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-storage-domain', 'package.json'))
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '') anchors.push(path.join(process.env.DSH_HOME, 'profiles', 'web', 'package.json'))
  if (process.argv[1] !== undefined) anchors.push(process.argv[1])
  return anchors
}

/**
 * Resolve the host pieces a declared domain needs — the domain vocabulary
 * (`defineDomain` / `domainTable`) and the zod instance its record schemas are
 * written with. Returns `null` when this host does not ship them (an older dsh,
 * or a profile without the storage stack): the caller falls back to memory.
 */
export async function loadHostStorageModules() {
  for (const anchor of hostAnchors()) {
    try {
      const require = createRequire(anchor)
      const domainEntry = require.resolve('@deepseek-ai/dsh-storage-domain')
      const domainModule = await import(pathToFileURL(domainEntry).href)
      if (typeof domainModule.defineDomain !== 'function' || typeof domainModule.domainTable !== 'function') continue
      // Resolve zod from the domain package first: its record schemas are the
      // ones the host's runtime parses, so the writer and reader share a major.
      let zodEntry
      try {
        zodEntry = createRequire(domainEntry).resolve('zod')
      } catch (error) {
        zodEntry = require.resolve('zod')
      }
      const zodModule = await import(pathToFileURL(zodEntry).href)
      const z = zodModule.z !== undefined ? zodModule.z : (zodModule.default !== undefined && zodModule.default.z !== undefined ? zodModule.default.z : zodModule.default)
      if (z === undefined || typeof z.object !== 'function') continue
      return { defineDomain: domainModule.defineDomain, domainTable: domainModule.domainTable, z: z }
    } catch (error) {
      // Try the next anchor; a host that ships none of this is a memory-only profile.
    }
  }
  return null
}

/**
 * Minimal durable registry. All reads are synchronous from memory; writes are
 * fail-open: a failed persistence attempt logs once and never rejects the
 * delegation that produced it (losing a registry row must not lose the run).
 *
 * @param options.max - rows kept, oldest evicted first (default 2000).
 * @param options.now - clock injection for tests.
 * @param options.logger - dsh logger (`warn`/`info` best effort).
 * @param options.loadStorageModules - test seam for {@link loadHostStorageModules}.
 */
export function createDelegationRegistry(options) {
  const settings = options === undefined || options === null ? {} : options
  const max = positiveInt(settings.max, DEFAULT_MAX)
  const tombstoneMax = positiveInt(settings.tombstoneMax, DEFAULT_TOMBSTONE_MAX)
  const staleAfterMs = typeof settings.staleAfterMs === 'number' && Number.isFinite(settings.staleAfterMs) && settings.staleAfterMs >= 0
    ? settings.staleAfterMs
    : DEFAULT_STALE_ORPHAN_MS
  const now = typeof settings.now === 'function' ? settings.now : Date.now
  const logger = settings.logger
  const loadStorageModules = typeof settings.loadStorageModules === 'function' ? settings.loadStorageModules : loadHostStorageModules
  /** key -> row (plain, immutable-by-convention store records). */
  const rows = new Map()
  /** Keys whose latest state still has to reach the medium (buffered before attach). */
  const dirty = new Set()
  /** pending (before attach) | opening (attach in flight) | domain (durable) | memory (no storage) */
  let phase = 'pending'
  let domain = null
  let attachAttempt = null
  /** Serializes durable writes in call order; a failed write never breaks the chain. */
  let chain = Promise.resolve()
  let lastPersistError = null
  let lastWarnAt = 0
  /**
   * `close()` is idempotent: a second disposer call must not close the domain
   * twice. `closePromise` is the shared drain/close promise every caller gets, so
   * a concurrent second close waits for the in-flight one instead of resolving
   * immediately; `draining` is a separate flag so the storage mode is reported as
   * memory (writes no longer persist) during the drain instead of transiently
   * claiming `domain` through the `phase` variable.
   */
  let closed = false
  let draining = false
  let closePromise = null

  function warn(message) {
    if (logger === undefined || logger === null || typeof logger.warn !== 'function') return
    try { logger.warn('opencode-client: ' + message) } catch (error) {}
  }

  function info(message) {
    if (logger === undefined || logger === null || typeof logger.info !== 'function') return
    try { logger.info('opencode-client: ' + message) } catch (error) {}
  }

  /** Log a failed write, throttled: one warning a minute, the field keeps the latest. */
  function notePersistFailure(message) {
    lastPersistError = message
    if (Date.now() - lastWarnAt < 60000) return
    lastWarnAt = Date.now()
    warn('delegation registry write failed (delegation continues; the registry row may not survive a restart): ' + message)
  }

  /** Queue the current memory state of one key; `rows` may not contain it (a delete). */
  function persistKey(key) {
    if (phase === 'pending' || phase === 'opening') { dirty.add(key); return }
    if (phase !== 'domain' || domain === null) return
    chain = chain.then(function () {
      if (domain === null) return undefined
      const table = domain.table(TABLE_NAME)
      const row = rows.get(key)
      return row === undefined ? table.delete(key) : table.put(key, snapshot(row))
    }).catch(function (error) {
      notePersistFailure(errorText(error))
    })
  }

  /** Write every key whose durable copy is behind; called once the domain is open. */
  function flushDirty() {
    const keys = [...dirty]
    dirty.clear()
    for (const key of keys) persistKey(key)
  }

  /** `archivedAt`/`archiveHandledAt` set: an archived or already-dealt-with row. */
  function isTombstone(row) {
    return row.archivedAt !== null || row.archiveHandledAt !== null
  }

  /**
   * Keep at most `max` live rows and `tombstoneMax` tombstones.
   *
   * Eviction is by `createdAt` **within each class**, never across it: an
   * archived/handled row is the only evidence that lets `unarchive` accept the
   * session again, so it is retained past `max` (up to `tombstoneMax`). A
   * `stopReason:null` row that was loaded as stale/aborted stays a live row
   * (it is not a tombstone) and may still be evicted when the live cap bites.
   */
  function trim() {
    // Fast path: the common case is far below either bound.
    if (rows.size <= max && rows.size <= tombstoneMax) return
    const live = []
    const tombstones = []
    for (const entry of rows.entries()) {
      if (isTombstone(entry[1])) tombstones.push(entry)
      else live.push(entry)
    }
    const victims = []
    if (live.length > max) {
      live.sort(function (left, right) { return left[1].createdAt - right[1].createdAt })
      for (let index = 0; index < live.length - max; index += 1) victims.push(live[index][0])
    }
    if (tombstones.length > tombstoneMax) {
      tombstones.sort(function (left, right) { return left[1].createdAt - right[1].createdAt })
      for (let index = 0; index < tombstones.length - tombstoneMax; index += 1) victims.push(tombstones[index][0])
    }
    for (const key of victims) {
      rows.delete(key)
      // Evicted rows are deleted from the medium as well; if the medium never
      // held them (still buffered) the flush goes through the same path and a
      // missing row turns into a delete, which the backend tolerates.
      persistKey(key)
    }
  }

  /** Register a session right after delegation created it. */
  function recordStart(fields) {
    const value = fields === undefined || fields === null ? {} : fields
    const serverId = text(value.serverId, 120)
    const sessionId = text(value.sessionId, 200)
    if (serverId === undefined || sessionId === undefined) return null
    const key = registryKey(serverId, sessionId)
    const existing = rows.get(key)
    // A second start for the same session is either a retry or a duplicate
    // guard; the session identity does not change, so keep the first row.
    if (existing !== undefined) return existing
    const createdAt = typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) ? value.createdAt : now()
    const row = {
      serverId: serverId,
      sessionId: sessionId,
      createdAt: createdAt,
      stopReason: null,
      settledAt: null,
      archivedAt: null,
      archiveHandledAt: null,
      activityDeferredAt: null,
      lastArchiveAttemptAt: null,
      archiveFailures: 0,
      lastArchiveError: null,
      stale: false,
    }
    rows.set(key, row)
    trim()
    persistKey(key)
    return row
  }

  /**
   * Close a delegation row with its outcome. A settle for a session whose
   * start predates this process (or the registry attach) still registers the
   * session: it is verifiably plugin-created, so it must stay archivable.
   */
  function recordSettle(serverId, sessionId, outcome) {
    const server = text(serverId, 120)
    const session = text(sessionId, 200)
    if (server === undefined || session === undefined) return null
    const value = outcome === undefined || outcome === null ? {} : outcome
    const key = registryKey(server, session)
    let row = rows.get(key)
    if (row === undefined) {
      row = {
        serverId: server,
        sessionId: session,
        createdAt: now(),
        stopReason: null,
        settledAt: null,
        archivedAt: null,
        archiveHandledAt: null,
        activityDeferredAt: null,
        lastArchiveAttemptAt: null,
        archiveFailures: 0,
        lastArchiveError: null,
        stale: false,
      }
      rows.set(key, row)
      trim()
    }
    // A settle without a readable stopReason is classified as `error`, never as
    // `completed`: auto-archive (scope D) may only act on proven completions.
    row.stopReason = text(value.stopReason, 40) || 'error'
    // `settledAt` is the durable "when it finished" for scope D's threshold; a
    // caller-supplied value keeps the ledger deterministic under test.
    row.settledAt = typeof value.settledAt === 'number' && Number.isFinite(value.settledAt) ? value.settledAt : now()
    persistKey(key)
    return row
  }

  /** Remember that the session was archived (or restored, `archivedAt === null`). */
  function markArchived(serverId, sessionId, archivedAt) {
    const server = text(serverId, 120)
    const session = text(sessionId, 200)
    if (server === undefined || session === undefined) return false
    const key = registryKey(server, session)
    const row = rows.get(key)
    // Only a registered delegation can be marked: never invent a row from an
    // archive action, or a manual session could become "delegated" by accident.
    if (row === undefined) return false
    row.archivedAt = typeof archivedAt === 'number' && Number.isFinite(archivedAt) ? archivedAt : null
    // Once archived by any plugin path, never auto-archive again: a later manual
    // unarchive clears `archivedAt` but this marker survives, so scope D's sweep
    // treats the user's restore as final instead of re-hiding the session.
    if (row.archivedAt !== null) {
      row.archiveHandledAt = row.archivedAt
      // A confirmed archive resets the retry bookkeeping: the row is done.
      row.lastArchiveAttemptAt = null
      row.archiveFailures = 0
      row.lastArchiveError = null
    }
    // A new tombstone may push the tombstone count over its own cap (the live
    // cap no longer evicts it); enforce the bound here as well, since an archive
    // arrives without a new `recordStart`.
    trim()
    persistKey(key)
    return true
  }

  /**
   * Mark that the sweep dealt with a session **without** claiming it is
   * archived: a session that vanished (`session.get` 404) or one already
   * archived on the server. A contradictory/unconfirmed PATCH is deliberately
   * **not** passed here: it goes through `markArchiveFailure` + a server
   * cooldown so a fixed/upgraded server can still archive the row later.
   *
   * Only `archiveHandledAt` (+ an optional diagnostic `lastArchiveError`) is
   * written; `archivedAt` stays untouched, so list output keeps telling the
   * truth ("active"/"unknown") and the sweep never retries the row.
   */
  function markArchiveHandled(serverId, sessionId, detail) {
    const server = text(serverId, 120)
    const session = text(sessionId, 200)
    if (server === undefined || session === undefined) return false
    const row = rows.get(registryKey(server, session))
    if (row === undefined) return false
    const value = detail !== null && typeof detail === 'object' ? detail : {}
    row.archiveHandledAt = typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : now()
    if (typeof value.error === 'string' && value.error.trim() !== '') row.lastArchiveError = text(value.error, 200)
    trim()
    persistKey(registryKey(server, session))
    return true
  }

  /**
   * Record a failed automatic archive attempt (PATCH rejected / the pre-check
   * could not read the session). Does not claim the session was archived or
   * handled: the row stays a candidate, gated by exponential backoff computed
   * from `archiveFailures` and `lastArchiveAttemptAt`.
   */
  function markArchiveFailure(serverId, sessionId, detail) {
    const server = text(serverId, 120)
    const session = text(sessionId, 200)
    if (server === undefined || session === undefined) return false
    const row = rows.get(registryKey(server, session))
    if (row === undefined) return false
    const value = detail !== null && typeof detail === 'object' ? detail : {}
    row.lastArchiveAttemptAt = typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : now()
    row.archiveFailures = (typeof row.archiveFailures === 'number' && Number.isFinite(row.archiveFailures) ? row.archiveFailures : 0) + 1
    if (typeof value.error === 'string' && value.error.trim() !== '') row.lastArchiveError = text(value.error, 200)
    persistKey(registryKey(server, session))
    return true
  }

  /**
   * Record that the sweep deferred this row because the session showed activity
   * after the delegation settled. Independent of `archiveHandledAt` — the row is
   * *not* dealt with, it is just not re-checked on every pass. The sweep skips a
   * row whose marker is younger than the daily re-check interval, so deferred
   * rows cannot occupy the per-pass quota.
   */
  function markActivityDeferred(serverId, sessionId, detail) {
    const server = text(serverId, 120)
    const session = text(sessionId, 200)
    if (server === undefined || session === undefined) return false
    const row = rows.get(registryKey(server, session))
    if (row === undefined) return false
    const value = detail !== null && typeof detail === 'object' ? detail : {}
    row.activityDeferredAt = typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : now()
    persistKey(registryKey(server, session))
    return true
  }

  function has(serverId, sessionId) {
    const server = text(serverId, 120)
    const session = text(sessionId, 200)
    if (server === undefined || session === undefined) return false
    return rows.has(registryKey(server, session))
  }

  function get(serverId, sessionId) {
    const server = text(serverId, 120)
    const session = text(sessionId, 200)
    if (server === undefined || session === undefined) return undefined
    const row = rows.get(registryKey(server, session))
    return row === undefined ? undefined : snapshot(row)
  }

  /**
   * Read rows, newest first. `limit` caps the returned rows only; `total`
   * always counts every match so the tool can say "50 of 120".
   */
  function list(query) {
    const value = query === undefined || query === null ? {} : query
    const serverId = text(value.serverId, 120)
    const sessionId = text(value.sessionId, 200)
    const matched = []
    for (const row of rows.values()) {
      if (serverId !== undefined && row.serverId !== serverId) continue
      if (sessionId !== undefined && row.sessionId !== sessionId) continue
      matched.push(row)
    }
    matched.sort(function (left, right) {
      // Newest first; equal timestamps keep Map insertion order (creation order),
      // so a batch created in the same millisecond still lists deterministically.
      return right.createdAt - left.createdAt
    })
    const limit = positiveInt(value.limit, matched.length)
    return { rows: matched.slice(0, limit).map(snapshot), total: matched.length }
  }

  function size() {
    return rows.size
  }

  /** Test/lifecycle helper: forget every row (the medium is left untouched). */
  function clear() {
    rows.clear()
    dirty.clear()
  }

  /**
   * Open the durable half over an already-mounted `storageDomain` facility.
   *
   * Until its promise resolves, writes are buffered as dirty keys and flushed
   * afterwards in memory order; a host without the storage stack, or a failed
   * open (bad medium, version mismatch), degrades to memory for the rest of the
   * process and says so once. The returned promise never rejects.
   */
  function attachStorage(facility) {
    if (attachAttempt !== null) return attachAttempt
    if (facility === undefined || facility === null || typeof facility.open !== 'function') {
      phase = 'memory'
      return Promise.resolve(null)
    }
    phase = 'opening'
    attachAttempt = (async function () {
      let modules = null
      try {
        modules = await loadStorageModules()
      } catch (error) {
        modules = null
      }
      if (modules === null) {
        phase = 'memory'
        warn('storage-domain is not available in this dsh build, so the delegation registry is memory-only; sessions delegated before a restart cannot be identified for archive (fail-open)')
        return null
      }
      let opened
      try {
        opened = await facility.open(buildDomainSpec(modules))
      } catch (error) {
        phase = 'memory'
        warn('delegation registry domain ' + DOMAIN_NAME + ' could not be opened (' + errorText(error) + '); keeping an in-memory registry (fail-open)')
        return null
      }
      // Load before publishing the handle: rows already delegated in this
      // process are newer than the stored copies, so they win the merge.
      const loadTime = now()
      try {
        for (const entry of opened.table(TABLE_NAME).entries()) {
          const record = entry[1]
          if (record === null || typeof record !== 'object') continue
          const serverId = text(record.serverId, 120)
          const sessionId = text(record.sessionId, 200)
          if (serverId === undefined || sessionId === undefined) continue
          const key = registryKey(serverId, sessionId)
          if (rows.has(key)) continue
          const createdAt = typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) ? record.createdAt : now()
          const loadedStopReason = text(record.stopReason, 40) || null
          let settledAt = typeof record.settledAt === 'number' && Number.isFinite(record.settledAt) ? record.settledAt : null
          // Orphan convergence: `stopReason:null` in storage means the process
          // died between `recordStart` and `recordSettle` (no other writer ever
          // clears it). Left as-is the row reads "running" forever — the sweep
          // only touches completed rows and a manual archive would demand
          // `force=true`. Past the staleness window it is loaded as
          // `aborted (stale)`, settled at its creation time, and the corrected
          // row is written back so the marker survives the next restart too.
          let stale = record.stale === true
          let stopReason = loadedStopReason
          if (stopReason === null && staleAfterMs > 0 && createdAt < loadTime - staleAfterMs) {
            stopReason = 'aborted'
            if (settledAt === null) settledAt = createdAt
            stale = true
          } else if (stale === true && stopReason === null) {
            // Persisted stale marker from an earlier load whose schema predates
            // the rewrite: keep the classification consistent.
            stopReason = 'aborted'
            if (settledAt === null) settledAt = createdAt
          }
          rows.set(key, {
            serverId: serverId,
            sessionId: sessionId,
            createdAt: createdAt,
            stopReason: stopReason,
            settledAt: settledAt,
            archivedAt: typeof record.archivedAt === 'number' && Number.isFinite(record.archivedAt) ? record.archivedAt : null,
            // Pre-scope-D rows carry no marker: a row that was already archived
            // counts as handled (never auto-archive it), one that never was gets null.
            archiveHandledAt: typeof record.archiveHandledAt === 'number' && Number.isFinite(record.archiveHandledAt)
              ? record.archiveHandledAt
              : (typeof record.archivedAt === 'number' && Number.isFinite(record.archivedAt) ? record.archivedAt : null),
            activityDeferredAt: typeof record.activityDeferredAt === 'number' && Number.isFinite(record.activityDeferredAt)
              ? record.activityDeferredAt
              : null,
            lastArchiveAttemptAt: typeof record.lastArchiveAttemptAt === 'number' && Number.isFinite(record.lastArchiveAttemptAt)
              ? record.lastArchiveAttemptAt
              : null,
            archiveFailures: typeof record.archiveFailures === 'number' && Number.isFinite(record.archiveFailures) && record.archiveFailures > 0
              ? Math.floor(record.archiveFailures)
              : 0,
            lastArchiveError: typeof record.lastArchiveError === 'string' && record.lastArchiveError !== '' ? record.lastArchiveError : null,
            stale: stale,
          })
          if (stale === true && loadedStopReason === null) {
            // Buffered (the phase is still 'opening') and flushed once the
            // domain is published: the next load must not need the clock again.
            dirty.add(key)
          }
        }
      } catch (error) {
        // A handle that cannot be read is useless; keep memory mode instead of
        // pretending the loaded state is complete.
        try { await opened.close() } catch (closeError) {}
        phase = 'memory'
        warn('delegation registry domain could not be read (' + errorText(error) + '); keeping an in-memory registry (fail-open)')
        return null
      }
      if (closed === true) {
        // The plugin was disposed while the domain was opening: never publish a
        // handle into a closed registry (it would leak an open domain).
        try { await opened.close() } catch (error) {}
        phase = 'memory'
        return null
      }
      domain = opened
      phase = 'domain'
      trim()
      flushDirty()
      info('delegation registry attached to storage domain ' + DOMAIN_NAME + ' (' + rows.size + ' row(s))')
      return opened
    })()
    return attachAttempt
  }

  /** Storage mode + the last persistence failure, for tool output and diagnostics. */
  function describeStorage() {
    return {
      // `pending` means the storage attach has not resolved yet (a profile
      // without storage-domain never runs it): report the memory mode so the
      // tool's note about restart loss is shown, never a false "persistent".
      // `draining` (close in progress) is a memory mode too: writes are no
      // longer persisted, so claiming `storage-domain` there was a transient
      // false positive. Known small window (deliberately not special-cased):
      // when `close()` runs while the domain is still `opening`, this reports
      // `connecting` until the attach resolves, then the attach sees `closed`
      // and degrades to memory — it never reports a false `storage-domain`.
      mode: phase === 'domain' && draining !== true ? 'storage-domain' : (phase === 'opening' ? 'connecting' : 'memory'),
      rows: rows.size,
      lastPersistError: lastPersistError,
    }
  }

  /**
   * Drain queued writes and close the domain; called from the plugin disposer.
   * Idempotent and concurrency-safe: `ctx.effect` teardown and an explicit close
   * may both run, and every caller gets the **same** drain/close promise — the
   * second caller waits for the in-flight close instead of resolving before the
   * domain is actually closed. A second `domain.close()` is never attempted (the
   * handle is released once). Later writes degrade to memory instead of touching
   * a closed handle.
   */
  function close() {
    if (closePromise !== null) return closePromise
    if (closed) return Promise.resolve()
    closed = true
    // Independent of `phase` on purpose: while draining the medium is no longer
    // an active storage backend, and `describeStorage()` must not report
    // `storage-domain` for that window.
    draining = true
    const current = domain
    const drained = chain.then(function () {
      domain = null
      phase = 'memory'
      return current === null ? undefined : current.close()
    })
    chain = drained.then(function () {}, function () {})
    closePromise = drained.then(function () {
      draining = false
    }, function (error) {
      draining = false
      warn('delegation registry close failed: ' + errorText(error))
    })
    return closePromise
  }

  return {
    recordStart: recordStart,
    recordSettle: recordSettle,
    markArchived: markArchived,
    markArchiveHandled: markArchiveHandled,
    markArchiveFailure: markArchiveFailure,
    markActivityDeferred: markActivityDeferred,
    has: has,
    get: get,
    list: list,
    size: size,
    clear: clear,
    attachStorage: attachStorage,
    describeStorage: describeStorage,
    close: close,
  }
}
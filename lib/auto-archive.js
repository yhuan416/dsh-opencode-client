/**
 * Scope D: automatic, reversible archiving of sessions this plugin delegated.
 *
 * Opt-in through `delegate.autoArchiveAfterHours` (number, default `0` = off):
 * `72` archives a **completed** delegation three days after it finished. The
 * sweep is deliberately conservative:
 *
 * - only `stopReason === 'completed'` rows are candidates (`error`, `aborted`,
 *   `max-tokens`, `refusal`, `running` are never touched);
 * - `settledAt` is the durable completion time, so a restart does not reset the
 *   clock; a row without a usable `settledAt` is skipped instead of guessed;
 * - before writing, `session.get` must still find the session, it must not be
 *   archived already, and its `time.updated`/`time.idle` must not be more than a
 *   minute later than the recorded `settledAt` (a user continued the session
 *   after the delegation finished — skip it, do not hide it);
 * - a row is skipped when it already carries `archivedAt` (currently archived)
 *   or `archiveHandledAt` (already dealt with under scope D; a manual
 *   `unarchive` clears `archivedAt` only, so the sweep respects the restore);
 * - a failed attempt (PATCH rejected, or the pre-check could not read the
 *   session) is retried with exponential backoff per row (1h / 2h / 4h … capped
 *   at 24h), so a permanently failing oldest row cannot occupy the per-pass
 *   quota every hour and starve the rest of the fleet;
 * - a row deferred for recent activity gets an independent `activityDeferredAt`
 *   marker and is left out of the candidate list (so it does not consume the
 *   per-pass quota) until a daily re-check; the marker is neither `archivedAt`
 *   nor the permanent `archiveHandledAt`;
 * - a **server-wide** failure pauses that server for a cooldown (default 1h):
 *   an archive endpoint that is missing (401/403/405/501, or a PATCH 404 while
 *   `session.get` still finds the session), a probe that already proved the
 *   remote unusable (a 401/403 on the **startup version probe** surfaces as
 *   `opencode.v1_unsupported` with no HTTP status — a wrong password there must
 *   pause the server, not charge every row), or a PATCH the server accepted but
 *   did not confirm. The row is left untouched (no false `archivedAt` and no
 *   permanent `archiveHandledAt`), so a fixed/upgraded server archives it on a
 *   later pass instead of it being poisoned forever;
 * - the sweep only runs while the delegation registry is durable: an in-memory
 *   registry cannot identify sessions delegated before a restart, and archiving
 *   by guesswork is not acceptable;
 * - at most `maxPerSweep` sessions per pass (default 50), sequential so a fleet
 *   is never hit with a burst; the timer fires once after `initialDelayMs` (a
 *   profile that reloads more often than the interval still sweeps) and then
 *   once per `intervalMs` (default one hour);
 * - `dispose()` stops the pass between rows: a profile reload must not keep
 *   PATCHing the remaining backlog.
 *
 * Archiving is a reversible `PATCH /session/{id} {archived:true}` plus a
 * `session.get` confirmation through the scope-B helper (`lib/session-archive.js`).
 * `archivedAt` is only written on a confirmed archive; a session that vanished
 * (404 on the pre-check or after the PATCH) records `archiveHandledAt` alone
 * (`markArchiveHandled`) so it is not retried forever. Nothing is deleted and no
 * session content/history is modified.
 */
import { archiveFailureInfo, archiveWhen, describeArchiveFailure, readSessionState, setSessionArchived } from './session-archive.js'

/** Follow-up passes run at most once an hour: the plan's "at most hourly" bound. */
export const DEFAULT_INTERVAL_MS = 60 * 60 * 1000
/**
 * First pass after activation. A profile that reloads more often than the
 * interval would otherwise never sweep, so the timer starts with a short delay
 * instead of waiting a full hour.
 */
export const DEFAULT_INITIAL_DELAY_MS = 2 * 60 * 1000
/** Per-pass cap: a large backlog is drained over several passes, not one burst. */
export const DEFAULT_MAX_PER_SWEEP = 50
/** A completed session touched later than this after `settledAt` is never archived. */
export const ACTIVITY_GRACE_MS = 60 * 1000
/**
 * A row deferred for recent activity is re-checked at most once a day. The
 * independent `activityDeferredAt` marker keeps it out of the candidate list
 * (and therefore out of the per-pass quota) in between: before that marker,
 * fifty continued sessions could consume the whole pass every hour and keep
 * every genuinely idle row from ever being archived.
 */
export const ACTIVITY_DEFERRED_RECHECK_MS = 24 * 60 * 60 * 1000
/** First retry delay for a failed row; doubles per consecutive failure. */
export const FAILURE_BACKOFF_BASE_MS = 60 * 60 * 1000
/** Backoff ceiling: a permanently failing row is retried at most once a day. */
export const FAILURE_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000
/**
 * How long a server is skipped after a server-wide archive failure (endpoint
 * unsupported: 401/403/404-with-live-session/405/501, or a PATCH accepted but
 * not confirmed). One bad remote must not consume the per-pass quota while the
 * healthy servers wait; the sweep retries the remote after the cooldown.
 */
export const DEFAULT_SERVER_COOLDOWN_MS = 60 * 60 * 1000

function errorText(error) {
  return String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
}

function positiveInt(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function nonNegative(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

function numberOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * Exponential backoff for one row, from its consecutive failure count.
 * `1 → 1h`, `2 → 2h`, `3 → 4h`, `4 → 8h`, `5 → 16h`, `6+ → 24h` (cap).
 */
export function failureBackoffMs(failures) {
  const count = typeof failures === 'number' && Number.isFinite(failures) && failures > 0 ? Math.floor(failures) : 1
  return Math.min(FAILURE_BACKOFF_MAX_MS, FAILURE_BACKOFF_BASE_MS * Math.pow(2, Math.min(count - 1, 5)))
}

function defaultSetTimer(fn, ms) {
  const handle = setTimeout(fn, ms)
  // The sweep must never keep a CLI/test process alive; the plugin host owns
  // shutdown and calls dispose() through `ctx.effect`.
  if (handle !== null && typeof handle === 'object' && typeof handle.unref === 'function') handle.unref()
  return handle
}

function defaultClearTimer(handle) {
  clearTimeout(handle)
}

/**
 * Human/agent-facing one-liner for the board tool and the archive tool.
 *
 * Returns `undefined` when auto-archive is off (the default), so no caller
 * advertises a feature the operator did not enable. `/board` always carries the
 * raw `autoArchive` snapshot (with `enabled:false`) for diagnostics.
 */
export function describeAutoArchive(snapshot) {
  const value = snapshot !== null && typeof snapshot === 'object' ? snapshot : {}
  if (value.enabled !== true) return undefined
  const hours = typeof value.afterHours === 'number' ? value.afterHours : 0
  const within = hours >= 1 ? hours + 'h' : Math.round(hours * 60) + 'm'
  const bits = ['on: completed delegations finished more than ' + within + ' ago, swept at most hourly']
  if (value.storage !== 'storage-domain') bits.push('paused: the delegation registry is in-memory on this profile')
  if (typeof value.lastSweepAt === 'number') {
    const archived = numberOr(value.lastArchived, 0)
    const selected = numberOr(value.lastSelected, archived)
    const eligible = numberOr(value.lastEligible, selected)
    const extra = []
    if (numberOr(value.lastFailed, 0) > 0) extra.push('failed ' + String(value.lastFailed))
    if (numberOr(value.lastDeferred, 0) > 0) extra.push('deferred (recent activity) ' + String(value.lastDeferred))
    if (numberOr(value.lastMissing, 0) > 0) extra.push('gone ' + String(value.lastMissing))
    if (value.interrupted === true) extra.push('interrupted by dispose')
    bits.push('last sweep ' + (archiveWhen(value.lastSweepAt) === undefined ? '(unknown)' : archiveWhen(value.lastSweepAt) + ' UTC')
      + ': archived ' + String(archived) + ' of ' + String(selected) + ' selected (' + String(eligible) + ' eligible)'
      + (extra.length === 0 ? '' : '; ' + extra.join(', ')))
  } else {
    bits.push('no sweep has run yet')
  }
  if (typeof value.lastSkipped === 'string' && value.lastSkipped !== '') bits.push('skipped: ' + value.lastSkipped)
  if (typeof value.lastError === 'string' && value.lastError !== '') bits.push('last error: ' + value.lastError.slice(0, 160))
  return bits.join('; ')
}

/**
 * Create the sweep service.
 *
 * @param options.hours - normalized `delegate.autoArchiveAfterHours`; `0` = disabled.
 * @param options.registry - delegation registry (scope C).
 * @param options.servers - configured servers (`{id,url,password,…}`), the only
 *   targets the sweep may call.
 * @param options.logger - dsh logger (`info`/`warn` best effort).
 * @param options.now - clock injection for tests.
 * @param options.intervalMs - period after the first pass (default {@link DEFAULT_INTERVAL_MS}).
 * @param options.initialDelayMs - delay before the first pass (default {@link DEFAULT_INITIAL_DELAY_MS}).
 * @param options.maxPerSweep - per-pass cap (default {@link DEFAULT_MAX_PER_SWEEP}).
 * @param options.isDurable - test seam; defaults to the registry's storage mode.
 * @param options.setTimer / options.clearTimer - timer seams for tests.
 */
export function createAutoArchiver(options) {
  const settings = options !== null && typeof options === 'object' ? options : {}
  const hours = typeof settings.hours === 'number' && Number.isFinite(settings.hours) && settings.hours > 0 ? settings.hours : 0
  const intervalMs = positiveInt(settings.intervalMs, DEFAULT_INTERVAL_MS)
  const initialDelayMs = nonNegative(settings.initialDelayMs, DEFAULT_INITIAL_DELAY_MS)
  const maxPerSweep = positiveInt(settings.maxPerSweep, DEFAULT_MAX_PER_SWEEP)
  const serverCooldownMs = nonNegative(settings.serverCooldownMs, DEFAULT_SERVER_COOLDOWN_MS)
  const now = typeof settings.now === 'function' ? settings.now : Date.now
  const registry = settings.registry
  const servers = Array.isArray(settings.servers) ? settings.servers : []
  const logger = settings.logger
  const setTimer = typeof settings.setTimer === 'function' ? settings.setTimer : defaultSetTimer
  const clearTimer = typeof settings.clearTimer === 'function' ? settings.clearTimer : defaultClearTimer
  const isDurable = typeof settings.isDurable === 'function'
    ? settings.isDurable
    : function () {
      if (registry === undefined || registry === null || typeof registry.describeStorage !== 'function') return false
      try {
        const storage = registry.describeStorage()
        return storage !== null && typeof storage === 'object' && storage.mode === 'storage-domain'
      } catch (error) {
        return false
      }
    }
  const enabled = hours > 0
  const thresholdMs = hours * 60 * 60 * 1000
  const serversById = new Map()
  for (const server of servers) {
    if (server !== null && typeof server === 'object' && typeof server.id === 'string') serversById.set(server.id, server)
  }

  let timer = null
  /** Armed from `start()` until `dispose()`; covers the callback window where `timer` is null. */
  let armed = false
  let disposed = false
  let inflight = null
  let nextSweepAt = null
  let firstPass = true
  let warnedMemory = false
  /** serverId -> { until, reason }: server-wide archive failures cool down. */
  const pausedServers = new Map()
  const stats = {
    lastSweepAt: null,
    lastSweepMs: null,
    lastArchived: 0,
    lastFailed: 0,
    lastDeferred: 0,
    lastMissing: 0,
    lastSelected: 0,
    lastEligible: 0,
    lastSkipped: null,
    lastError: null,
    archivedTotal: 0,
    sweeps: 0,
    interrupted: false,
  }

  function info(message) {
    if (logger === undefined || logger === null || typeof logger.info !== 'function') return
    try { logger.info('opencode-client: ' + message) } catch (error) {}
  }

  function warn(message) {
    if (logger === undefined || logger === null || typeof logger.warn !== 'function') return
    try { logger.warn('opencode-client: ' + message) } catch (error) {}
  }

  function storageMode() {
    if (registry === undefined || registry === null || typeof registry.describeStorage !== 'function') return 'memory'
    try {
      const storage = registry.describeStorage()
      return storage !== null && typeof storage === 'object' && typeof storage.mode === 'string' ? storage.mode : 'memory'
    } catch (error) {
      return 'memory'
    }
  }

  /** Immutable status for `/board`, the board tool and the archive tool. */
  function snapshot() {
    return {
      enabled: enabled,
      afterHours: hours,
      intervalMs: intervalMs,
      initialDelayMs: initialDelayMs,
      maxPerSweep: maxPerSweep,
      storage: storageMode(),
      active: enabled && !disposed && isDurable(),
      inFlight: inflight !== null,
      nextSweepAt: nextSweepAt,
      lastSweepAt: stats.lastSweepAt,
      lastSweepMs: stats.lastSweepMs,
      lastArchived: stats.lastArchived,
      lastFailed: stats.lastFailed,
      lastDeferred: stats.lastDeferred,
      lastMissing: stats.lastMissing,
      lastSelected: stats.lastSelected,
      lastEligible: stats.lastEligible,
      lastSkipped: stats.lastSkipped,
      // Bounded like the tool output: a transport error can carry a long payload
      // and `/board` is polled every 5s.
      lastError: typeof stats.lastError === 'string' ? stats.lastError.slice(0, 300) : null,
      archivedTotal: stats.archivedTotal,
      sweeps: stats.sweeps,
      interrupted: stats.interrupted,
      // Servers currently skipped after a server-wide archive failure.
      pausedServers: listPausedServers(),
    }
  }

  function listPausedServers() {
    const at = now()
    const paused = []
    for (const entry of pausedServers.entries()) {
      if (entry[1].until <= at) continue
      paused.push({
        id: entry[0],
        until: entry[1].until,
        // Bounded like `lastError`: the reason may embed a raw transport body
        // and `/board` is polled every 5s.
        reason: typeof entry[1].reason === 'string' ? entry[1].reason.slice(0, 200) : undefined,
      })
    }
    return paused
  }

  function isServerPaused(serverId) {
    const entry = pausedServers.get(serverId)
    if (entry === undefined) return false
    if (entry.until <= now()) {
      pausedServers.delete(serverId)
      return false
    }
    return true
  }

  /** Pause one server after a server-wide archive failure; logs once per pause. */
  function pauseServer(server, reason) {
    pausedServers.set(server.id, { until: now() + serverCooldownMs, reason: reason })
    warn('auto-archive: pausing ' + server.id + ' for ' + Math.round(serverCooldownMs / 60000)
      + 'm after a server-wide archive failure: ' + reason)
  }

  /**
   * Compose the diagnostic `lastSkipped` string from every skip reason — one
   * reason must never hide another (e.g. a backoff and a cap in the same pass).
   */
  function composeSkipped(run, result) {
    const parts = []
    if (run.backoff > 0) parts.push('backoff:' + String(run.backoff))
    const paused = run.paused + (result === undefined ? 0 : result.paused)
    if (paused > 0) parts.push('server-paused:' + String(paused))
    if (run.unconfigured > 0) parts.push('server-not-configured:' + String(run.unconfigured))
    if (run.activityDeferred > 0) parts.push('activity-deferred:' + String(run.activityDeferred))
    if (result !== undefined && result.capped > 0) parts.push('capped:' + String(result.capped))
    return parts.length === 0 ? null : parts.join(', ')
  }

  /**
   * Candidate rows: completed, past the threshold, never archived, target server
   * still configured, and not inside a retry backoff. Oldest `settledAt` first
   * so a backlog drains deterministically; rows in backoff are excluded so the
   * permanently failing oldest rows cannot monopolise the per-pass cap.
   */
  function candidates() {
    const at = now()
    let rows = []
    if (registry !== undefined && registry !== null && typeof registry.list === 'function') {
      const listed = registry.list({})
      rows = listed !== null && typeof listed === 'object' && Array.isArray(listed.rows) ? listed.rows : []
    }
    const eligible = []
    let unconfigured = 0
    let backoff = 0
    let paused = 0
    let activityDeferred = 0
    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue
      if (row.stopReason !== 'completed') continue
      if (typeof row.settledAt !== 'number' || !Number.isFinite(row.settledAt)) continue
      if (row.settledAt + thresholdMs > at) continue
      if (typeof row.archivedAt === 'number') continue
      if (typeof row.archiveHandledAt === 'number') continue
      // Recently deferred (session active after settle): skip without spending
      // the per-pass quota; re-check once a day in case the activity was a view
      // that will not recur.
      if (typeof row.activityDeferredAt === 'number' && Number.isFinite(row.activityDeferredAt)
        && at - row.activityDeferredAt < ACTIVITY_DEFERRED_RECHECK_MS) {
        activityDeferred += 1
        continue
      }
      if (!serversById.has(row.serverId)) {
        unconfigured += 1
        continue
      }
      if (isServerPaused(row.serverId)) {
        paused += 1
        continue
      }
      if (typeof row.lastArchiveAttemptAt === 'number' && at - row.lastArchiveAttemptAt < failureBackoffMs(row.archiveFailures)) {
        backoff += 1
        continue
      }
      eligible.push(row)
    }
    eligible.sort(function (left, right) { return left.settledAt - right.settledAt })
    return { at: at, eligible: eligible, unconfigured: unconfigured, backoff: backoff, paused: paused, activityDeferred: activityDeferred }
  }

  /**
   * Archive one row. Resolves to a symbolic outcome; never rejects:
   * - `archived`   — PATCH accepted and `session.get` confirms `time.archived`
   *   (`archivedAt` + `archiveHandledAt` written);
   * - `handled`    — the session is already archived on the server; only
   *   `archiveHandledAt` is written, no PATCH;
   * - `unverified` — PATCH accepted but the read contradicted/could not confirm
   *   it; **neither** `archivedAt` **nor** a permanent `archiveHandledAt` is
   *   written: `markArchiveFailure` records the retry and the server cools down,
   *   so a fixed/upgraded server archives the row on a later pass. Counts as
   *   failed/observable;
   * - `missing`    — `session.get` says the session is gone (404); only
   *   `archiveHandledAt` is written, no PATCH;
   * - `deferred`   — the session shows activity later than `settledAt` (a manual
   *   continuation); nothing is written, it is left alone;
   * - `failed`     — the attempt failed; `markArchiveFailure` records the retry
   *   backoff and the pass continues.
   */
  function archiveOne(server, row) {
    return readSessionState(server, row.sessionId).then(function (state) {
      if (state === null || state.found !== true) {
        // Gone before we touched it: retire the row without claiming an archive.
        registry.markArchiveHandled(server.id, row.sessionId, { at: now(), error: 'session.get returned 404 before archiving' })
        info('auto-archive: ' + server.id + '/' + row.sessionId + ' is gone (session.get 404); registry row retired')
        return { outcome: 'missing' }
      }
      if (state.archived === true) {
        registry.markArchiveHandled(server.id, row.sessionId, { at: typeof state.archivedAt === 'number' ? state.archivedAt : now() })
        info('auto-archive: ' + server.id + '/' + row.sessionId + ' is already archived on the server; registry marked handled')
        return { outcome: 'handled' }
      }
      const lastActivity = Math.max(numberOr(state.updatedAt, 0), numberOr(state.idleAt, 0))
      if (lastActivity > row.settledAt + ACTIVITY_GRACE_MS) {
        // A human continued the session after the delegation completed (or
        // viewed it): never hide it automatically. An independent skip marker
        // keeps it out of the per-pass quota (so many deferred rows cannot
        // starve the fleet) while still re-checking it once a day; it writes
        // neither `archivedAt` nor the permanent `archiveHandledAt`.
        registry.markActivityDeferred(server.id, row.sessionId, { at: now() })
        info('auto-archive: ' + server.id + '/' + row.sessionId + ' has activity after completion ('
          + archiveWhen(lastActivity) + ' UTC > ' + archiveWhen(row.settledAt) + ' UTC); deferred, not archived (re-checked in '
          + Math.round(ACTIVITY_DEFERRED_RECHECK_MS / 3600000) + 'h)')
        return { outcome: 'deferred' }
      }
      return setSessionArchived(server, row.sessionId, true).then(function () {
        return readSessionState(server, row.sessionId).then(function (after) {
          if (after !== null && after.found === true && after.archived === true) {
            const archivedAt = typeof after.archivedAt === 'number' ? after.archivedAt : now()
            registry.markArchived(server.id, row.sessionId, archivedAt)
            info('auto-archive: archived ' + server.id + '/' + row.sessionId + ' (completed '
              + archiveWhen(row.settledAt) + ' UTC, ' + hours + 'h threshold)')
            return { outcome: 'archived', archivedAt: archivedAt }
          }
          if (after !== null && after.found === false) {
            // Accepted, then the session vanished: retire it, never claim it was
            // archived (no archivedAt).
            const detail = 'PATCH accepted but session.get returned 404 afterwards; registry marked handled, archivedAt not written'
            registry.markArchiveHandled(server.id, row.sessionId, { at: now(), error: detail })
            info('auto-archive: ' + server.id + '/' + row.sessionId + ': ' + detail)
            return { outcome: 'missing', detail: detail }
          }
          // The server accepted the PATCH but the read contradicts it (field
          // ignored by an old/proxied server, or an immediate manual restore).
          // Never write archivedAt or a permanent handled marker here: the row
          // stays a candidate and the whole server cools down, so a later
          // fixed/upgraded server can archive it instead of it being poisoned.
          const detail = 'PATCH accepted but session.get did not confirm time.archived (archived='
            + String(after !== null && after !== undefined ? after.archived : 'unread') + '); row left retryable'
          registry.markArchiveFailure(server.id, row.sessionId, { at: now(), error: detail })
          pauseServer(server, 'PATCH accepted but not confirmed by session.get (archive field may be unsupported)')
          return { outcome: 'unverified', detail: detail }
        }, function (error) {
          // PATCH was accepted; only the confirmation read failed. Treat it like
          // an unconfirmed write: retry later after the server cooldown, never
          // record a false archivedAt / permanent handled marker.
          const detail = 'PATCH accepted but session.get failed: ' + errorText(error)
          registry.markArchiveFailure(server.id, row.sessionId, { at: now(), error: detail })
          pauseServer(server, 'PATCH accepted but the confirmation read failed: ' + errorText(error))
          return { outcome: 'unverified', detail: detail }
        })
      }, function (error) {
        return handlePatchFailure(server, row, error)
      })
    }, function (error) {
      // The pre-check could not read the session: never PATCH blindly.
      const failure = archiveFailureInfo(error, server)
      if (failure.kind === 'auth' || failure.kind === 'unsupported') {
        // A 401/403 on the read is server-wide (wrong password/credentials):
        // pause the remote instead of charging every row a failed attempt.
        // `unsupported` covers the startup-probe short circuit: `lib/http.js`
        // records a probe 401/403 (or a real v1/HTML answer) as a definitive
        // version decision and `requireV2` throws `opencode.v1_unsupported`
        // without a status, so without this branch every row of a misconfigured
        // server would be charged a private failure and could eat the quota.
        pauseServer(server, describeArchiveFailure(error))
        return { outcome: 'failed', detail: describeArchiveFailure(error) }
      }
      const reason = 'session.get before archiving failed: ' + errorText(error)
      registry.markArchiveFailure(server.id, row.sessionId, { at: now(), error: reason })
      warn('auto-archive: could not check ' + server.id + '/' + row.sessionId + ': ' + errorText(error) + ' (continuing; retried with backoff)')
      return { outcome: 'failed', detail: reason }
    })
  }

  /**
   * React to a rejected PATCH without poisoning the row:
   * - 404 is ambiguous (no session vs no archive endpoint). Re-read once: gone
   *   ↦ retire the row (`archiveHandledAt`, no `archivedAt`); still there ↦ the
   *   endpoint is missing, pause the server and leave the row retryable;
   * - 401/403/405/501 are server-wide ↦ pause the server, no row marker;
   * - 5xx / transport ↦ per-row backoff, no marker, keep going.
   */
  function handlePatchFailure(server, row, error) {
    const reason = describeArchiveFailure(error)
    const failure = archiveFailureInfo(error, server)
    if (failure.kind === 'not-found') {
      return readSessionState(server, row.sessionId).then(function (state) {
        if (state !== null && state.found === false) {
          const detail = 'PATCH 404 and session.get 404: the session is gone; registry marked handled, archivedAt not written'
          registry.markArchiveHandled(server.id, row.sessionId, { at: now(), error: detail })
          info('auto-archive: ' + server.id + '/' + row.sessionId + ': ' + detail)
          return { outcome: 'missing', detail: detail }
        }
        pauseServer(server, 'PATCH /session answered 404 while session.get still finds the session (archive endpoint unsupported)')
        return { outcome: 'failed', detail: reason }
      }, function (readError) {
        registry.markArchiveFailure(server.id, row.sessionId, { at: now(), error: reason + ' (' + errorText(readError) + ')' })
        warn('auto-archive: could not archive ' + server.id + '/' + row.sessionId + ': ' + reason + ' (continuing; retried with backoff)')
        return { outcome: 'failed', detail: reason }
      })
    }
    if (failure.kind === 'unsupported' || failure.kind === 'auth') {
      pauseServer(server, reason)
      return { outcome: 'failed', detail: reason }
    }
    registry.markArchiveFailure(server.id, row.sessionId, { at: now(), error: reason })
    warn('auto-archive: could not archive ' + server.id + '/' + row.sessionId + ': ' + reason + ' (continuing; retried with backoff)')
    return { outcome: 'failed', detail: reason }
  }

  /**
   * One sequential pass that attempts at most `maxPerSweep` rows; never rejects.
   * Rows belonging to a server paused earlier in this same pass are skipped
   * without consuming an attempt, so a bad remote cannot eat the quota that the
   * healthy ones need (blocker: a permanently failing oldest row must not starve
   * the fleet). `disposed` is checked between rows so a profile reload stops the
   * backlog immediately (at most one in-flight request completes).
   */
  function runPass(run) {
    let index = 0
    let attempted = 0
    let archived = 0
    let handled = 0
    let failed = 0
    let missing = 0
    let deferred = 0
    let unverified = 0
    let pausedSkipped = 0
    let interrupted = false
    let capped = 0
    let lastError = null
    const active = function () {
      if (disposed) { interrupted = true; return Promise.resolve() }
      if (attempted >= maxPerSweep) {
        capped = Math.max(0, run.eligible.length - index)
        return Promise.resolve()
      }
      if (index >= run.eligible.length) return Promise.resolve()
      const row = run.eligible[index]
      index += 1
      const server = serversById.get(row.serverId)
      if (server === undefined) return active()
      if (isServerPaused(server.id)) { pausedSkipped += 1; return active() }
      attempted += 1
      return archiveOne(server, row).then(function (result) {
        if (result.outcome === 'archived') archived += 1
        else if (result.outcome === 'handled') handled += 1
        else if (result.outcome === 'missing') missing += 1
        else if (result.outcome === 'deferred') deferred += 1
        else if (result.outcome === 'failed') { failed += 1; lastError = result.detail }
        else { unverified += 1; failed += 1; lastError = result.detail }
        return active()
      })
    }
    return active().then(function () {
      return {
        archived: archived,
        handled: handled,
        failed: failed,
        missing: missing,
        deferred: deferred,
        unverified: unverified,
        paused: pausedSkipped,
        attempted: attempted,
        capped: capped,
        interrupted: interrupted,
        lastError: lastError,
      }
    })
  }

  /**
   * Run one sweep now (the timer calls this; tests and operators may too).
   * Resolves with a snapshot; concurrent calls share the in-flight pass.
   */
  function sweepNow() {
    if (!enabled) return Promise.resolve(snapshot())
    if (disposed) return Promise.resolve(snapshot())
    if (inflight !== null) return inflight
    if (isDurable() !== true) {
      stats.lastSweepAt = now()
      stats.lastSweepMs = 0
      stats.lastArchived = 0
      stats.lastFailed = 0
      stats.lastDeferred = 0
      stats.lastMissing = 0
      stats.lastSelected = 0
      stats.lastEligible = 0
      stats.lastSkipped = 'memory-registry'
      stats.lastError = null
      stats.sweeps += 1
      if (!warnedMemory) {
        warnedMemory = true
        warn('auto-archive is configured (' + hours + 'h) but the delegation registry is in-memory on this profile; the sweep is paused because sessions delegated before a restart cannot be identified (mount dsh storage-domain to enable it)')
      }
      return Promise.resolve(snapshot())
    }
    warnedMemory = false
    const startedAt = now()
    let run
    try {
      run = candidates()
    } catch (error) {
      // A corrupt registry read must not kill the timer chain (fail-open, like
      // every other registry failure): report it and try again next interval.
      stats.lastSweepAt = now()
      stats.lastError = errorText(error)
      stats.lastSkipped = null
      warn('auto-archive sweep could not read the delegation registry: ' + errorText(error) + ' (retried next interval)')
      nextSweepAt = disposed ? null : now() + intervalMs
      return Promise.resolve(snapshot())
    }
    stats.lastEligible = run.eligible.length
    stats.lastSelected = 0
    stats.lastSkipped = composeSkipped(run)
    inflight = runPass(run).then(function (result) {
      const finishedAt = now()
      stats.lastSweepAt = finishedAt
      stats.lastSweepMs = finishedAt - startedAt
      stats.lastArchived = result.archived
      stats.lastFailed = result.failed
      stats.lastDeferred = result.deferred
      stats.lastMissing = result.missing
      stats.lastSelected = result.attempted
      stats.lastSkipped = composeSkipped(run, result)
      stats.lastError = result.lastError
      stats.archivedTotal += result.archived
      stats.sweeps += 1
      stats.interrupted = result.interrupted
      if (result.archived > 0 || result.failed > 0 || result.missing > 0 || result.handled > 0 || result.deferred > 0 || result.interrupted) {
        info('auto-archive sweep: archived ' + result.archived + '/' + result.attempted
          + ' attempted (' + run.eligible.length + ' eligible)'
          + (result.failed > 0 ? ', failed ' + result.failed : '')
          + (result.unverified > 0 ? ', unverified ' + result.unverified : '')
          + (result.missing > 0 ? ', gone ' + result.missing : '')
          + (result.handled > 0 ? ', already archived ' + result.handled : '')
          + (result.deferred > 0 ? ', deferred ' + result.deferred : '')
          + (result.paused > 0 ? ', skipped paused server rows ' + result.paused : '')
          + (result.interrupted ? ', interrupted by dispose' : '')
          + (result.capped > 0 ? ' (' + result.capped + ' more next sweep)' : ''))
      }
      inflight = null
      nextSweepAt = disposed ? null : now() + intervalMs
      return snapshot()
    }, function (error) {
      // Defensive: archiveOne/sweepNow never reject, but a corrupt registry row
      // must not kill the timer chain.
      inflight = null
      stats.lastSweepAt = now()
      stats.lastError = errorText(error)
      nextSweepAt = disposed ? null : now() + intervalMs
      warn('auto-archive sweep failed: ' + errorText(error) + ' (retried next interval)')
      return snapshot()
    })
    return inflight
  }

  /** Arm the timer (no-op when disabled or already armed, even mid-pass). */
  function start() {
    if (!enabled || disposed || armed) return false
    armed = true
    schedule()
    return true
  }

  function schedule() {
    if (!enabled || disposed) return
    const delay = firstPass ? initialDelayMs : intervalMs
    firstPass = false
    nextSweepAt = now() + delay
    timer = setTimer(function () {
      timer = null
      Promise.resolve().then(sweepNow).catch(function (error) {
        stats.lastError = errorText(error)
      }).then(function () {
        schedule()
      })
    }, delay)
  }

  /** Cancel the timer; an in-flight pass stops between rows (`runPass`). */
  function dispose() {
    if (disposed) return
    disposed = true
    armed = false
    nextSweepAt = null
    if (timer !== null) {
      try { clearTimer(timer) } catch (error) {}
      timer = null
    }
    if (enabled) info('auto-archive sweep stopped (plugin disposed)')
  }

  return {
    enabled: enabled,
    hours: hours,
    intervalMs: intervalMs,
    initialDelayMs: initialDelayMs,
    maxPerSweep: maxPerSweep,
    start: start,
    dispose: dispose,
    sweepNow: sweepNow,
    snapshot: snapshot,
  }
}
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
 * - a row is skipped when it already carries `archivedAt` (currently archived)
 *   or `archiveHandledAt` (already archived once under scope D; a manual
 *   `unarchive` clears `archivedAt` only, so the sweep respects the restore);
 * - the sweep only runs while the delegation registry is durable: an in-memory
 *   registry cannot identify sessions delegated before a restart, and archiving
 *   by guesswork is not acceptable;
 * - at most `maxPerSweep` sessions per pass (default 50), one pass per interval
 *   (default one hour), sequential so a fleet is never hit with a burst;
 * - a failure is logged and the pass continues; a successful archive writes
 *   `archivedAt`/`archiveHandledAt` so the same session is never PATCHed twice.
 *
 * Archiving is a reversible `PATCH /session/{id} {archived:true}` plus a
 * `session.get` confirmation through the scope-B helper (`lib/session-archive.js`).
 * Nothing is deleted and no session content/history is modified.
 */
import { archiveWhen, describeArchiveFailure, readSessionState, setSessionArchived } from './session-archive.js'

/** One pass per hour: the plan's "at most once an hour" bound. */
export const DEFAULT_INTERVAL_MS = 60 * 60 * 1000
/** Per-pass cap: a large backlog is drained over several hours, not one burst. */
export const DEFAULT_MAX_PER_SWEEP = 50

function errorText(error) {
  return String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
}

function positiveInt(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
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
 * advertises a feature the operator did not enable.
 */
export function describeAutoArchive(snapshot) {
  const value = snapshot !== null && typeof snapshot === 'object' ? snapshot : {}
  if (value.enabled !== true) return undefined
  const hours = typeof value.afterHours === 'number' ? value.afterHours : 0
  const within = hours >= 1 ? hours + 'h' : Math.round(hours * 60) + 'm'
  const bits = ['on: completed delegations finished more than ' + within + ' ago, swept at most hourly']
  if (value.storage !== 'storage-domain') bits.push('paused: the delegation registry is in-memory on this profile')
  if (typeof value.lastSweepAt === 'number') {
    bits.push('last sweep ' + (archiveWhen(value.lastSweepAt) === undefined ? '(unknown)' : archiveWhen(value.lastSweepAt) + ' UTC')
      + ', archived ' + String(typeof value.lastArchived === 'number' ? value.lastArchived : 0)
      + (typeof value.lastCandidates === 'number' ? ' of ' + String(value.lastCandidates) + ' candidate(s)' : ''))
  } else {
    bits.push('no sweep has run yet')
  }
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
 * @param options.intervalMs - sweep period (default {@link DEFAULT_INTERVAL_MS}).
 * @param options.maxPerSweep - per-pass cap (default {@link DEFAULT_MAX_PER_SWEEP}).
 * @param options.isDurable - test seam; defaults to the registry's storage mode.
 * @param options.setTimer / options.clearTimer - timer seams for tests.
 */
export function createAutoArchiver(options) {
  const settings = options !== null && typeof options === 'object' ? options : {}
  const hours = typeof settings.hours === 'number' && Number.isFinite(settings.hours) && settings.hours > 0 ? settings.hours : 0
  const intervalMs = positiveInt(settings.intervalMs, DEFAULT_INTERVAL_MS)
  const maxPerSweep = positiveInt(settings.maxPerSweep, DEFAULT_MAX_PER_SWEEP)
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
  let disposed = false
  let inflight = null
  let nextSweepAt = null
  let warnedMemory = false
  let warnedDisabledStorage = false
  const stats = {
    lastSweepAt: null,
    lastSweepMs: null,
    lastArchived: 0,
    lastFailed: 0,
    lastCandidates: 0,
    lastSkipped: null,
    lastError: null,
    archivedTotal: 0,
    sweeps: 0,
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
      maxPerSweep: maxPerSweep,
      storage: storageMode(),
      active: enabled && !disposed && isDurable(),
      inFlight: inflight !== null,
      nextSweepAt: nextSweepAt,
      lastSweepAt: stats.lastSweepAt,
      lastSweepMs: stats.lastSweepMs,
      lastArchived: stats.lastArchived,
      lastFailed: stats.lastFailed,
      lastCandidates: stats.lastCandidates,
      lastSkipped: stats.lastSkipped,
      lastError: stats.lastError,
      archivedTotal: stats.archivedTotal,
      sweeps: stats.sweeps,
    }
  }

  /**
   * Candidate rows: completed, past the threshold, never archived, target server
   * still configured. Oldest `settledAt` first so a backlog drains deterministically
   * and a permanently failing newest row cannot starve the older ones.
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
    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue
      if (row.stopReason !== 'completed') continue
      if (typeof row.settledAt !== 'number' || !Number.isFinite(row.settledAt)) continue
      if (row.settledAt + thresholdMs > at) continue
      if (typeof row.archivedAt === 'number') continue
      if (typeof row.archiveHandledAt === 'number') continue
      if (!serversById.has(row.serverId)) {
        unconfigured += 1
        continue
      }
      eligible.push(row)
    }
    eligible.sort(function (left, right) { return left.settledAt - right.settledAt })
    return { at: at, eligible: eligible, selected: eligible.slice(0, maxPerSweep), unconfigured: unconfigured }
  }

  /**
   * Archive one row. Resolves to a symbolic outcome; never rejects (`sweepOnce`
   * also catches, this keeps the per-row contract self-contained):
   * - `archived`   — PATCH accepted and `session.get` confirms `time.archived`;
   * - `unverified` — PATCH accepted but the read contradicted/could not confirm
   *   it; the row is marked handled so it is not PATCHed every hour;
   * - `missing`    — the session is gone (404), the row is retired;
   * - `failed`     — the PATCH itself failed; the row stays for the next sweep.
   */
  function archiveOne(server, row) {
    return setSessionArchived(server, row.sessionId, true).then(function () {
      return readSessionState(server, row.sessionId).then(function (state) {
        if (state !== null && state.found === true && state.archived === true) {
          const archivedAt = typeof state.archivedAt === 'number' ? state.archivedAt : now()
          registry.markArchived(server.id, row.sessionId, archivedAt)
          info('auto-archive: archived ' + server.id + '/' + row.sessionId + ' (completed '
            + archiveWhen(row.settledAt) + ' UTC, ' + hours + 'h threshold)')
          return { outcome: 'archived', archivedAt: archivedAt }
        }
        if (state !== null && state.found === false) {
          // The session disappeared after the PATCH was accepted: retire the row
          // so the sweep does not keep PATCHing a dead id forever.
          registry.markArchived(server.id, row.sessionId, now())
          info('auto-archive: ' + server.id + '/' + row.sessionId + ' is gone (session.get 404); registry row retired')
          return { outcome: 'missing' }
        }
        registry.markArchived(server.id, row.sessionId, now())
        const detail = 'PATCH accepted but session.get did not confirm time.archived (archived='
          + String(state !== null && state !== undefined ? state.archived : 'unread') + '); registry marked handled'
        info('auto-archive: ' + server.id + '/' + row.sessionId + ': ' + detail)
        return { outcome: 'unverified', detail: detail }
      }, function (error) {
        // The write was accepted; only the confirmation read failed. Retrying the
        // PATCH every hour would be worse than trusting the accepted write, and
        // the scope-B tool uses the same policy.
        registry.markArchived(server.id, row.sessionId, now())
        const detail = 'PATCH accepted but session.get failed: ' + errorText(error)
        info('auto-archive: ' + server.id + '/' + row.sessionId + ': ' + detail)
        return { outcome: 'unverified', detail: detail }
      })
    }, function (error) {
      const reason = describeArchiveFailure(error)
      warn('auto-archive: could not archive ' + server.id + '/' + row.sessionId + ': ' + reason + ' (continuing; retried next sweep)')
      return { outcome: 'failed', detail: reason }
    })
  }

  /** One sequential pass over at most `maxPerSweep` candidates; never rejects. */
  function runPass(run) {
    let index = 0
    let archived = 0
    let failed = 0
    let retired = 0
    let unverified = 0
    let lastError = null
    const active = function () {
      if (index >= run.selected.length) return Promise.resolve()
      const row = run.selected[index]
      index += 1
      const server = serversById.get(row.serverId)
      if (server === undefined) return active()
      return archiveOne(server, row).then(function (result) {
        if (result.outcome === 'archived') archived += 1
        else if (result.outcome === 'failed') { failed += 1; lastError = result.detail }
        else if (result.outcome === 'missing') retired += 1
        else { unverified += 1; lastError = result.detail }
        return active()
      })
    }
    return active().then(function () {
      return { archived: archived, failed: failed, retired: retired, unverified: unverified, lastError: lastError }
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
      stats.lastCandidates = 0
      stats.lastSkipped = 'memory-registry'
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
      warn('auto-archive sweep could not read the delegation registry: ' + errorText(error) + ' (retried next interval)')
      nextSweepAt = disposed ? null : now() + intervalMs
      return Promise.resolve(snapshot())
    }
    stats.lastCandidates = run.eligible.length
    stats.lastSkipped = run.unconfigured > 0 ? 'server-not-configured:' + String(run.unconfigured) : (run.eligible.length > run.selected.length ? 'capped:' + String(run.eligible.length - run.selected.length) : null)
    inflight = runPass(run).then(function (result) {
      const finishedAt = now()
      stats.lastSweepAt = finishedAt
      stats.lastSweepMs = finishedAt - startedAt
      stats.lastArchived = result.archived
      stats.lastFailed = result.failed
      stats.lastError = result.lastError
      stats.archivedTotal += result.archived
      stats.sweeps += 1
      if (result.archived > 0 || result.failed > 0 || result.retired > 0 || result.unverified > 0) {
        info('auto-archive sweep: archived ' + result.archived + '/' + run.selected.length
          + ' candidate(s)' + (result.failed > 0 ? ', failed ' + result.failed : '')
          + (result.retired > 0 ? ', retired ' + result.retired : '')
          + (result.unverified > 0 ? ', unverified ' + result.unverified : '')
          + (run.eligible.length > run.selected.length ? ' (' + (run.eligible.length - run.selected.length) + ' more next sweep)' : ''))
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

  /** Arm the timer (no-op when disabled or already armed). */
  function start() {
    if (!enabled || disposed || timer !== null) return false
    schedule()
    return true
  }

  function schedule() {
    if (!enabled || disposed) return
    nextSweepAt = now() + intervalMs
    timer = setTimer(function () {
      timer = null
      Promise.resolve().then(sweepNow).catch(function (error) {
        stats.lastError = errorText(error)
      }).then(function () {
        schedule()
      })
    }, intervalMs)
  }

  /** Cancel the timer; an in-flight pass finishes (it holds no timer handle). */
  function dispose() {
    disposed = true
    nextSweepAt = null
    if (timer !== null) {
      try { clearTimer(timer) } catch (error) {}
      timer = null
    }
    if (enabled && !warnedDisabledStorage) {
      warnedDisabledStorage = true
      info('auto-archive sweep stopped (plugin disposed)')
    }
  }

  return {
    enabled: enabled,
    hours: hours,
    intervalMs: intervalMs,
    maxPerSweep: maxPerSweep,
    start: start,
    dispose: dispose,
    sweepNow: sweepNow,
    snapshot: snapshot,
  }
}
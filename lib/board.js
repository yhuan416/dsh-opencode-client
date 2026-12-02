/**
 * Shared observation refresher behind `/api/opencode-client/board`, the `/list`
 * per-row status and the `opencode_board` agent tool: one implementation, so the
 * page and the model can never disagree about who is running or waiting.
 */
import { collectServer, collectStatus, collectPending, serverArchivedFilterUnsupported } from './sessions.js'
import { collectJobs } from './jobs.js'
import { collectArchivedSessionIds } from './session-archive.js'

/**
 * An archived-session correction scan runs at most this often while the visible
 * listing is truncated: `retain` keeps rows below the page floor (they *might*
 * be on an unaggregated page), so an archived row older than the floor would
 * otherwise linger in idle/unseen forever. One extra bounded request per minute
 * on a >1500-session fleet is cheap; on the normal fleet this branch never runs.
 */
const ARCHIVED_SCAN_INTERVAL_MS = 60 * 1000

export function createBoard(deps) {
  const servers = deps.servers
  const observation = deps.observation
  const pendingCache = new Map()
  // Per-server facts the settings page shows without pulling the session tree.
  const serverInfo = new Map()

  function observedById(serverId) {
    const map = new Map()
    for (const row of observation.rows(serverId)) map.set(row.sessionId, row)
    return map
  }

  /**
   * Bounded archived-partition scan for the truncated-listing correction. The
   * ids are cached briefly per server (same 60 s throttle), so a 5 s board poll
   * does not fan out into a second listing scan.
   *
   * The caller's abort signal is forwarded into the page walk, so a browser
   * navigation stops it instead of finishing both pages. A failed or aborted
   * scan rolls `archivedScanAt` back: the next truncated cycle must be allowed
   * to retry, instead of the server silently skipping correction for 60 s after
   * one transient failure. A server whose archive filter is known unsupported
   * never scans at all (`archived=true` would just be rejected again).
   */
  function archivedIdsFor(server, signal) {
    if (serverArchivedFilterUnsupported(server) === true) return Promise.resolve(undefined)
    const last = typeof server.archivedScanAt === 'number' ? server.archivedScanAt : 0
    if (Date.now() - last < ARCHIVED_SCAN_INTERVAL_MS) return Promise.resolve(server.archivedScanIds)
    server.archivedScanAt = Date.now()
    return collectArchivedSessionIds(server, { signal: signal }).then(function (result) {
      server.archivedScanIds = result.ids
      return result.ids
    }, function () {
      // Do not burn the throttle window on a failure/abort: next refresh retries.
      server.archivedScanAt = undefined
      return undefined
    })
  }

  /** Refresh one server's observation: identity, liveness seed, pending snapshot. */
  function refreshServer(server, options) {
    const opts = options !== null && typeof options === 'object' ? options : {}
    const signal = opts.signal !== undefined && opts.signal !== null ? opts.signal : undefined
    const startedAt = Date.now()
    const cached = pendingCache.get(server.id)
    let listing
    return collectServer(server, {
      // Default visible listing: archived sessions must not keep board rows.
      // The history aggregates deliberately call collectServer without this.
      archived: false,
      onListing: function (value) { listing = value },
      signal: signal,
    }).then(function (value) {
      const groups = Array.isArray(value.projects) ? value.projects : []
      serverInfo.set(server.id, {
        version: typeof value.version === 'string' ? value.version : null,
        state: typeof value.state === 'string' ? value.state : 'offline',
        groups: groups.length,
        // Session-listing size and whether the aggregation cap cut it off: the
        // board route and `opencode_board` surface both, so a >limit fleet is
        // visibly incomplete instead of silently missing sessions.
        sessions: groups.reduce(function (sum, group) { return sum + (Array.isArray(group.sessions) ? group.sessions.length : 0) }, 0),
        truncated: value.truncated === true,
        // Which bound cut the listing (`rows` cap, `pages` request cap or a
        // repeating `loop` cursor). The tool prints the real row count, so a
        // pathological tiny-page server does not claim "first 1500".
        limitReason: value.limitReason,
        // `unsupported` = a pre-2.4 server/proxy rejected archived:false and the
        // listing fell back to the 2.2.1 shape (archived sessions included).
        archivedFilter: value.archivedFilter === 'unsupported' ? 'unsupported' : (value.archivedFilter === 'applied' ? 'applied' : undefined),
      })
      // A listing raced by a deletion still contains that session; none of this
      // cycle's snapshots may be applied (identity, status, jobs, pending would
      // all observe the dead row straight back). The next refresh fetches again.
      const raced = value !== null && typeof value === 'object' && value.raced === true
      if (raced === true) return null
      for (const group of groups) {
        const sessions = Array.isArray(group.sessions) ? group.sessions : []
        for (const summary of sessions) observation.observeIdentity(server.id, summary)
      }
      // Jobs are fetched alongside liveness: a background job is the only sign
      // that a session already marked idle is still doing work.
      return Promise.all([
        collectStatus(server, { signal: signal }).then(function (statuses) { return { ok: true, statuses: statuses } }, function () { return { ok: false } }),
        collectJobs(server, { signal: signal }),
        listing !== undefined && listing.truncated === true ? archivedIdsFor(server, signal) : Promise.resolve(undefined),
      ])
    }).then(function (results) {
      if (results === null) return []
      const statusResult = results[0]
      const jobs = results[1]
      const archivedIds = results[2]
      if (jobs !== undefined && jobs.supported === true) observation.observeJobs(server.id, jobs.jobs)
      // Sessions deleted while the stream was down must not stay on the board:
      // a fresh complete listing is the authoritative membership set. Run the
      // prune after the pending snapshot below, or a stale pending entry for the
      // deleted session would re-create the row we just removed.
      function prune(entries) {
        if (listing === undefined) return entries
        // Silence is not proof: an empty listing when the server just listed
        // rows is more likely a proxy/HTTP 200 accident than "everything got
        // deleted", so skip one cycle instead of wiping the whole server.
        const count = Array.isArray(listing.ids) ? listing.ids.length : 0
        const previous = typeof server.listingCount === 'number' ? server.listingCount : undefined
        server.listingCount = count
        const suspiciousEmpty = count === 0 && previous !== undefined && previous > 0
        // A truncated listing has no membership guarantee: prune only with a
        // proven page boundary, never by absence alone.
        const bounded = suspiciousEmpty !== true && (listing.truncated !== true || typeof listing.pageFloorUpdatedAt === 'number')
        if (bounded) {
          observation.retain(server.id, listing.ids, {
            since: listing.requestedAt,
            pageFloorUpdatedAt: listing.truncated === true ? listing.pageFloorUpdatedAt : undefined,
          })
        }
        // Truncated-listing correction (grok review #7): `retain` keeps rows
        // below the page floor because they might sit on an unaggregated page,
        // so a row archived while the board was running would linger in
        // idle/unseen forever. The archived partition is disjoint from the
        // visible listing on a real server, so forget those ids — unless the
        // server still returns them in the visible listing (then they are
        // evidently not filtered out and dropping them would lose live rows).
        if (Array.isArray(archivedIds) && archivedIds.length > 0) {
          const visible = new Set(Array.isArray(listing.ids) ? listing.ids : [])
          for (const sessionId of archivedIds) {
            if (visible.has(sessionId)) continue
            observation.forget(server.id, sessionId)
          }
        }
        return entries
      }
      if (statusResult.ok !== true) {
        observation.observeRunning(server.id, new Set(), false)
        return prune([])
      }
      const statuses = statusResult.statuses
      const runningIds = new Set(Object.keys(statuses).filter(function (sessionId) {
        const status = statuses[sessionId]
        return status !== null && typeof status === 'object' && status.type !== 'idle'
      }))
      observation.observeRunning(server.id, runningIds, true)
      if (cached !== undefined && startedAt - cached.at < 5000) return prune(cached.value)
      return collectPending(server, Array.from(runningIds), { signal: signal }).then(function (entries) {
        pendingCache.set(server.id, { at: Date.now(), value: entries })
        observation.observePendingSnapshot(server.id, entries)
        return prune(entries)
      }, function () {
        // A failed pending snapshot must not clear what we already know.
        return prune(cached === undefined ? [] : cached.value)
      })
    }, function () {
      // A failed liveness snapshot keeps previous values instead of declaring idle.
      observation.observeRunning(server.id, new Set(), false)
      return []
    })
  }

  function refreshAll(options) {
    const opts = options !== null && typeof options === 'object' ? options : {}
    let chain = Promise.resolve()
    for (const server of servers) {
      chain = chain.then(function () { return refreshServer(server, opts) })
    }
    return chain
  }

  return {
    observation: observation,
    observedById: observedById,
    refreshServer: refreshServer,
    refreshAll: refreshAll,
    snapshot: function (options) { return observation.board(options) },
    serverInfo: function (serverId) { return serverInfo.get(serverId) },
  }
}

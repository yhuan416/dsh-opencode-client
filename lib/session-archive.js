/**
 * Reversible session archiving for sessions this plugin created by delegation.
 *
 * OpenCode 2.4 exposes `PATCH /api/session/{id}` with `{archived: true|false}`
 * (204; `time.archived` appears/disappears on `session.get`, archived sessions
 * stop appearing in the default `session.list` and show up with
 * `?archived=true`). The installed `@opencode/client@2.4.2` forwards the field
 * (`SessionUpdateInput.archived`), so the generated client is used instead of a
 * hand-written PATCH. Deleting a session is deliberately out of scope.
 *
 * Eligibility is decided by the durable delegation registry
 * (`lib/delegation-registry.js`), never by guessing from the session shape:
 * archiving a session the user created by hand would be an unwanted write.
 */
import { ocCall } from './oc-client.js'
import { listSessionPage, rememberPhantomCursor, serverArchivedFilterUnsupported, serverPhantomCursor } from './sessions.js'
import { invalidateArchiveCaches, invalidateSnapshot } from './snapshot.js'

/** `session.list` page size used by the joining lists (same as the board). */
export const LIST_PAGE_LIMIT = 500
/**
 * Follow-up pages per partition. The registry holds at most 2000 delegations, so
 * three pages (~1500 rows, the same bound the board uses) cover almost every
 * real server; a server above it is reported as truncated instead of silently
 * mislabelling older rows. A server/proxy that clamps `limit=500` to a smaller
 * page is followed across these pages (up to `limit * maxPages` rows), not
 * mistaken for an exhausted listing.
 */
export const LIST_MAX_PAGES = 3
/** The archive list is a model-facing digest, not a session browser. */
export const ARCHIVE_LIST_LIMIT = 50
const LIST_TIMEOUT_MS = 15000
const GET_TIMEOUT_MS = 10000
const ARCHIVE_TIMEOUT_MS = 15000
/** Bounded fan-out for the per-session fallback read (only for ids a list missed). */
const GET_CONCURRENCY = 6

function errorText(error) {
  return String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
}

/**
 * Declared OpenCode errors carry no HTTP status (the generated client decodes
 * the body's `_tag`), so map the stable names back to the status this tool
 * reports. A missing session is `SessionNotFoundError` on a real 2.4.2 server.
 */
const DECLARED_STATUS = {
  UnauthorizedError: 401,
  PermissionDeniedError: 403,
  SessionNotFoundError: 404,
}

/**
 * Transport phrasing only: `HTTP 404`, `answered HTTP 403`. A bare `status 500`
 * is deliberately **not** matched — arbitrary wrapper/prose text can mention a
 * status for something unrelated, and a false `auth`/`unsupported` here pauses a
 * whole server in the sweep.
 */
const MESSAGE_HTTP_STATUS = /\bHTTP\s+([45]\d{2})\b/i
/** The generated client's bare-status error: `UnexpectedStatus: 404` (colon required). */
const MESSAGE_UNEXPECTED_STATUS = /UnexpectedStatus\s*:\s*([45]\d{2})\b/i

/**
 * HTTP status behind any failure shape this plugin can see.
 *
 * A declared error keeps its status on `error.status`, an `UnexpectedStatus`
 * only on `cause.status`, a declared SDK error in the stable `_tag` name. A
 * **bare** 404 / non-JSON 401 that lost all of those (a hand-written transport
 * error, a proxy page the SDK could not decode, an error rethrown through a
 * wrapper that rebuilt it) still carries the status in its message — parse the
 * transport shapes `HTTP <4xx|5xx>` / `UnexpectedStatus: <4xx|5xx>` as a last
 * resort. Deliberately narrow: prose that merely mentions "status 500" is not a
 * transport failure and stays `unknown`. The declared-name mapping always wins,
 * so the normal `_tag` path is unchanged.
 */
export function statusOf(error) {
  if (error === null || typeof error !== 'object') return undefined
  if (typeof error.status === 'number') return error.status
  if (error.cause !== null && typeof error.cause === 'object' && typeof error.cause.status === 'number') return error.cause.status
  const name = typeof error.opencodeName === 'string' ? error.opencodeName : (typeof error._tag === 'string' ? error._tag : undefined)
  if (name !== undefined && DECLARED_STATUS[name] !== undefined) return DECLARED_STATUS[name]
  return messageStatus(error)
}

/** Status parsed from an error message, for the shapes that lost every field. */
function messageStatus(error) {
  const message = typeof error === 'object' && error !== null && typeof error.message === 'string' ? error.message : ''
  if (message === '') return undefined
  const match = MESSAGE_UNEXPECTED_STATUS.exec(message) || MESSAGE_HTTP_STATUS.exec(message)
  return match === null ? undefined : Number(match[1])
}

/**
 * Classify an archive/unarchive failure for callers that need to react
 * differently (the scope-D sweep pauses a whole server on endpoint/auth
 * failures instead of poisoning rows one by one). The declared SDK errors carry
 * no HTTP status, so this reuses the same stable-name mapping as
 * {@link describeArchiveFailure}.
 *
 * `server` is optional but important for one probe path: when the **startup
 * probe itself** was rejected with 401/403 (wrong password), `lib/http.js`
 * short-circuits that as a definitive "v1" answer and `requireV2` throws
 * `opencode.v1_unsupported`, which has no HTTP status at all. Without this
 * fallback every row of such a server is charged a private failure (per-row
 * backoff) instead of pausing the whole server, so a misconfigured remote can
 * eat the whole per-pass quota. `error.reason` (set by `v1Unsupported`) or the
 * server's cached `versionProbe.reason` identifies the 401/403; every other
 * `v1_unsupported` reason (a real v1 build, an HTML page, a missing password)
 * is also server-wide and classifies as `unsupported`.
 */
export function archiveFailureInfo(error, server) {
  const status = statusOf(error)
  if (status === 401 || status === 403) return { kind: 'auth', status: status }
  if (status === 404) return { kind: 'not-found', status: status }
  if (status === 405 || status === 501) return { kind: 'unsupported', status: status }
  if (status !== undefined) return { kind: 'http', status: status }
  const probe = probeFailureInfo(error, server)
  if (probe !== undefined) return probe
  return { kind: 'unknown', status: undefined }
}

/**
 * `opencode.v1_unsupported` → the server-wide reason behind it: the probe said
 * this remote is not a usable OpenCode 2 server. 401/403 keep their `auth`
 * classification; any other definitive probe failure is `unsupported`.
 */
function probeFailureInfo(error, server) {
  if (error === null || typeof error !== 'object') return undefined
  const code = typeof error.code === 'string' ? error.code : undefined
  if (code !== 'opencode.v1_unsupported') return undefined
  const cached = server !== null && typeof server === 'object' && server.versionProbe !== null && typeof server.versionProbe === 'object'
    ? server.versionProbe.reason
    : undefined
  const reason = typeof error.reason === 'string' && error.reason !== '' ? error.reason : (typeof cached === 'string' ? cached : undefined)
  if (reason === 'unauthorized') return { kind: 'auth', status: 401 }
  if (reason === 'forbidden') return { kind: 'auth', status: 403 }
  return { kind: 'unsupported', status: undefined }
}

function sessionTitle(session) {
  if (typeof session.title === 'string' && session.title !== '') return session.title
  if (typeof session.slug === 'string' && session.slug !== '') return session.slug
  return session.id
}

/**
 * Archive or restore one remote session.
 *
 * Resolves with `{ archived }` after the server accepted the PATCH (204). A
 * failed request rejects with the transport's `OpenCodeError`, so the tool can
 * map 401/404/405 to an explicit reason instead of a generic failure.
 */
export function setSessionArchived(server, sessionId, archived) {
  return ocCall(server, function (client, requestOptions) {
    return client.session.update({ sessionID: sessionId, archived: archived === true }, requestOptions)
  }, ARCHIVE_TIMEOUT_MS).then(function () {
    // An archive/unarchive changes the default-visible membership: the board and
    // `/list` would otherwise serve their 10 s cached listing and show the moved
    // session on the wrong side of the filter. Both snapshot slots (visible and
    // include-archived) are dropped by the shared helper, and its monotonic
    // epoch keeps a listing that is already in flight from caching the old set.
    try { invalidateSnapshot(server) } catch (ignored) {}
    // The archived partition has its own caches: the archive count (300 s) and
    // the truncated-listing correction scan (60 s). They describe a partition the
    // two listing snapshots do not, so a restore would stay wrong on the
    // dashboard / >1500-session board until their TTLs expired.
    try { invalidateArchiveCaches(server) } catch (ignored) {}
    return { archived: archived === true }
  })
}

/** Read one session's title/archive state; resolves `null` when it is gone (404). */
export function readSessionState(server, sessionId) {
  return ocCall(server, function (client, requestOptions) {
    return client.session.get({ sessionID: sessionId }, requestOptions)
  }, GET_TIMEOUT_MS).then(function (session) {
    const info = session !== null && typeof session === 'object' ? session : {}
    const time = info.time !== null && typeof info.time === 'object' ? info.time : {}
    return {
      found: true,
      id: typeof info.id === 'string' ? info.id : sessionId,
      title: sessionTitle(info),
      createdAt: typeof time.created === 'number' ? time.created : undefined,
      // Activity signals for the scope-D sweep: `time.updated` is bumped by any
      // session write (including a continued turn), `time.idle` by the end of a
      // turn. The sweep refuses to archive a completed delegation that shows
      // activity later than its recorded settle time. `busy` is the start of the
      // current/last run, so `busy > idle` means a turn was started after the
      // last settle — the manual archive tool uses it to refuse a "completed but
      // still running" session.
      updatedAt: typeof time.updated === 'number' ? time.updated : undefined,
      busyAt: typeof time.busy === 'number' ? time.busy : undefined,
      idleAt: typeof time.idle === 'number' ? time.idle : undefined,
      archived: typeof time.archived === 'number',
      archivedAt: typeof time.archived === 'number' ? time.archived : undefined,
    }
  }).catch(function (error) {
    if (statusOf(error) === 404) return { found: false }
    throw error
  })
}

/**
 * Walk one `session.list` partition (`archived` true/false) newest-first,
 * following `cursor.next` up to `maxPages` pages.
 *
 * The scope-B list used to read a single 500-row page, so on a busy server an
 * older delegation fell back to one `session.get` per id — or, when the two
 * partitions both truncated, showed a wrong `archived=?`. The same bounded walk
 * as the board's listing (order pinned `desc`, cap reported as `truncated`)
 * keeps the digest honest without an unbounded scan.
 *
 * A short page is **not** proof that the partition ended (the pre-#142 P1): a
 * 2.4.x build or a proxy can clamp `limit=500` down to its own page size (200)
 * and still have real rows behind the cursor, so a `data.length < limit` page
 * with a non-empty `cursor.next` is followed once. The rules mirror the board
 * aggregation in `lib/sessions.js`:
 *
 * - the empty probe page ends the walk (`truncated=false`);
 * - a non-empty probe page means the page size is clamped: keep following,
 *   bounded by `maxPages` and by `limit * maxPages` rows;
 * - the "phantom cursor" capability bit (`serverPhantomCursor` /
 *   `rememberPhantomCursor`, 10 min TTL) is shared with the board: a server
 *   known to hand out a cursor on an exhausted listing takes the one-request
 *   fast path, and a conclusive probe is remembered so the next call is cheap;
 * - the fact is only remembered when the probe is conclusive — immediately
 *   after a short *first* page, or after a walk that saw a full page. An empty
 *   page reached after a short page deep in a clamped walk is **not** proof
 *   (the server would answer the same way on every walk), so caching it would
 *   defer the very truncation this walk exists to avoid;
 * - a repeated cursor cannot prove the end either: stop and report
 *   `truncated=true` instead of claiming a complete listing.
 *
 * A failed page (including the probe) rejects the whole walk: callers degrade
 * with a note, never with silent empty data, and no capability is recorded.
 *
 * @returns `{ rows, truncated, pages }`; a failed page rejects (the caller
 *   degrades with a note, never with silent empty data).
 */
export function listSessionPartition(server, archived, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const maxPages = typeof opts.maxPages === 'number' && opts.maxPages > 0 ? Math.floor(opts.maxPages) : LIST_MAX_PAGES
  const limit = typeof opts.limit === 'number' && opts.limit > 0 ? Math.min(Math.floor(opts.limit), LIST_PAGE_LIMIT) : LIST_PAGE_LIMIT
  // The board's truncated-listing correction passes the caller's abort signal so
  // a navigating page stops the walk instead of finishing both partition pages
  // for a request nobody is waiting for anymore.
  const signal = opts.signal !== undefined && opts.signal !== null ? opts.signal : undefined
  // Hard row ceiling: a server that ignores `limit` cannot make the walk
  // unbounded, and a clamped page size still aggregates at most one page more
  // than the caller asked for.
  const maxRows = typeof opts.maxRows === 'number' && opts.maxRows > 0 ? Math.floor(opts.maxRows) : limit * maxPages
  const rows = []
  const phantom = serverPhantomCursor(server) === true
  let pages = 0
  let sawFullPage = false
  let firstPageShort = false
  function aborted() {
    const error = new Error('opencode: request aborted')
    error.name = 'AbortError'
    error.code = 'opencode.aborted'
    return error
  }
  function result(truncated) {
    return { rows: rows, truncated: truncated === true, pages: pages }
  }
  function page(cursor) {
    // Check between pages as well as inside the transport: an already-aborted
    // signal must not buy one more request after the current page resolved.
    if (signal !== undefined && signal.aborted === true) return Promise.reject(aborted())
    const input = { archived: archived === true, limit: limit, order: 'desc' }
    if (typeof cursor === 'string' && cursor !== '') input.cursor = cursor
    return listSessionPage(server, input, LIST_TIMEOUT_MS, signal).then(function (response) {
      pages += 1
      const data = response !== null && typeof response === 'object' && Array.isArray(response.data) ? response.data : []
      for (const session of data) rows.push(session)
      if (pages === 1) {
        firstPageShort = data.length < limit
        // A full first page proves the server honours `limit`, which is what
        // makes "short page = end" safe inside the walk.
        if (firstPageShort !== true) sawFullPage = true
      }
      // The server ignored `limit` and overshot the row ceiling: keep the first
      // maxRows rows and report the list as incomplete.
      if (rows.length > maxRows) {
        rows.length = maxRows
        return result(true)
      }
      const next = response !== null && typeof response === 'object' && response.cursor !== null && typeof response.cursor === 'object' && typeof response.cursor.next === 'string' && response.cursor.next !== '' ? response.cursor.next : undefined
      if (data.length === 0) {
        // Empty probe: the cursor is phantom or the partition really ended.
        // Same conclusive-probe rule as the board: remember it only when this
        // empty page directly followed a short *first* page, or when the walk
        // saw a full page (proof the server honours `limit`).
        if (firstPageShort === true ? pages === 2 : sawFullPage === true) rememberPhantomCursor(server)
        return result(false)
      }
      if (next === undefined) return result(false)
      if (next === cursor) {
        // A repeated cursor cannot prove the partition ended.
        return result(true)
      }
      const pageShort = data.length < limit
      if (pageShort === true && phantom === true) {
        // Remembered phantom cursor: this short page with a cursor is the end,
        // not a clamp (the capability was learned from a conclusive probe).
        return result(false)
      }
      if (rows.length >= maxRows) return result(true)
      if (pages >= maxPages) return result(true)
      if (pageShort !== true) sawFullPage = true
      return page(next)
    })
  }
  return page(undefined)
}

/**
 * Archived-session ids for the board's truncated-listing correction.
 *
 * Only called while a default-visible listing is truncated (a >1500-session
 * fleet), and deliberately bounded to two pages: a partial answer is harmless
 * (the next scan catches the rest), and the normal fleet never reaches here.
 */
export function collectArchivedSessionIds(server, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const maxPages = typeof opts.maxPages === 'number' && opts.maxPages > 0 ? Math.floor(opts.maxPages) : 2
  const signal = opts.signal !== undefined && opts.signal !== null ? opts.signal : undefined
  return listSessionPartition(server, true, { maxPages: maxPages, signal: signal }).then(function (result) {
    const ids = []
    for (const session of result.rows) {
      if (session !== null && typeof session === 'object' && typeof session.id === 'string' && session.id !== '') ids.push(session.id)
    }
    return { ids: ids, truncated: result.truncated, pages: result.pages }
  })
}

/**
 * Resolve title + archive state for the registered delegations to display.
 *
 * Two paged list walks (active + archived, newest-first, capped at
 * {@link LIST_MAX_PAGES}) cover a normal server in one cursor chain per
 * partition; ids that neither walk returned (more than the cap, or a stale row)
 * fall back to one `session.get` per id, and a 404 marks the row `missing`
 * rather than failing the whole list. Failures and capped partitions are
 * reported as notes and degrade the archive state instead of hiding the
 * registry rows.
 *
 * A pre-2.4 server or a strict proxy that rejects the `archived` query
 * parameter cannot tell archived and active sessions apart: the active walk's
 * stripped retry includes both, so its `archivedHint:false` must **not** be
 * trusted. The capability bit learned by {@link listSessionPage} is checked
 * before and after the walk; when it is set, the archived partition is skipped
 * and every row without an explicit `time.archived` stays `archived: undefined`
 * (`archived=unknown` in the output), never `active`.
 *
 * @returns `{ states, notes }` where `states` maps session id to
 *   `{ found, title, createdAt, updatedAt, busyAt, idleAt, archived, archivedAt }` or `{ found:false }`.
 */
export function collectSessionArchiveStates(server, sessionIds) {
  const wanted = []
  const seen = new Set()
  for (const value of Array.isArray(sessionIds) ? sessionIds : []) {
    if (typeof value !== 'string' || value === '' || seen.has(value)) continue
    seen.add(value)
    wanted.push(value)
  }
  const states = new Map()
  const notes = []
  let listFailures = 0
  let archiveFilterSkipped = false
  if (wanted.length === 0) return Promise.resolve({ states: states, notes: notes })

  function archiveFilterUnsupported() {
    return serverArchivedFilterUnsupported(server) === true
  }

  function accept(session, archivedHint) {
    if (session === null || typeof session !== 'object' || typeof session.id !== 'string' || session.id === '') return
    const time = session.time !== null && typeof session.time === 'object' ? session.time : {}
    // `time.archived` is authoritative whenever the server sends it. Otherwise
    // the partition hint is only trustworthy while the filter actually works:
    // on a rejected-filter server the "active" listing is the unfiltered one.
    const archived = typeof time.archived === 'number' ? true : (archivedHint === false && archiveFilterUnsupported() ? undefined : archivedHint)
    states.set(session.id, {
      found: true,
      id: session.id,
      title: sessionTitle(session),
      createdAt: typeof time.created === 'number' ? time.created : undefined,
      archived: archived,
      archivedAt: typeof time.archived === 'number' ? time.archived : undefined,
    })
  }

  return listSessionPartition(server, false).then(function (result) {
    for (const session of result.rows) accept(session, false)
    if (result.truncated === true) {
      notes.push('active session list truncated after ' + String(result.rows.length) + ' rows; older delegations fall back to session.get')
    }
  }, function (error) {
    listFailures += 1
    notes.push('active session list unavailable: ' + errorText(error))
  }).then(function () {
    // The active walk already probed the filter (and cached the negative fact on
    // a 400 → stripped-retry success). Asking the archived partition again would
    // only repeat a known-unsupported request; report the unknown state instead.
    if (archiveFilterUnsupported()) {
      archiveFilterSkipped = true
      return undefined
    }
    return listSessionPartition(server, true).then(function (result) {
      for (const session of result.rows) accept(session, true)
      if (result.truncated === true) {
        notes.push('archived session list truncated after ' + String(result.rows.length) + ' rows; older delegations fall back to session.get')
      }
    }, function (error) {
      // A server that predates archive support rejects `archived=true`; the
      // registry rows are still shown, just without a verified archive state.
      listFailures += 1
      notes.push('archived session list unavailable: ' + errorText(error))
    })
  }).then(function () {
    if (archiveFilterSkipped === true) {
      notes.push('archived filter unsupported by this server (a pre-2.4 build or a strict proxy rejects the `archived` query parameter); the archive state of these sessions is unknown, not active')
    }
    const missing = wanted.filter(function (id) { return !states.has(id) })
    // Both lists failing means the server is unreachable: one note is the
    // answer, not fifty per-session retries that repeat the same failure.
    if (missing.length === 0 || listFailures >= 2) return undefined
    let next = 0
    function worker() {
      if (next >= missing.length) return Promise.resolve()
      const id = missing[next]
      next += 1
      return readSessionState(server, id).then(function (state) {
        if (state !== null && state.found === true) {
          // Same rule as the list walk: without an explicit time.archived, an
          // unsupported-filter server cannot prove the session is active.
          if (archiveFilterUnsupported() && state.archived !== true) states.set(id, Object.assign({}, state, { archived: undefined }))
          else states.set(id, state)
        } else states.set(id, { found: false })
        return worker()
      }, function (error) {
        states.set(id, { found: null, error: errorText(error) })
        notes.push('session ' + id + ' state unavailable: ' + errorText(error))
        return worker()
      })
    }
    const workers = []
    for (let index = 0; index < Math.min(GET_CONCURRENCY, missing.length); index += 1) workers.push(worker())
    return Promise.all(workers)
  }).then(function () {
    return { states: states, notes: notes }
  })
}

/** Shown whenever the registry has no durable half: restart-loss is the caveat. */
const MEMORY_REGISTRY_NOTE = 'note: the delegation registry is in-memory on this profile (dsh storage-domain is not mounted); sessions delegated before the plugin restart are unknown here'

/** `YYYY-MM-DD HH:mm` in UTC, the same shape the other list tools print. */
export function archiveWhen(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return new Date(value).toISOString().replace('T', ' ').slice(0, 16)
}

function shortTitle(title) {
  const flat = String(title === undefined || title === null ? '' : title).replace(/\s+/g, ' ').trim()
  if (flat === '') return '(untitled)'
  return flat.length > 72 ? flat.slice(0, 71) + '…' : flat
}

/**
 * Format the model-facing list: one header with counts/registry mode, then at
 * most one line per registered delegation (server, session, title, createdAt,
 * stopReason, archived). Never message bodies — the registry does not store
 * them and the session state read only takes metadata.
 *
 * @param deps.rows - registry rows already filtered/sorted/capped by the tool.
 * @param deps.result - `{ states, notes }` from {@link collectSessionArchiveStates}.
 * @param deps.total - registry matches before the cap.
 * @param deps.storage - `describeStorage()` from the registry.
 * @param deps.server - configured server (`{id}`).
 */
export function renderArchiveList(deps) {
  const rows = Array.isArray(deps.rows) ? deps.rows : []
  const states = deps.result !== undefined && deps.result.states instanceof Map ? deps.result.states : new Map()
  const notes = deps.result !== undefined && Array.isArray(deps.result.notes) ? deps.result.notes : []
  const storage = deps.storage !== undefined && deps.storage !== null ? deps.storage : {}
  const serverId = deps.server !== undefined && deps.server !== null ? String(deps.server.id) : '?'
  const total = typeof deps.total === 'number' && Number.isFinite(deps.total) ? deps.total : rows.length
  const lines = ['delegated sessions · ' + serverId + ' · ' + rows.length + ' shown / ' + total + ' registered (' + (storage.mode === 'storage-domain' ? 'persistent registry' : 'in-memory registry') + ')']
  if (rows.length === 0) {
    lines.push(total === 0
      ? '(none: no session created by this plugin was delegated to this server)'
      : '(the matching session is not a plugin delegation)')
    if (storage.mode === 'memory') lines.push(MEMORY_REGISTRY_NOTE)
    return lines.join('\n')
  }
  for (const row of rows) {
    const state = states.get(row.sessionId)
    let title
    let archived
    let created
    if (state === undefined) {
      title = '(state unknown)'
      archived = 'archived=?'
    } else if (state.found === false) {
      title = '(missing on server)'
      archived = 'archived=?'
    } else if (state.found === null) {
      title = '(state unavailable)'
      archived = 'archived=?'
    } else {
      title = shortTitle(state.title)
      archived = state.archived === true ? 'archived' : (state.archived === false ? 'active' : 'archived=unknown')
      created = state.createdAt
    }
    const when = archiveWhen(created !== undefined ? created : row.createdAt)
    // An orphan row loaded as stale is rendered with its corrected outcome, so
    // an operator can tell "aborted because the process died" from a live run.
    const stop = typeof row.stopReason === 'string' && row.stopReason !== '' ? row.stopReason : 'running'
    const stale = row.stale === true ? ' (stale)' : ''
    lines.push('- ' + row.sessionId + ' · "' + title + '" · ' + (when === undefined ? '(time unknown)' : when + ' UTC') + ' · ' + stop + stale + ' · ' + archived)
  }
  if (storage.mode === 'memory') lines.push(MEMORY_REGISTRY_NOTE)
  for (const note of notes) lines.push('note: ' + note)
  return lines.join('\n')
}

/** Human reason for a failed archive/unarchive request (401/404/405 are the expected ones). */
export function describeArchiveFailure(error) {
  const status = statusOf(error)
  if (status === 401) return 'the server rejected the credentials (HTTP 401) — check the password configured for this server'
  if (status === 403) return 'the server refused the request (HTTP 403)'
  if (status === 404) {
    // PATCH 404 is ambiguous: a missing session or an OpenCode build without
    // the archive endpoint. Never claim which one without a probe.
    return 'HTTP 404 — either the session no longer exists on this server or this OpenCode build has no session-archive endpoint (session archiving requires OpenCode >= 2.4); no change was confirmed'
  }
  if (status === 405 || status === 501) return 'this server does not support session archiving (HTTP ' + String(status) + '); session archiving requires OpenCode >= 2.4'
  if (status !== undefined) return 'HTTP ' + String(status) + ': ' + errorText(error)
  return errorText(error)
}
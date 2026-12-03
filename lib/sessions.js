/**
 * Read-only OpenCode 2 session discovery, messages, metadata and status.
 *
 * `/api/*`, `{data}`/`{location,data}` envelopes, `location.directory`,
 * `content[]` messages, `/session/active`, `/session/interrupt`. Callers see
 * one normalized shape.
 */
import { endpointVersionHint, ensureApiVersion, opencodeValue, OpenCodeError, unwrap, unwrapList } from './http.js'
import { ocCall } from './oc-client.js'
import { modelLabel } from './config.js'
import { describePending, describePermission } from './pending-text.js'

/** One page of `session.list`; also the "full page" fast-path threshold. */
const SESSION_PAGE_LIMIT = 500
/**
 * Full-page follow budget used to derive the observable total cap: a full
 * 500-row first page plus two follow-ups covers ~1500 sessions, which is a
 * bounded, predictable ceiling rather than a full walk over a growing history.
 * A server that clamps the page size reaches the same row cap in more requests
 * (bounded separately by {@link SESSION_MAX_PAGES}).
 */
const SESSION_MAX_FOLLOW_PAGES = 2
/**
 * Observable total cap (~1500): a full 500-row first page plus the follow-ups
 * above. The row cap, not the page count, is the hard ceiling: a server/proxy
 * that clamps `limit=500` down to a smaller page needs more than three pages to
 * reach 1500 rows, so the walk may spend up to {@link SESSION_MAX_PAGES}
 * requests before reporting `truncated`.
 */
export const SESSION_MAX_SESSIONS = SESSION_PAGE_LIMIT * (1 + SESSION_MAX_FOLLOW_PAGES)
/**
 * Hard ceiling on `session.list` requests per aggregation. With full 500-row
 * pages the 1500-row cap binds first (3 requests); a server that clamps the page
 * size still reaches the documented 1500 rows down to ~125 rows/page, while a
 * pathological tiny-page server cannot turn a board poll into an unbounded walk.
 */
export const SESSION_MAX_PAGES = 12
/**
 * How long a server is remembered as handing out a "phantom" cursor: a short
 * page (or a fully walked page) whose `cursor.next` leads to an empty page even
 * though the listing is exhausted. Long enough to keep the extra probe off every
 * board poll, short enough that a changed page-size behaviour is re-probed.
 */
export const PHANTOM_CURSOR_TTL_MS = 10 * 60 * 1000
export const SNAPSHOT_TTL_MS = 10000

/**
 * How long a server that rejected the `archived` query parameter is remembered
 * as "no server-side archive filter". Long enough to stop paying a failed
 * request on every board poll, short enough that an upgraded server is probed
 * again without a reload.
 */
export const ARCHIVED_FILTER_UNSUPPORTED_TTL_MS = 10 * 60 * 1000
/**
 * Stable code for "this server rejected the `archived` query parameter and the
 * stripped retry succeeded": a pre-2.4 build or a strict validating proxy. The
 * request itself is unreadable, so an `archived:true` partition cannot be
 * served — callers must report the archive state as unknown, never active.
 */
export const ARCHIVED_FILTER_UNSUPPORTED_CODE = 'opencode.archived-filter-unsupported'
/** server key -> `{ at }`: the request carrying `archived` was rejected. */
const archivedFilterCapability = new Map()

function archivedFilterKey(server) {
  return String(server.id) + '\n' + String(server.url)
}

/** True while this server is remembered as not supporting the archive filter. */
export function serverArchivedFilterUnsupported(server) {
  const key = archivedFilterKey(server)
  const entry = archivedFilterCapability.get(key)
  if (entry === undefined) return false
  if (Date.now() - entry.at > ARCHIVED_FILTER_UNSUPPORTED_TTL_MS) {
    archivedFilterCapability.delete(key)
    return false
  }
  return true
}

function rememberArchivedFilterUnsupported(server) {
  archivedFilterCapability.set(archivedFilterKey(server), { at: Date.now() })
}

/**
 * Drop one server's cached "no archive filter" fact. Called when the operator
 * removes the remote (or re-points it): the key includes `id`+`url`, so a stale
 * entry would otherwise keep a rebuilt/re-added server on the fallback path
 * until the TTL expires.
 */
export function forgetArchivedFilterCapability(server) {
  if (server === null || typeof server !== 'object') return false
  return archivedFilterCapability.delete(archivedFilterKey(server))
}

/** Test hook: forget the per-server archive-filter capability cache. */
export function resetArchivedFilterCapability() {
  archivedFilterCapability.clear()
}

/**
 * server key -> `{ at }`: a short page's non-empty `cursor.next` was followed
 * and led to an empty page, i.e. this server hands out a cursor even when the
 * listing is exhausted (OpenCode 2.4.2 does: n100 returned 474 rows plus a
 * non-empty next cursor for an exhausted listing, 2026-12-02).
 *
 * Only cached when the probe is trustworthy: immediately after a short *first*
 * page, or after a walk that saw at least one full page (which proves the
 * server honours `limit=500`). Caching an empty page reached after a short page
 * deep in a clamped walk would trick the next poll into treating the short
 * first page as complete — the exact silent truncation this cache is meant to
 * avoid, just deferred.
 */
const phantomCursorCapability = new Map()

function phantomCursorKey(server) {
  return String(server.id) + '\n' + String(server.url)
}

/** True while this server is remembered as handing out a phantom short-page cursor. */
export function serverPhantomCursor(server) {
  const key = phantomCursorKey(server)
  const entry = phantomCursorCapability.get(key)
  if (entry === undefined) return false
  if (Date.now() - entry.at > PHANTOM_CURSOR_TTL_MS) {
    phantomCursorCapability.delete(key)
    return false
  }
  return true
}

/**
 * Record that this server hands out a phantom cursor. Deliberately exported for
 * the archive partition walk (`lib/session-archive.js`), which follows the same
 * short-page probe rules: callers may only use it for a **conclusive** probe
 * (the empty page directly after a short *first* page, or after a walk that saw
 * a full page — see `aggregateSessionPages`).
 */
export function rememberPhantomCursor(server) {
  phantomCursorCapability.set(phantomCursorKey(server), { at: Date.now() })
}

/**
 * Drop one server's cached phantom-cursor fact. Mirrors
 * {@link forgetArchivedFilterCapability}: called when the operator removes the
 * remote, so a re-added remote at the same id+url is probed again instead of
 * inheriting a fact learned from the previous process.
 */
export function forgetPhantomCursorCapability(server) {
  if (server === null || typeof server !== 'object') return false
  return phantomCursorCapability.delete(phantomCursorKey(server))
}

/** Test hook: forget the per-server phantom-cursor capability cache. */
export function resetPhantomCursorCapability() {
  phantomCursorCapability.clear()
}

function failureMessage(error) {
  return String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
}

/**
 * Attach the first (archived-carrying) request's failure to the retry failure
 * without touching the retry error's classification (`code`/`status`/`reason`
 * stay whatever the transport reported). A failed retry used to erase the
 * original 400 "unknown parameter" body, which is the one fact that explains
 * why the plugin retried in the first place.
 */
function withOriginalFailure(retryError, originalError) {
  const target = retryError !== null && typeof retryError === 'object' ? retryError : new Error(String(retryError))
  if (target === originalError) return target
  try {
    if (target.cause === undefined || target.cause === null) {
      Object.defineProperty(target, 'cause', { value: originalError, configurable: true, writable: true, enumerable: false })
    }
  } catch (ignored) {}
  const original = failureMessage(originalError)
  if (original !== '' && typeof target.message === 'string' && target.message.indexOf(original) < 0) {
    target.message = target.message + ' · original failure: ' + original
  }
  return target
}

/**
 * The archived partition cannot be read on this server (the stripped retry
 * proved the parameter itself was rejected). Distinct code + status-less
 * classification so callers can degrade the archive state to `unknown`.
 */
function archivedFilterUnsupportedError(server, cause) {
  const error = new OpenCodeError(
    ARCHIVED_FILTER_UNSUPPORTED_CODE,
    'opencode: ' + String(server.id) + ' does not support the `archived` session-list filter (a pre-2.4 server or a strict proxy rejects it); the archived partition cannot be read, so the archive state is unknown',
    { serverId: server.id },
  )
  if (cause !== undefined) withOriginalFailure(error, cause)
  return error
}

/** True for the synthetic error above (callers may branch without matching text). */
export function isArchivedFilterUnsupportedError(error) {
  return error !== null && typeof error === 'object' && error.code === ARCHIVED_FILTER_UNSUPPORTED_CODE
}

/** HTTP status carried by an `OpenCodeError` (directly, through `cause`, or a declared error name). */
function failureStatus(error) {
  if (error === null || typeof error !== 'object') return undefined
  if (typeof error.status === 'number') return error.status
  if (error.cause !== null && typeof error.cause === 'object' && typeof error.cause.status === 'number') return error.cause.status
  const name = typeof error.opencodeName === 'string' ? error.opencodeName : (typeof error._tag === 'string' ? error._tag : '')
  if (name !== '' && /bad.?request|validation|invalid.?request|unknown.?param/i.test(name)) return 400
  return undefined
}

/**
 * A 400/422 on `session.list` is the shape a 2.0–2.3 server or a strict proxy
 * gives for an unknown query parameter. The retry without `archived` is the
 * probe: only a successful retry records the capability, so a 400 caused by
 * something else still fails the snapshot exactly like before.
 *
 * The generated client decodes a *declared* 400 into a plain `Error` whose body
 * fields are copied onto the error but **without the HTTP status** (only
 * `UnexpectedStatus` carries `cause.status`). So when the status really is
 * unavailable, fall back to the documented unknown-parameter shapes in the
 * message; the retry-only-if-successful rule keeps a false positive harmless
 * (one extra request, then the original error is rethrown). Auth/permission
 * failures never match.
 */
function isUnknownParameterRejection(error) {
  if (error === null || typeof error !== 'object') return false
  const status = failureStatus(error)
  if (status !== undefined) return status === 400 || status === 422
  const name = typeof error.opencodeName === 'string' ? error.opencodeName : ''
  if (/unauthor|forbidden|permission/i.test(name)) return false
  const message = typeof error.message === 'string' ? error.message : ''
  if (/unauthor|forbidden|authentication/i.test(message)) return false
  return /(unknown|unexpected|unrecognized|unsupported|invalid|not supported)[^.]{0,60}(param|parameter|query|field|property|archived)|bad.?request|validation/i.test(message)
}

/**
 * Run one `session.list` call, falling back to the same request without the
 * `archived` field when the server rejects that unknown parameter.
 *
 * `archived:false` is what makes archived sessions leave the default view on
 * OpenCode 2.4.2, but a pre-2.4 server (or a strict validating proxy) can answer
 * 400. Failing the whole snapshot would take that server's board offline; the
 * documented fallback keeps 2.2.1 behaviour instead (archived rows included,
 * `archivedFilter: 'unsupported'` on the snapshot so the surface can say so).
 *
 * `archived:true` (the archived partition / count / archive-state list) is
 * probed the same way, but its stripped retry is *not* usable: without the
 * parameter the server answers "all sessions", which is not the archived
 * partition. A successful retry therefore records the capability and rejects
 * with {@link ARCHIVED_FILTER_UNSUPPORTED_CODE}, so callers report `unknown`
 * instead of silently labelling archived rows active. Once the negative
 * capability is cached, `archived:true` fails fast without a request and
 * `archived:false` is sent stripped, exactly like before.
 *
 * A retry that also fails is rethrown with the original 400 attached as
 * `cause`/message suffix (the retry error's own classification is preserved):
 * an unrelated 400 must keep its old failure semantics, and the probe only
 * records the capability when the stripped request actually succeeded.
 */
export function listSessionPage(server, input, timeoutMs, signal) {
  const timeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 15000
  const payload = input !== null && typeof input === 'object' ? input : {}
  function call(body) {
    return ocCall(server, function (client, requestOptions) {
      return client.session.list(body, requestOptions)
    }, timeout, signal)
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'archived') !== true) return call(payload)
  const archived = payload.archived === true
  if (serverArchivedFilterUnsupported(server) === true) {
    if (archived === true) return Promise.reject(archivedFilterUnsupportedError(server))
    const stripped = Object.assign({}, payload)
    delete stripped.archived
    return call(stripped)
  }
  return call(payload).catch(function (error) {
    if (!isUnknownParameterRejection(error)) throw error
    const retry = Object.assign({}, payload)
    delete retry.archived
    return call(retry).then(function (response) {
      rememberArchivedFilterUnsupported(server)
      if (archived === true) throw archivedFilterUnsupportedError(server, error)
      return response
    }, function (retryError) {
      throw withOriginalFailure(retryError, error)
    })
  })
}

/**
 * Normalize an OpenCode token counter (`{input,output,reasoning,cache:{read,write}}`)
 * into the flat shape the UI and tools use, dropping zero counters.
 * v2 uses this shape both on sessions and on `step.ended` events.
 */
export function normalizeTokens(value) {
  const tokens = value !== null && typeof value === 'object' ? value : undefined
  if (tokens === undefined) return undefined
  const cache = tokens.cache !== null && typeof tokens.cache === 'object' ? tokens.cache : {}
  const counters = { input: tokens.input, output: tokens.output, reasoning: tokens.reasoning, cacheRead: cache.read, cacheWrite: cache.write }
  const normalized = {}
  for (const key of Object.keys(counters)) {
    const count = counters[key]
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) normalized[key] = count
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined
}

export function summarizeSession(session) {
  const time = session !== null && typeof session === 'object' && session.time !== null && typeof session.time === 'object' ? session.time : undefined
  const location = session !== null && typeof session === 'object' && session.location !== null && typeof session.location === 'object' ? session.location : undefined
  const directory = session.directory !== undefined
    ? session.directory
    : (location !== undefined && typeof location.directory === 'string' ? location.directory : undefined)
  const summary = {
    id: session.id,
    title: typeof session.title === 'string' && session.title !== '' ? session.title : (typeof session.slug === 'string' ? session.slug : session.id),
    directory: typeof directory === 'string' ? directory : null,
    updatedAt: time !== undefined && typeof time.updated === 'number' ? time.updated : null,
  }
  const tokens = normalizeTokens(session.tokens)
  if (tokens !== undefined) summary.tokens = tokens
  const model = modelLabel(session.model)
  if (model !== undefined) summary.model = model
  if (typeof session.agent === 'string' && session.agent !== '') summary.agent = session.agent
  if (typeof session.outcome === 'string' && session.outcome !== '') summary.outcome = session.outcome
  if (typeof session.cost === 'number' && Number.isFinite(session.cost)) summary.cost = session.cost
  if (time !== undefined && typeof time.created === 'number') summary.createdAt = time.created
  // Run boundaries and the read marker live on the session itself: `busy`→`idle`
  // is the last run's duration, and `viewed` is how OpenCode's own UI decides to
  // draw the unread dot (`idle > viewed`), so the board reads the same facts
  // instead of tracking its own start/finish state.
  if (time !== undefined && typeof time.busy === 'number') summary.busyAt = time.busy
  if (time !== undefined && typeof time.idle === 'number') summary.idleAt = time.idle
  if (time !== undefined && typeof time.viewed === 'number') summary.viewedAt = time.viewed
  if (typeof session.parentID === 'string' && session.parentID !== '') summary.parentID = session.parentID
  return summary
}

/**
 * Join one in-flight shared request with a caller-owned abort signal.
 *
 * The shared request runs on its own controller: one caller's abort only
 * rejects *that caller* (per-caller signal), while the others keep waiting on
 * the same promise and the remote request keeps running. Only when every
 * interested caller has aborted is the shared controller aborted (refcount), so
 * a closed browser tab still stops the work it started.
 *
 * `onAbandon` runs exactly once, when the last waiter leaves early (the caller
 * removes the single-flight slot so the next caller starts a fresh request).
 * `abortValue` lets a caller opt into a resolved sentinel instead of a
 * rejection (collectStats keeps its documented "unsupported" shape).
 */
function joinInflight(entry, signal, onAbandon, abortValue) {
  entry.waiters += 1
  // A caller whose signal is already aborted returns from this function without
  // attaching the per-caller handlers below. The shared request still runs (and
  // is cancelled when the refcount hits zero), so its rejection needs a listener
  // of its own — otherwise a pre-aborted request becomes an unhandled rejection
  // in the host process.
  entry.promise.catch(function () {})
  return new Promise(function (resolve, reject) {
    let settled = false
    function release() {
      entry.waiters -= 1
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
    }
    function onAbort() {
      if (settled) return
      settled = true
      release()
      if (entry.waiters === 0 && entry.settled !== true) {
        if (typeof onAbandon === 'function') onAbandon()
        try { entry.controller.abort() } catch (error) {}
      }
      if (abortValue !== undefined) {
        resolve(abortValue)
        return
      }
      const error = new Error('opencode: request aborted')
      error.name = 'AbortError'
      error.code = 'opencode.aborted'
      reject(error)
    }
    if (signal !== undefined) {
      if (signal.aborted === true) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    entry.promise.then(function (value) {
      if (settled) return
      settled = true
      release()
      resolve(value)
    }, function (error) {
      if (settled) return
      settled = true
      release()
      reject(error)
    })
  })
}

/** Resolved sentinel a stats waiter gets when its own request is aborted. */
const STATS_ABORTED = { supported: false, error: 'opencode: request aborted' }

/** `cursor.next` of a `session.list` response, or undefined when there is none. */
function sessionListNextCursor(response) {
  if (response === null || typeof response !== 'object') return undefined
  const cursor = response.cursor
  if (cursor === null || typeof cursor !== 'object') return undefined
  return typeof cursor.next === 'string' && cursor.next !== '' ? cursor.next : undefined
}

/**
 * Aggregate the pages after the first `session.list` page.
 *
 * A short first page is **not** proof that the listing ended. Two independent
 * server behaviours make it ambiguous:
 *
 * - the server hands out a `cursor.next` even when the listing is exhausted
 *   (measured on OpenCode 2.4.2 / n100: 474 rows, a next cursor, and an empty
 *   page 2), so following every short page would add a request to every board
 *   poll on every machine below the page limit;
 * - a 2.4.x build or a proxy can clamp `limit=500` down to its own page size
 *   (e.g. 200) and still have real pages behind the cursor. Treating that short
 *   page as complete is the silent truncation this aggregation exists to fix.
 *
 * The walk therefore probes a short page that still has a cursor by following
 * that cursor once:
 *
 * - the probe page is empty → the listing really ended. `truncated` is false and
 *   the server is remembered as handing out a phantom cursor
 *   (`PHANTOM_CURSOR_TTL_MS`), so later polls take the one-request fast path
 *   instead of probing again;
 * - the probe page has rows → the server clamps the page size. The rows are
 *   aggregated and the walk keeps following the cursor, still bounded by the
 *   {@link SESSION_MAX_SESSIONS} row cap (the documented "first 1500" board
 *   view) and the {@link SESSION_MAX_PAGES} request cap. `truncated` is true
 *   only when a cap is reached with a page left (or a page pushed the total past
 *   the row cap and the overflow was dropped).
 *
 * A short page with no cursor is the unchanged fast path: exactly one request,
 * complete listing. So is a short first page on a server already remembered as
 * phantom.
 *
 * Within a walk started by a full page, a short page whose cursor is known to be
 * phantom ends the listing without another probe; a walk started by a short
 * first page (i.e. a clamping server) keeps following short pages, because
 * there a short page is the server's page size, not its end.
 *
 * The phantom fact is only remembered when the probe is conclusive: immediately
 * after a short *first* page, or after a walk that saw at least one full page
 * (which proves the server honours `limit=500`). Remembering an empty page
 * reached after a short page deep in a clamped walk would make the *next* poll
 * stop at the short first page — the same silent truncation, deferred.
 *
 * A failed follow-up page (including the probe) rejects the whole snapshot,
 * exactly like a failed first page: callers keep their previous value instead of
 * caching a partial page as if it were complete, and no capability is recorded.
 *
 * `mode` is the listing filter of the first page (`'visible'` pins
 * `archived:false`; `'all'` keeps the 2.2.1 default that omits the parameter and
 * therefore includes archived sessions). Follow-up pages repeat the same filter
 * (a server-side filter must be repeated; the cursor only pins the order).
 */
function aggregateSessionPages(server, firstSessions, firstCursor, signal, mode) {
  const sessions = firstSessions.slice()
  if (typeof firstCursor !== 'string' || firstCursor === '') {
    return Promise.resolve({ sessions: sessions, pages: 1, truncated: false })
  }
  const firstPageShort = firstSessions.length < SESSION_PAGE_LIMIT
  const phantom = serverPhantomCursor(server) === true
  // One-request fast path: a short page with a cursor from a server already
  // known to hand out phantom cursors cannot hide rows below the page limit.
  if (firstPageShort === true && phantom === true) {
    return Promise.resolve({ sessions: sessions, pages: 1, truncated: false })
  }
  const seen = new Set()
  for (const session of sessions) {
    if (session !== null && typeof session === 'object' && typeof session.id === 'string') seen.add(session.id)
  }
  // A full page proves the server honours `limit=500`, which is what makes
  // "short page = end" safe inside the walk.
  let sawFullPage = firstPageShort !== true
  let next = firstCursor
  let pages = 1
  function step() {
    const input = { limit: SESSION_PAGE_LIMIT, cursor: next }
    if (mode === 'visible') input.archived = false
    return listSessionPage(server, input, 15000, signal).then(function (response) {
      pages += 1
      const rows = Array.isArray(response) ? response : unwrapList(response)
      const followCursor = sessionListNextCursor(response)
      for (const row of rows) {
        if (row === null || typeof row !== 'object') continue
        const id = typeof row.id === 'string' ? row.id : undefined
        // A session updated while paging can shift across the page boundary;
        // keep the newest-page copy instead of rendering it twice.
        if (id !== undefined) {
          if (seen.has(id)) continue
          seen.add(id)
        }
        sessions.push(row)
      }
      // The request gave us more than the documented cap: keep the first
      // SESSION_MAX_SESSIONS rows and report the view as incomplete. (A clamped
      // page size can only overshoot by at most one page.)
      if (sessions.length > SESSION_MAX_SESSIONS) {
        sessions.length = SESSION_MAX_SESSIONS
        return { sessions: sessions, pages: pages, truncated: true, limitReason: 'rows' }
      }
      if (rows.length === 0) {
        // Empty probe: the cursor is phantom or the listing is over.
        if (firstPageShort === true ? pages === 2 : sawFullPage === true) rememberPhantomCursor(server)
        return { sessions: sessions, pages: pages, truncated: false }
      }
      if (followCursor === undefined) {
        // No next cursor: the listing is complete.
        return { sessions: sessions, pages: pages, truncated: false }
      }
      if (followCursor === next) {
        // A cursor that repeats itself cannot prove the listing ended (a broken
        // server/proxy can hand the same cursor back forever). Stop -- following
        // it would loop -- but report the view as incomplete instead of
        // claiming a complete listing.
        return { sessions: sessions, pages: pages, truncated: true, limitReason: 'loop' }
      }
      const pageShort = rows.length < SESSION_PAGE_LIMIT
      if (pageShort === true && phantom === true) {
        // A full page earlier in this walk proved the page size; the remembered
        // phantom cursor means this short page is the end, not a clamp.
        return { sessions: sessions, pages: pages, truncated: false }
      }
      if (sessions.length >= SESSION_MAX_SESSIONS) {
        // The row cap was reached with a page left. No cursor is surfaced: this
        // aggregation is the board's bounded view, and a *list* cursor has to
        // continue after the rows the caller actually printed (natural paging
        // in collectSessionRows), not after the aggregation cap.
        return { sessions: sessions, pages: pages, truncated: true, limitReason: 'rows' }
      }
      if (pages >= SESSION_MAX_PAGES) {
        // A pathological page size (many short pages) can bind the request cap
        // before the row cap: the caller must print the *real* aggregated row
        // count, not "the first 1500".
        return { sessions: sessions, pages: pages, truncated: true, limitReason: 'pages' }
      }
      if (pageShort !== true) sawFullPage = true
      next = followCursor
      return step()
    })
  }
  return step()
}

/**
 * Health + projects + sessions of one server, grouped by directory.
 *
 * Per-server single-flight: concurrent callers (board page, toast watcher,
 * agent tool) share one listing request, so a slow older response can never
 * resolve after a newer one and prune live sessions. `options.onListing` is
 * called with `{ ids, requestedAt, truncated, pageFloorUpdatedAt }` only for an
 * authoritative (fresh, complete, not raced) listing; the board uses it to drop
 * rows the server no longer has. A listing that a create/delete invalidated
 * mid-flight is served once with a non-enumerable `raced` flag and not cached.
 *
 * `options.archived === false` asks for the **default-visible** listing: the
 * board, `/list` and `opencode_sessions` must not show archived sessions, and
 * only the explicit server-side filter achieves that on OpenCode 2.4.2 (an
 * omitted flag includes archived rows). Every other caller — `/usage`,
 * `collectCostByDirectory`, insights, skills — keeps the 2.2.1 default: omit
 * `archived`, i.e. archived sessions stay in the history aggregates so they keep
 * reconciling with the server-side stats. The two listings have separate 10 s
 * snapshots and single-flight slots (`server.snapshot` / `server.collecting` for
 * the default-all listing, `server.visibleSnapshot` / `server.visibleCollecting`
 * for the board view), so an aggregate caller can never hand the board an
 * unfiltered snapshot.
 */
export function collectServer(server, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const onListing = typeof opts.onListing === 'function' ? opts.onListing : undefined
  // Only `archived:false` is meaningful here; anything else keeps the 2.2.1
  // default (archived included), which is what the history aggregates need.
  const mode = opts.archived === false ? 'visible' : 'all'
  const snapshotSlot = mode === 'visible' ? 'visibleSnapshot' : 'snapshot'
  const collectingSlot = mode === 'visible' ? 'visibleCollecting' : 'collecting'

  const signal = opts.signal !== undefined && opts.signal !== null ? opts.signal : undefined
  if (server[collectingSlot] !== undefined) {
    const entry = server[collectingSlot]
    if (onListing !== undefined) entry.listeners.push(onListing)
    return joinInflight(entry, signal, function () {
      if (server[collectingSlot] === entry) server[collectingSlot] = undefined
    })
  }
  if (server[snapshotSlot] !== undefined && Date.now() - server[snapshotSlot].at < SNAPSHOT_TTL_MS) {
    return Promise.resolve(server[snapshotSlot].value)
  }

  const requestedAt = Date.now()
  const epoch = typeof server.snapshotEpoch === 'number' ? server.snapshotEpoch : 0
  const listeners = onListing === undefined ? [] : [onListing]
  // The shared request owns its signal; per-caller signals are raced in
  // joinInflight so one board poll going away cannot fail the others.
  const controller = new AbortController()
  const entry = { controller: controller, promise: undefined, listeners: listeners, waiters: 0, settled: false }
  const firstPageInput = { limit: SESSION_PAGE_LIMIT, order: 'desc' }
  if (mode === 'visible') firstPageInput.archived = false
  const built = Promise.all([
    // Truncated-page pruning assumes newest-first; pin the order instead of
    // trusting the server default. `archived:false` is a server-side filter, so
    // it is repeated on every cursor page (`aggregateSessionPages`).
    ocCall(server, function (client, requestOptions) { return client.server.info(requestOptions) }, 15000, controller.signal),
    ocCall(server, function (client, requestOptions) { return client.project.list(undefined, requestOptions) }, 15000, controller.signal),
    listSessionPage(server, firstPageInput, 15000, controller.signal),
  ]).then(function (results) {
    const health = results[0] !== undefined && results[0] !== null && typeof results[0] === 'object' ? results[0] : undefined
    const projects = Array.isArray(results[1]) ? results[1] : unwrapList(results[1])
    const sessionList = results[2]
    const firstSessions = Array.isArray(sessionList) ? sessionList : unwrapList(sessionList)
    // A short first page without a cursor is the fast path (the server hands out
    // a next cursor even when the listing is exhausted, so a cursor alone proves
    // nothing; `aggregateSessionPages` probes it once and caches the result).
    return aggregateSessionPages(server, firstSessions, sessionListNextCursor(sessionList), controller.signal, mode).then(function (aggregated) {
      const sessions = aggregated.sessions
      const projectById = new Map(projects.map(function (project) { return [project.id, project] }))
      const groups = new Map()
      function worktreeOf(project) {
        const worktree = project !== undefined && typeof project.canonical === 'string' ? project.canonical : (project !== undefined ? project.worktree : undefined)
        return typeof worktree === 'string' && worktree !== '' && worktree !== '/' ? worktree : undefined
      }
      for (const project of projects) {
        const worktree = worktreeOf(project)
        if (worktree !== undefined) groups.set(project.id, { id: project.id, worktree: worktree, sessions: [] })
      }
      for (const session of sessions) {
        const summary = summarizeSession(session)
        const projectId = typeof session.projectID === 'string' ? session.projectID : ''
        const project = projectById.get(projectId)
        const worktree = worktreeOf(project)
        let group
        if (worktree !== undefined) {
          group = groups.get(project.id)
        } else {
          const directory = summary.directory === null ? '(unknown directory)' : summary.directory
          const key = 'dir:' + directory
          group = groups.get(key)
          if (group === undefined) {
            group = { id: key, worktree: directory, sessions: [] }
            groups.set(key, group)
          }
        }
        if (group !== undefined) group.sessions.push(summary)
      }
      const ordered = Array.from(groups.values())
      ordered.forEach(function (group) { group.sessions.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0) }) })
      ordered.sort(function (a, b) { return (b.sessions[0] === undefined ? 0 : b.sessions[0].updatedAt || 0) - (a.sessions[0] === undefined ? 0 : a.sessions[0].updatedAt || 0) })
      const value = {
        state: health !== undefined ? 'online' : 'offline',
        version: health !== undefined && typeof health.version === 'string' ? health.version : null,
        projects: ordered,
        // `truncated` means "there are more sessions than we aggregated"; the
        // board surfaces it instead of silently dropping the rest. This is a
        // board/`/list` aggregation, not the model-facing list: no cursor is
        // exposed (see collectSessionRows — its cursor must continue after the
        // rows the caller actually printed). `limitReason` says which bound bit
        // (`rows`, `pages` or a repeated `loop` cursor), so the surfaces can
        // print the real aggregated row count instead of assuming 1500.
        truncated: aggregated.truncated === true,
        pages: aggregated.pages,
      }
      if (value.truncated === true && aggregated.limitReason !== undefined) value.limitReason = aggregated.limitReason
      if (mode === 'visible') {
        // A server that rejected `archived:false` falls back to the 2.2.1
        // listing, which includes archived sessions; the surfaces say so instead
        // of pretending the default view is filtered.
        value.archivedFilter = serverArchivedFilterUnsupported(server) === true ? 'unsupported' : 'applied'
      }
      const raced = (typeof server.snapshotEpoch === 'number' ? server.snapshotEpoch : 0) !== epoch
      const validListing = Array.isArray(sessionList) || (sessionList !== null && typeof sessionList === 'object' && Array.isArray(sessionList.data))
      let listing
      if (validListing && raced !== true) {
        const updatedTimes = []
        const ids = []
        for (const session of sessions) {
          if (typeof session.id === 'string' && session.id !== '') ids.push(session.id)
          const updatedAt = typeof session.updatedAt === 'number' ? session.updatedAt : (session.time !== null && typeof session.time === 'object' && typeof session.time.updated === 'number' ? session.time.updated : undefined)
          if (typeof updatedAt === 'number') updatedTimes.push(updatedAt)
        }
        listing = {
          ids: ids,
          requestedAt: requestedAt,
          truncated: value.truncated === true,
          // Newest-first pages: the oldest row from the *last* aggregated page
          // is the floor above which a missing row proves deletion.
          pageFloorUpdatedAt: updatedTimes.length > 0 ? Math.min.apply(null, updatedTimes) : undefined,
        }
      }
      if (raced === true) Object.defineProperty(value, 'raced', { value: true })
      else server[snapshotSlot] = { at: Date.now(), value: value }
      return { value: value, listing: listing }
    })
  })
  const promise = built.then(function (result) {
    // Release the single-flight slot before announcing the listing, so a caller
    // arriving now starts its own fetch instead of silently missing the event.
    entry.settled = true
    if (server[collectingSlot] === entry) server[collectingSlot] = undefined
    if (result.listing !== undefined) {
      for (const listener of listeners) {
        try { listener(result.listing) } catch (error) {}
      }
    }
    return result.value
  }, function (error) {
    entry.settled = true
    if (server[collectingSlot] === entry) server[collectingSlot] = undefined
    throw error
  })
  entry.promise = promise
  server[collectingSlot] = entry
  return joinInflight(entry, signal)
}

/**
 * One line per session across servers. Per-server failures are reported in the
 * text (and `errors`) instead of silently shrinking the list to zero rows.
 */
function sessionRowLine(row) {
  const when = row.updatedAt === null || row.updatedAt === undefined ? '' : new Date(row.updatedAt).toISOString().replace('T', ' ').slice(0, 16)
  const extras = []
  if (row.model !== undefined) extras.push(row.model)
  if (row.agent !== undefined) extras.push('agent=' + row.agent)
  if (row.outcome !== undefined) extras.push(row.outcome)
  if (row.cost !== undefined && row.cost > 0) extras.push(row.cost < 0.005 ? '<$0.01' : '$' + row.cost.toFixed(2))
  return '- [' + row.server + '] ' + (row.directory === '' ? '(no dir)' : row.directory) + ' | ' + row.title + (when === '' ? '' : ' | ' + when) + ' | ' + row.id + (extras.length === 0 ? '' : ' | ' + extras.join(' · '))
}

/** One page of `session.list` (archived or cursor mode). */
function collectSessionPage(server, directory, query, limit, options) {
  // `archived` is always explicit: omitting it on OpenCode 2.4.2 means "all
  // sessions", which would let archived rows back into the default listing.
  // `listSessionPage` already strips it again for a server remembered as not
  // supporting the filter (2.0–2.3 / a strict proxy), so cursor paging degrades
  // to the 2.2.1 request instead of failing on the second page.
  //
  // `order=desc` pins newest-first like the board: the cursor is an anchor, so
  // the notion of "the rows after the last printed row" must not depend on the
  // server's default ordering. A short page with a non-empty `cursor.next` is
  // still followed as-is: the next request may then be empty, which costs at
  // most one extra (empty) page.
  const input = { limit: Math.min(Math.max(limit, 1), 200), archived: options.archived === true, order: 'desc' }
  if (typeof options.cursor === 'string' && options.cursor !== '') input.cursor = options.cursor
  return listSessionPage(server, input, 15000).then(function (response) {
    const sessions = unwrapList(response)
    const rows = []
    for (const session of sessions) {
      if (session === null || typeof session !== 'object' || typeof session.id !== 'string') continue
      const sessionDirectory = session.location !== null && typeof session.location === 'object' && typeof session.location.directory === 'string' ? session.location.directory : ''
      if (directory !== undefined && directory !== '' && !sessionDirectory.startsWith(directory)) continue
      const title = typeof session.title === 'string' ? session.title : ''
      if (query !== undefined && query !== '' && title.toLowerCase().indexOf(query.toLowerCase()) < 0) continue
      const summary = summarizeSession(session)
      rows.push({
        server: server.id,
        serverState: 'online',
        directory: sessionDirectory,
        title: summary.title,
        updatedAt: summary.updatedAt,
        id: summary.id,
        model: summary.model,
        agent: summary.agent,
        outcome: summary.outcome,
        cost: summary.cost,
      })
    }
    const next = response !== null && typeof response === 'object' && response.cursor !== null && typeof response.cursor === 'object' && typeof response.cursor.next === 'string' && response.cursor.next !== '' ? response.cursor.next : undefined
    // `listSessionPage` remembers a rejected `archived` parameter (400/422 →
    // stripped retry); the page still succeeds but its rows may include archived
    // sessions, so the caller must be able to say so.
    // `fetched` is the raw server page size **before** the local directory/query
    // filter, so a server that ignores `limit` can be detected.
    return { rows: rows, nextCursor: next, fetched: sessions.length, archivedFilterUnsupported: serverArchivedFilterUnsupported(server) === true }
  })
}

/**
 * List sessions across servers, one **natural server page** per server.
 *
 * This is the model-facing list, not the board: it asks each server for exactly
 * the requested `limit` rows (clamped to 1..200) and hands back that server's own
 * `cursor.next`, so `cursor=` continues **right after the last printed row**
 * (row 51 of a `limit=50` call, not row 1500). The board's bounded aggregation
 * (`collectServer`, up to `SESSION_MAX_SESSIONS` ≈ 1500) is a different view with
 * its own truncation notice; mixing the two used to hand out a cursor that
 * skipped everything between `limit` and the aggregation cap.
 *
 * The `archived` filter is always explicit: omitting it on OpenCode 2.4.2 means
 * "all sessions", which would let archived rows back into the default listing.
 * `listSessionPage` strips it again for a server/proxy that rejects the
 * parameter; `archivedFilterUnsupported` then tells the tool to say so (the
 * rows may include archived sessions). A cursor is server-specific: with several
 * servers it is only served when `server=` narrows the call to one, and the
 * tool otherwise points at `server=` instead of inventing a cursor.
 *
 * @returns `{ count, shown, text, nextCursor, truncated, truncatedServers, errors, archivedFilterUnsupported, cursorUnsafe }`
 *   where `count` is the merged page size, `shown` the rows printed after the
 *   `limit` cut, and `truncated` true when a page reported a next cursor (more
 *   pages exist; the tool's note explains how to reach them). `cursorUnsafe` is
 *   true for the defensive case of a server that returned more rows than the
 *   requested `limit`: the server cursor would point past rows that were never
 *   printed, so it is withheld (it would skip rows).
 */
export function collectSessionRows(servers, serverId, directory, query, limit, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const wanted = typeof serverId === 'string' && serverId !== '' ? serverId : undefined
  const cursor = typeof opts.cursor === 'string' && opts.cursor !== '' ? opts.cursor : undefined
  const selected = servers.filter(function (server) { return wanted === undefined || server.id === wanted })
  const empty = function (text) {
    return { count: 0, shown: 0, text: text, nextCursor: undefined, truncated: false, truncatedServers: [], errors: [], archivedFilterUnsupported: false, cursorUnsafe: false }
  }
  if (selected.length === 0) return Promise.resolve(empty('no matching server'))
  if (cursor !== undefined && selected.length > 1) return Promise.resolve(empty('cursor requires a single server (pass server=)'))
  // The page size this call actually asks for (default 50, server-side cap 200).
  const pageLimit = limit !== undefined && Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 50
  const singleServer = selected.length === 1
  const rows = []
  const errors = []
  /** serverId -> cursor.next of the page this call served from that server. */
  const nextCursors = new Map()
  /** Raw server page size of a single-server call (before local filtering). */
  let fetched = 0
  let archivedFilterUnsupported = false
  let chain = Promise.resolve()
  for (const server of selected) {
    chain = chain.then(function () {
      // One page per server, with the caller's limit: natural paging, not the
      // board's aggregation cap.
      return collectSessionPage(server, directory, query, pageLimit, opts).then(function (page) {
        if (page.archivedFilterUnsupported === true) archivedFilterUnsupported = true
        if (singleServer) fetched = typeof page.fetched === 'number' ? page.fetched : page.rows.length
        for (const row of page.rows) rows.push(row)
        if (page.nextCursor !== undefined) nextCursors.set(server.id, page.nextCursor)
      }, function (error) {
        errors.push({ server: server.id, message: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) })
      })
    })
  }
  return chain.then(function () {
    rows.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0) })
    const capped = rows.slice(0, pageLimit)
    const lines = capped.map(sessionRowLine)
    for (const failure of errors) lines.push('- [' + failure.server + '] unavailable: ' + failure.message)
    // Defensive: a server that ignores `limit` returns more rows than were
    // printed; its cursor points *past* the unprinted tail, so handing it out
    // would silently skip rows. Withhold it and let the tool explain.
    const cursorUnsafe = singleServer && fetched > pageLimit
    const nextCursor = singleServer && cursorUnsafe !== true ? nextCursors.get(selected[0].id) : undefined
    return {
      count: rows.length,
      shown: capped.length,
      text: lines.length === 0 ? 'no matching sessions' : lines.join('\n'),
      nextCursor: nextCursor,
      // "More pages exist" (a server handed out a next cursor, or it overran the
      // requested page size so rows were cut, or the merged multi-server page was
      // larger than the printed one). With several servers the cursor is
      // withheld (it addresses one server) but the tool still says the listing is
      // incomplete. `rows.length > pageLimit` is measured **before** the slice:
      // three servers returning 20 rows each with no cursor used to be merged,
      // cut to 50 and still reported as complete.
      truncated: rows.length > pageLimit || nextCursors.size > 0 || cursorUnsafe,
      truncatedServers: Array.from(nextCursors.keys()),
      errors: errors,
      // A pre-2.4 server/strict proxy has no `archived` filter; its default view
      // falls back to including archived sessions. The tool says so.
      archivedFilterUnsupported: archivedFilterUnsupported,
      cursorUnsafe: cursorUnsafe,
    }
  })
}

/** One-line preview of a tool call's input (v2 `state.input`, v1 `state.input` too). */
function summarizeToolInput(input) {
  if (input === null || typeof input !== 'object') return ''
  for (const key of ['command', 'path', 'filePath', 'file', 'pattern', 'query', 'url', 'description', 'name']) {
    const value = input[key]
    if (typeof value === 'string' && value.trim() !== '') {
      const flat = value.replace(/\s+/g, ' ').trim()
      return flat.length > 80 ? flat.slice(0, 79) + '…' : flat
    }
  }
  if (Array.isArray(input.todos)) return String(input.todos.length) + ' todo(s)'
  const keys = Object.keys(input)
  return keys.length === 0 ? '' : keys.slice(0, 3).join(', ')
}

/** First line of a tool's output text (v2 `state.content[]`, v1 `state.output`). */
function summarizeToolOutput(state) {
  let text = ''
  if (typeof state.output === 'string') text = state.output
  else if (Array.isArray(state.content)) {
    text = state.content.filter(function (part) {
      return part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string'
    }).map(function (part) { return part.text }).join(' ')
  }
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 120 ? line.slice(0, 119) + '…' : line
}

function flattenToolPart(state, name) {
  const value = state !== null && typeof state === 'object' ? state : {}
  const status = typeof value.status === 'string' ? value.status : ''
  const input = summarizeToolInput(value.input)
  const output = status === 'completed' || status === 'error' ? summarizeToolOutput(value) : ''
  return '[tool] ' + (typeof name === 'string' ? name : 'tool') + (status === '' ? '' : ': ' + status) + (input === '' ? '' : ' · ' + input) + (output === '' ? '' : ' → ' + output)
}

/** v2 message body: user `text`/`files`, assistant `content[]` (text/reasoning/tool). */
function v2Message(entry, includeBookkeeping) {
  const type = typeof entry.type === 'string' ? entry.type : 'unknown'
  const created = entry.time !== null && typeof entry.time === 'object' && typeof entry.time.created === 'number' ? entry.time.created : null
  const pieces = []
  let tools = 0
  if (type === 'user') {
    if (typeof entry.text === 'string' && entry.text.trim() !== '') pieces.push(entry.text)
    for (const file of Array.isArray(entry.files) ? entry.files : []) {
      if (file === null || typeof file !== 'object') continue
      const name = typeof file.name === 'string' ? file.name : (typeof file.uri === 'string' ? file.uri.slice(0, 80) : 'file')
      pieces.push('[file] ' + name)
    }
  } else if (type === 'assistant') {
    const content = Array.isArray(entry.content) ? entry.content : []
    const texts = content.filter(function (part) {
      return part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string'
    }).map(function (part) { return part.text })
    if (texts.length > 0) pieces.push(texts.join('\n'))
    for (const part of content) {
      if (part === null || typeof part !== 'object' || part.type !== 'tool') continue
      pieces.push(flattenToolPart(part.state, part.name))
      tools += 1
    }
  } else if (type === 'shell') {
    const output = entry.output !== null && typeof entry.output === 'object' && typeof entry.output.output === 'string' ? entry.output.output.trim() : ''
    pieces.push('[shell] ' + (typeof entry.command === 'string' ? entry.command : '') + (typeof entry.exit === 'number' ? ' (exit ' + String(entry.exit) + ')' : ''))
    if (output !== '') pieces.push(output.slice(0, 2000))
  } else if (includeBookkeeping === true) {
    // Only when the caller filtered by type: render the bookkeeping message instead of hiding it.
    if (type === 'idle') {
      const outcome = typeof entry.outcome === 'string' ? entry.outcome : 'unknown'
      const error = entry.error !== null && typeof entry.error === 'object' && typeof entry.error.message === 'string' ? ': ' + entry.error.message : ''
      pieces.push('[idle] ' + outcome + error)
    } else {
      const detail = typeof entry.text === 'string' && entry.text !== ''
        ? entry.text
        : (typeof entry.description === 'string' && entry.description !== ''
          ? entry.description
          : (typeof entry.command === 'string' ? entry.command : JSON.stringify(entry).slice(0, 200)))
      pieces.push('[' + type + '] ' + detail)
    }
  } else {
    // idle/compaction/skill/system entries are bookkeeping, not conversation.
    return undefined
  }
  return {
    role: type,
    created: created,
    text: pieces.filter(function (piece) { return piece !== '' }).join('\n').trim(),
    tools: tools,
  }
}

/** Last N messages with text, tool and file parts flattened. */
/**
 * Read a session's messages oldest -> newest.
 * v2 answers newest-first and paginates with an opaque cursor, so a request
 * larger than one server page (default 50) follows `cursor.next` until `limit`
 * entries are collected (bounded: 20 pages / 4000 raw entries).
 */
export function readMessages(server, sessionId, limit, type) {
  const size = limit !== undefined && limit > 0 ? limit : 20
  const wanted = typeof type === 'string' && type !== '' ? type : undefined
  return readV2MessagePages(server, sessionId, size, wanted).then(function (raw) {
    // newest-first -> oldest-first
    return raw.slice().reverse().map(function (entry) { return v2Message(entry, wanted !== undefined) }).filter(function (message) { return message !== undefined })
  })
}

function readV2MessagePages(server, sessionId, size, type) {
  const pageSize = Math.min(Math.max(size, 1), 100)
  const MAX_PAGES = 20
  const MAX_ENTRIES = 4000
  const collected = []
  let pages = 1
  function fetchPage(cursor) {
    const input = { sessionID: sessionId, limit: pageSize }
    if (typeof type === 'string' && type !== '') input.type = type
    if (typeof cursor === 'string' && cursor !== '') input.cursor = cursor
    else input.order = 'desc'
    return ocCall(server, function (client, requestOptions) {
      return client.message.list(input, requestOptions)
    }, 20000).then(function (response) {
      const data = response !== null && typeof response === 'object' && Array.isArray(response.data) ? response.data : []
      for (const entry of data) collected.push(entry)
      const next = response !== null && typeof response === 'object' && response.cursor !== null && typeof response.cursor === 'object' && typeof response.cursor.next === 'string' && response.cursor.next !== '' ? response.cursor.next : undefined
      if (collected.length >= size || next === undefined || collected.length >= MAX_ENTRIES || pages >= MAX_PAGES) {
        return collected.slice(0, size)
      }
      pages += 1
      return fetchPage(next)
    })
  }
  return fetchPage(undefined)
}

/**
 * Derive a todo list from OpenCode 2 messages: v2 has no `/session/{id}/todo`
 * endpoint, but the `todowrite` tool call carries the authoritative list in
 * `state.input.todos` (verified on 2.3.0). Newest message wins.
 */
export function deriveTodosFromMessages(value) {
  const raw = Array.isArray(value) ? value : unwrapList(value)
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || entry.type !== 'assistant' || !Array.isArray(entry.content)) continue
    for (let index = entry.content.length - 1; index >= 0; index -= 1) {
      const part = entry.content[index]
      if (part === null || typeof part !== 'object' || part.type !== 'tool') continue
      const name = typeof part.name === 'string' ? part.name : (typeof part.tool === 'string' ? part.tool : '')
      if (!/^todo/i.test(name)) continue
      const state = part.state !== null && typeof part.state === 'object' ? part.state : {}
      const input = state.input !== null && typeof state.input === 'object' ? state.input : {}
      const todos = Array.isArray(input.todos) ? input.todos : []
      if (todos.length === 0) continue
      const rows = todos.map(function (todo) {
        const value = todo !== null && typeof todo === 'object' ? todo : {}
        const row = { content: typeof value.content === 'string' ? value.content : '', status: typeof value.status === 'string' ? value.status : 'pending' }
        if (typeof value.priority === 'string') row.priority = value.priority
        return row
      })
      return rows
    }
  }
  return []
}

/** Title/summary/todos/diff of one session (v2 todos are derived from todowrite). */
export function collectSessionInfo(server, sessionId) {
  return ocCall(server, function (client, requestOptions) {
    return Promise.all([
      client.session.get({ sessionID: sessionId }, requestOptions),
      client.session.diff({ sessionID: sessionId }, requestOptions),
      client.message.list({ sessionID: sessionId, order: 'desc', limit: 100 }, requestOptions).catch(function () { return { data: [] } }),
    ])
  }, 20000).then(function (results) {
    const session = results[0] !== null && typeof results[0] === 'object' && !Array.isArray(results[0]) ? results[0] : {}
    return {
      session: session,
      todos: deriveTodosFromMessages(results[2]),
      todosSupported: true,
      todosDerived: true,
      diffs: Array.isArray(results[1]) ? results[1] : [],
    }
  })
}

/** How many recent message ids the read-only context summary prints. */
const CONTEXT_ID_LIMIT = 5

/** Compact token counts for the context summary (1000000 -> 1.00M). */
function formatCount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1e9) return (value / 1e9).toFixed(2) + 'B'
  if (value >= 1e6) return (value / 1e6).toFixed(2) + 'M'
  if (value >= 1e3) return (value / 1e3).toFixed(1) + 'k'
  return String(Math.round(value))
}

function formatCost(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '?'
  if (value === 0) return '0'
  if (value >= 0.01) return value.toFixed(2)
  return value.toPrecision(2)
}

function formatSpan(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '?'
  if (ms < 1000) return Math.round(ms) + 'ms'
  const seconds = ms / 1000
  if (seconds < 60) return (Math.round(seconds * 10) / 10) + 's'
  const minutes = seconds / 60
  if (minutes < 60) return (Math.round(minutes * 10) / 10) + 'm'
  return (Math.round(minutes / 6) / 10) + 'h'
}

/** Human-readable shape of a non-array context payload (for the shape error). */
function contextShapeOf(value) {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * Compact, text-free summary of one session context window.
 *
 * `client.session.context` returns every message the model is carrying — user
 * text, assistant parts, tool output, bookkeeping (`idle`, switches). A tool
 * must not echo that whole payload back (hundreds of KB on a long session), so
 * only counts, token sums, timestamps, an approximate window size and a bounded
 * recent-id list survive here.
 *
 * Token counters are per assistant step: summing them measures consumption,
 * not the current window size (cached context repeats); `window` approximates
 * the current context from the last assistant step's `input + cache.read`.
 *
 * A non-array payload is a *shape change*, not an empty context: throw instead
 * of silently reporting "0 messages" (the repo's "shape mismatch must be
 * explicit" rule).
 */
export function summarizeSessionContext(messages, options) {
  if (!Array.isArray(messages)) {
    throw new OpenCodeError(
      'opencode.malformed_response',
      'opencode: session context must be a SessionMessageInfo[] array, got ' + contextShapeOf(messages) + ' — refusing to treat a changed shape as an empty context',
      { reason: 'unexpected-context-shape' },
    )
  }
  const maxIds = options !== undefined && typeof options.maxIds === 'number' && options.maxIds >= 0
    ? Math.floor(options.maxIds)
    : CONTEXT_ID_LIMIT
  // Defensive: the wire order is documented oldest→newest, but "last assistant"
  // (window) and "newest ids" would silently pick the wrong end if that changed.
  // Stable sort by `time.created`; messages without a usable timestamp keep
  // their relative position.
  const ordered = messages.slice().sort(function (a, b) {
    const left = a !== null && typeof a === 'object' && a.time !== null && typeof a.time === 'object' && typeof a.time.created === 'number' && Number.isFinite(a.time.created) ? a.time.created : undefined
    const right = b !== null && typeof b === 'object' && b.time !== null && typeof b.time === 'object' && typeof b.time.created === 'number' && Number.isFinite(b.time.created) ? b.time.created : undefined
    if (left === undefined || right === undefined || left === right) return 0
    return left - right
  })
  const byType = {}
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
  let tokenMessages = 0
  let lastTokens
  let cost = 0
  let costMessages = 0
  let earliest
  let latest
  const ids = []
  for (const entry of ordered) {
    const message = entry !== null && typeof entry === 'object' ? entry : {}
    const type = typeof message.type === 'string' && message.type !== '' ? message.type : 'unknown'
    byType[type] = (byType[type] === undefined ? 0 : byType[type]) + 1
    const time = message.time !== null && typeof message.time === 'object' ? message.time : undefined
    const created = time !== undefined && typeof time.created === 'number' && Number.isFinite(time.created) ? time.created : undefined
    if (created !== undefined) {
      if (earliest === undefined || created < earliest) earliest = created
      if (latest === undefined || created > latest) latest = created
    }
    const normalized = normalizeTokens(message.tokens)
    if (normalized !== undefined) {
      tokenMessages += 1
      for (const key of Object.keys(tokens)) {
        if (typeof normalized[key] === 'number') tokens[key] += normalized[key]
      }
      // Only assistant messages carry tokens, so the last hit is the last
      // assistant step — the closest thing to the current window size.
      lastTokens = normalized
    }
    if (typeof message.cost === 'number' && Number.isFinite(message.cost)) {
      cost += message.cost
      costMessages += 1
    }
    if (typeof message.id === 'string' && message.id !== '') ids.push(message.id)
  }
  let window
  if (lastTokens !== undefined) {
    const input = typeof lastTokens.input === 'number' ? lastTokens.input : 0
    const cacheRead = typeof lastTokens.cacheRead === 'number' ? lastTokens.cacheRead : 0
    if (input + cacheRead > 0) window = input + cacheRead
  }
  return {
    count: ordered.length,
    byType: byType,
    tokens: tokenMessages > 0 ? tokens : undefined,
    tokenMessages: tokenMessages,
    window: window,
    cost: costMessages > 0 ? cost : undefined,
    costMessages: costMessages,
    earliest: earliest,
    latest: latest,
    // Newest ids are the useful ones for follow-up questions ("what was the
    // last thing it did?"); keep them in chronological order. `maxIds: 0` means
    // "no ids" — `slice(-0)` would wrongly return the whole list.
    ids: maxIds <= 0 ? [] : ids.slice(-maxIds),
  }
}

/** Render a `summarizeSessionContext` result as the tool's compact text. */
export function describeSessionContext(serverId, sessionId, summary) {
  const lines = ['session ' + String(sessionId) + ' on ' + String(serverId) + ' — context (read-only)']
  if (summary.count === 0) {
    lines.push('messages: 0 (empty context)')
    return lines.join('\n')
  }
  const types = Object.keys(summary.byType).sort(function (a, b) {
    return summary.byType[b] - summary.byType[a] || a.localeCompare(b)
  })
  lines.push('messages: ' + String(summary.count) + ' — ' + types.map(function (type) {
    return type + ' ' + String(summary.byType[type])
  }).join(', '))
  if (summary.tokens !== undefined) {
    const bits = ['in ' + formatCount(summary.tokens.input), 'out ' + formatCount(summary.tokens.output)]
    if (summary.tokens.reasoning > 0) bits.push('reasoning ' + formatCount(summary.tokens.reasoning))
    if (summary.tokens.cacheRead > 0) bits.push('cache read ' + formatCount(summary.tokens.cacheRead))
    if (summary.tokens.cacheWrite > 0) bits.push('cache write ' + formatCount(summary.tokens.cacheWrite))
    lines.push('tokens: ' + bits.join(', ') + ' (sum over ' + String(summary.tokenMessages) + '/' + String(summary.count)
      + ' messages; per-step, cached context repeats)')
  }
  if (summary.window !== undefined) {
    lines.push('window: ~' + formatCount(summary.window) + ' tokens (last assistant input + cache read; approximate)')
  }
  if (summary.cost !== undefined) {
    lines.push('cost: $' + formatCost(summary.cost) + ' (' + String(summary.costMessages) + '/' + String(summary.count) + ' messages)')
  }
  if (summary.earliest !== undefined && summary.latest !== undefined) {
    lines.push('time: ' + new Date(summary.earliest).toISOString() + ' → ' + new Date(summary.latest).toISOString()
      + ' (span ' + formatSpan(summary.latest - summary.earliest) + ')')
  }
  if (summary.ids.length > 0) {
    lines.push('ids (last ' + String(summary.ids.length) + ' of ' + String(summary.count) + '): ' + summary.ids.join(', '))
  }
  return lines.join('\n')
}

/**
 * OpenCode added `/session/{id}/context` in 2.4. For a probed 2.0–2.3 server
 * return the "requires OpenCode >= 2.4" hint, or null (unknown/newer versions,
 * a failed probe, or `apiVersion: '2'` which carries no version — never guess).
 */
export function sessionContextVersionHint(version, serverId) {
  return endpointVersionHint(version, serverId, {
    tool: 'opencode_session_context',
    feature: 'the session.context endpoint',
  })
}

export function sessionContextCompatibilityHint(server) {
  return ensureApiVersion(server).then(function (probe) {
    const detail = probe !== null && typeof probe === 'object' && typeof probe.detail === 'string' ? probe.detail : undefined
    return sessionContextVersionHint(detail, server.id)
  }, function () { return null })
}

/** Whether the cached probe already proves OpenCode >= 2.4 (2.0–2.3 is gated earlier). */
function probedAtLeast24(server) {
  const probe = server !== null && typeof server === 'object' ? server.versionProbe : undefined
  const detail = probe !== null && typeof probe === 'object' && typeof probe.detail === 'string' ? probe.detail : undefined
  if (typeof detail !== 'string') return false
  const parts = detail.split('.')
  const major = Number.parseInt(parts[0], 10)
  const minor = Number.parseInt(parts[1], 10)
  return major === 2 && Number.isFinite(minor) && minor >= 4
}

/**
 * Read-only model context of one session (`GET /session/{id}/context`, 2.4+).
 * Resolves `{count, text, byType, tokens, window, cost, earliest, latest, ids}`
 * — the text is a compact summary, never the message bodies.
 */
export function collectSessionContext(server, sessionId, options) {
  return ocCall(server, function (client, requestOptions) {
    return client.session.context({ sessionID: sessionId }, requestOptions)
  }, 20000).then(function (value) {
    const summary = summarizeSessionContext(value, options)
    return Object.assign({ text: describeSessionContext(server.id, sessionId, summary) }, summary)
  }, function (error) {
    const isObject = error !== null && typeof error === 'object'
    // `ocCall` keeps the declared error's `_tag` as `opencodeName` (it has
    // already wrapped the SDK error, so `.name`/`._tag` on the wrapper would
    // never fire). Two declared failures deserve actionable text:
    const declaredName = isObject ? error.opencodeName : undefined
    const raw = isObject && typeof error.message === 'string' ? error.message : String(error)
    // Drop ocCall's `opencode: <id> request failed:` framing; the declared
    // message ("Session not found: …") is the part worth keeping.
    const detail = raw.replace(/^opencode: .*? request failed: /, '')
    if (declaredName === 'SessionNotFoundError') {
      // The <2.4 gate already answers before this point, so a real 404 is a
      // missing session on a 2.4+ (or unprobed) server. Only add the "old
      // server?" caveat when the probe does not prove 2.4+, or it is noise.
      const caveat = probedAtLeast24(server)
        ? ''
        : '. If this server runs OpenCode < 2.4 the /session/{id}/context endpoint does not exist yet (it requires >= 2.4); check the reported version'
      throw new OpenCodeError(
        'opencode.not_found',
        'opencode: session ' + sessionId + ' not found on server ' + String(server.id) + ' (HTTP 404) — ' + detail + caveat,
        { serverId: server.id, status: 404, reason: 'not-found', opencodeName: 'SessionNotFoundError' },
      )
    }
    if (declaredName === 'UnauthorizedError') {
      // The startup probe's 401 already carries the credentials hint, but once
      // the v2 probe is cached a *later* 401 comes from the endpoint itself and
      // has no HTTP status on the SDK error — name it explicitly.
      throw new OpenCodeError(
        'opencode.unauthorized',
        'opencode: server ' + String(server.id) + ' rejected the context request (HTTP 401) — OpenCode 2 requires HTTP Basic auth with user "opencode" and the password from OPENCODE_SERVER_PASSWORD; check the password configured for this server',
        { serverId: server.id, status: 401, reason: 'unauthorized', opencodeName: 'UnauthorizedError' },
      )
    }
    // A non-JSON answer (HTML SPA / proxy page) on this endpoint can mean the
    // build predates `/session/{id}/context`, but a rejected request behind a
    // reverse proxy looks the same — mention both instead of blaming the version.
    if (isObject && (error.reason === 'UnsupportedContentType' || error.reason === 'MalformedResponse' || /html|non-json|content-type/i.test(raw))) {
      throw new OpenCodeError(
        'opencode.non_json',
        detail + ' — a non-JSON answer can mean (a) this server runs OpenCode < 2.4, where the /session/{id}/context endpoint does not exist yet (it requires >= 2.4), or (b) the request was rejected by auth/a proxy (HTTP 401 — check OPENCODE_SERVER_PASSWORD). Check the reported version',
        { serverId: server.id, reason: 'non-json' },
      )
    }
    throw error
  })
}

export function shareSession(server, sessionId, action) {
  return Promise.resolve({
    ok: false,
    error: 'OpenCode 2 has no session share endpoint (v1 /session/{id}/share was removed); use the OpenCode web UI instead',
  })
}

/** Abort one session (v1 /abort, v2 /interrupt). Returns whether it was running. */
/**
 * How long an unconsumed abort marker survives. A waiter consumes it within one
 * poll (0.3–5 s), so this is only a fallback for "the abort had no waiter".
 * New waits also require the mark to be newer than the wait itself, so even a
 * long-lived marker cannot poison a later prompt (issue #98 B6).
 */
export const ABORT_MARK_TTL_MS = 15000

/**
 * Whether this session was interrupted *after* `since` and the mark is still
 * unconsumed. `since` is the waiter's start time: a mark written before the
 * wait began belongs to the previous turn (e.g. `opencode_abort` on an idle
 * session) and must be ignored, otherwise the first poll aborts a prompt that
 * was already sent.
 */
export function isAbortMarked(server, sessionId, since) {
  if (!(server.abortedSessions instanceof Set) || !server.abortedSessions.has(sessionId)) return false
  const at = server.abortedAt instanceof Map ? server.abortedAt.get(sessionId) : undefined
  const floor = typeof since === 'number' ? since : 0
  if (typeof at !== 'number' || at < floor || Date.now() - at > ABORT_MARK_TTL_MS) {
    clearAbortMark(server, sessionId)
    return false
  }
  return true
}

/** Consume one abort mark (waiter observed it, or the run it belonged to is gone). */
export function clearAbortMark(server, sessionId) {
  if (server.abortedSessions instanceof Set) server.abortedSessions.delete(sessionId)
  if (server.abortedAt instanceof Map) server.abortedAt.delete(sessionId)
}

export function abortSession(server, sessionId) {
  return ocCall(server, function (client, requestOptions) {
    return client.session.interrupt({ sessionID: sessionId }, requestOptions)
  }, 15000).then(function (response) {
    const interrupted = response !== null && typeof response === 'object' && response.interrupted === true
    // Only a confirmed interrupt marks the session. Marking an idle session used
    // to make the *next* prompt look aborted before it even started.
    if (interrupted) {
      if (!(server.abortedSessions instanceof Set)) server.abortedSessions = new Set()
      server.abortedSessions.add(sessionId)
      if (!(server.abortedAt instanceof Map)) server.abortedAt = new Map()
      server.abortedAt.set(sessionId, Date.now())
    }
    if (server.progress instanceof Map) server.progress.delete(sessionId)
    return interrupted
  })
}

/**
 * Running sessions as `{sessionId: {type}}` (v1 /session/status, v2 /session/active).
 *
 * Rejects on a transport failure — a failed read is NOT "nothing is running".
 * A caller that owns a long-lived view (the board) must keep its previous state
 * on rejection; a caller that only fans out (routing) must degrade explicitly.
 * Swallowing the error here made every transient 5xx look like a finished run
 * (false "done / not looked at" reminders on the board).
 */
export function collectStatus(server, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  if (opts.signal === undefined || opts.signal === null) {
    if (server.statusSnapshot !== undefined && Date.now() - server.statusSnapshot.at < 5000) {
      return Promise.resolve(server.statusSnapshot.value)
    }
  }
  return ocCall(server, function (client, requestOptions) {
    return client.session.active(requestOptions)
  }, 5000, opts.signal).then(function (payload) {
    const value = payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
    server.statusSnapshot = { at: Date.now(), value: value }
    return value
  })
}

function v2Agent(agent) {
  const id = typeof agent.id === 'string' ? agent.id : (typeof agent.name === 'string' ? agent.name : undefined)
  const name = typeof agent.name === 'string' ? agent.name : id
  return {
    id: id,
    name: name,
    mode: typeof agent.mode === 'string' ? agent.mode : null,
    native: undefined,
    hidden: agent.hidden === true,
    description: typeof agent.description === 'string' ? agent.description : null,
  }
}

/** Agents advertised by each server (primary + subagent, native/custom). */
export function collectAgents(servers, serverId) {
  const rows = []
  const errors = []
  let chain = Promise.resolve()
  for (const server of servers) {
    if (typeof serverId === 'string' && serverId !== '' && server.id !== serverId) continue
    chain = chain.then(function () {
      // The version probe can now reject (transient transport failure); that
      // must become this server's error row, not a rejection that drops every
      // other server's agents from the listing.
      return ensureApiVersion(server).then(function () {
        return ocCall(server, function (client, requestOptions) {
          return client.agent.list({ location: server.directory === undefined ? undefined : { directory: server.directory } }, requestOptions)
        }, 8000)
      }).then(function (value) {
        const list = value !== null && typeof value === 'object' && Array.isArray(value.data) ? value.data : unwrapList(value)
        for (const raw of list) {
          if (raw === null || typeof raw !== 'object') continue
          const agent = v2Agent(raw)
          if (agent.id === undefined) continue
          agent.server = server.id
          rows.push(agent)
        }
      }, function (error) {
        errors.push({ server: server.id, message: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) })
      })
    })
  }
  return chain.then(function () {
    rows.sort(function (a, b) { return a.server === b.server ? a.name.localeCompare(b.name) : a.server.localeCompare(b.server) })
    const lines = rows.map(function (row) {
      const label = row.id !== row.name ? row.id + ' (' + row.name + ')' : row.name
      const meta = [row.mode === null ? '?' : row.mode, row.native === true ? 'native' : null, row.hidden ? 'hidden' : null].filter(function (piece) { return piece !== null })
      return '- [' + row.server + '] ' + label + ' (' + meta.join(', ') + ')' + (row.description === null ? '' : ' — ' + row.description)
    })
    for (const failure of errors) lines.push('- [' + failure.server + '] unavailable: ' + failure.message)
    return { count: rows.length, text: lines.length === 0 ? 'no agents' : lines.join('\n'), errors: errors }
  })
}

/**
 * Map a user-supplied agent name to the v2 agent id (`name` is a display name
 * in OpenCode 2; the session API expects `Agent.ID`). Falls back to the input.
 */
export function resolveAgentId(server, agent) {
  if (typeof agent !== 'string' || agent === '') return Promise.resolve(agent)
  return ensureApiVersion(server).then(function () {
    return ocCall(server, function (client, requestOptions) {
      return client.agent.list({ location: server.directory === undefined ? undefined : { directory: server.directory } }, requestOptions)
    }, 8000).then(function (value) {
    const list = value !== null && typeof value === 'object' && Array.isArray(value.data) ? value.data : unwrapList(value)
    const lower = agent.toLowerCase()
    const match = list.find(function (candidate) { return candidate !== null && typeof candidate === 'object' && candidate.id === agent }) ||
      list.find(function (candidate) { return candidate !== null && typeof candidate === 'object' && candidate.name === agent }) ||
      list.find(function (candidate) { return candidate !== null && typeof candidate === 'object' && String(candidate.name).toLowerCase() === lower }) ||
      list.find(function (candidate) { return candidate !== null && typeof candidate === 'object' && String(candidate.id).toLowerCase() === lower })
      return match === undefined || match === null ? agent : match.id
    }, function () { return agent })
  })
}

/** Directory a session belongs to (read from the session's location). */
export function sessionDirectory(server, sessionId, fallback) {
  return ocCall(server, function (client, requestOptions) {
    return client.session.get({ sessionID: sessionId }, requestOptions)
  }, 8000).then(function (session) {
      const location = session !== null && typeof session === 'object' && session.location !== null && typeof session.location === 'object' ? session.location : null
      if (location !== null && typeof location.directory === 'string' && location.directory !== '') return location.directory
      return fallback
    }, function () { return fallback })
}
/**
 * Current unfinished tool of a running session (for SSE catch-up). OpenCode 2
 * does not replay progress events, so a stream opened mid-run has to read the
 * latest message once and seed the same `progress` shape the SSE mapper uses.
 */
export function collectRunningTool(server, sessionId) {
  return ocCall(server, function (client, requestOptions) {
    return client.message.list({ sessionID: sessionId, order: 'desc', limit: 20 }, requestOptions)
  }, 8000).then(function (response) {
    const messages = response !== null && typeof response === 'object' && Array.isArray(response.data) ? response.data : []
    for (const entry of messages) {
      if (entry === null || typeof entry !== 'object' || entry.type !== 'assistant' || !Array.isArray(entry.content)) continue
      for (let index = entry.content.length - 1; index >= 0; index -= 1) {
        const part = entry.content[index]
        if (part === null || typeof part !== 'object' || part.type !== 'tool') continue
        const state = part.state !== null && typeof part.state === 'object' ? part.state : {}
        if (state.status !== 'running' && state.status !== 'pending') continue
        const time = part.time !== null && typeof part.time === 'object' ? part.time : {}
        return {
          status: 'tool',
          tool: typeof part.name === 'string' && part.name !== '' ? part.name : 'tool',
          callID: typeof part.id === 'string' ? part.id : null,
          since: typeof time.ran === 'number' ? time.ran : (typeof time.created === 'number' ? time.created : Date.now()),
          tail: '',
        }
      }
    }
    return undefined
  }, function () { return undefined })
}

function pendingEntry(kind, request, sessionId, fallbackAt) {
  const requestId = typeof request.id === 'string' ? request.id : (typeof request.requestID === 'string' ? request.requestID : undefined)
  if (requestId === undefined) return undefined
  const at = request !== null && typeof request === 'object' && request.time !== null && typeof request.time === 'object' && typeof request.time.created === 'number' ? request.time.created : fallbackAt
  return {
    sessionId: sessionId,
    kind: kind,
    requestId: requestId,
    detail: kind === 'form' ? describePending('form', request) : describePermission(request),
    at: at,
  }
}

/** One location-scoped v2 pending list; `unsupported` marks an endpoint an older build lacks. */
function awaitGlobal(server, kind, at, signal) {
  const location = typeof server.directory === 'string' && server.directory !== '' ? { directory: server.directory } : undefined
  return ocCall(server, function (client, requestOptions) {
    if (kind === 'form') return client.form.list({ location: location }, requestOptions)
    return client.permission.request.list({ location: location }, requestOptions)
  }, 5000, signal).then(function (result) {
    const entries = []
    const list = result !== null && typeof result === 'object' && Array.isArray(result.data) ? result.data : unwrapList(result)
    for (const item of list) {
      const form = kind === 'form' && item !== null && typeof item === 'object' && item.form !== undefined ? item.form : item
      const sessionId = item !== null && typeof item === 'object'
        ? (typeof item.sessionID === 'string' ? item.sessionID : (form !== item && typeof form.sessionID === 'string' ? form.sessionID : undefined))
        : undefined
      const entry = pendingEntry(kind, form, sessionId, at)
      if (entry !== undefined) entries.push(entry)
    }
    return { unsupported: false, entries: entries }
  }, function (error) {
    // An aborted request says nothing about endpoint support: propagating it
    // keeps the board from treating "page closed" as "no pending requests"
    // (which would clear the server's pending snapshot and cache it).
    if (signal !== undefined && signal.aborted === true) throw error
    return { unsupported: true, entries: [] }
  })
}

/**
 * One per-session pending list (`permission` / `form`).
 *
 * The generated client is the transport, but it insists on an
 * `application/json` content type and unwraps a `{data}` envelope. Older v2
 * builds can answer the same endpoint with a bare array or valid JSON under a
 * non-JSON content type; the old hand-written transport parsed those, so keep
 * that parse-first read as a last-resort fallback instead of reporting an empty
 * pending list. It only runs when the generated client could not deliver a
 * value, so conforming servers pay exactly one request.
 */
function readSessionList(server, sessionId, kind, signal) {
  const target = kind === 'form'
    ? '/session/' + encodeURIComponent(sessionId) + '/form'
    : '/session/' + encodeURIComponent(sessionId) + '/permission'
  const fromGenerated = ocCall(server, function (client, requestOptions) {
    return kind === 'form'
      ? client.session.form.list({ sessionID: sessionId }, requestOptions)
      : client.permission.list({ sessionID: sessionId }, requestOptions)
  }, 5000, signal)
  const fromLegacy = function () {
    return opencodeValue(server, target, { timeoutMs: 5000, signal: signal }).then(unwrapList)
  }
  return fromGenerated.then(function (value) {
    // A bare array arrives as `undefined` (the generated client reads `.data`).
    if (value !== undefined && value !== null) return unwrapList(value)
    return fromLegacy()
  }, function (error) {
    if (signal !== undefined && signal.aborted === true) throw error
    // `UnsupportedContentType`: a JSON body behind `text/plain` (old proxies /
    // older builds). The generated client refuses it, the old parser did not.
    // Check the stable `.reason` union first (survives message rewording), then
    // the formatted message that `ocCall` wraps it into.
    const reason = error !== null && typeof error === 'object' && typeof error.reason === 'string' ? error.reason : ''
    const text = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : ''
    if (reason !== 'UnsupportedContentType' && text.indexOf('UnsupportedContentType') < 0) throw error
    return fromLegacy()
  })
}

function pendingEntriesFor(kind, list, sessionId, at) {
  return list.map(function (request) { return pendingEntry(kind, request, sessionId, at) }).filter(Boolean)
}

/**
 * Pending permission/form requests, normalized to
 * `[{sessionId, kind:'permission'|'form', requestId, detail, at}]`.
 *
 * v1 exposes global lists (`/permission`, `/question`); v2 exposes location-scoped
 * `/permission/request` and `/form`. Only when a build lacks those (older v2) do we
 * fall back to querying the given running sessions one by one.
 */
export function collectPending(server, sessionIds, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const signal = opts.signal !== undefined && opts.signal !== null ? opts.signal : undefined
  const ids = Array.isArray(sessionIds) ? sessionIds.filter(function (id) { return typeof id === 'string' && id !== '' }) : []
  const at = Date.now()
  return ensureApiVersion(server).then(function () {
    if (signal !== undefined && signal.aborted === true) {
      const aborted = new Error('opencode: request aborted')
      aborted.code = 'opencode.aborted'
      throw aborted
    }
    // v2 exposes location-scoped global lists (`/api/permission/request`, `/api/form`);
    // older builds only answer per session, so keep that as a fallback.
    const results = [awaitGlobal(server, 'permission', at, signal), awaitGlobal(server, 'form', at, signal)]
    return Promise.all(results).then(function (settled) {
      const unsupported = settled.some(function (item) { return item.unsupported === true })
      if (!unsupported) {
        const out = []
        for (const item of settled) {
          for (const entry of item.entries) out.push(entry)
        }
        return out
      }
      const chain = []
      function onFallbackError(error) {
        if (signal !== undefined && signal.aborted === true) throw error
        return []
      }
      for (const sessionId of ids) {
        // Older v2 builds only expose the per-session lists; the generated
        // client has both as first-class methods (`permission.list` /
        // `session.form.list`).
        for (const kind of ['permission', 'form']) {
          chain.push(readSessionList(server, sessionId, kind, signal).then(function (list) {
            return pendingEntriesFor(kind, list, sessionId, at)
          }, onFallbackError))
        }
      }
      return Promise.all(chain).then(function (parts) {
        const out = []
        for (const part of parts) for (const item of part) out.push(item)
        return out
      })
    })
  })
}

/** Normalize `/experimental/session/stats` into the shape the UI and tools use. */
export function summarizeStats(raw) {
  const payload = raw !== null && typeof raw === 'object' ? raw : {}
  const tokens = payload.tokens !== null && typeof payload.tokens === 'object' ? payload.tokens : {}
  const cache = tokens.cache !== null && typeof tokens.cache === 'object' ? tokens.cache : {}
  const tools = payload.tools !== null && typeof payload.tools === 'object' ? payload.tools : {}
  const totals = tools.totals !== null && typeof tools.totals === 'object' ? tools.totals : {}
  const number = function (value) { return typeof value === 'number' && Number.isFinite(value) ? value : 0 }
  // Per-model attribution is authoritative server-side (it is computed over the
  // requested range, not over the session's *current* model), so pass it through
  // instead of re-deriving it from session rows. Sorted by cost, top 10.
  const models = (Array.isArray(payload.models) ? payload.models : []).map(function (entry) {
    const source = entry !== null && typeof entry === 'object' && entry.model !== null && typeof entry.model === 'object' ? entry.model : {}
    const label = modelLabel(source)
    return {
      model: label === undefined ? [source.providerID, source.id].filter(function (part) { return typeof part === 'string' && part !== '' }).join('/') : label,
      steps: number(entry === null || typeof entry !== 'object' ? 0 : entry.steps),
      tokens: normalizeTokens(entry === null || typeof entry !== 'object' ? undefined : entry.tokens) ?? {},
      cost: number(entry === null || typeof entry !== 'object' ? 0 : entry.cost),
    }
  }).filter(function (item) { return item.model !== '' }).sort(function (a, b) { return b.cost - a.cost }).slice(0, 10)
  // `tools=detail` adds per-tool rows (calls + P50). Normalize and sort by calls;
  // `summary` responses omit `usage`, so the shape stays unchanged for old callers.
  const usage = (Array.isArray(tools.usage) ? tools.usage : []).map(function (entry) {
    const row = entry !== null && typeof entry === 'object' ? entry : {}
    return {
      name: typeof row.name === 'string' && row.name !== '' ? row.name : undefined,
      calls: number(row.calls),
      succeeded: number(row.succeeded),
      failed: number(row.failed),
      unfinished: number(row.unfinished),
      durationP50: typeof row.durationP50 === 'number' && Number.isFinite(row.durationP50) ? row.durationP50 : undefined,
    }
  }).filter(function (item) { return item.name !== undefined }).sort(function (a, b) { return b.calls - a.calls })
  const toolsResult = { calls: number(totals.calls), succeeded: number(totals.succeeded), failed: number(totals.failed) }
  if (typeof totals.unfinished === 'number') toolsResult.unfinished = number(totals.unfinished)
  if (usage.length > 0) toolsResult.usage = usage
  // `activity` is the only per-day series the endpoint offers: steps, nothing
  // else. Callers that draw a daily chart must fill the gaps themselves.
  const activity = (Array.isArray(payload.activity) ? payload.activity : []).map(function (entry) {
    const row = entry !== null && typeof entry === 'object' ? entry : {}
    return { date: typeof row.date === 'string' && row.date !== '' ? row.date : undefined, steps: number(row.steps) }
  }).filter(function (item) { return item.date !== undefined })

  return {
    sessions: number(payload.sessions),
    subagents: number(payload.subagents),
    prompts: number(payload.prompts),
    steps: number(payload.steps),
    tokens: {
      input: number(tokens.input),
      output: number(tokens.output),
      reasoning: number(tokens.reasoning),
      cacheRead: number(cache.read),
      cacheWrite: number(cache.write),
    },
    cost: number(payload.cost),
    tools: toolsResult,
    activeDays: number(payload.activeDays),
    streak: number(payload.streak),
    activity: activity,
    models: models,
  }
}

/**
 * Token/cost usage for one server and time range.
 * v1 has no equivalent endpoint, so it reports `unsupported` instead of zeros.
 */
// One stats call is a full history scan server-side (~0.2–0.6 s for a 7-day window,
// ~15 s for all history on a busy server), so the cache must actually serve polls.
export const STATS_TTL_MS = 300000
export const STATS_BUCKET_MS = 300000
export function collectStats(server, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const signal = opts.signal !== undefined && opts.signal !== null ? opts.signal : undefined
  const from = typeof opts.from === 'number' && opts.from >= 0 ? Math.floor(opts.from) : 0
  const to = typeof opts.to === 'number' && opts.to > 0 ? Math.floor(opts.to) : Date.now()
  const tools = opts.tools === 'detail' ? 'detail' : 'summary'
  // Cache keyed by the range start, bucketed, and *not* by `to` (which moves with
  // every request). Callers derive `from` from `Date.now()` too (the board's 7-day
  // window), so an exact key would miss on every poll; the bucket plus a TTL longer
  // than the poll interval is what makes repeated polls reuse one history scan.
  // `from: 0` means "all history" and gets its own key so it cannot collide.
  // The tool mode is part of the key: `detail` carries per-tool usage that
  // `summary` lacks, so sharing a slot would silently downgrade a detail caller.
  const cacheKey = tools + ':' + (from === 0 ? 'all' : String(Math.floor(from / STATS_BUCKET_MS)))
  server.statsCache = server.statsCache instanceof Map ? server.statsCache : new Map()
  const cached = server.statsCache.get(cacheKey)
  if (cached !== undefined && Date.now() - cached.at < STATS_TTL_MS) return Promise.resolve(cached.value)
  if (server.statsCache.size > 32) server.statsCache.clear()
  // Single-flight: /insights, /usage and the activity warmer can ask for the same
  // window at the same time; without this each miss ran its own history scan.
  // The shared scan owns its controller: a per-caller signal only aborts *that*
  // caller (see joinInflight), and only when the last waiter leaves is the scan
  // cancelled. Callers that already returned a cached value never get here.
  server.statsInflight = server.statsInflight instanceof Map ? server.statsInflight : new Map()
  const inFlight = server.statsInflight.get(cacheKey)
  if (inFlight !== undefined) {
    return joinInflight(inFlight, signal, function () {
      if (server.statsInflight.get(cacheKey) === inFlight) server.statsInflight.delete(cacheKey)
    }, STATS_ABORTED)
  }
  const controller = new AbortController()
  const entry = { controller: controller, promise: undefined, waiters: 0, settled: false }
  const promise = ocCall(server, function (client, requestOptions) {
    const input = { to: to, tools: tools }
    if (from > 0) input.from = from
    // Non-deprecated namespace: `client.session.stats` is scheduled for removal
    // in the next upstream minor; the path/payload are the same.
    return client.experimental.session.stats(input, requestOptions)
  }, 20000, controller.signal).then(function (payload) {
    // An aborted scan must never land in the cache (it would be served as a
    // real "unsupported" answer for the whole TTL).
    if (controller.signal.aborted === true) return { supported: false, error: 'opencode: request aborted' }
    const result = { supported: true, range: { from: from, to: to }, ...summarizeStats(payload) }
    server.statsCache.set(cacheKey, { at: Date.now(), value: result })
    return result
  }, function (error) {
    if (controller.signal.aborted === true) return { supported: false, error: 'opencode: request aborted' }
    return { supported: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) }
  })
  entry.promise = promise
  server.statsInflight.set(cacheKey, entry)
  const done = function () {
    entry.settled = true
    if (server.statsInflight.get(cacheKey) === entry) server.statsInflight.delete(cacheKey)
  }
  promise.then(done, done)
  return joinInflight(entry, signal, function () {
    if (server.statsInflight.get(cacheKey) === entry) server.statsInflight.delete(cacheKey)
  }, STATS_ABORTED)
}

/**
 * Count archived sessions on one server.
 *
 * v2 pages `/session` with a cursor; archived sessions are opt-in
 * (`archived=true` returns only those). The count is small, but the page cap
 * keeps a pathological server from turning the dashboard into a pagination
 * loop; when the cap is hit the caller is told via `truncated`.
 *
 * The request goes through {@link listSessionPage} so `archived=true` shares
 * the negative capability bit with the visible listing: a pre-2.4 server or a
 * strict proxy is probed once (400 → stripped retry → cached unsupported), and
 * the count then reports `supported:false` instead of paying the 400 on every
 * dashboard poll.
 */
export const ARCHIVED_TTL_MS = 300000
export function collectArchivedCount(server) {
  const cached = server.archivedCache
  if (cached !== undefined && Date.now() - cached.at < ARCHIVED_TTL_MS) return Promise.resolve(cached.value)
  let count = 0
  let pages = 0
  function page(cursor) {
    const input = { archived: true, limit: 500 }
    if (typeof cursor === 'string' && cursor !== '') input.cursor = cursor
    return listSessionPage(server, input, 15000).then(function (response) {
      const data = response !== null && typeof response === 'object' && Array.isArray(response.data) ? response.data : []
      count += data.length
      pages += 1
      const next = response !== null && typeof response === 'object' && response.cursor !== null && typeof response.cursor === 'object' && typeof response.cursor.next === 'string' && response.cursor.next !== '' ? response.cursor.next : undefined
      if (next === undefined || data.length === 0) return { supported: true, count: count, truncated: false }
      if (pages >= 5) return { supported: true, count: count, truncated: true }
      return page(next)
    })
  }
  return page(undefined).then(function (value) {
    server.archivedCache = { at: Date.now(), value: value }
    return value
  }, function (error) {
    const failed = { supported: false, count: 0, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) }
    server.archivedCache = { at: Date.now(), value: failed }
    return failed
  })
}

/**
 * Cap on message pulls for one attribution call. A fleet where every model is
 * priced could otherwise turn one report into hundreds of requests; when the
 * cap bites the result is marked `partial` instead of silently under-counting.
 */
const ATTRIBUTION_MAX_SESSIONS = 50
const ATTRIBUTION_MAX_PAGES = 20
const ATTRIBUTION_PAGE_SIZE = 100
const ATTRIBUTION_CONCURRENCY = 4
// Hard ceiling on message requests for one report: `from: 0` (all history) has no
// natural stop, and 50 sessions x 20 pages would be a thousand requests.
const ATTRIBUTION_MAX_REQUESTS = 200
// The settings panel polls the grouped report every 240 s, so the directory
// cache must outlive that poll; sharing STATS_TTL_MS (300 s) made every poll a
// guaranteed miss.
export const ATTRIBUTION_TTL_MS = 600000

/** Message of an unknown thrown value, for failure reasons. */
function errorText(error) {
  if (error === null || error === undefined) return 'unknown error'
  if (typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

function roundCost(value) {
  return Math.round(value * 1e6) / 1e6
}

/**
 * Sum message `cost` inside the window.
 *
 * Messages are fetched newest-first (`type=assistant`, the type stats counts)
 * and the walk stops at the first message older than `from`, so a long-lived
 * session normally costs one page. Compaction messages can also carry `cost`,
 * but stats and `session.cost` both exclude them — counting them here would
 * make the directory split disagree with the headline total (measured on server-b:
 * one compaction worth $0.444 pushed the split 0.45% above stats). The split
 * must reconcile with stats, so only the type stats includes is summed.
 * Hitting the page cap returns `truncated` rather than pretending the older
 * part of the window was empty. A message without a timestamp is skipped: it
 * cannot be placed in the window, and charging it would inflate the window it
 * may not belong to.
 */
function sessionWindowCost(server, sessionId, from, budget, signal) {
  const base = '/session/' + encodeURIComponent(sessionId) + '/message'
  let sum = 0
  let pages = 0
  let cursor
  function page() {
    if (budget !== undefined && budget.left <= 0) return Promise.resolve({ sum: sum, truncated: true })
    if (budget !== undefined) budget.left -= 1
    return ocCall(server, function (client, requestOptions) {
      const input = { sessionID: sessionId, limit: ATTRIBUTION_PAGE_SIZE, type: 'assistant' }
      if (typeof cursor === 'string' && cursor !== '') input.cursor = cursor
      else input.order = 'desc'
      return client.message.list(input, requestOptions)
    }, 20000, signal).then(function (value) {
      const data = value !== null && typeof value === 'object' && Array.isArray(value.data) ? value.data : []
      let older = false
      for (const entry of data) {
        // The server filters `type=assistant`; re-check locally so a server that
        // ignores the parameter cannot slip compaction cost into the sum.
        if (entry === null || typeof entry !== 'object' || entry.type !== 'assistant') continue
        const at = entry.time !== null && typeof entry.time === 'object' ? entry.time.created : undefined
        if (typeof at !== 'number') continue
        if (from > 0 && at < from) { older = true; break }
        if (typeof entry.cost === 'number' && Number.isFinite(entry.cost)) sum += entry.cost
      }
      pages += 1
      const next = value.cursor !== null && typeof value.cursor === 'object' && typeof value.cursor.next === 'string' && value.cursor.next !== '' ? value.cursor.next : undefined
      if (older || next === undefined || data.length === 0) return { sum: sum, truncated: false }
      if (pages >= ATTRIBUTION_MAX_PAGES) return { sum: sum, truncated: true }
      cursor = next
      return page()
    })
  }
  return page()
}

/**
 * Read a session's window cost, retrying once from a fresh first page.
 *
 * A single failed read used to drop that session's whole cost (a transient 5xx
 * on server-b silently removed $27.39 and flipped the report to `partial`). Re-reading
 * is cheap — the fleet's whole attribution pass is under a second — and a
 * deterministic failure simply fails again with its reason recorded.
 */
function sessionWindowCostRetried(server, sessionId, from, budget, signal) {
  if (signal !== undefined && signal !== null && signal.aborted === true) {
    return Promise.reject(new Error('opencode: request aborted'))
  }
  return sessionWindowCost(server, sessionId, from, budget, signal).catch(function (firstError) {
    // A cancelled request must not spend another round-trip on a retry.
    if (signal !== undefined && signal !== null && signal.aborted === true) throw firstError
    return sessionWindowCost(server, sessionId, from, budget, signal).then(function (value) {
      value.retried = true
      return value
    }, function (retryError) {
      const error = retryError !== null && typeof retryError === 'object' && retryError.message !== undefined ? retryError : firstError
      throw error
    })
  })
}

/** Run `run` over `items` with at most `limit` in flight, never rejecting. */
function mapWithLimit(items, limit, run) {
  const results = new Array(items.length)
  let index = 0
  function worker() {
    if (index >= items.length) return Promise.resolve()
    const position = index
    index += 1
    return Promise.resolve().then(function () { return run(items[position], position) }).then(
      function (value) { results[position] = { ok: true, value: value } },
      function (error) { results[position] = { ok: false, error: error } },
    ).then(worker)
  }
  const workers = []
  for (let start = 0; start < Math.min(limit, items.length); start += 1) workers.push(worker())
  return Promise.all(workers).then(function () { return results })
}

/**
 * Cost grouped by directory, restricted to the time window.
 *
 * Two facts about the upstream API decide the implementation:
 *
 * 1. `session.cost` is a **lifetime** total. Summing it over sessions that were
 *    touched in the window counts every step the session ever ran — measured
 *    5.1x too high on OpenCode 2.3.0 (7 days: $72.52 vs the authoritative
 *    $14.08). `time.updated` is also the wrong activity signal: viewing or
 *    renaming a session bumps it, so sessions that never ran get included
 *    (90 sessions vs 59 that actually ran).
 * 2. The server does keep **per-message** `assistant.cost`, which is what
 *    `/experimental/session/stats` aggregates. Summing messages created inside
 *    the window reproduces the stats total exactly (14.0841 vs 14.0841), which
 *    is what makes a directory split comparable with the model split.
 *
 * So: an active session is one whose `time.busy` is inside the window
 * (OpenCode only reports `busy` for sessions that ran); messages are read only
 * for active sessions carrying a priced lifetime cost. The directory is the
 * session's own, falling back to the project worktree when it is empty or `/`
 * (the `global` project's worktree is `/`, and charging the fleet total to `/`
 * is worse than saying "unattributed").
 *
 * Cached like stats: the session pull is not free.
 */
export function collectCostByDirectory(server, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const from = typeof opts.from === 'number' && opts.from > 0 ? Math.floor(opts.from) : 0
  const rawMax = typeof opts.maxSessions === 'number' && opts.maxSessions > 0 ? Math.floor(opts.maxSessions) : ATTRIBUTION_MAX_SESSIONS
  const rawBudget = typeof opts.maxRequests === 'number' && opts.maxRequests > 0 ? Math.floor(opts.maxRequests) : ATTRIBUTION_MAX_REQUESTS
  const cacheKey = from === 0 ? 'dir:all' : 'dir:' + Math.floor(from / STATS_BUCKET_MS)
  server.directoryCostCache = server.directoryCostCache instanceof Map ? server.directoryCostCache : new Map()
  const cached = server.directoryCostCache.get(cacheKey)
  if (cached !== undefined && Date.now() - cached.at < ATTRIBUTION_TTL_MS) return Promise.resolve(cached.value)
  const signal = opts.signal !== undefined && opts.signal !== null ? opts.signal : undefined
  return ensureApiVersion(server).then(function () {
    return collectServer(server, { signal: signal }).then(function (value) {
      const now = Date.now()
      const groups = value !== null && typeof value === 'object' && Array.isArray(value.projects) ? value.projects : []
      const active = []
      for (const group of groups) {
        const worktree = group !== null && typeof group === 'object' && typeof group.worktree === 'string' && group.worktree !== '' && group.worktree !== '/' ? group.worktree : undefined
        const sessions = group !== null && typeof group === 'object' && Array.isArray(group.sessions) ? group.sessions : []
        for (const session of sessions) {
          // v2 reports `time.busy` for sessions that actually ran; a missing value
          // means it never ran, and `time.updated` is bumped by viewing/renaming,
          // so it is not an activity signal here (that fallback is what counted
          // 90 sessions where 60 had run).
          const activeAt = typeof session.busyAt === 'number' ? session.busyAt : undefined
          if (activeAt === undefined) continue
          if (from > 0 && activeAt < from) continue
          const own = typeof session.directory === 'string' && session.directory !== '' && session.directory !== '/' ? session.directory : undefined
          active.push({
            id: session.id,
            directory: own !== undefined ? own : (worktree !== undefined ? worktree : '(unattributed)'),
            cost: session.cost,
          })
        }
      }
      const priced = active.filter(function (entry) { return typeof entry.cost === 'number' && entry.cost > 0 })
      const todo = priced.slice(0, rawMax)
      const skipped = priced.length - todo.length
      const budget = { left: rawBudget }
      return mapWithLimit(todo, ATTRIBUTION_CONCURRENCY, function (entry) {
        if (signal !== undefined && signal !== null && signal.aborted === true) {
          return Promise.resolve({ ok: false, error: { message: 'opencode: request aborted' } })
        }
        return sessionWindowCostRetried(server, entry.id, from, budget, signal)
      }).then(function (results) {
        const byDirectory = new Map()
        for (const entry of active) {
          const row = byDirectory.get(entry.directory) ?? { directory: entry.directory, cost: 0, sessions: 0 }
          row.sessions += 1
          byDirectory.set(entry.directory, row)
        }
        let cost = 0
        let failed = 0
        let retried = 0
        let truncated = false
        const failures = []
        results.forEach(function (result, position) {
          const entry = todo[position]
          if (result.ok !== true) {
            failed += 1
            // Keep the reason: without it a partial report can only be noticed,
            // not diagnosed (the $27.39 incident had to be reverse-engineered
            // from the missing amount).
            if (failures.length < 5) failures.push({ session: entry.id, reason: errorText(result.error).slice(0, 160) })
            return
          }
          if (result.value.retried === true) retried += 1
          const row = byDirectory.get(entry.directory) ?? { directory: entry.directory, cost: 0, sessions: 0 }
          row.cost += result.value.sum
          cost += result.value.sum
          byDirectory.set(entry.directory, row)
          if (result.value.truncated === true) truncated = true
        })
        const all = Array.from(byDirectory.values())
        const report = {
          kind: 'windowed',
          range: { from: from, to: now },
          total: {
            cost: roundCost(cost),
            // `directories` below is cut to the top 10 for display; the totals
            // must not be, or a fleet with >10 priced directories would look
            // inconsistent purely because the display list was truncated.
            directoryCount: all.filter(function (entry) { return entry.cost > 0 }).length,
            sessions: active.length,
            priced: todo.length,
            skipped: skipped,
            failed: failed,
            retried: retried,
            failures: failures,
            partial: skipped > 0 || truncated || failed > 0,
          },
          directories: all.filter(function (entry) { return entry.cost > 0 })
            .sort(function (a, b) { return b.cost - a.cost })
            .slice(0, 10)
            .map(function (entry) { return { directory: entry.directory, cost: roundCost(entry.cost), sessions: entry.sessions } }),
        }
        return report
      })
    })
  }).then(function (report) {
    // Only complete reports are cached: caching a partial one kept a single
    // transient read failure on screen for the whole 600 s TTL, across two
    // settings polls, instead of letting the next poll retry.
    if (report.kind === 'windowed' && report.total.partial !== true) server.directoryCostCache.set(cacheKey, { at: Date.now(), value: report })
    return report
  }).catch(function (error) {
    const message = String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
    return {
      kind: 'error',
      range: { from: from },
      total: { cost: 0, sessions: 0, priced: 0, skipped: 0, failed: 0, partial: true },
      directories: [],
      error: message,
    }
  })
}

/**
 * Whether a value is a usable `session.view` idle watermark: a finite, positive
 * epoch-ms number. The single criterion shared by `markSessionViewed` /
 * `markSessionSeen` and by callers that decide whether to drop their local
 * unread card (`lib/provider.js` `settle()`) — duplicated bounds let the local
 * and remote halves disagree about whether a marker was actually written.
 */
export function isValidIdleWatermark(idle) {
  return typeof idle === 'number' && Number.isFinite(idle) && idle > 0
}

/**
 * Mark a session as viewed on the remote, which is how OpenCode's own UI clears
 * its unread dot: `POST /session/{id}/view {idle}` pushes `viewed` up to that
 * idle moment, so `idle > viewed` becomes false. The state lives in OpenCode,
 * not here — dsh restarts cannot lose it, and both UIs agree.
 *
 * Resolves `{supported, ok}`: v1 has no such endpoint. The `idle` must be the
 * viewer's observed transition: a wall clock is later than `time.idle`, which
 * upstream treats as a no-op, and any value is bounded monotonically — prefer
 * `markSessionSeen` over calling this directly.
 */
export function markSessionViewed(server, sessionId, idle) {
  return ensureApiVersion(server).then(function () {
    if (!isValidIdleWatermark(idle)) return { supported: true, ok: false, error: 'idle required' }
    return ocCall(server, function (client, requestOptions) {
      return client.session.view({ sessionID: sessionId, idle: Math.floor(idle) }, requestOptions)
    }, 8000).then(function () {
      return { supported: true, ok: true }
    }, function (error) {
      // A v1 server (or any transport failure) means the read marker is not
      // available; report unsupported instead of pretending the endpoint worked.
      return { supported: false, ok: false, error: errorText(error) }
    })
  })
}

/**
 * Clear one session's unread marker **up to the idle watermark dsh observed
 * finishing**: push OpenCode's own `POST /session/{id}/view {idle: watermark}`.
 *
 * Upstream semantics (OpenCode 2.4.2 `Session.view`): `input.idle >
 * session.time.idle` → 204 no-op; `viewed >= input.idle` → 204 no-op; otherwise
 * `time.viewed = max(input.idle, viewed)`. A wall clock is therefore the wrong
 * value — `Date.now()` is *later* than the idle transition, so it is rejected as
 * a no-op (that is why the old code marked nothing on real machines). The marker
 * is monotonic, so pushing a captured watermark that is already slightly stale is
 * safe: it only marks as far as dsh consumed, and a later turn's idle stays
 * unread.
 *
 * `idleWatermark` must be captured **while the wait still owns the session**,
 * when the turn is observed complete (the idle message's `time.created`, which
 * equals `session.time.idle` on OpenCode 2.4.2). This helper deliberately never
 * re-reads the session's current `time.idle`: once the wait lock is released a
 * new turn can finish, and marking that newer idle would hide a turn nobody
 * consumed. A missing watermark is skipped (`skipped: 'unobserved'`), never
 * guessed from the clock.
 *
 * Resolves `{supported, ok, idle?, skipped?, error?}` and **never rejects** — a
 * synchronous throw inside `ocCall` (`OpenCode.make` on a malformed url) is folded
 * into the catch as well, so callers can fire-and-forget without an unhandled
 * rejection. `server.autoSeenDelegations === false` opts out for every caller
 * (async provider `settle()` and the delegate/wait completion hook) and reports
 * `skipped: 'disabled'`.
 */
export function markSessionSeen(server, sessionId, idleWatermark) {
  if (server === null || typeof server !== 'object') return Promise.resolve({ supported: false, ok: false, error: 'invalid server' })
  if (server.autoSeenDelegations === false) return Promise.resolve({ supported: true, ok: false, skipped: 'disabled' })
  if (!isValidIdleWatermark(idleWatermark)) {
    return Promise.resolve({ supported: true, ok: false, skipped: 'unobserved' })
  }
  // `Promise.resolve().then` keeps the never-reject contract even when the
  // client factory throws synchronously; the final catch maps every failure.
  return Promise.resolve().then(function () {
    return markSessionViewed(server, sessionId, idleWatermark)
  }).then(function (result) {
    return Object.assign({ idle: Math.floor(idleWatermark) }, result)
  }).catch(function (error) {
    return { supported: true, ok: false, error: errorText(error) }
  })
}

/** Host HTTP routes under /api/opencode-client/. */
import { jsonResponse, readJsonBody, apiVersionOf, ensureApiVersion, describeApiVersion, describeProbeProblem } from './http.js'

/**
 * Map a malformed request body to the documented 400 response. `readJsonBody`
 * rejects with `status: 400`; this wrapper keeps the concern in one place
 * instead of repeating a rejection handler at every route (issue #98 E1).
 */
export function withInvalidBody(routes) {
  return routes.map(function (route) {
    return Object.assign({}, route, {
      fetch: function (request) {
        return route.fetch(request).catch(function (error) {
          if (error !== null && typeof error === 'object' && error.status === 400 && error.message === 'invalid body') {
            return jsonResponse({ ok: false, error: 'invalid body' }, 400)
          }
          throw error
        })
      },
    })
  })
}
import { collectServer, collectStatus, collectStats, markSessionViewed, collectCostByDirectory, SESSION_MAX_SESSIONS, forgetArchivedFilterCapability, forgetPhantomCursorCapability } from './sessions.js'
import { collectInsights, collectActivity } from './insights.js'
import { collectSkillUsage } from './skills.js'
import { latestVersion } from './version.js'
import { swr as swrCache } from './swr.js'
import { parseFailureWindowMs, recentParseFailures } from './sse.js'
import { selectServer, serverIds } from './server-select.js'
import { modelLabel, parseModel } from './config.js'

/**
 * Bucket the `/usage` window start so repeated polls share one SWR entry.
 *
 * The board and settings page poll with `from = Date.now() - 7d`, so a
 * millisecond key made every poll a cold scan (~9 s on a busy fleet) and added
 * one entry to the cache map per poll. A 10-minute bucket shifts the window by
 * <0.1% of 7 days and keeps the key stable between polls; `0` still means "all
 * history" and bypasses the cache below.
 */
export const USAGE_FROM_BUCKET_MS = 10 * 60 * 1000

export function bucketUsageFrom(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0
  const bucketed = Math.floor(raw / USAGE_FROM_BUCKET_MS) * USAGE_FROM_BUCKET_MS
  return bucketed > 0 ? bucketed : USAGE_FROM_BUCKET_MS
}

/** Status for a fan-out read: a failed server must not fail the whole response. */
function collectStatusOrEmpty(server) {
  return collectStatus(server).then(function (value) { return value }, function () { return {} })
}

export function createRoutes(deps) {
  const servers = deps.servers
  const observation = deps.observation

  const board = deps.board
  const configApi = deps.config
  // Delegation model policy (allowlist) read/write; absent in route tests that do
  // not exercise it.
  const policy = deps.policy
  // Permission diagnostics (issue #57); absent in tests that do not care.
  const permissions = deps.permissions !== undefined && deps.permissions !== null ? deps.permissions : { snapshot: function () { return undefined } }
  const delegations = deps.delegations !== undefined && deps.delegations !== null ? deps.delegations : null
  // Scope D sweep status (off by default): the board JSON carries the last pass
  // so an operator can answer "did the auto-archive run / why did it fail"
  // without reading the host log.
  const autoArchive = deps.autoArchive !== undefined && deps.autoArchive !== null ? deps.autoArchive : null
  const normalizeServers = deps.normalizeServers
  const versionSource = typeof deps.versionSource === 'function' ? deps.versionSource : latestVersion
  const aboutSource = typeof deps.about === 'function' ? deps.about : undefined


/**
 * Validate a policy patch's ref list: strict, unlike the config loader (which
 * drops unusable entries with a startup warning). A UI/API write that would be
 * silently ignored is a bug report waiting to happen, so answer 400 instead.
 */
function validateAllowlistRefs(raw) {
  if (!Array.isArray(raw)) return { error: '需为模型 ref 数组（"provider/model[#variant]"）' }
  const refs = []
  for (const item of raw) {
    if (typeof item !== 'string') return { error: '条目需为字符串' }
    const text = item.trim()
    if (text === '') continue
    const model = parseModel(text)
    if (model === undefined) return { error: '无法解析的模型 ref：' + JSON.stringify(item) }
    const label = modelLabel(model)
    if (label === undefined) return { error: '无法解析的模型 ref：' + JSON.stringify(item) }
    if (refs.indexOf(label) === -1) refs.push(label)
  }
  return { refs: refs }
}

  /**
   * Resolve a route's `server` field exactly like the tools do (see
   * `lib/server-select.js`): an explicit unknown id is an error, and an omitted
   * id is an error when several remotes are configured. The old code fell back
   * to the first configured server, so a typo silently wrote to the wrong
   * machine. All callers inside this repo send an explicit id (the board's
   * `markSeen` always does), so the strict contract changes no working flow.
   *
   * @returns `{ server }` or `{ response }` (a ready 400).
   */
  function resolveBodyServer(rawId) {
    const picked = selectServer(servers, rawId)
    if (picked === null) {
      return {
        response: jsonResponse({
          ok: false,
          error: typeof rawId === 'string' && rawId !== ''
            ? 'unknown server ' + rawId + ' (configured: ' + serverIds(servers) + ')'
            : 'no opencode server configured',
        }, 400),
      }
    }
    if (picked === undefined) {
      return { response: jsonResponse({ ok: false, error: 'server is required when several servers are configured (configured: ' + serverIds(servers) + ')' }, 400) }
    }
    return { server: picked }
  }

  /**
   * Current SSE health for /board. `state` + the last error is the user-facing
   * signal; `connects` is lifetime diagnostics (a stream that reconnected once
   * an hour ago must not keep a warning on screen). `recentReconnect` expires
   * on its own, and `retryable` tells the settings row whether a retry button
   * makes sense.
   */
  function sseSnapshot(sse) {
    if (sse === undefined || sse === null) return null
    const parseFailures = recentParseFailures(sse)
    return {
      state: sse.state,
      attempts: sse.attempts,
      connects: sse.connects,
      openedAt: sse.openedAt,
      healthySince: sse.healthySince,
      lastOpenAt: sse.lastOpenAt,
      lastCloseAt: sse.lastCloseAt,
      lastError: sse.lastError,
      lastErrorCode: sse.lastErrorCode,
      // Parse failures are counted over a sliding window (not for the lifetime
      // of the stream): a corrupt frame an hour ago must not keep a warning on
      // the board, while a server that keeps corrupting frames still stops.
      // The last parse error is exposed so a field report can name the cause.
      parseFailures: parseFailures,
      parseFailureWindowMs: parseFailureWindowMs(sse),
      // Only expose the last error while it is still inside the window: pairing
      // "0 failures" with an hours-old message was misleading on the board.
      lastParseError: parseFailures > 0 ? sse.lastParseError : undefined,
      lastParseErrorCode: parseFailures > 0 ? sse.lastParseErrorCode : undefined,
      lastParseErrorAt: parseFailures > 0 ? sse.lastParseErrorAt : undefined,
      // A frame that was dropped because it exceeded the 16 MiB ceiling: the
      // event is lost (SSE has no replay), so the board must be able to say so.
      droppedFrames: typeof sse.droppedFrames === 'number' ? sse.droppedFrames : 0,
      lastDroppedAt: typeof sse.lastDroppedAt === 'number' ? sse.lastDroppedAt : null,
      lastErrorAt: sse.lastErrorAt,
      reconnectAt: sse.reconnectAt,
      recentReconnect: sse.recentReconnectUntil !== undefined && Date.now() < sse.recentReconnectUntil,
      failedAt: sse.failedAt,
      retryable: sse.state === 'failed' && typeof sse.retry === 'function',
    }
  }

  /** Latest live tool/step name for a server, from the SSE progress map. */
  function activeToolOf(server) {
    if (!(server.progress instanceof Map)) return null
    let latest = null
    for (const progress of server.progress.values()) {
      if (progress === null || typeof progress !== 'object') continue
      if (progress.status === 'tool' && typeof progress.tool === 'string') return progress.tool
      if (progress.status === 'thinking') latest = latest === null ? 'thinking' : latest
    }
    return latest
  }

  const routes = [
    {
      // Delegation ledger: what this dsh process handed to a remote agent.
      // Process-local and separate from /board, which shows what a session is
      // doing *now* (a settled run is not on the board any more).
      path: '/api/opencode-client/delegations',
      methods: ['GET', 'DELETE'],
      requestBody: 'buffered',
      fetch: function (request) {
        if (delegations === null) return Promise.resolve(jsonResponse({ rows: [], summary: null }))
        const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET'
        if (method === 'DELETE') {
          delegations.clear()
          return Promise.resolve(jsonResponse({ ok: true }))
        }
        const url = new URL(request.url, 'http://localhost')
        const rawLimit = Number(url.searchParams.get('limit') === null ? '0' : url.searchParams.get('limit'))
        const server = url.searchParams.get('server')
        const status = url.searchParams.get('status')
        return Promise.resolve(jsonResponse(delegations.list({
          limit: Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : undefined,
          server: server === null || server === '' ? undefined : server,
          status: status === null || status === '' ? undefined : status,
        })))
      },
    },
    {
      path: '/api/opencode-client/list',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: function () {
        let chain = Promise.resolve([])
        for (const server of servers) {
          chain = chain.then(function (rows) {
            // `/list` is the human-facing session browser: the default view must
            // hide archived sessions (the filter is server-side; an omitted
            // `archived` includes them on OpenCode 2.4.2).
            return collectServer(server, { archived: false }).then(function (value) {
              return collectStatusOrEmpty(server).then(function (statuses) {
                const runningIds = new Set(Object.keys(statuses).filter(function (sessionId) {
                  const status = statuses[sessionId]
                  return status !== null && typeof status === 'object' && status.type !== 'idle'
                }))
                if (server.progress instanceof Map) {
                  for (const entry of server.progress.entries()) {
                    const progress = entry[1]
                    if (progress !== null && typeof progress === 'object' && progress.status !== 'idle' && progress.status !== 'error') runningIds.add(entry[0])
                  }
                }
                const running = runningIds.size
                if (observation !== undefined) {
                  const observed = board.observedById(server.id)
                  for (const group of Array.isArray(value.projects) ? value.projects : []) {
                    for (const summary of Array.isArray(group.sessions) ? group.sessions : []) {
                      const row = observed.get(summary.id)
                      summary.status = row === undefined ? 'unknown' : row.status
                      if (row !== undefined && row.stale === true) summary.stale = true
                    }
                  }
                }
                rows.push({
                  id: server.id,
                  label: server.label,
                  url: server.url,
                  state: value.state,
                  version: value.version,
                  live: server.sse !== undefined && server.sse.state === 'open',
                  running: running,
                  activeTool: activeToolOf(server),
                  projects: value.projects,
                  // `unsupported` = pre-2.4 server/proxy rejected archived:false;
                  // this default view then includes archived sessions (2.2.1 shape).
                  archivedFilter: value.archivedFilter,
                  // The default view aggregates cursor pages (1500-row cap); this
                  // additive field tells a 1.x client that the project tree is
                  // incomplete instead of leaving it silently short.
                  truncated: value.truncated === true,
                })
                return rows
              })
            }, function () {
              rows.push({ id: server.id, label: server.label, url: server.url, state: 'offline', version: null, live: server.sse !== undefined && server.sse.state === 'open', running: 0, activeTool: null, projects: [], truncated: false })
              return rows
            })
          })
        }
        return chain.then(function (rows) { return jsonResponse({ servers: rows }) })
      },
    },
    {
      path: '/api/opencode-client/probe',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: function (request) {
        return readJsonBody(request).then(function (body) {
          const draft = normalizeServers([{ id: 'probe', url: body !== null && typeof body === 'object' ? body.url : '', password: body !== null && typeof body === 'object' ? body.password : undefined }])
          if (draft.length === 0) return jsonResponse({ ok: false, error: 'url 无效' }, 400)
          const probe = draft[0]
          return ensureApiVersion(probe).then(function (info) {
            const detected = info !== null && typeof info === 'object' ? info.version : undefined
            // Only a confirmed 2.x server can actually be used: a probe that
            // "answers" as v1 (including the missing-password short-circuit,
            // which never touches the network) or fails /info must report a
            // failure, not "connected".
            if (detected !== '2') {
              return jsonResponse({ ok: false, error: describeProbeProblem(probe, info), apiVersion: detected === undefined ? null : detected })
            }
            // The confirmed version string already rides along on the Phase 1
            // probe result (`probeApiInfo` records `detail = version`): the
            // route no longer issues a second `/info` over the hand-written
            // transport (issue: two transports for the same URL).
            const version = info !== null && typeof info === 'object' && typeof info.detail === 'string' && info.detail !== '' ? info.detail : null
            return jsonResponse({ ok: true, apiVersion: apiVersionOf(probe), version: version, detail: describeApiVersion(info) })
          }, function (error) {
            return jsonResponse({ ok: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) })
          })
        }, function (error) {
          return jsonResponse({ ok: false, error: 'invalid body' }, 400)
        })
      },
    },
    {
      // Manual retry for an SSE stream that gave up (auth failure, unreachable,
      // too many attempts). The settings row calls this and then refreshes /board.
      path: '/api/opencode-client/sse/retry',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: function (request) {
        return readJsonBody(request).then(function (body) {
          const rawId = body !== null && typeof body === 'object' && typeof body.server === 'string' ? body.server.trim() : ''
          let server
          if (rawId !== '') {
            // A typo must not silently reconnect the default remote: with several
            // servers configured that is a surprise the operator cannot see.
            server = servers.find(function (candidate) { return candidate.id === rawId })
            if (server === undefined) {
              return jsonResponse({ ok: false, error: 'unknown server ' + rawId + ' (configured: ' + servers.map(function (candidate) { return candidate.id }).join(', ') + ')' }, 400)
            }
          } else {
            if (servers.length > 1) return jsonResponse({ ok: false, error: 'server is required when several servers are configured' }, 400)
            server = servers[0]
          }
          if (server === undefined) return jsonResponse({ ok: false, error: 'no opencode server configured' }, 400)
          const sse = server.sse
          if (sse === undefined || sse === null || typeof sse.retry !== 'function') {
            return jsonResponse({ ok: false, code: 'not-running', error: 'live events are not running for ' + server.id }, 409)
          }
          if (sse.disposed === true) {
            return jsonResponse({ ok: false, code: 'disposed', error: 'live events for ' + server.id + ' are disposed (the plugin is reloading)' }, 409)
          }
          // A probe/handshake already in flight must not be duplicated: one
          // click, one stream. The client keys on `code`, not on this wording.
          if (sse.retry() === false) {
            return jsonResponse({ ok: false, code: 'retrying', error: server.id + ' is already reconnecting' }, 409)
          }
          return jsonResponse({ ok: true, server: server.id })
        }, function () {
          return jsonResponse({ ok: false, error: 'invalid body' }, 400)
        })
      },
    },
    {
      path: '/api/opencode-client/servers',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: function (request) {
        if (configApi === undefined) return Promise.resolve(jsonResponse({ ok: false, error: 'configuration is read-only here' }, 400))
        return readJsonBody(request).then(function (body) {
          const raw = body !== null && typeof body === 'object' && body.server !== null && typeof body.server === 'object' ? body.server : null
          if (raw === null) return jsonResponse({ ok: false, error: 'server is required' }, 400)
          const draft = normalizeServers([raw])
          if (draft.length === 0) return jsonResponse({ ok: false, error: 'id 与 url 必填，且 url 需为 http(s) 地址' }, 400)
          const server = draft[0]
          const record = { id: server.id, url: server.url }
          if (server.label !== server.id) record.label = server.label
          if (server.password !== undefined) record.password = server.password
          if (server.directory !== undefined) record.directory = server.directory
          if (server.apiVersion !== 'auto') record.apiVersion = server.apiVersion
          return configApi.add(record).then(function (result) {
            return jsonResponse(result.ok === true ? { ok: true, server: { id: server.id, url: server.url } } : { ok: false, error: result.error }, result.ok === true ? 200 : 400)
          })
        }, function () { return jsonResponse({ ok: false, error: 'invalid body' }, 400) })
      },
    },
    {
      // Patch an existing remote (label / url / directory / password). Anything
      // omitted stays as it is; the password is only ever written when the form
      // sends a new one, because it is never read back to the client.
      path: '/api/opencode-client/servers/update',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: function (request) {
        if (configApi === undefined || typeof configApi.update !== 'function') return Promise.resolve(jsonResponse({ ok: false, error: 'configuration is read-only here' }, 400))
        return readJsonBody(request).then(function (body) {
          const id = body !== null && typeof body === 'object' && typeof body.id === 'string' ? body.id.trim() : ''
          const raw = body !== null && typeof body === 'object' && body.patch !== null && typeof body.patch === 'object' ? body.patch : null
          if (id === '' || raw === null) return jsonResponse({ ok: false, error: 'id 与 patch 必填' }, 400)
          const fields = {}
          if (typeof raw.label === 'string') fields.label = raw.label.trim()
          if (typeof raw.directory === 'string') fields.directory = raw.directory.trim()
          if (typeof raw.password === 'string' && raw.password !== '') fields.password = raw.password
          if (typeof raw.url === 'string') {
            // normalizeServers only enforces "not empty"; a remote URL is an
            // http(s) origin, and a typo here silently breaks every call.
            if (!/^https?:\/\//i.test(raw.url.trim())) return jsonResponse({ ok: false, error: 'url 需为 http(s) 地址' }, 400)
            const draft = normalizeServers([{ id: id, url: raw.url.trim() }])
            if (draft.length === 0) return jsonResponse({ ok: false, error: 'url 需为 http(s) 地址' }, 400)
            fields.url = draft[0].url
          }
          if (Object.keys(fields).length === 0) return jsonResponse({ ok: false, error: '没有要更新的字段' }, 400)
          // The capability caches are keyed by id+url: a successful update can
          // re-point the remote (or switch back to an earlier URL), so a stale
          // "no archive filter" / "phantom cursor" fact must not survive it. The
          // route only sees the config API result, so forget both the old key
          // and the new one; forgetting an absent key is a no-op.
          const configured = servers.find(function (candidate) { return candidate !== null && typeof candidate === 'object' && candidate.id === id })
          return configApi.update(id, fields).then(function (result) {
            if (result.ok === true) {
              if (configured !== undefined) {
                forgetArchivedFilterCapability(configured)
                forgetPhantomCursorCapability(configured)
              }
              if (typeof fields.url === 'string') {
                forgetArchivedFilterCapability({ id: id, url: fields.url })
                forgetPhantomCursorCapability({ id: id, url: fields.url })
              }
            }
            return jsonResponse(result.ok === true ? { ok: true, id: id } : { ok: false, error: result.error }, result.ok === true ? 200 : 400)
          })
        }, function () { return jsonResponse({ ok: false, error: 'invalid body' }, 400) })
      },
    },
    {
      // Registration is keyed by exact path, so removal needs its own route.
      path: '/api/opencode-client/servers/remove',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: function (request) {
        if (configApi === undefined) return Promise.resolve(jsonResponse({ ok: false, error: 'configuration is read-only here' }, 400))
        return readJsonBody(request).then(function (body) {
          const id = body !== null && typeof body === 'object' && typeof body.id === 'string' ? body.id : ''
          if (id === '') return jsonResponse({ ok: false, error: 'id is required' }, 400)
          // The capability caches are keyed by id+url; a removed remote must not
          // leave a stale "no archive filter" / "phantom cursor" fact behind for
          // a later re-add.
          const configured = servers.find(function (candidate) { return candidate !== null && typeof candidate === 'object' && candidate.id === id })
          return configApi.remove(id).then(function (result) {
            if (result.ok === true && configured !== undefined) {
              forgetArchivedFilterCapability(configured)
              forgetPhantomCursorCapability(configured)
            }
            return jsonResponse(result.ok === true ? { ok: true, id: id } : { ok: false, error: result.error }, result.ok === true ? 200 : 400)
          })
        }, function () { return jsonResponse({ ok: false, error: 'invalid body' }, 400) })
      },
    },
    {
      path: '/api/opencode-client/policy',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: function (request) {
        if (policy === undefined || policy === null) {
          return jsonResponse({ ok: false, error: 'policy 不可用' }, 400)
        }
        const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET'
        if (method !== 'POST') {
          if (typeof policy.read !== 'function') return jsonResponse({ ok: false, error: 'policy 不可用' }, 400)
          return jsonResponse(Object.assign({ ok: true, editable: typeof policy.available === 'function' && policy.available() === true }, policy.read()))
        }
        if (typeof policy.write !== 'function' || typeof policy.available !== 'function' || policy.available() !== true) {
          return jsonResponse({ ok: false, error: '当前 profile 未挂载 config-editor，无法从界面保存' }, 400)
        }
        return readJsonBody(request).then(function (body) {
          const patch = {}
          if (body !== null && typeof body === 'object' && body.fleet !== undefined) {
            const checked = validateAllowlistRefs(body.fleet)
            if (checked.error !== undefined) return jsonResponse({ ok: false, error: checked.error }, 400)
            patch.fleet = checked.refs
          }
          if (body !== null && typeof body === 'object' && body.servers !== undefined) {
            if (body.servers === null || typeof body.servers !== 'object' || Array.isArray(body.servers)) {
              return jsonResponse({ ok: false, error: 'servers 需为 { id: refs[] | null }' }, 400)
            }
            patch.servers = {}
            for (const id of Object.keys(body.servers)) {
              const value = body.servers[id]
              if (value === null) {
                patch.servers[id] = null
                continue
              }
              const checked = validateAllowlistRefs(value)
              if (checked.error !== undefined) return jsonResponse({ ok: false, error: String(id) + ': ' + checked.error }, 400)
              patch.servers[id] = checked.refs
            }
          }
          if (patch.fleet === undefined && patch.servers === undefined) {
            return jsonResponse({ ok: false, error: '没有要更新的字段' }, 400)
          }
          return policy.write(patch).then(function (result) {
            if (result !== null && typeof result === 'object' && result.ok === true) {
              // The write goes through the Host config editor, which reloads this
              // plugin: the in-memory view is stale by design, so do not echo it.
              // Call `GET /policy` again after the reload to read the new state.
              return jsonResponse({ ok: true, reloading: true }, 200)
            }
            return jsonResponse({ ok: false, error: result !== null && typeof result === 'object' && result.error !== undefined ? result.error : '保存失败' }, 400)
          })
        }, function () { return jsonResponse({ ok: false, error: 'invalid body' }, 400) })
      },
    },
    {
      path: '/api/opencode-client/usage',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: function (request) {
        const url = new URL(request.url, 'http://localhost')
        const rawFrom = Number(url.searchParams.get('from') === null ? '0' : url.searchParams.get('from'))
        const from = bucketUsageFrom(rawFrom)
        const wanted = url.searchParams.get('server')
        // `group=directory` opts into the per-directory split. It reads messages
        // (one or two pages per priced session) because only per-message cost is
        // window-scoped — see collectCostByDirectory.
        // so an unsupported row must not pay for a directory pull either.
        const grouped = url.searchParams.get('group') === 'directory'
        const chain = []
        for (const server of servers) {
          if (wanted !== null && wanted !== '' && server.id !== wanted) continue
          const signal = request.signal !== undefined && request.signal !== null ? request.signal : undefined
          chain.push(collectStats(server, { from: from, signal: signal }).then(function (value) {
            if (grouped !== true || value.supported !== true) return { id: server.id, label: server.label, ...value }
            return collectCostByDirectory(server, { from: from, signal: signal }).then(function (byDirectory) {
              const summary = byDirectory.total !== null && typeof byDirectory.total === 'object' ? byDirectory.total : {}
              return {
                id: server.id, label: server.label, ...value,
                directories: byDirectory.directories,
                // Un-truncated totals: the display list is top-10, reconciliation
                // must not be biased by that cut.
                directoryCost: typeof summary.cost === 'number' ? summary.cost : 0,
                directoryCount: typeof summary.directoryCount === 'number' ? summary.directoryCount : byDirectory.directories.length,
                directoryKind: byDirectory.kind,
                directoryPartial: summary.partial === true,
                directoryRetried: typeof summary.retried === 'number' ? summary.retried : 0,
                directoryFailures: Array.isArray(summary.failures) ? summary.failures : [],
                directoryError: byDirectory.error,
              }
            })
          }, function (error) {
            return { id: server.id, label: server.label, supported: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) }
          }))
        }
        const usageKey = 'usage:' + from + ':' + (grouped === true ? 'dir' : 'sum') + ':' + (wanted === null || wanted === '' ? 'all' : wanted) + ':' + servers.map(function (item) { return item.id }).join(',')
        const load = function () { return Promise.all(chain).then(function (rows) {
          const total = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0, sessions: 0, steps: 0 }
          const byModel = new Map()
          const byDirectory = new Map()
          const directoryKinds = new Set()
          let directoryPartial = false
          let directoryCost = 0
          let directoryCount = 0
          let directoryRetried = 0
          const directoryFailures = []
          for (const row of rows) {
            if (row.supported !== true) continue
            total.input += row.tokens.input
            total.output += row.tokens.output
            total.reasoning += row.tokens.reasoning
            total.cacheRead += row.tokens.cacheRead
            total.cacheWrite += row.tokens.cacheWrite
            total.cost += row.cost
            total.sessions += row.sessions
            total.steps += row.steps
            for (const model of Array.isArray(row.models) ? row.models : []) {
              const entry = byModel.get(model.model) ?? { model: model.model, cost: 0, steps: 0 }
              entry.cost += model.cost
              entry.steps += model.steps
              byModel.set(model.model, entry)
            }
            for (const directory of Array.isArray(row.directories) ? row.directories : []) {
              const entry = byDirectory.get(directory.directory) ?? { directory: directory.directory, cost: 0, sessions: 0 }
              entry.cost += directory.cost
              entry.sessions += directory.sessions
              byDirectory.set(directory.directory, entry)
            }
            if (typeof row.directoryCost === 'number' && Number.isFinite(row.directoryCost)) directoryCost += row.directoryCost
            if (typeof row.directoryCount === 'number' && Number.isFinite(row.directoryCount)) directoryCount += row.directoryCount
            if (typeof row.directoryKind === 'string' && row.directoryKind !== '') directoryKinds.add(row.directoryKind)
            if (row.directoryPartial === true) directoryPartial = true
            directoryRetried += row.directoryRetried
            for (const failure of Array.isArray(row.directoryFailures) ? row.directoryFailures : []) {
              if (directoryFailures.length < 5) directoryFailures.push({ server: row.id, ...failure })
            }
          }
          total.byModel = Array.from(byModel.values()).sort(function (a, b) { return b.cost - a.cost }).slice(0, 10)
          if (grouped === true) {
            // The directory split is only comparable with `total.cost` when it is
            // window-scoped (kind `windowed`); say so in the payload instead of
            // leaving the two numbers to look identical. `directoryCost` is the
            // un-truncated per-server total, so the top-10 display cut above
            // cannot make a healthy fleet look inconsistent.
            total.byDirectory = Array.from(byDirectory.values()).sort(function (a, b) { return b.cost - a.cost }).slice(0, 10)
            total.byDirectoryCount = directoryCount
            total.byDirectoryKind = directoryKinds.size === 0 ? undefined : (directoryKinds.size === 1 ? Array.from(directoryKinds)[0] : 'mixed')
            total.byDirectoryPartial = directoryPartial
            total.byDirectoryRetried = directoryRetried
            total.byDirectoryFailures = directoryFailures
            total.byDirectoryDelta = Math.round((directoryCost - total.cost) * 1e6) / 1e6
            total.reconciled = Math.abs(directoryCost - total.cost) <= Math.max(0.01, total.cost * 0.01)
          }
          return { ok: true, from: from, to: Date.now(), total: total, servers: rows }
        }) }
        // `from=0` means all history (a ~20 s scan): never serve it stale, it is
        // only requested explicitly by the tools page.
        if (from === 0) return load().then(function (payload) { return jsonResponse(payload) })
        return swrCache.serve(usageKey, 60000, load).then(function (hit) {
          return jsonResponse(Object.assign({}, hit.value, { at: hit.at, stale: hit.stale }))
        })
      },
    },
    {
      // Mark a session read on the remote: OpenCode keeps the read marker itself
      // (`time.viewed`), so this is a thin `POST /session/{id}/view` and both UIs
      // stay in sync. The `idle` value must come from the caller's board row: a
      // guessed clock could run ahead of a live run and mark an in-flight turn read.
      path: '/api/opencode-client/seen',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: function (request) {
        return readJsonBody(request).then(function (body) {
          const resolved = resolveBodyServer(body.server)
          if (resolved.response !== undefined) return resolved.response
          const server = resolved.server
          const session = typeof body.session === 'string' ? body.session : ''
          if (session === '') return jsonResponse({ ok: false, error: 'session required' }, 400)
          let idle = typeof body.idle === 'number' && Number.isFinite(body.idle) && body.idle > 0 ? Math.floor(body.idle) : undefined
          if (idle === undefined && observation !== undefined && typeof observation.rows === 'function') {
            const row = observation.rows(server.id).find(function (candidate) { return candidate.sessionId === session })
            if (row !== undefined && typeof row.idleAt === 'number') idle = row.idleAt
          }
          if (idle === undefined) return jsonResponse({ ok: false, supported: true, error: 'idle required' }, 400)
          // Clear the local reminder as soon as the human looked, even if the
          // remote marker write fails: the next refresh reads `viewed` again and
          // would otherwise resurrect the card. Pass the same `idle` watermark:
          // clicking a stale row while a newer turn already advanced the local
          // row (`idleAt > idle`) must not clear the newer turn's unread card.
          if (observation !== undefined && typeof observation.markSeen === 'function') observation.markSeen(server.id, session, idle)
          return markSessionViewed(server, session, idle).then(function (result) {
            return jsonResponse({ ok: result.ok === true, server: server.id, session: session, idle: idle, supported: result.supported === true, error: result.error }, result.ok === true || result.supported === false ? 200 : 502)
          }, function (error) {
            // The probe can reject for a transient transport failure; the local
            // reminder is already cleared above, so report it without failing
            // the whole request.
            return jsonResponse({ ok: false, server: server.id, session: session, idle: idle, supported: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) }, 502)
          })
        }, function () { return jsonResponse({ ok: false, error: 'invalid body' }, 400) })
      },
    },
    {
      path: '/api/opencode-client/board',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: function (request) {
        const url = new URL(request.url, 'http://localhost')
        const refresh = url.searchParams.get('refresh') !== '0'
        const idleRaw = Number(url.searchParams.get('idleLimit') === null ? '20' : url.searchParams.get('idleLimit'))
        const idleLimit = Number.isFinite(idleRaw) && idleRaw >= 0 ? Math.min(Math.floor(idleRaw), 200) : 20
        const signal = request.signal !== undefined && request.signal !== null ? request.signal : undefined
        return (refresh ? board.refreshAll({ signal: signal }) : Promise.resolve()).then(function () {
          // `snapshot` must not shadow `board` (the refresher service) — shadowing
          // silently made serverInfo() undefined and every server look offline.
          const snapshot = observation.board({ idleLimit: idleLimit })
          return jsonResponse({
            ok: true,
            at: snapshot.at,
            // Aggregation cap for one server listing (the board shows the cap
            // instead of hardcoding the number in the client bundle).
            sessionLimit: SESSION_MAX_SESSIONS,
            servers: servers.map(function (server) {
              const rowsOfServer = observation.rows(server.id)
              const info = typeof board.serverInfo === 'function' ? board.serverInfo(server.id) : undefined
              return {
                id: server.id,
                label: server.label,
                url: server.url,
                version: info === undefined ? null : info.version,
                state: info === undefined ? 'offline' : info.state,
                groups: info === undefined ? 0 : info.groups,
                apiVersion: apiVersionOf(server),
                // Health: why the version probe decided what it did, plus the
                // event stream's *current* state and last error.
                // Legal-but-huge SSE frames are dropped to keep the stream alive;
                // surface the count so the loss is visible on the board.
                probe: typeof server.versionProbe === 'object' && server.versionProbe !== null
                  ? { version: server.versionProbe.version, reason: server.versionProbe.reason, at: server.versionProbe.at, detail: server.versionProbe.detail }
                  : null,
                sse: sseSnapshot(server.sse),
                // Issue #57: how many permission requests this remote raised and how
                // they were answered (undefined when it never asked).
                permissions: typeof permissions.snapshot === 'function' ? permissions.snapshot(server.id) : undefined,
                sessions: rowsOfServer.length,
                // True when the session aggregation cap cut the listing short:
                // the board shows a notice instead of pretending it is complete.
                truncated: info === undefined ? false : info.truncated === true,
                // `unsupported` = a pre-2.4 server/proxy rejected the explicit
                // `archived:false` filter; the default view fell back to the
                // 2.2.1 listing (archived sessions included), and the board says so.
                archivedFilter: info === undefined ? undefined : info.archivedFilter,
                live: server.sse !== undefined && server.sse.state === 'open',
                running: rowsOfServer.filter(function (row) { return row.status === 'running' }).length,
                background: rowsOfServer.filter(function (row) { return row.status === 'background' }).length,
                pending: rowsOfServer.filter(function (row) { return row.pending !== null }).length,
              }
            }),
            needsMe: snapshot.needsMe,
            unseen: snapshot.unseen,
            unseenCount: snapshot.unseenCount,
            running: snapshot.running,
            background: snapshot.background,
            backgroundCount: snapshot.backgroundCount,
            idle: snapshot.idle,
            idleCount: snapshot.idleCount,
            unknown: snapshot.unknown,
            // Scope D: `{enabled, afterHours, storage, lastSweepAt, lastArchived,
            // lastError, …}` or undefined when the plugin was built without it.
            autoArchive: autoArchive !== null && typeof autoArchive.snapshot === 'function' ? autoArchive.snapshot() : undefined,
          })
        }, function (error) {
          return jsonResponse({ ok: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) }, 500)
        })
      },
    },
    {
      // Latest OpenCode release. DEPRECATED in 2.3.0: the plugin UI no longer
      // calls this — the settings/detail page dropped its own upgrade check and
      // the Host's plugin manager owns version updates — but the route stays
      // until 3.0.0 because it is part of the 2.1.0 HTTP compatibility promise.
      // Response shape is unchanged, so external scripts keep working. Cached
      // server-side for 24 h on success / 1 h on failure; failures are reported
      // as `ok:false`.
      path: '/api/opencode-client/upgrade',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: function () {
        return Promise.resolve(versionSource()).then(function (value) {
          const result = value !== null && typeof value === 'object' ? value : {}
          return jsonResponse({
            ok: result.ok === true,
            latest: result.latest,
            checkedAt: result.checkedAt,
            error: result.ok === true ? undefined : result.error,
          })
        }, function (error) {
          return jsonResponse({ ok: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) }, 500)
        })
      },
    },
    {
      // DEPRECATED in 2.3.0, planned removal in 3.0.0: the plugin's own version,
      // repository and latest-release check. Kept for the 1.x HTTP compatibility
      // promise (external scripts may still call it), but the bundled UI stopped
      // using it in 2.3.0 — the settings About block is static identity and
      // version updates go through the Host's plugin manager. The plugin caches
      // the registry lookup for 24 h (1 h after a failure); `refresh=1` still
      // forces a re-check for those callers.
      path: '/api/opencode-client/about',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: function (request) {
        if (aboutSource === undefined) return jsonResponse({ ok: false, error: 'about is unavailable' }, 503)
        const url = new URL(request.url, 'http://localhost')
        return Promise.resolve(aboutSource({ refresh: url.searchParams.get('refresh') === '1' })).then(function (payload) {
          return jsonResponse(payload)
        }, function (error) {
          return jsonResponse({ ok: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) }, 500)
        })
      },
    },
    {
      // Fleet insights for the board's top area. Window-scoped aggregates only:
      // see lib/insights.js for why lifetime session values are not used.
      path: '/api/opencode-client/insights',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: function (request) {
        const url = new URL(request.url, 'http://localhost')
        const rawFrom = Number(url.searchParams.get('from') === null ? '0' : url.searchParams.get('from'))
        const from = Number.isFinite(rawFrom) && rawFrom > 0 ? Math.floor(rawFrom) : undefined
        const rawDays = Number(url.searchParams.get('days') === null ? '0' : url.searchParams.get('days'))
        const days = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(Math.floor(rawDays), 30) : undefined
        const server = url.searchParams.get('server') === null || url.searchParams.get('server') === '' ? undefined : url.searchParams.get('server')
        // A 7-day insights scan is ~9 s on a cold cache and ~0.6 s warm; serve the
        // previous value immediately (stale=true) and refresh in the background.
        const cacheKey = 'insights:' + (from === undefined ? 'auto' : from) + ':' + (days === undefined ? 'auto' : days) + ':' + (server === undefined ? 'all' : server) + ':' + servers.map(function (item) { return item.id }).join(',')
        return swrCache.serve(cacheKey, 60000, function () {
          return collectInsights(servers, { from: from, days: days, serverId: server })
        }).then(function (hit) {
          const result = hit.value
          return jsonResponse({ ok: true, from: result.from, to: result.to, total: result.total, servers: result.servers, at: hit.at, stale: hit.stale })
        }, function (error) {
          return jsonResponse({ ok: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) }, 500)
        })
      },
    },
    {
      // Daily activity heatmap: fixed 30-day window, independent of the 7/30-day
      // cards. One bounded per-day stats call per server, cached for 10 minutes.
      path: '/api/opencode-client/insights/activity',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: function (request) {
        const url = new URL(request.url, 'http://localhost')
        const rawDays = Number(url.searchParams.get('days') === null ? '30' : url.searchParams.get('days'))
        const days = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(Math.floor(rawDays), 30) : 30
        const server = url.searchParams.get('server') === null || url.searchParams.get('server') === '' ? undefined : url.searchParams.get('server')
        const cacheKey = 'activity:' + days + ':' + (server === undefined ? 'all' : server) + ':' + servers.map(function (item) { return item.id }).join(',')
        return swrCache.serve(cacheKey, 60000, function () {
          return collectActivity(servers, { days: days, serverId: server })
        }).then(function (hit) {
          const result = hit.value
          return jsonResponse({ ok: true, from: result.from, to: result.to, days: result.days, activity: result.activity, servers: result.servers, partial: result.partial, at: hit.at, stale: hit.stale })
        }, function (error) {
          return jsonResponse({ ok: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) }, 500)
        })
      },
    },
    {
      // Per-skill counts. Separate from /insights because it walks messages (the
      // only place the skill name exists) and is fetched lazily by the page.
      path: '/api/opencode-client/insights/skills',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: function (request) {
        const url = new URL(request.url, 'http://localhost')
        const rawDays = Number(url.searchParams.get('days') === null ? '7' : url.searchParams.get('days'))
        const days = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(Math.floor(rawDays), 30) : 7
        const server = url.searchParams.get('server') === null || url.searchParams.get('server') === '' ? undefined : url.searchParams.get('server')
        const cacheKey = 'skills:' + days + ':' + (server === undefined ? 'all' : server) + ':' + servers.map(function (item) { return item.id }).join(',')
        return swrCache.serve(cacheKey, 600000, function () {
          return collectSkillUsage(servers, { days: days, serverId: server })
        }).then(function (hit) {
          const result = hit.value
          return jsonResponse({ ok: true, from: result.from, to: result.to, days: result.days, total: result.total, servers: result.servers, at: hit.at, stale: hit.stale })
        }, function (error) {
          return jsonResponse({ ok: false, error: String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error) }, 500)
        })
      },
    },
  ]
  return routes
}

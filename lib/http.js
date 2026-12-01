/**
 * Minimal HTTP client for the OpenCode API.
 *
 * OpenCode 2 serves `/api/*` and requires HTTP Basic auth (user `opencode`,
 * password from the serve process env `OPENCODE_SERVER_PASSWORD`). The
 * transport probes `GET /api/info` once per server through the generated
 * `@opencode/client` (`client.server.info()`); v1 answers are rejected with
 * `opencode.v1_unsupported`. Transport failures are raised as
 * `OpenCodeError` — they are never degraded into `undefined`/empty data.
 */
import http from 'node:http'
import https from 'node:https'
import { OpenCode } from '@opencode/client'

export const DEFAULT_PROBE_TIMEOUT_MS = 5000
/**
 * The 404 fallback asks the v1 endpoint; it must not double the probe budget
 * (a black-holed server would otherwise cost 2×5 s per probe). v2 also serves
 * the SPA HTML here, so the request is cheap to abandon.
 */
export const LEGACY_PROBE_TIMEOUT_MS = 2000

/**
 * The socket `timeout` option only notices *silence*: a peer that drips one byte
 * per second keeps a request alive forever. Every raw request also gets an
 * absolute deadline, and a response bigger than this is a remote bug we refuse
 * instead of buffering (raw calls are probes and small metadata; file reads go
 * through the SDK with their own cap).
 */
const RAW_ABSOLUTE_TIMEOUT_MS = 120000
const RAW_MAX_BODY_BYTES = 8 * 1024 * 1024

/**
 * Transport for one parsed server URL: `{ transport, port }`, or undefined for a
 * scheme this plugin cannot speak. `https:` must go over TLS — defaulting such a
 * URL to plain `http` on port 80 used to send the Basic password in cleartext
 * (and OpenCode's default port 4096 is reached over TLS by the same rule).
 */
export function transportFor(url) {
  if (url === null || typeof url !== 'object' || typeof url.protocol !== 'string') return undefined
  const transport = url.protocol === 'https:' ? https : (url.protocol === 'http:' ? http : undefined)
  if (transport === undefined) return undefined
  const defaultPort = url.protocol === 'https:' ? 443 : 80
  const port = url.port === '' ? defaultPort : Number(url.port)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined
  return { transport: transport, port: port }
}
export const API_VERSIONS = ['auto', '1', '2']
/**
 * How long a transient probe failure is remembered. Long enough that a board
 * refresh or a burst of tool calls does not each pay the full probe timeout,
 * short enough that a recovered server is picked up without a reload.
 */
// The board refreshes the whole snapshot every third 5 s tick (~15 s), so this
// TTL keeps a black-holed server to at most one paid probe per refresh window
// while still letting tool bursts reuse one failure.
export const TRANSIENT_PROBE_CACHE_MS = 15000

/** Recognisable transport/HTTP failure. Callers must surface it, not treat it as empty data. */
export class OpenCodeError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'OpenCodeError'
    this.code = code
    const extra = details === undefined || details === null ? {} : details
    this.status = extra.status
    this.contentType = extra.contentType
    this.bodySnippet = extra.bodySnippet
    this.url = extra.url
    this.serverId = extra.serverId
    this.reason = extra.reason
    // Declared SDK errors (e.g. SessionNotFoundError) have no HTTP status but
    // carry a stable name; callers branch on it instead of matching messages.
    this.opencodeName = extra.opencodeName
  }
}

function bodySnippet(text) {
  if (typeof text !== 'string' || text === '') return undefined
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 200 ? flat.slice(0, 200) + '…' : flat
}

/** Basic auth for OpenCode 2: username is fixed to `opencode`. */
export function basicAuthorization(server) {
  if (server === null || typeof server !== 'object') return undefined
  if (server.password === undefined || server.password === null) return undefined
  return 'Basic ' + Buffer.from('opencode:' + String(server.password)).toString('base64')
}

function hintForProbe(server) {
  const probe = server !== null && typeof server === 'object' ? server.versionProbe : undefined
  if (probe === null || typeof probe !== 'object' || probe.version !== '1') return ''
  if (probe.reason === 'unauthorized') return ' (the v2 probe was rejected with 401 — check OPENCODE_SERVER_PASSWORD)'
  if (probe.reason === 'missing-password') return ' (no password configured — OpenCode 2 requires OPENCODE_SERVER_PASSWORD)'
  if (probe.reason === 'html-response' || probe.reason === 'non-json') return ' (the v2 probe returned non-JSON — this looks like the OpenCode 2 web SPA)'
  return ''
}

function describeTarget(server, target) {
  return String(server.id) + ' (' + String(server.url) + target + ')'
}

function transportFailure(server, target, code, detail) {
  const base = { serverId: server === null || typeof server !== 'object' ? undefined : server.id, url: target, reason: detail }
  if (code === 'opencode.timeout') {
    return new OpenCodeError(code, 'opencode: request to ' + describeTarget(server, target) + ' timed out' + hintForProbe(server), base)
  }
  if (code === 'opencode.aborted') {
    return new OpenCodeError(code, 'opencode: request to ' + describeTarget(server, target) + ' was aborted', base)
  }
  return new OpenCodeError(code, 'opencode: cannot reach ' + describeTarget(server, target) + ': ' + detail + hintForProbe(server), base)
}

/** Raw HTTP call; resolves `{status, contentType, text, url}` or rejects with OpenCodeError. */
function requestRaw(server, target, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 8000
  const absoluteTimeoutMs = typeof opts.absoluteTimeoutMs === 'number' && opts.absoluteTimeoutMs > 0
    ? opts.absoluteTimeoutMs
    : Math.max(RAW_ABSOLUTE_TIMEOUT_MS, timeoutMs)
  const maxBodyBytes = typeof opts.maxBodyBytes === 'number' && opts.maxBodyBytes > 0 ? opts.maxBodyBytes : RAW_MAX_BODY_BYTES
  return new Promise(function (resolve, reject) {
    let url
    try {
      url = new URL(server.url + target)
    } catch (error) {
      reject(new OpenCodeError('opencode.invalid_url', 'opencode: invalid server url for ' + describeTarget(server, target), { serverId: server.id, url: target }))
      return
    }
    const transport = transportFor(url)
    if (transport === undefined) {
      reject(new OpenCodeError('opencode.invalid_url', 'opencode: unsupported server url scheme for ' + describeTarget(server, target) + ' (only http:// and https:// are supported)', { serverId: server.id, url: target }))
      return
    }
    const headers = { accept: 'application/json' }
    const authorization = basicAuthorization(server)
    if (authorization !== undefined) headers.authorization = authorization
    if (typeof opts.directory === 'string' && opts.directory !== '') {
      headers['x-opencode-directory'] = opts.directory
    }
    const body = opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = Buffer.byteLength(body)
    }
    const signal = opts.signal !== undefined && opts.signal !== null ? opts.signal : undefined
    let settled = false
    let timedOut = false
    let signalAborted = false
    let deadline
    const detach = function () {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
    }
    /** Settle exactly once: response errors and the request error both race here. */
    const settle = function (apply) {
      if (settled) return
      settled = true
      if (deadline !== undefined) { clearTimeout(deadline); deadline = undefined }
      detach()
      apply()
    }
    const request = transport.transport.request({
      host: url.hostname,
      port: transport.port,
      method: typeof opts.method === 'string' && opts.method !== '' ? opts.method : 'GET',
      path: url.pathname + url.search,
      timeout: timeoutMs,
      headers: headers,
    }, function (response) {
      const chunks = []
      let received = 0
      response.on('data', function (chunk) {
        if (settled) return
        received += chunk.length
        if (received > maxBodyBytes) {
          settle(function () {
            reject(new OpenCodeError('opencode.response_too_large', 'opencode: response from ' + describeTarget(server, target) + ' exceeded ' + String(maxBodyBytes) + ' bytes', { serverId: server.id, url: target }))
          })
          request.destroy()
          return
        }
        chunks.push(chunk)
      })
      response.on('end', function () {
        settle(function () {
          resolve({
            status: response.statusCode,
            contentType: String(response.headers['content-type'] === undefined ? '' : response.headers['content-type']),
            text: Buffer.concat(chunks).toString('utf8'),
            path: url.pathname + url.search,
          })
        })
      })
      // Headers arrived, then the body died: the request's own 'error' does not
      // fire for this, so without these two handlers the promise stayed pending
      // forever (a hung route, a leaked buffer and no diagnostics).
      response.on('error', function (error) {
        settle(function () {
          reject(transportFailure(server, target, 'opencode.network', errorTextOf(error)))
        })
      })
      response.on('aborted', function () {
        settle(function () {
          reject(transportFailure(server, target, 'opencode.network', 'response aborted before it finished'))
        })
      })
    })
    deadline = setTimeout(function () {
      if (settled) return
      settle(function () {
        reject(transportFailure(server, target, 'opencode.timeout', 'no complete response within ' + String(absoluteTimeoutMs) + 'ms'))
      })
      request.destroy(new Error('opencode absolute timeout'))
    }, absoluteTimeoutMs)
    if (typeof deadline.unref === 'function') deadline.unref()
    request.on('timeout', function () {
      timedOut = true
      request.destroy(new Error('opencode timeout'))
    })
    request.on('error', function (error) {
      settle(function () {
        if (timedOut) reject(transportFailure(server, target, 'opencode.timeout'))
        else if (signalAborted) reject(transportFailure(server, target, 'opencode.aborted'))
        else reject(transportFailure(server, target, 'opencode.network', errorTextOf(error)))
      })
    })
    const onAbort = function () {
      signalAborted = true
      request.destroy(new Error('opencode aborted'))
    }
    if (signal !== undefined) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    request.end(body)
  })
}

function errorTextOf(error) {
  return String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
}

function responseFailure(server, response) {
  const base = {
    status: response.status,
    contentType: response.contentType,
    bodySnippet: bodySnippet(response.text),
    url: response.path,
    serverId: server.id,
  }
  if (response.status === 401) {
    return new OpenCodeError(
      'opencode.unauthorized',
      'opencode: ' + describeTarget(server, response.path) + ' answered 401 Unauthorized; OpenCode 2 requires HTTP Basic auth with user "opencode" and the password from OPENCODE_SERVER_PASSWORD',
      base,
    )
  }
  return new OpenCodeError(
    'opencode.http_error',
    'opencode: ' + describeTarget(server, response.path) + ' answered HTTP ' + response.status + hintForProbe(server),
    base,
  )
}

/** Turn a raw response into `{status, value}`, or throw a typed OpenCodeError. */
function interpretResponse(server, response) {
  if (response.status < 200 || response.status >= 300) throw responseFailure(server, response)
  if (response.text === '') return { status: response.status, value: undefined }
  try {
    return { status: response.status, value: JSON.parse(response.text) }
  } catch (error) {
    const html = /html/i.test(response.contentType)
    const code = html ? 'opencode.html_response' : 'opencode.non_json'
    const what = html ? 'HTML (OpenCode web SPA)' : 'a non-JSON body'
    throw new OpenCodeError(
      code,
      'opencode: ' + describeTarget(server, response.path) + ' returned ' + what + ' instead of JSON; this call is not available on the detected API version' + hintForProbe(server),
      {
        status: response.status,
        contentType: response.contentType,
        bodySnippet: bodySnippet(response.text),
        url: response.path,
        serverId: server.id,
      },
    )
  }
}

function recordProbe(server, version, reason, extra) {
  const details = extra === undefined || extra === null ? {} : extra
  const info = {
    version: version,
    reason: reason,
    at: Date.now(),
    status: details.status,
    detail: details.detail,
    errorCode: details.errorCode,
  }
  server.versionProbe = info
  server.detectedVersion = version
  return info
}

/**
 * A real OpenCode v1 server has no `/api/info`, so its 404 is indistinguishable
 * from a wrong url / still-starting server by status alone. v1 does expose
 * `/global/health`, but `{healthy:true}` alone is NOT a version decision: a
 * future v2 build could serve the same shape here. Only an explicit `version`
 * whose major is 1 proves "needs an upgrade"; an HTML 200 (v2 SPA), a missing
 * version, or any failure keeps the original transient diagnosis. The fallback
 * has its own short budget so a 404 does not double the probe cost.
 */
function probeLegacyHealth(server, timeoutMs) {
  const budget = Math.min(typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : DEFAULT_PROBE_TIMEOUT_MS, LEGACY_PROBE_TIMEOUT_MS)
  return requestRaw(server, '/global/health', { timeoutMs: budget }).then(function (response) {
    if (response.status !== 200) return undefined
    // A v2 build serves its SPA here; that HTML is not a v1 health payload.
    if (/html/i.test(response.contentType)) return undefined
    let value
    try { value = JSON.parse(response.text) } catch (error) { return undefined }
    if (value === null || typeof value !== 'object' || value.healthy !== true) return undefined
    // `{healthy:true}` alone is not a version decision: a future v2 build may
    // serve the same shape here, and pinning it to v1 would be permanent.
    // Require an explicit 1.x version.
    const version = typeof value.version === 'string' ? value.version : ''
    if (Number.parseInt(version, 10) !== 1) return undefined
    return recordProbe(server, '1', 'version-1', { status: response.status, detail: version })
  }, function () { return undefined })
}

function probeHttpFailure(server, response) {
  // A gateway/5xx/404 says nothing about the API generation: the server may be
  // starting, reachable through a broken proxy, or simply not serve the API at
  // that path. Recording it as "v1" pinned a transient outage as a permanent
  // version decision (every later call reported v1_unsupported, and the SSE
  // layer went straight to its terminal state). Surface it as a transport
  // failure instead, so callers retry and report the real cause.
  return new OpenCodeError(
    'opencode.probe_http',
    'opencode: ' + describeTarget(server, response.path) + ' answered HTTP ' + response.status + ' to the version probe; the OpenCode API looks unreachable or still starting',
    { status: response.status, url: response.path, serverId: server.id, reason: 'http-error' },
  )
}

/**
 * Minimal generated-client instance for the version probe.
 *
 * The probe is the bottom of the transport stack: every SDK call goes through
 * `oc-client.js`'s `ocCall`, which awaits `requireV2()` → `ensureApiVersion()`
 * → this probe. Reusing that adapter here would wait on the probe's own pending
 * promise (a self-deadlock), and importing `oc-client.js` would also close an
 * import cycle (that module imports `basicAuthorization` / `OpenCodeError` /
 * `requireV2` from this one). A local instance keeps the dependency one-way:
 * `http.js` → `@opencode/client` only.
 *
 * The `fetch` hook (a public `ClientOptions` field) exists because the probe's
 * diagnosis is defined by the HTTP response, while the generated client folds it
 * into typed errors. It also restores the transport contract the hand-written
 * probe had:
 *  - no redirects: `redirect: 'manual'`. Following a 3xx could turn a transient
 *    redirect into a permanent "v1 HTML server" decision (the server answered
 *    302, it did not serve the SPA at the probed url);
 *  - parse-first JSON: the generated client rejects a valid JSON body carrying a
 *    non-JSON content-type, which the probe must not report as `non-json`;
 *  - the 8 MiB response cap and an `accept: application/json` request header.
 */
function createProbeClient(server) {
  const headers = { accept: 'application/json' }
  const authorization = basicAuthorization(server)
  if (authorization !== undefined) headers.authorization = authorization
  const response = { status: undefined, contentType: '' }
  const client = OpenCode.make({
    baseUrl: server.url,
    headers: headers,
    fetch: function (input, init) {
      // `init` carries the call's AbortSignal; keep everything and only pin the
      // redirect mode the generated client leaves at the fetch default (follow).
      const options = Object.assign({}, init, { redirect: 'manual' })
      return globalThis.fetch(input, options).then(function (received) {
        response.status = received.status
        response.contentType = String(received.headers.get('content-type') === null ? '' : received.headers.get('content-type'))
        if (received.status !== 200) return received
        return parseProbeBody(server, received)
      })
    },
  })
  return { client: client, response: response }
}

/**
 * The generated client only parses `application/json` (or `+json`) and reads the
 * whole body as text. Stream-read a 200 body here instead:
 *  - count bytes per chunk and `reader.cancel()` as soon as the 8 MiB probe cap
 *    is exceeded (the hand-written transport destroyed the socket instead of
 *    buffering the whole body);
 *  - hand the client a JSON content-type when the body already parses — some
 *    proxies serve valid JSON as `text/plain` or without a content-type, and the
 *    probe must not report that as `non-json`.
 * A body that does not parse is handed back verbatim, so the generated client
 * still raises its own `UnsupportedContentType` / `MalformedResponse`.
 */
function parseProbeBody(server, received) {
  const contentLength = received.headers.get('content-length')
  const declared = contentLength === null ? undefined : Number(contentLength)
  if (declared !== undefined && Number.isFinite(declared) && declared > RAW_MAX_BODY_BYTES) {
    cancelProbeBody(received)
    return Promise.reject(probeResponseTooLarge(server))
  }
  const reader = received.body === null ? undefined : received.body.getReader()
  const chunks = []
  let total = 0
  function next() {
    if (reader === undefined) return Promise.resolve()
    return reader.read().then(function (step) {
      if (step.done) return undefined
      total += step.value.byteLength
      if (total > RAW_MAX_BODY_BYTES) {
        return reader.cancel().then(function () {}, function () {}).then(function () {
          throw probeResponseTooLarge(server)
        })
      }
      chunks.push(Buffer.from(step.value))
      return next()
    })
  }
  return next().then(function () {
    const text = Buffer.concat(chunks).toString('utf8')
    let parsed = false
    try {
      JSON.parse(text)
      parsed = true
    } catch (ignored) {}
    const headers = new Headers(received.headers)
    // The rebuilt response owns its body now; a stale length would be misleading.
    headers.delete('content-length')
    if (parsed) headers.set('content-type', 'application/json')
    return new Response(text, { status: received.status, statusText: received.statusText, headers: headers })
  })
}

/** Stop reading a response body we refuse (client keeps the connection usable). */
function cancelProbeBody(received) {
  if (received.body !== null && typeof received.body.cancel === 'function') {
    received.body.cancel().catch(function () {})
  }
}

function probeResponseTooLarge(server) {
  return new OpenCodeError(
    'opencode.response_too_large',
    'opencode: response from ' + describeTarget(server, '/api/info') + ' exceeded ' + String(RAW_MAX_BODY_BYTES) + ' bytes',
    { serverId: server.id, url: '/api/info' },
  )
}

/** `fetch failed` alone hides the useful cause (`ECONNREFUSED`, DNS, TLS, …). */
function transportFailureDetail(cause) {
  if (cause === undefined || cause === null) return ''
  const outer = errorTextOf(cause)
  const inner = typeof cause === 'object' ? cause.cause : undefined
  if (inner === undefined || inner === null) return outer
  const innerText = errorTextOf(inner)
  if (innerText === '' || innerText === outer) return outer
  return outer + ' (' + innerText + ')'
}

/**
 * Map one failed `client.server.info()` call onto the probe diagnostics contract
 * (`versionProbe.reason` plus the transient `OpenCodeError` codes callers already
 * format). Transport failures are classified first: a body read aborted by the
 * per-probe deadline must stay a transient timeout, never become a definitive
 * "this server answers non-JSON" version decision.
 */
function probeFailure(server, response, error, timeoutMs) {
  const failure = error !== null && typeof error === 'object' ? error : undefined
  const reason = failure !== undefined && typeof failure.reason === 'string' ? failure.reason : undefined
  if (reason === 'Transport') {
    const cause = failure.cause
    // A hook-level rejection (response cap) arrives wrapped as the transport
    // cause; it is already a typed OpenCodeError and must keep its code.
    if (cause instanceof OpenCodeError) return Promise.reject(cause)
    const causeName = cause !== null && typeof cause === 'object' && typeof cause.name === 'string' ? cause.name : ''
    if (causeName === 'TimeoutError' || causeName === 'AbortError') {
      return Promise.reject(transportFailure(server, '/api/info', 'opencode.timeout'))
    }
    return Promise.reject(transportFailure(server, '/api/info', 'opencode.network', transportFailureDetail(cause === undefined ? failure : cause)))
  }
  const status = response !== undefined && typeof response.status === 'number' ? response.status : undefined
  const contentType = response !== undefined && typeof response.contentType === 'string' ? response.contentType : ''
  if (status === 401) return Promise.resolve(recordProbe(server, '1', 'unauthorized', { status: status }))
  if (status === 403) return Promise.resolve(recordProbe(server, '1', 'forbidden', { status: status }))
  if (status === 404) {
    return probeLegacyHealth(server, timeoutMs).then(function (legacy) {
      if (legacy !== undefined) return legacy
      throw probeHttpFailure(server, { status: status, path: '/api/info' })
    })
  }
  if (status === 200) {
    // 200 but the generated client could not decode a JSON body: keep the same
    // html/non-json diagnosis the hand-written probe recorded.
    const html = /html/i.test(contentType)
    return Promise.resolve(recordProbe(server, '1', html ? 'html-response' : 'non-json', { status: status }))
  }
  // Any other HTTP answer (including an unfollowed 3xx) is a transient transport
  // failure, never a version decision — a redirect/proxy/gateway says nothing
  // about the API generation.
  if (status !== undefined) return Promise.reject(probeHttpFailure(server, { status: status, path: '/api/info' }))
  // No HTTP status and not a transport failure: report loudly instead of caching
  // a version decision (the probe is the only source of `versionProbe`).
  const detail = failure !== undefined && typeof failure.message === 'string' ? failure.message : String(error)
  return Promise.reject(transportFailure(server, '/api/info', 'opencode.network', detail))
}

function probeApiInfo(server, options) {
  const timeoutMs = options !== undefined && typeof options.timeoutMs === 'number' ? options.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS
  // Keep the hand-written transport's url/scheme diagnosis (and its exact
  // messages) before the generated client touches the url.
  let target
  try {
    target = new URL(server.url + '/api/info')
  } catch (error) {
    return Promise.reject(new OpenCodeError(
      'opencode.invalid_url',
      'opencode: invalid server url for ' + describeTarget(server, '/api/info'),
      { serverId: server.id, url: '/api/info' },
    ))
  }
  if (transportFor(target) === undefined) {
    return Promise.reject(new OpenCodeError(
      'opencode.invalid_url',
      'opencode: unsupported server url scheme for ' + describeTarget(server, '/api/info') + ' (only http:// and https:// are supported)',
      { serverId: server.id, url: '/api/info' },
    ))
  }
  const probe = createProbeClient(server)
  // Wall-clock deadline for the whole probe (headers + body read). The
  // hand-written transport had a 5 s socket-silence timeout plus a 120 s
  // absolute cap; the generated client only exposes an AbortSignal.
  return probe.client.server.info({ signal: AbortSignal.timeout(timeoutMs) }).then(function (value) {
    const version = value !== null && typeof value === 'object' && typeof value.version === 'string' ? value.version : undefined
    if (version === undefined) return recordProbe(server, '1', 'invalid-response', { status: 200 })
    const major = Number.parseInt(version, 10)
    if (Number.isFinite(major) && major >= 2) return recordProbe(server, '2', 'probe-ok', { status: 200, detail: version })
    return recordProbe(server, '1', major === 1 ? 'version-1' : 'invalid-response', { status: 200, detail: version })
  }, function (error) {
    return probeFailure(server, probe.response, error, timeoutMs)
  })
}

function transientProbeFailure(server) {
  const cache = server.versionProbeTransient
  if (cache === undefined || cache === null || typeof cache !== 'object') return undefined
  if (typeof cache.until !== 'number' || Date.now() >= cache.until) {
    delete server.versionProbeTransient
    return undefined
  }
  return cache
}

function rememberTransientProbeFailure(server, error, ttlMs) {
  const ttl = typeof ttlMs === 'number' && ttlMs >= 0 ? ttlMs : TRANSIENT_PROBE_CACHE_MS
  server.versionProbeTransient = {
    until: Date.now() + ttl,
    code: error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'opencode.network',
    message: error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error),
    reason: error !== null && typeof error === 'object' ? error.reason : undefined,
    status: error !== null && typeof error === 'object' ? error.status : undefined,
    url: error !== null && typeof error === 'object' ? error.url : undefined,
  }
}

/**
 * Detect and cache the API version of one server.
 *
 * `server.apiVersion` may force `'1'` or `'2'`; the default `'auto'` probes
 * `GET /api/info` (Basic auth). Only definitive answers are cached as a version
 * (v2, v1 via `/global/health`, 401/403 credentials, missing password, HTML
 * instead of JSON). Transport failures reject and are remembered for a short
 * TTL (`TRANSIENT_PROBE_CACHE_MS`) so bursts of calls do not each pay the probe
 * timeout, without pinning the server until a reload.
 */
export function ensureApiVersion(server, options) {
  if (server === null || typeof server !== 'object') {
    return Promise.resolve({ version: '1', reason: 'invalid-server' })
  }
  const force = options !== undefined && options.force === true
  if (force) resetApiVersion(server)
  if (server.versionProbe !== undefined && server.versionProbe !== null) return Promise.resolve(server.versionProbe)
  if (server.versionProbePromise !== undefined) return server.versionProbePromise
  // The SSE loop has its own backoff and wants the earliest possible recovery;
  // the board/tool bursts are the callers that benefit from the short cache.
  const ignoreTransientCache = options !== undefined && options.ignoreTransientCache === true
  const transient = ignoreTransientCache ? undefined : transientProbeFailure(server)
  if (transient !== undefined) {
    return Promise.reject(new OpenCodeError(transient.code, transient.message, {
      serverId: server.id,
      reason: transient.reason,
      status: transient.status,
      url: transient.url,
    }))
  }
  const configured = server.apiVersion === '2' ? '2' : 'auto'
  let pending
  if (configured !== 'auto') {
    pending = Promise.resolve(recordProbe(server, configured, 'configured'))
  } else if (server.password === undefined || server.password === null) {
    pending = Promise.resolve(recordProbe(server, '1', 'missing-password'))
  } else {
    pending = probeApiInfo(server, options)
  }
  const transientTtlMs = options !== undefined ? options.transientTtlMs : undefined
  server.versionProbePromise = pending.then(function (info) {
    server.versionProbePromise = undefined
    delete server.versionProbeTransient
    return info
  }, function (error) {
    server.versionProbePromise = undefined
    rememberTransientProbeFailure(server, error, transientTtlMs)
    throw error
  })
  return server.versionProbePromise
}

/** Drop the cached probe (tests, config reload). */
export function resetApiVersion(server) {
  if (server === null || typeof server !== 'object') return
  delete server.versionProbe
  delete server.detectedVersion
  delete server.versionProbePromise
  delete server.versionProbeTransient
}

/** Prefix a request path for the only supported API (v2); already-prefixed paths stay untouched. */
export function apiPath(_version, target) {
  const path = typeof target === 'string' ? target : ''
  if (path === '/api' || path.startsWith('/api/')) return path
  return path.startsWith('/') ? '/api' + path : '/api/' + path
}

/**
 * Actionable one-liner for a definitive (non-transient) probe answer. Transient
 * failures never reach this path: they reject out of `ensureApiVersion`.
 */
export function describeProbeProblem(server, info) {
  const id = String(server === null || typeof server !== 'object' ? 'server' : server.id)
  const reason = info !== null && typeof info === 'object' && typeof info.reason === 'string' ? info.reason : 'unknown'
  const detail = info !== null && typeof info === 'object' && typeof info.detail === 'string' ? ' (' + info.detail + ')' : ''
  if (reason === 'unauthorized') {
    return 'opencode: ' + id + ' rejected the credentials (HTTP 401) — set OPENCODE_SERVER_PASSWORD to the value this server runs with'
  }
  if (reason === 'missing-password') {
    return 'opencode: ' + id + ' has no password configured — OpenCode 2 requires OPENCODE_SERVER_PASSWORD; set `password` on this server'
  }
  if (reason === 'forbidden') {
    return 'opencode: ' + id + ' rejected the request with HTTP 403 — check the server password (and any proxy in front of it)'
  }
  if (reason === 'html-response' || reason === 'non-json') {
    return 'opencode: ' + id + ' answered with an HTML/non-JSON page instead of the JSON API — check the configured url (use the `opencode serve` API port, not the web UI)'
  }
  if (reason === 'version-1') {
    return 'opencode: ' + id + ' is OpenCode v1' + detail + '; this plugin requires OpenCode 2.x — upgrade the server or remove it from the plugin config'
  }
  return 'opencode: ' + id + ' does not expose the OpenCode 2 API (' + reason + detail + ')'
}

/**
 * Version gate for an endpoint that a specific 2.x minor added.
 *
 * OpenCode 2.0–2.3 predates the session inbox and session context endpoints.
 * For a probed 2.0–2.3 server, name the feature and the minimum version so the
 * caller can answer "requires OpenCode >= 2.4" instead of letting the request
 * fail with a bare 404 (or be misread as "session not found"). Unknown,
 * missing or newer versions return null — never guess.
 */
export function endpointVersionHint(version, serverId, options) {
  if (typeof version !== 'string' || version === '') return null
  const parts = version.split('.')
  const major = Number.parseInt(parts[0], 10)
  const minor = Number.parseInt(parts[1], 10)
  if (major !== 2 || !Number.isFinite(minor)) return null
  const minMinor = options !== undefined && typeof options.minMinor === 'number' ? options.minMinor : 4
  if (minor >= minMinor) return null
  const tool = options !== undefined && typeof options.tool === 'string' && options.tool !== '' ? options.tool : 'opencode'
  const feature = options !== undefined && typeof options.feature === 'string' && options.feature !== '' ? options.feature : 'this endpoint'
  const where = typeof serverId === 'string' && serverId !== '' ? 'server ' + serverId + ' ' : ''
  // The version is already stated twice in the prefix; do not repeat it again.
  return tool + ': ' + where + 'requires OpenCode >= 2.' + String(minMinor) + ' (server reports ' + version + '); ' + feature + ' is not available on this server'
}

/** Clear failure for a server that definitively is not OpenCode 2. */
function v1Unsupported(server, info) {
  const reason = info !== null && typeof info === 'object' && typeof info.reason === 'string' ? info.reason : 'unknown'
  return new OpenCodeError(
    'opencode.v1_unsupported',
    describeProbeProblem(server, info),
    { serverId: server === null || typeof server !== 'object' ? undefined : server.id, reason: reason },
  )
}

/**
 * API version of a server once probed. Before the probe (or after a failed
 * probe) it reads as v2: v1 is no longer supported, and the transport raises a
 * clear `v1_unsupported` if the probe then discovers an old server.
 */
export function apiVersionOf(server) {
  return server !== null && typeof server === 'object' && server.detectedVersion === '1' ? '1' : '2'
}

/**
 * v2 responses wrap payloads differently per endpoint (`{data}`, `{location,data}`,
 * `{data,cursor}`, a bare array, or `204` with no body). `unwrap` returns the
 * payload itself, `unwrapList` the payload when it is a list.
 */
export function unwrap(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, 'data')) return value.data
  return value
}

export function unwrapList(value) {
  const payload = unwrap(value)
  return Array.isArray(payload) ? payload : []
}

/**
 * Directory scoping differs by endpoint on v2: `GET /api/session` needs
 * `?directory=`, most other reads accept `location[directory]=` (deep object)
 * or the `x-opencode-directory` header (still sent by requestRaw). Callers pick
 * the flavour they need and keep the header as a harmless fallback.
 */
export function directoryQuery(directory) {
  return 'location%5Bdirectory%5D=' + encodeURIComponent(String(directory))
}

/** Append `location[directory]=` as the right query separator. */
export function withLocation(target, directory) {
  if (typeof directory !== 'string' || directory === '') return target
  const separator = target.indexOf('?') < 0 ? '?' : '&'
  return target + separator + directoryQuery(directory)
}

/**
 * Probe once and require OpenCode 2.x. v1 servers raise `v1_unsupported`; all
 * request paths (hand-written and generated-client) go through this guard.
 */
export function requireV2(server) {
  return ensureApiVersion(server).then(function (info) {
    if (info === null || typeof info !== 'object' || info.version !== '2') throw v1Unsupported(server, info)
    return info
  })
}

/** One-line description of a probe result, used for startup logging. */
export function describeApiVersion(info) {
  if (info === null || typeof info !== 'object') return 'unknown'
  const detail = info.status === undefined || info.status === null ? '' : ', status ' + info.status
  return 'v' + String(info.version) + ' (' + String(info.reason) + detail + ')'
}

/** Request one OpenCode HTTP resource; resolves `{status, value}` or rejects with OpenCodeError. */
export function opencodeRequest(server, target, options) {
  return ensureApiVersion(server).then(function (info) {
    if (info === null || typeof info !== 'object' || info.version !== '2') throw v1Unsupported(server, info)
    return requestRaw(server, apiPath(info.version, target), options)
  }).then(function (response) {
    return interpretResponse(server, response)
  })
}

/**
 * Request one resource and resolve its payload with `unwrap` applied.
 * Transport and JSON failures raise `OpenCodeError` (never empty data).
 */
export function opencodeValue(server, target, options) {
  return opencodeRequest(server, target, options).then(function (result) {
    return unwrap(result === undefined ? undefined : result.value)
  })
}

/**
 * Request one resource as raw text/bytes instead of JSON — used by the v2
 * `/api/fs/read/*` endpoint, which answers the file body with its own
 * content type. Resolves `{status, contentType, text, path}`.
 */
export function opencodeRaw(server, target, options) {
  return ensureApiVersion(server).then(function (info) {
    if (info === null || typeof info !== 'object' || info.version !== '2') throw v1Unsupported(server, info)
    return requestRaw(server, apiPath(info.version, target), options)
  }).then(function (response) {
    if (response.status < 200 || response.status >= 300) throw responseFailure(server, response)
    return response
  })
}

export function serverHeaders(server, accept) {
  const headers = { accept: accept === undefined ? 'application/json' : accept }
  const authorization = basicAuthorization(server)
  if (authorization !== undefined) headers.authorization = authorization
  return headers
}

export function jsonResponse(value, status) {
  return new Response(JSON.stringify(value), {
    status: status === undefined ? 200 : status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Parse a JSON request body.
 *
 * Malformed JSON rejects with `status: 400` instead of becoming `{}`: every
 * route's `invalid body` branch was unreachable, so a typo in a POST body was
 * silently treated as "no fields" (issue #98 E1). `withInvalidBody()` in
 * routes.js turns this rejection into the 400 response.
 */
export function readJsonBody(request) {
  return request.json().then(function (value) {
    return value === null || typeof value !== 'object' ? {} : value
  }, function () {
    const error = new Error('invalid body')
    error.status = 400
    throw error
  })
}
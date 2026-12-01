/**
 * Thin adapter around the upstream `@opencode/client`.
 *
 * The pilot migrates one read path at a time: call sites keep their existing
 * caching/normalisation, while URL building, auth headers and `{data}` unwrapping
 * move into the generated client. v1 servers still use the hand-written transport
 * in `http.js` until v1 is removed (the final state is v2-only).
 *
 * The client is pinned to an exact version: its generated API follows OpenCode
 * core's releases, and minor bumps can change payloads.
 */
import { OpenCode } from '@opencode/client'
import { basicAuthorization, OpenCodeError, requireV2 } from './http.js'

const clients = new Map()

function clientKey(server) {
  return String(server.id) + '\n' + String(server.url) + '\n' + String(server.password === undefined || server.password === null ? '' : server.password)
}

/**
 * Build the `OpenCode.make` options for one server (base url, Basic auth,
 * extra headers, optional fetch hook).
 *
 * `options.headers` lets a dedicated instance add a per-transport header (the
 * SSE consumer restores the old `accept: text/event-stream`); auth always wins
 * so a custom header can never replace the Basic credentials.
 */
function clientOptions(server, options) {
  const headers = {}
  if (options !== undefined && options !== null && options.headers !== null && typeof options.headers === 'object') Object.assign(headers, options.headers)
  const authorization = basicAuthorization(server)
  if (authorization !== undefined) headers.authorization = authorization
  const built = { baseUrl: server.url, headers: headers }
  if (options !== undefined && options !== null && typeof options.fetch === 'function') built.fetch = options.fetch
  return built
}

/** Cached `@opencode/client` instance for one configured server. */
export function ocClient(server) {
  const key = clientKey(server)
  const cached = clients.get(key)
  if (cached !== undefined) return cached
  const client = OpenCode.make(clientOptions(server))
  clients.set(key, client)
  return client
}

/**
 * Uncached client for one server with a custom `fetch` hook.
 *
 * The SSE consumer (`lib/sse.js`) needs the raw HTTP response (status, content
 * type) and a frame guard around `GET /api/event`; the generated client folds
 * those into typed errors, so the public `ClientOptions.fetch` hook is the only
 * place to observe them. Each connection attempt gets its own instance (the
 * hook closes over per-attempt state), so this deliberately bypasses the cache.
 */
export function createOcClient(server, options) {
  return OpenCode.make(clientOptions(server, options))
}

/**
 * Run one generated-client call with a timeout, mapping failures to the same
 * `OpenCodeError` shape the hand-written transport uses (callers already format
 * those messages and treat them as visible failures, never empty data).
 */
export function ocCall(server, run, timeoutMs, signal) {
  const client = ocClient(server)
  const timeout = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 8000
  // An HTTP route's `request.signal` aborts the remote call when the browser
  // goes away; the per-call deadline still bounds it (issue #98 E2).
  const deadline = AbortSignal.timeout(timeout)
  const combined = signal !== undefined && signal !== null && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([deadline, signal])
    : deadline
  return requireV2(server).then(function () {
    return run(client, { signal: combined })
  }).catch(function (error) {
    if (error instanceof OpenCodeError) throw error
    // Include the HTTP status whenever either the SDK error itself or its
    // `cause` carries it: `UnexpectedStatus` only sets `cause.status`, while a
    // declared error (e.g. 404 SessionNotFoundError) has a name but no status.
    const status = error !== null && typeof error === 'object'
      ? (typeof error.status === 'number'
        ? error.status
        : (error.cause !== null && typeof error.cause === 'object' && typeof error.cause.status === 'number' ? error.cause.status : undefined))
      : undefined
    // Only `_tag` identifies a *declared* SDK error (`SessionNotFoundError`,
    // `UnauthorizedError`, …). `name` alone would leak JS/DOM names such as
    // `TimeoutError`/`AbortError`/`TypeError` into the delegation ledger's
    // `errorName` and replace the real transport identity.
    const declaredName = error !== null && typeof error === 'object' && typeof error._tag === 'string' && error._tag !== ''
      ? error._tag
      : undefined
    const parts = []
    if (error !== null && typeof error === 'object') {
      // The generated client already folds the status into `UnexpectedStatus`
      // messages ("UnexpectedStatus: 404"), so only add what is not there yet.
      const has = function (value) {
        return parts.some(function (part) { return part.indexOf(value) >= 0 })
      }
      if (typeof error.message === 'string' && error.message !== '') parts.push(error.message)
      if (typeof error.reason === 'string' && error.reason !== '' && !has(error.reason)) parts.push(error.reason)
      if (status !== undefined && !has(String(status))) parts.push('status ' + String(status))
      if (parts.length === 0) { try { parts.push(JSON.stringify(error)) } catch (ignored) {} }
    } else {
      parts.push(String(error))
    }
    // `AbortSignal.timeout` surfaces as a transport abort, not a message that
    // starts with "opencode: timeout". Classify it here so callers can tell
    // "we stopped waiting, the remote is still running" (→ abort the remote and
    // keep the session id) apart from a genuine transport/code failure.
    const callerAborted = signal !== undefined && signal !== null && signal.aborted === true
    const timedOut = !callerAborted && error !== null && typeof error === 'object' && (
      error.name === 'TimeoutError' || error.name === 'AbortError' ||
      /aborted due to timeout|timed out|operation was aborted/i.test(parts.join(' '))
    )
    const code = callerAborted ? 'opencode.aborted' : (timedOut ? 'opencode.timeout' : 'opencode.client')
    // Keep the generated client's stable error class (its `.reason` union:
    // `UnsupportedContentType`, `MalformedResponse`, `Transport`, …) so callers
    // can branch on it without matching the human-readable message.
    const reason = typeof error.reason === 'string' && error.reason !== '' ? error.reason : undefined
    throw new OpenCodeError(code, 'opencode: ' + String(server.id) + ' request failed: ' + parts.join(' · '), { serverId: server.id, reason: reason, status: status, opencodeName: declaredName })
  })
}

/** Test hook: drop cached clients (password/url changes are keyed, but tests want a clean slate). */
export function resetOcClients() {
  clients.clear()
}
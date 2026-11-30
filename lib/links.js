/**
 * Deep links into the OpenCode web UI.
 *
 * OpenCode v2's web router accepts exactly `/server/<key>/session/<id>`, where
 * `<key>` is base64url of the server base url — the v1 shape `/session/<id>`
 * throws "Unrecognised route!" (see the same note in lib/client.js, which
 * derives board deep links with the browser's btoa). Session ids are
 * `ses_<alphanum>` but stay encoded here for safety.
 */

/** base64url of a server base url, as OpenCode v2's `/server/<key>/` expects. */
export function serverKey(baseUrl) {
  if (typeof baseUrl !== 'string') return ''
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (base === '') return ''
  return Buffer.from(base, 'utf8').toString('base64url')
}

/**
 * Web-UI url for one remote session, or `null` when the server has no usable
 * url (config validation guarantees one, but a malformed test server may not).
 */
export function webSessionUrl(server, sessionId) {
  if (server === null || typeof server !== 'object') return null
  const base = typeof server.url === 'string' ? server.url.trim().replace(/\/+$/, '') : ''
  if (base === '' || typeof sessionId !== 'string' || sessionId === '') return null
  return base + '/server/' + serverKey(base) + '/session/' + encodeURIComponent(sessionId)
}

/** Ids are normally `[A-Za-z0-9_.-]`; anything else could break the Markdown. */
const PLAIN_ID = /^[A-Za-z0-9_.-]+$/

function markdownId(value, fallback) {
  if (typeof value !== 'string' || value === '') return fallback
  return PLAIN_ID.test(value) ? value : encodeURIComponent(value)
}

/**
 * One provenance line for tool results and subagent completion notices:
 * server, remote session id and a clickable Markdown link. Empty string when
 * no link can be built, so callers can omit the line entirely.
 */
export function sessionLinkLine(server, sessionId) {
  const url = webSessionUrl(server, sessionId)
  if (url === null) return ''
  const id = markdownId(server !== null && typeof server === 'object' ? server.id : undefined, 'server')
  // The URL is already percent-encoded; the display text must stay one line and
  // must not inject Markdown (a hostile session id with `]`/newlines).
  return '[opencode] ' + id + ' · session ' + markdownId(sessionId, 'session') + ' — [Open in OpenCode](<' + url + '>)'
}

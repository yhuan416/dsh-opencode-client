/**
 * Inbox of a remote OpenCode session: messages that were steered or queued but
 * not delivered yet. OpenCode 2.4 exposes the whole thing natively —
 * `GET /api/session/{id}/inbox`, `PATCH`/`DELETE /inbox/{inboxID}` — so this is
 * transport + normalisation, not new protocol.
 */
import { ocCall } from './oc-client.js'
import { endpointVersionHint, ensureApiVersion } from './http.js'

const DELIVERY = ['steer', 'queue']
const TIMEOUT = 10000

function textOf(value, limit) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '') return ''
  return trimmed.length > limit ? trimmed.slice(0, limit) + '…' : trimmed
}

/**
 * OpenCode 2.0–2.3 predates the inbox endpoints. Return an actionable hint for
 * that range so a `<2.4` server answers "requires OpenCode >= 2.4" instead of a
 * bare 404; unknown or newer versions return null (do not guess).
 */
export function inboxVersionHint(version, serverId) {
  return endpointVersionHint(version, serverId, {
    tool: 'opencode_inbox',
    feature: 'the session.inbox endpoints',
  })
}

/**
 * Probe before an inbox call and return the <2.4 hint, or null.
 *
 * A probe failure (wrong URL, proxy 404, still starting) must NOT be reported as
 * "requires OpenCode >= 2.4": only a successful probe that reports a 2.0–2.3
 * version proves the gap. `apiVersion: '2'` (configured) carries no version, so
 * it stays silent too.
 */
export function inboxCompatibilityHint(server) {
  return ensureApiVersion(server).then(function (probe) {
    const detail = probe !== null && typeof probe === 'object' && typeof probe.detail === 'string' ? probe.detail : undefined
    return inboxVersionHint(detail, server.id)
  }, function () { return null })
}

/** Same hint from the already-recorded probe (no second probe request). */
export function inboxCompatibilityHintFromProbe(server) {
  const probe = server !== null && typeof server === 'object' ? server.versionProbe : undefined
  const detail = probe !== null && typeof probe === 'object' && typeof probe.detail === 'string' ? probe.detail : undefined
  return inboxVersionHint(detail, server !== null && typeof server === 'object' ? server.id : undefined)
}

/** Pending inbox items of one session, oldest first (server order). */
export function listInbox(server, sessionId) {
  return ocCall(server, function (client, options) {
    return client.session.inbox.list({ sessionID: sessionId }, options)
  }, TIMEOUT).then(function (items) {
    return Array.isArray(items) ? items : []
  })
}

/** Change how one pending item is delivered: `steer` (next model call) or `queue`. */
export function updateInboxDelivery(server, sessionId, inboxID, delivery) {
  if (DELIVERY.indexOf(delivery) < 0) {
    return Promise.reject(new Error('opencode_inbox: delivery must be steer or queue'))
  }
  return ocCall(server, function (client, options) {
    return client.session.inbox.update({ sessionID: sessionId, inboxID: inboxID, delivery: delivery }, options)
  }, TIMEOUT)
}

/** Drop one pending item before it is delivered. */
export function cancelInbox(server, sessionId, inboxID) {
  return ocCall(server, function (client, options) {
    return client.session.inbox.cancel({ sessionID: sessionId, inboxID: inboxID }, options)
  }, TIMEOUT)
}

/** One line per item: id, type, delivery and a bounded text preview. */
export function describeInboxItem(item) {
  const value = item !== null && typeof item === 'object' ? item : {}
  const id = typeof value.id === 'string' ? value.id : '(no id)'
  const type = typeof value.type === 'string' ? value.type : 'unknown'
  const delivery = typeof value.delivery === 'string' ? value.delivery : '?'
  const payload = value.payload !== null && typeof value.payload === 'object' ? value.payload : {}
  const preview = textOf(payload.text, 120)
  return id + ' · ' + type + ' · ' + delivery + (preview === '' ? '' : ' — ' + preview)
}

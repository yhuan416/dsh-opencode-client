/**
 * Inbox of a remote OpenCode session: messages that were steered or queued but
 * not delivered yet. OpenCode 2.4 exposes the whole thing natively —
 * `GET /api/session/{id}/inbox`, `PATCH`/`DELETE /inbox/{inboxID}` — so this is
 * transport + normalisation, not new protocol.
 */
import { ocCall } from './oc-client.js'

const DELIVERY = ['steer', 'queue']
const TIMEOUT = 10000

function textOf(value, limit) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '') return ''
  return trimmed.length > limit ? trimmed.slice(0, limit) + '…' : trimmed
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

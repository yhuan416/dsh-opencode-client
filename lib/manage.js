/**
 * Session management: fork, summarize/compact, init, children.
 *
 * OpenCode 2: `/fork {before}` returning `{data: Session.Info}`, `/compact`
 * (the session's own model is used), `init` as the built-in `/command`, and
 * children through `GET /api/session?parentID=`.
 */
import { ocCall } from './oc-client.js'
import { summarizeSession } from './sessions.js'
import { captureTurnBaseline, waitAssistant, withWaitLock } from './delegate.js'
import { WAIT_MS_DEFAULT } from './config.js'

export function forkSession(server, sessionId, messageId) {
  const input = { sessionID: sessionId }
  if (typeof messageId === 'string' && messageId !== '') input.before = messageId
  return ocCall(server, function (client, requestOptions) {
    return client.session.fork(input, requestOptions)
  }, 30000).then(function (value) {
    if (value === undefined || value === null || typeof value !== 'object' || typeof value.id !== 'string') {
      throw new Error('opencode: fork failed on ' + server.id + ' session ' + sessionId)
    }
    return summarizeSession(value)
  })
}

/**
 * Summarize/compact one session. OpenCode 2 only offers `compact`, which uses
 * the session's own agent/model, so the v1 provider/model arguments are ignored.
 */
export function summarize(server, sessionId, providerID, modelID) {
  return ocCall(server, function (client, requestOptions) {
    return client.session.compact({ sessionID: sessionId }, requestOptions)
  }, 600000).then(function () { return true })
}

/** Run the /init flow (writes AGENTS.md). On v2 it is the built-in `init` command. */
export function initSession(server, sessionId, providerID, modelID, waitMs) {
  // Lock before the command: see lib/delegate.js withWaitLock.
  return withWaitLock(server, sessionId, function () {
    return captureTurnBaseline(server, sessionId).then(function (baseline) {
      return ocCall(server, function (client, requestOptions) {
        return client.session.command({ sessionID: sessionId, name: 'init', text: '' }, requestOptions)
      }, 20000).then(function () {
        // The command runs asynchronously; wait for the turn so callers know AGENTS.md settled.
        const timeout = typeof waitMs === 'number' ? waitMs : WAIT_MS_DEFAULT
        return waitAssistant(server, sessionId, undefined, undefined, timeout, undefined, baseline, { lock: false }).then(function () { return true })
      })
    })
  })
}

export function sessionChildren(server, sessionId) {
  return ocCall(server, function (client, requestOptions) {
    return client.session.list({ parentID: sessionId, limit: 200 }, requestOptions)
  }, 15000).then(function (response) {
    return response !== null && typeof response === 'object' && Array.isArray(response.data) ? response.data : []
  }).then(function (list) {
    const rows = list.map(function (session) { return summarizeSession(session) })
    const lines = rows.map(function (row) {
      // What the child ran with and ended as. A v2 session carries `agent` and
      // no `mode` (`mode` is an agent-definition field — primary/subagent/all —
      // not a session one); `summarizeSession` already carries model/outcome/cost.
      // Same fact order as the session-list row (`lib/sessions.js`): model,
      // agent, outcome, cost, with the timestamp before the variable-length facts
      // so a long ref cannot push the time off its column.
      const facts = []
      if (typeof row.model === 'string' && row.model !== '') facts.push(row.model)
      if (typeof row.agent === 'string' && row.agent !== '') facts.push('agent=' + row.agent)
      if (typeof row.outcome === 'string' && row.outcome !== '') facts.push(row.outcome)
      if (typeof row.cost === 'number' && row.cost > 0) facts.push(row.cost < 0.005 ? '<$0.01' : '$' + row.cost.toFixed(2))
      const when = row.updatedAt === null || row.updatedAt === undefined ? '' : new Date(row.updatedAt).toISOString().replace('T', ' ').slice(0, 16)
      return '- ' + row.id + ' | ' + row.title + (when === '' ? '' : ' | ' + when)
        + (facts.length === 0 ? '' : ' | ' + facts.join(' · '))
    })
    return { count: rows.length, rows: rows, text: lines.length === 0 ? 'no child sessions' : lines.join('\n') }
  })
}
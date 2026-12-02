/** Shared lifecycle for one remote OpenCode run (delegate tool and subagent provider). */
import { ocCall } from './oc-client.js'
import { asyncPrompt, promptFailureMessage, withWaitLock } from './delegate.js'
import { resolveAgentId } from './sessions.js'
import { invalidateSnapshot } from './snapshot.js'
import { hasModelAllowlist, MODEL_NOT_ALLOWED, modelViolation } from './model-policy.js'

/**
 * Derive a distinguishable remote-session title from a task prompt.
 *
 * OpenCode shows the session title in its own list/sidebar, and the plugin shows
 * it on board cards, completion toasts and `opencode_sessions`; a hardcoded
 * title makes every delegated session look identical (the "19 sessions, half of
 * them `dsh delegate`" report). Take the first non-empty line, drop Markdown
 * noise (headings, bullets, quotes, fences, emphasis) and bound the length so
 * the title still reads as a title. `fallback` is returned when nothing is
 * usable (empty/non-string task); pass `''` to let the caller compose its own.
 */
function bound(title, maxLength) {
  if (title.length > maxLength) return title.slice(0, Math.max(1, maxLength)).trimEnd() + '…'
  return title
}

/**
 * Normalize a caller-supplied session title: one line, collapsed whitespace,
 * bounded. An explicit `title=` used to go to OpenCode verbatim, so a multi-line
 * or unbounded string could land in its session list; the derived titles were
 * already bounded, and both should obey the same rule.
 */
export function normalizeSessionTitle(raw, options) {
  const maxLength = options !== undefined && typeof options.maxLength === 'number' && options.maxLength > 8
    ? Math.floor(options.maxLength)
    : 120
  if (typeof raw !== 'string') return ''
  // Control characters (including newlines and tabs) collapse with other
  // whitespace; the result must stay a single readable line.
  const text = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (text === '') return ''
  return bound(text, maxLength)
}

export function titleFromTask(task, options) {
  const maxLength = options !== undefined && typeof options.maxLength === 'number' && options.maxLength > 8
    ? Math.floor(options.maxLength)
    : 48
  const fallback = options !== undefined && typeof options.fallback === 'string' ? options.fallback : 'task'
  if (typeof task !== 'string' || task === '') return fallback
  let picked = ''
  let inFence = false
  for (const raw of task.split(/\r?\n/)) {
    let line = raw.trim()
    if (line.startsWith('```') || line.startsWith('~~~')) { inFence = !inFence; continue }
    if (inFence) continue
    line = line.replace(/^#{1,6}\s+/, '')
    line = line.replace(/^>\s*/, '')
    line = line.replace(/^[-*+]\s+/, '')
    line = line.replace(/^\[[ xX]\]\s*/, '')
    line = line.replace(/^\d+[.)]\s+/, '')
    line = line.replace(/`([^`]*)`/g, '$1')
    line = line.replace(/\*\*([^*]+)\*\*/g, '$1')
    line = line.replace(/__([^_]+)__/g, '$1')
    line = line.replace(/\s+/g, ' ').trim()
    // A marker-only line ("#", "1)", "---") must not become the title; require
    // at least one letter (Unicode-aware, so CJK tasks work).
    if (line !== '' && /\p{L}/u.test(line)) { picked = line; break }
  }
  if (picked === '') return fallback
  return bound(picked, maxLength)
}

/** v2 `Model.Ref`: `{id, providerID}` (note `id`, not `modelID`). */
export function modelRef(model) {
  if (model === null || typeof model !== 'object') return undefined
  const id = typeof model.id === 'string' ? model.id : (typeof model.modelID === 'string' ? model.modelID : undefined)
  if (id === undefined || typeof model.providerID !== 'string') return undefined
  const ref = { id: id, providerID: model.providerID }
  if (typeof model.variant === 'string' && model.variant !== '') ref.variant = model.variant
  return ref
}

/**
 * Read the session's current agent/model. Two callers:
 *
 * - `prepareTurn`, to roll back a half-applied switch;
 * - the `opencode_prompt` tool, to check a continuation that does not pass
 *   `model=` against the allowlist (a human may have re-pinned the session).
 *
 * Best effort: a transient read failure must not block the turn — it only
 * removes the ability to restore the previous selection, and the continuation
 * check treats "unreadable" as "nothing to object to" (an absent observation is
 * not evidence of a violation). `unreadable: true` is what tells the two apart:
 * a session that reports no model at all is a different fact from a failed read.
 */
export function readSessionSelection(server, sessionId) {
  return ocCall(server, function (client, requestOptions) {
    return client.session.get({ sessionID: sessionId }, requestOptions)
  }, 8000).then(function (session) {
    if (session === null || typeof session !== 'object') return { unreadable: true }
    return {
      agent: typeof session.agent === 'string' && session.agent !== '' ? session.agent : undefined,
      model: modelRef(session.model),
    }
  }, function () { return { unreadable: true } })
}

/**
 * A turn that does not pass `model=` runs on the session's current model; with
 * an allowlist in force that model must still be allowed, because a human may
 * have re-pinned the session in OpenCode's UI. Reading is best effort: an
 * unreadable session or one that reports no model lets the turn proceed (see
 * `readSessionSelection`), so a flaky read cannot block every prompt.
 */
function checkSessionModel(server, sessionId, options) {
  // Only an explicit model skips the read; a caller that passes no options at all
  // means "send on the session's current model", which is exactly what to check.
  if (options !== undefined && options.model !== undefined) return Promise.resolve()
  if (!hasModelAllowlist(server)) return Promise.resolve()
  return readSessionSelection(server, sessionId).then(function (current) {
    if (current.unreadable === true || current.model === undefined) return
    const violation = modelViolation(server, current.model)
    if (violation === undefined) return
    const error = new Error('session ' + sessionId + ' is pinned to a model outside the allowlist: ' + violation + ' — pass an allowed model= to switch it')
    error.code = MODEL_NOT_ALLOWED
    throw error
  })
}

function switchAgent(server, sessionId, agentId) {
  return ocCall(server, function (client, requestOptions) {
    return client.session.switchAgent({ sessionID: sessionId, agent: agentId }, requestOptions)
  }, 10000)
}

function switchModel(server, sessionId, ref) {
  return ocCall(server, function (client, requestOptions) {
    return client.session.switchModel({ sessionID: sessionId, model: ref }, requestOptions)
  }, 10000)
}

/**
 * Apply per-turn agent/model on v2. OpenCode 2 keeps them as session state
 * (`POST /session/{id}/agent`, `POST /session/{id}/model`) instead of reading
 * them from the prompt body; the setting persists for later turns.
 *
 * Both fields used to be switched in requested order with no rollback, so
 * "agent switched, model rejected" left the session on a half-applied
 * configuration for the prompt that followed. The policy now is:
 *
 * - validate locally first (`modelRef`, `resolveAgentId`) so a malformed value
 *   fails before any remote write;
 * - apply the **agent first**, the model second. `switchModel`'s validation is
 *   not documented as "independent of the current agent", so a model that is
 *   legal only for the requested agent must not be applied while the old agent
 *   is still selected (model-first made that combination fail early);
 * - if the model switch fails after the agent was switched, restore the
 *   previous agent best-effort before rethrowing. When the previous selection
 *   could not be read, the original error still wins and the limitation is
 *   reported by the caller. The rollback is deliberately best-effort: a failed
 *   rollback write is swallowed and the **original** error is rethrown, because
 *   that is the failure the caller can act on (a restore failure would only
 *   mask it). There is no logger at this layer; the half-applied state is
 *   visible to the next `session.get` / board row.
 */
export function prepareTurn(server, sessionId, options) {
  const agent = options !== undefined && typeof options.agent === 'string' && options.agent !== '' ? options.agent : undefined
  const model = options !== undefined && options.model !== undefined ? options.model : undefined
  let modelRefValue
  if (model !== undefined) {
    modelRefValue = modelRef(model)
    if (modelRefValue === undefined) {
      return Promise.reject(new Error('opencode: model must be a providerID/modelID reference'))
    }
    // Policy check before *any* remote write: the agent is switched first (so a
    // failing model switch can roll it back), and rejecting after that switch
    // would leave the session on a half-applied selection.
    const violation = modelViolation(server, model)
    if (violation !== undefined) {
      const error = new Error(violation)
      error.code = MODEL_NOT_ALLOWED
      return Promise.reject(error)
    }
  }
  if (agent === undefined && modelRefValue === undefined) return Promise.resolve()
  return Promise.all([
    agent === undefined ? Promise.resolve(undefined) : resolveAgentId(server, agent),
    // Only needed for the rollback path; one extra read only when both fields
    // are being switched.
    agent !== undefined && modelRefValue !== undefined ? readSessionSelection(server, sessionId) : Promise.resolve({}),
  ]).then(function (resolved) {
    const agentId = resolved[0]
    const previous = resolved[1]
    const switchModelOnly = function () {
      return modelRefValue === undefined ? Promise.resolve() : switchModel(server, sessionId, modelRefValue)
    }
    if (agentId === undefined) return switchModelOnly()
    return switchAgent(server, sessionId, agentId).then(function () {
      if (modelRefValue === undefined) return undefined
      return switchModel(server, sessionId, modelRefValue).catch(function (error) {
        // Agent went through but the model did not: restore the old agent so the
        // next prompt does not run on a half-applied selection, then rethrow.
        if (previous.agent === undefined) throw error
        return switchAgent(server, sessionId, previous.agent).then(function () { throw error }, function () { throw error })
      })
    })
  })
}

/**
 * Reuse an existing session id or create one (title = session title).
 * v2 creation carries the directory in the body (`location.directory`) — query
 * and header scoping are ignored by the server there.
 */
export function ensureSession(server, options) {
  if (typeof options.sessionId === 'string' && options.sessionId !== '') return Promise.resolve(options.sessionId)
  const title = typeof options.title === 'string' && options.title !== '' ? options.title : 'dsh'
  const directory = typeof options.directory === 'string' && options.directory !== '' ? options.directory : server.directory
  const agent = typeof options.agent === 'string' && options.agent !== '' ? options.agent : server.agent
  const model = options.model !== undefined ? options.model : server.model
  // Same policy as prepareTurn, enforced before `session.create`: a disallowed
  // (or omitted) model must not create a remote session at all.
  const violation = modelViolation(server, model)
  if (violation !== undefined) {
    // The caller did not pass this ref when it came from `servers[].model`: say so.
    const error = new Error(options.model === undefined && server.model !== undefined ? 'the server default is not allowed: ' + violation : violation)
    error.code = MODEL_NOT_ALLOWED
    return Promise.reject(error)
  }
  return resolveAgentId(server, agent).then(function (agentId) {
    const input = { title: title }
    if (typeof directory === 'string' && directory !== '') input.location = { directory: directory }
    if (typeof agentId === 'string' && agentId !== '') input.agent = agentId
    const ref = modelRef(model)
    if (ref !== undefined) input.model = ref
    return ocCall(server, function (client, requestOptions) {
      return client.session.create(input, requestOptions)
    }, 20000)
  }).then(function (created) {
    if (created === undefined || created === null || typeof created !== 'object' || typeof created.id !== 'string') {
      throw new Error(options.errorPrefix === undefined ? 'opencode: cannot create a session on ' + server.id : options.errorPrefix)
    }
    return created.id
  })
}

/**
 * Composite key for the active-run table. Session ids are only unique per
 * remote, so the table must be keyed by `server.id\0session` (the same shape as
 * the wait lock): two servers may legitimately have a session with the same id,
 * and a shared session-id-only key let the later run overwrite the earlier one,
 * making `interactions` look up the wrong remote's directory/agent.
 */
export function runKey(server, sessionId) {
  const serverId = server !== null && server !== undefined && typeof server.id === 'string' ? server.id : String(server === undefined ? '' : server)
  return serverId + '\u0000' + String(sessionId)
}

/**
 * Register one run in the interaction bridge (approvals/questions) and the
 * active-run table. Returns an idempotent stop() that removes the tracking.
 *
 * One live run per session: the ledger books a run as the usage delta of its
 * session between attach and settle, so two overlapping runs on the same
 * session would each claim the whole delta and double-count cost/tokens. A
 * second `trackRun` for an already-tracked session is therefore rejected with a
 * readable error instead of silently overwriting the first entry (which also
 * used to lose the first run's interaction routing). Delegation creates a fresh
 * session per run, so this is a guard, not a normal path.
 */
export function trackRun(server, sessionId, options) {
  const activeRuns = options.activeRuns
  const watchInteractions = options.watchInteractions
  const directory = options.directory
  // The guard is scoped by server, like the wait lock (`server.id\0session`):
  // session ids are only unique per remote, and a second server legitimately
  // having a session with the same id must not be rejected. The shared map is
  // still keyed by session id because the interaction bridge looks runs up by
  // the id carried on SSE events; a cross-server id collision therefore keeps
  // only the newest entry (rare; the guard is about not rejecting it).
  const key = runKey(server, sessionId)
  const existing = activeRuns instanceof Map ? activeRuns.get(key) : undefined
  if (existing !== undefined) {
    const error = new Error('opencode: session ' + sessionId + ' already has a run in flight; overlapping runs on one session cannot be accounted separately (wait for the first run to settle)')
    error.code = 'opencode.session_busy'
    throw error
  }
  const entry = {
    serverId: server.id,
    directory: directory,
    agent: options.agent,
    signal: options.signal,
  }
  if (activeRuns instanceof Map) activeRuns.set(key, entry)
  const stopWatching = typeof watchInteractions === 'function' ? watchInteractions(server, sessionId, directory) : function () {}
  let stopped = false
  return function stop() {
    if (stopped) return
    stopped = true
    try { stopWatching() } catch (error) {}
    // Only remove our own entry: a cross-server same-id run registered after us
    // must not be untracked by our settle.
    if (activeRuns instanceof Map && activeRuns.get(key) === entry) activeRuns.delete(key)
    invalidateSnapshot(server)
  }
}

/** The spawning agent's session id, when the host exposes one. */
export function parentSessionId(agent) {
  if (agent === null || typeof agent !== 'object') return undefined
  if (typeof agent.sessionId === 'string' && agent.sessionId !== '') return agent.sessionId
  if (typeof agent.id === 'string' && agent.id !== '') return agent.id
  return undefined
}

/**
 * Send one message to an existing remote session.
 * wait=false (default) returns as soon as the server accepts it (v1
 * `prompt_async`, v2 `prompt`), which lets the caller come back later — the
 * remote session stays continuable.
 * wait=true waits for that turn to finish via execution/idle events + polling.
 */
export function sendSessionMessage(server, sessionId, body, options) {
  const directory = options === undefined ? undefined : options.directory
  const wait = options !== undefined && options.wait === true
  // Agent/model switching is part of the turn: a failed switch used to be
  // swallowed here, so the prompt ran with the old remote configuration and
  // still reported success (issue #98 B7). Let the failure reject.
  function switchThenSend() {
    return checkSessionModel(server, sessionId, options).then(function () { return prepareTurn(server, sessionId, options) }).then(function () {
      if (wait !== true) {
        return ocCall(server, function (client, requestOptions) {
          return client.session.prompt(Object.assign({ sessionID: sessionId }, body), requestOptions)
        }, 20000).then(function (accepted) {
          const result = { waited: false, sessionId: sessionId, status: 200, accepted: true }
          // OpenCode 2.4 answers `SessionInboxUser`: the message it appended to
          // the session's inbox. Surfacing that id lets the caller manage the
          // message it just sent (`opencode_inbox(action=cancel|steer|queue)`)
          // without a second list round-trip. Older builds / non-inbox paths
          // simply have no id — that is not an error, just a missing field.
          const inbox = accepted !== null && typeof accepted === 'object' ? accepted : {}
          if (typeof inbox.id === 'string' && inbox.id !== '') {
            result.inboxId = inbox.id
            if (inbox.delivery === 'steer' || inbox.delivery === 'queue') result.delivery = inbox.delivery
          }
          return result
        })
      }
      // The lock is already held by the caller (below): the agent/model switch
      // above must not run for a second concurrent wait. This is why the lock is
      // taken *before* prepareTurn, not inside asyncPrompt: a rejected second
      // `wait=true` used to switch (and even roll back) the session's
      // agent/model before being refused.
      const waitOptions = { lock: false }
      // `delegate.waitMs` (0 = no deadline) reaches the awaited turn from the
      // plugin options; omitted, `asyncPrompt` keeps its 15-minute default.
      if (options !== undefined && typeof options.waitMs === 'number') waitOptions.waitMs = options.waitMs
      return asyncPrompt(server, sessionId, body, directory, options === undefined ? undefined : options.signal, options === undefined ? undefined : options.subscribeIdle, waitOptions).then(function (outcome) {
        return { waited: true, sessionId: sessionId, text: outcome.text, structured: outcome.structured }
      }, function (error) {
        if (error !== null && typeof error === 'object' && error.name === 'OpenCodeError') throw new Error(promptFailureMessage(error, server, directory))
        throw error
      })
    })
  }
  // Fire-and-forget turn: no wait lock is needed, but the agent/model switch
  // stays part of the accepted turn.
  if (wait !== true) return switchThenSend()
  // Lock before *any* remote side effect of this turn (including prepareTurn's
  // switchAgent/switchModel and its rollback write).
  return withWaitLock(server, sessionId, switchThenSend)
}

/** Best-effort remote abort for one session. */
export function abortRemote(server, sessionId) {
  return ocCall(server, function (client, requestOptions) {
    return client.session.interrupt({ sessionID: sessionId }, requestOptions)
  }, 5000).catch(function () {})
}

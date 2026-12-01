/** Native dsh subagent provider backed by one OpenCode server. */
import { buildPrompt, asyncPrompt, promptFailureMessage } from './delegate.js'
import { ensureSession, trackRun, abortRemote, titleFromTask, normalizeSessionTitle, parentSessionId } from './session-run.js'
import { markSessionViewed } from './sessions.js'
import { ocCall } from './oc-client.js'
import { invalidateSnapshot } from './snapshot.js'
import { modelLabel, parseModel } from './config.js'
import { createRouter } from './routing.js'
import { parseStructured } from './structured.js'
import { snapshotUsage } from './run-usage.js'
import { sessionLinkLine } from './links.js'

export function mapDirectory(pathMap, server, cwd) {
  if (typeof cwd === 'string' && cwd !== '') {
    for (const rule of pathMap) {
      if (cwd === rule.from) return rule.to === '' ? '/' : rule.to
      if (cwd.startsWith(rule.from + '/')) {
        const suffix = cwd.slice(rule.from.length)
        return rule.to === '' ? suffix : rule.to + suffix
      }
    }
    return cwd
  }
  return typeof server.directory === 'string' && server.directory !== '' ? server.directory : undefined
}

/**
 * Decide what one finished turn means when a schema was requested: either the
 * validated value, or the failure the parent must see (a promised schema that
 * the answer does not satisfy is an error, never "here is some prose").
 * `validate` is dsh's `validateJsonSchemaValue` when the host provides it.
 */
export function applyOutputSchema(text, schema, validate, assertSupported) {
  const structured = parseStructured(text, schema, validate, assertSupported)
  return structured === undefined
    ? { error: 'opencode: structured output did not match the requested schema' }
    : { structured: structured }
}

/**
 * Bounded diagnostic for an abnormal turn. `max-tokens`/`refusal` name the
 * finish reason; a remote `error` carries the real failure (name/message/data),
 * which dsh shows in the completion notice — dropping it left the parent with a
 * bare "failed" and no reason to retry with.
 */
export function turnDiagnostic(outcome, stopReason) {
  if (stopReason !== 'max-tokens' && stopReason !== 'refusal' && stopReason !== 'error') return undefined
  if (stopReason === 'error' && outcome !== null && typeof outcome === 'object' && outcome.error !== undefined) {
    let detail
    try { detail = JSON.stringify(outcome.error) } catch (error) { detail = String(outcome.error) }
    return ('opencode: remote turn ended with error ' + String(detail)).slice(0, 4096)
  }
  return 'opencode: the remote turn ended with finish=' + String(outcome !== null && typeof outcome === 'object' ? outcome.finish : undefined)
}

/** Flatten dsh ContentBlock[] into the text the remote agent receives. */
export function promptText(prompt) {
  if (!Array.isArray(prompt)) return ''
  const parts = []
  for (const block of prompt) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Clip a composed title so a routing suffix always survives. Shared by
 * `sessionTitle` (derived title) and an explicit `title=` selection, so the
 * 120-char bound only lives in one place.
 */
function clipTitle(base, suffix) {
  const suffixText = typeof suffix === 'string' ? suffix : ''
  const room = Math.max(8, 120 - suffixText.length)
  const clipped = base.length > room ? base.slice(0, Math.max(1, room - 1)).trimEnd() + '…' : base
  return clipped + suffixText
}

/**
 * Compose the remote session title for one provider run. The label identifies
 * the tool row; the prompt excerpt distinguishes repeated children of the same
 * row (otherwise every title is `dsh subagent: general-purpose`). Skip the
 * excerpt when the label already carries it, and keep the whole title bounded.
 */
export function sessionTitle(label, task, suffix) {
  const suffixText = typeof suffix === 'string' ? suffix : ''
  const cleanLabel = normalizeSessionTitle(label, { maxLength: 60 }) || 'dsh subagent'
  const prefix = 'dsh subagent: ' + cleanLabel
  const excerpt = titleFromTask(task, { fallback: '', maxLength: 56 })
  // Both sides are clipped with a trailing ellipsis, so a raw `indexOf` never
  // matches when the two cuts land on different characters (the label keeps 60,
  // the excerpt 56): the same long task then shows up twice in the title.
  // Compare the un-clipped cores so a shared prefix still counts as "already
  // named by the label".
  const labelCore = cleanLabel.replace(/…$/, '').trim()
  const excerptCore = excerpt.replace(/…$/, '').trim()
  const extra = excerptCore !== '' && labelCore.indexOf(excerptCore) < 0 && excerptCore.indexOf(labelCore) < 0
  const body = prefix + (extra ? ' · ' + excerpt : '')
  // Clip the body, never the suffix: routing appends ` @server-id` there and it
  // is how a failover child is attributed.
  return clipTitle(body, suffixText)
}

/**
 * Content blocks a completed external child contributes to the parent notice.
 * The answer itself first; then (when enabled) one provenance line with the
 * remote session id and its web-UI link, so the user can open the session from
 * the completion notice — the dsh subagent list disables external rows.
 */
export function sessionOutputBlocks(server, sessionId, text, linkEnabled) {
  const blocks = []
  if (typeof text === 'string' && text !== '') blocks.push({ type: 'text', text: text })
  if (linkEnabled === true) {
    const line = sessionLinkLine(server, sessionId)
    if (line !== '') blocks.push({ type: 'text', text: line })
  }
  return blocks
}

/**
 * Map one completed OpenCode turn onto dsh's `SubagentResult.stopReason`.
 * OpenCode's `finish` is `stop | length | tool-calls | content-filter | error |
 * unknown` on v2 (adapter-specific on v1); dsh can name `max-tokens` and
 * `refusal`, which gives the parent an accurate settlement line ("ran out of
 * room" / "declined the task") instead of a generic success/failure.
 */
export function stopReasonFor(outcome, aborted) {
  if (aborted === true) return 'aborted'
  const value = outcome !== null && typeof outcome === 'object' ? outcome : {}
  if (value.finish === 'length') return 'max-tokens'
  if (value.finish === 'content-filter') return 'refusal'
  if (value.finish === 'error') return 'error'
  if (value.error !== undefined && value.error !== null) return 'error'
  return 'completed'
}

/**
 * The finished run's own idle transition (`session.time.idle`).
 *
 * OpenCode's `session.view` marks **the idle transition the viewer observed** as
 * viewed: the body must carry that transition's exact timestamp. A wall-clock
 * `Date.now()` is silently accepted with 204 and marks nothing on OpenCode
 * 2.4.2 (verified against a live server: the first view with `Date.now()` left
 * `time.viewed` absent, the same call with `time.idle` set it). So the provider
 * reads the session once and uses its `time.idle` — the value its own board
 * derives `viewedAt >= idleAt` from. A failed read means no marker (never a
 * guessed timestamp; guessing is what the old `Date.now()` call did).
 */
export function readIdleTransition(server, sessionId) {
  return ocCall(server, function (client, requestOptions) {
    return client.session.get({ sessionID: sessionId }, requestOptions)
  }, 8000).then(function (session) {
    const time = session !== null && typeof session === 'object' && session.time !== null && typeof session.time === 'object' ? session.time : undefined
    if (time === undefined || typeof time.idle !== 'number' || !Number.isFinite(time.idle) || time.idle <= 0) return undefined
    return time.idle
  })
}

/**
 * Clear OpenCode's unread marker for one **completed** async delegation run and
 * drop the cached session listing so the board can observe the new read state.
 *
 * dsh consuming the result is what "looked at" means for a delegated run, so the
 * provider pushes OpenCode's own read marker (`POST /session/{id}/view`, the
 * same call its UI makes) instead of leaving every async delegation in the
 * board's "finished, not looked at" section. Failures deliberately keep the
 * marker untouched: an errored / aborted / `max-tokens` / `refusal` run is
 * exactly what that section exists to surface.
 *
 * Fire-and-forget by design — dsh is already consuming the result, so a failed
 * marker write must never delay, change or reject the run. The snapshot is
 * invalidated only after the write settles (success or failure): the board's
 * 10 s listing cache would otherwise keep serving the pre-view `time.viewed`
 * and show the run unread anyway. `server.autoSeenDelegations: false` opts out.
 */
export function markDelegationSeen(server, sessionId, stopReason) {
  if (stopReason !== 'completed') return
  if (server === null || typeof server !== 'object' || server.autoSeenDelegations === false) return
  // Never let the background chain reject: an unhandled rejection here could
  // surface as a host-level crash after the run was already settled.
  const refresh = function () { try { invalidateSnapshot(server) } catch (error) {} }
  try {
    Promise.resolve(readIdleTransition(server, sessionId)).then(function (idle) {
      if (idle === undefined) return undefined
      return markSessionViewed(server, sessionId, idle)
    }).catch(function () {}).then(refresh).catch(function () {})
  } catch (error) {
    refresh()
  }
}

/**
 * External subagent backend over one OpenCode server.
 * Implements the dsh out-of-process seam: start(request) -> { id, result, dispose },
 * result resolves (never rejects) to { output, stopReason, diagnostic? }.
 */
export function createProvider(server, options) {
  const pathMap = options.pathMap
  const watchInteractions = options.watchInteractions
  const activeRuns = options.activeRuns
  const subscribeIdle = options.subscribeIdle
  const ledger = options.ledger
  const validateJsonSchema = options.validateJsonSchema
  const assertJsonSchema = options.assertJsonSchema
  const titleSuffix = typeof options.titleSuffix === 'string' ? options.titleSuffix : ''
  // Provenance line in the completion notice (server + session + web link);
  // external children have no clickable row in the dsh subagent list.
  const sessionLink = options.sessionLink !== false

  function startRun(request) {
    const controller = new AbortController()
    const parentSignal = request.signal
    const onAbort = function () { controller.abort() }
    if (parentSignal !== undefined && parentSignal !== null) {
      if (parentSignal.aborted) controller.abort()
      else parentSignal.addEventListener('abort', onAbort, { once: true })
    }
    const label = typeof request.label === 'string' && request.label !== '' ? request.label : 'dsh subagent'
    const directory = mapDirectory(pathMap, server, request.cwd)
    const task = promptText(request.prompt) || '(empty task)'
    // Remote OpenCode selection for this child. `opencodeSelection` is the extra
    // spec field `lib/activation.js` adds (plugin-namespaced, so a future dsh
    // spec field cannot collide); dsh forwards unknown spec fields to
    // provider.start(), so it arrives here as-is (guarded: a seam that strips it
    // just means "server defaults").
    const selection = request.opencodeSelection !== null && typeof request.opencodeSelection === 'object' ? request.opencodeSelection : {}
    const selectedAgent = typeof selection.agent === 'string' && selection.agent !== '' ? selection.agent : undefined
    const selectedModel = typeof selection.model === 'string' && selection.model !== '' ? parseModel(selection.model) : undefined
    const explicitTitle = normalizeSessionTitle(selection.title, { maxLength: 120 })
    // An explicit title still carries the routing attribution suffix: the
    // provider is a shared surface (`opencode-auto` appends ` @server`), and
    // dropping it would misattribute a failover child.
    const composeTitle = function (base) { return clipTitle(base, titleSuffix) }
    // `outputSchema` is advertised only because it is honoured: the instruction
    // is appended to the task and the answer is validated locally (OpenCode's
    // own `format=` is broken upstream).
    const schema = request.outputSchema !== null && typeof request.outputSchema === 'object' ? request.outputSchema : undefined
    const instruction = schema === undefined ? '' : '\n\nReturn ONLY a JSON object (no prose, no code fences) matching this JSON schema:\n' + JSON.stringify(schema)
    const row = ledger === undefined || ledger === null ? null : ledger.begin({
      kind: 'subagent',
      server: server.id,
      task: task,
      label: label,
      directory: directory,
      model: selectedModel !== undefined ? modelLabel(selectedModel) : (server.model === undefined ? undefined : modelLabel(server.model)),
      parent: parentSessionId(request.parent),
    })
    const detach = function () {
      if (parentSignal !== undefined && parentSignal !== null) parentSignal.removeEventListener('abort', onAbort)
    }
    return ensureSession(server, {
      // dsh's `label` is a short task label, but tool rows can pass the same
      // label for every child; append a prompt excerpt (unless it is already
      // contained in the label) so a batch of children is distinguishable in
      // OpenCode's session list and on the board.
      title: explicitTitle !== '' ? composeTitle(explicitTitle) : sessionTitle(label, task, titleSuffix),
      directory: directory,
      agent: selectedAgent,
      model: selectedModel,
      errorPrefix: 'opencode provider ' + server.id + ': cannot create a session in ' + (directory === undefined ? 'the server default directory' : directory),
    }).then(function (sessionId) {
      if (row !== null) ledger.attach(row, sessionId, snapshotUsage(server, sessionId))
      // The parent Agent is required for approval cards / user questions to reach
      // the right dsh agent; without it the interaction bridge falls back to allow/reject.
      //
      // The duplicate-run guard runs here, at the first point the session id
      // exists. It cannot run before `ensureSession` in this provider because
      // every run creates a *fresh* session (the id is only known afterwards);
      // the guard is therefore a defensive check, and the real "no remote side
      // effect before the lock" guarantee lives in `sendSessionMessage`, which
      // takes the wait lock before its `prepareTurn` writes.
      const stopTracking = trackRun(server, sessionId, {
        directory: directory,
        agent: request.parent,
        signal: controller.signal,
        watchInteractions: watchInteractions,
        activeRuns: activeRuns,
      })
      const settle = function (result, failure) {
        if (row !== null) ledger.finish(row, { stopReason: result.stopReason, error: failure === undefined ? result.diagnostic : failure, usage: sessionId === undefined ? undefined : snapshotUsage(server, sessionId) })
        stopTracking()
        detach()
        // dsh is about to consume this result: a completed run has been "looked
        // at", so clear the remote unread marker (failures stay unseen). The
        // wait itself is told `markViewed: false` — this is the one place that
        // knows the final stopReason (schema mismatch, abort, remote error) and
        // can also refresh the board snapshot.
        markDelegationSeen(server, sessionId, result !== null && typeof result === 'object' ? result.stopReason : undefined)
        return result
      }
      const result = buildPrompt(server, task + instruction).then(function (body) {
        // `markViewed: false`: `settle()` below owns the read-marker write so a
        // failed/aborted run is not marked read and the board is refreshed.
        return asyncPrompt(server, sessionId, body, directory, controller.signal, subscribeIdle, { markViewed: false })
      }).then(function (outcome) {
        const text = typeof outcome.text === 'string' ? outcome.text : ''
        const result = { output: sessionOutputBlocks(server, sessionId, text, sessionLink), stopReason: stopReasonFor(outcome, controller.signal.aborted) }
        if (schema !== undefined && result.stopReason === 'completed') {
          // A schema was promised, so an unsatisfied answer is a failure the
          // parent can see and retry — not a silent "here is some prose".
          const checked = applyOutputSchema(text, schema, validateJsonSchema, assertJsonSchema)
          if (checked.error !== undefined) return settle({ output: result.output, stopReason: 'error', diagnostic: checked.error })
          result.structured = checked.structured
        }
        // max-tokens / refusal / error are abnormal endings; keep one bounded
        // diagnostic line so the parent can see why.
        const diagnostic = turnDiagnostic(outcome, result.stopReason)
        if (diagnostic !== undefined) result.diagnostic = diagnostic
        // Keep the remote error identity in the ledger (`errorName`/`errorCode`)
        // for non-thrown failures too, not just a formatted string.
        return settle(result, result.stopReason === 'error' ? outcome.error : undefined)
      }, function (error) {
        const message = promptFailureMessage(error, server, directory)
        if (controller.signal.aborted || message.indexOf('aborted') >= 0) {
          abortRemote(server, sessionId)
          return settle({ output: [], stopReason: 'aborted' })
        }
        const diagnostic = message.length > 4096 ? message.slice(0, 4096) : message
        if (row !== null) ledger.finish(row, { stopReason: 'error', error: error, usage: snapshotUsage(server, sessionId) })
        return settle({ output: [], stopReason: 'error', diagnostic: diagnostic }, error)
      })
      let disposal
      return {
        id: sessionId,
        result: result,
        dispose: function () {
          if (disposal !== undefined) return disposal
          controller.abort()
          disposal = abortRemote(server, sessionId).then(function () { return result }).catch(function () {})
          return disposal
        },
      }
    }).catch(function (error) {
      detach()
      // A start rejected by the duplicate-run guard never became a run: drop the
      // provisional row instead of recording a misleading failure. (The remote
      // session created just before the guard cannot be deleted — OpenCode 2
      // exposes no session-delete endpoint — so only the ledger is clean.)
      if (error !== null && typeof error === 'object' && error.code === 'opencode.session_busy') {
        if (row !== null && typeof ledger.discard === 'function') ledger.discard(row)
        throw error
      }
      // A start that never got a session (transport, 401, no directory) still
      // belongs in the ledger: "it never ran" is exactly what the user asks first.
      if (row !== null) ledger.finish(row, { stopReason: 'error', error: error })
      throw error
    })
  }

  return {
    name: 'opencode-' + server.id,
    capabilities: { agentOptions: false, agentPreset: false, outputSchema: true, depthLimit: false },
    inheritsParentContext: false,
    start: function (request) { return startRun(request) },
  }
}

/**
 * Aggregated provider that routes each subagent start across `servers`
 * (`opencode-auto`). dsh binds a tool row to one provider, so automatic
 * per-call server choice has to live inside a provider; this one asks
 * `lib/routing.js` for ordered candidates and falls back to the next server
 * when a start fails before the run is published (transport/5xx/timeout).
 *
 * Options: everything `createProvider` accepts, plus
 * `routing` (normalized config), `mapCwd(server, cwd)` and `logger`.
 */
export function createRoutedProvider(servers, options) {
  const opts = options === undefined || options === null ? {} : options
  const routing = opts.routing !== undefined && opts.routing !== null ? opts.routing : {}
  const router = createRouter(servers, {
    policies: routing.policies,
    sticky: routing.sticky,
    stickyTtlMs: routing.stickyTtlMs,
    mapCwd: opts.mapCwd,
    statusCount: opts.statusCount,
  })
  const failover = routing.failover !== false
  const logger = opts.logger
  const makeProvider = typeof opts.makeProvider === 'function' ? opts.makeProvider : createProvider
  const perServer = new Map()
  for (const server of servers) {
    perServer.set(server.id, makeProvider(server, Object.assign({}, opts, { titleSuffix: ' @' + server.id })))
  }
  function note(message) {
    if (logger !== undefined && typeof logger.info === 'function') {
      try { logger.info('opencode-auto: ' + message) } catch (error) {}
    }
  }
  return {
    name: routing.providerName !== undefined && routing.providerName !== '' ? routing.providerName : 'opencode-auto',
    // Same honest advertisement as the per-server providers (P1 stopReason only).
    capabilities: { agentOptions: false, agentPreset: false, outputSchema: true, depthLimit: false },
    inheritsParentContext: false,
    async start(request) {
      const candidates = await router.order(request)
      let lastError
      for (const server of candidates) {
        const provider = perServer.get(server.id)
        if (provider === undefined) continue
        try {
          const run = await provider.start(request)
          router.report(server, request)
          note('routed ' + (typeof request.label === 'string' ? request.label : '(unlabelled)') + ' -> ' + server.id + ' (' + run.id + ')')
          return run
        } catch (error) {
          lastError = error
          note('start failed on ' + server.id + ': ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error))
          if (!failover) throw error
        }
      }
      throw lastError !== undefined ? lastError : new Error('opencode: no server available to start a subagent')
    },
    /** Candidate order for one request (exposed for diagnostics/tests). */
    route: function (request) { return router.order(request) },
    servers: servers.map(function (server) { return server.id }),
  }
}

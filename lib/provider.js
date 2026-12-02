/** Native dsh subagent provider backed by one OpenCode server. */
import { buildPrompt, asyncPrompt, promptFailureMessage, isNormalFinish, normalizeFinish } from './delegate.js'
import { ensureSession, trackRun, abortRemote, titleFromTask, normalizeSessionTitle, parentSessionId } from './session-run.js'
import { markSessionSeen, isValidIdleWatermark } from './sessions.js'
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
 *
 * `finish: 'unreadable'` (see `lib/delegate.js` `unreadableAssistant`) means the
 * turn settled but its assistant message could not be fetched: that is a local
 * transport/read failure, not "the remote turn ended abnormally", so it gets its
 * own prefix instead of a misleading `finish=unreadable`.
 */
export function turnDiagnostic(outcome, stopReason) {
  if (outcome !== null && typeof outcome === 'object' && outcome.unreadable === true) {
    const failure = outcome.error !== null && typeof outcome.error === 'object' ? outcome.error : {}
    const message = typeof failure.message === 'string' && failure.message !== '' ? failure.message : 'the assistant message could not be read'
    return ('opencode: assistant unreadable: ' + message).slice(0, 4096)
  }
  if (stopReason !== 'max-tokens' && stopReason !== 'refusal' && stopReason !== 'error') return undefined
  if (stopReason === 'error' && outcome !== null && typeof outcome === 'object' && outcome.error !== undefined) {
    let detail
    try { detail = JSON.stringify(outcome.error) } catch (error) { detail = String(outcome.error) }
    return ('opencode: remote turn ended with error ' + String(detail)).slice(0, 4096)
  }
  const value = outcome !== null && typeof outcome === 'object' ? outcome : {}
  const finish = normalizeFinish(value.finish, value.rawFinish)
  const shown = finish !== undefined
    ? finish
    : (typeof value.rawFinish === 'string' && value.rawFinish !== '' ? 'raw:' + value.rawFinish : finish)
  return 'opencode: the remote turn ended with finish=' + String(shown)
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
 * OpenCode's `finish` is `stop | length | tool-calls | content-filter | safety |
 * error | unknown` on v2 (adapter-specific on v1); dsh can name `max-tokens` and
 * `refusal`, which gives the parent an accurate settlement line ("ran out of
 * room" / "declined the task") instead of a generic success/failure.
 *
 * `completed` is whitelisted (`lib/delegate.js` `isNormalFinish`), not the
 * default: `safety` and `content-filter` are both intercepted outputs and an
 * unknown/missing finish is not proof of success. Returning `error` for those
 * keeps the read marker off (the run stays in the board's unread section) and
 * surfaces the finish reason through `turnDiagnostic`. A missing `finish` is
 * first normalized from the adapter's `rawFinish` (`end_turn` → `stop`, …) so a
 * successful adapter turn whose canonical field is absent is not misread as a
 * failure.
 */
export function stopReasonFor(outcome, aborted) {
  if (aborted === true) return 'aborted'
  const value = outcome !== null && typeof outcome === 'object' ? outcome : {}
  const finish = normalizeFinish(value.finish, value.rawFinish)
  if (finish === 'length') return 'max-tokens'
  if (finish === 'content-filter' || finish === 'safety') return 'refusal'
  if (finish === 'error') return 'error'
  if (value.error !== undefined && value.error !== null) return 'error'
  return isNormalFinish(finish) ? 'completed' : 'error'
}

/**
 * Clear OpenCode's unread marker for one **completed** async delegation run and
 * drop the cached session listing so the board can observe the new read state.
 *
 * dsh consuming the result is what "looked at" means for a delegated run, so the
 * provider pushes OpenCode's own read marker (`lib/sessions.js`
 * `markSessionSeen`, fed with the idle watermark the wait observed) instead of
 * leaving every async delegation in the board's "finished, not looked at"
 * section. Failures deliberately keep the marker untouched: an errored /
 * aborted / `max-tokens` / `refusal` run is exactly what that section exists to
 * surface.
 *
 * Fire-and-forget by design — dsh is already consuming the result, so a failed
 * marker write must never delay, change or reject the run. `idleWatermark` is
 * this run's observed idle transition (the wait hook's idle message
 * `time.created`); it is pushed as-is, so a turn finishing after the wait lock
 * was released is never marked by reading a newer `time.idle`. The snapshot is
 * invalidated only after the write settles (success or failure): the board's
 * 10 s listing cache would otherwise keep serving the pre-view `time.viewed` and
 * show the run unread anyway. `server.autoSeenDelegations: false` is handled by
 * `markSessionSeen` (skipped, no request, no refresh).
 */
export function markDelegationSeen(server, sessionId, stopReason, idleWatermark) {
  if (stopReason !== 'completed') return
  if (server === null || typeof server !== 'object') return
  // Never let the background chain reject: an unhandled rejection here could
  // surface as a host-level crash after the run was already settled.
  const refresh = function () { try { invalidateSnapshot(server) } catch (error) {} }
  try {
    Promise.resolve(markSessionSeen(server, sessionId, idleWatermark)).then(function (result) {
      // Any skip (opt-out or unobserved) means nothing was written: do not make
      // the board re-fetch a listing that cannot change.
      if (result !== null && typeof result === 'object' && result.skipped !== undefined) return
      refresh()
    }).catch(function () { refresh() })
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
  // Durable identity of plugin-created sessions (lib/delegation-registry.js):
  // the only safe basis for opencode_session_archive, so it is recorded here
  // on both delegation paths (async activation and the routed provider reuse
  // this factory) once the remote session id exists.
  const delegationRegistry = options.delegationRegistry
  const validateJsonSchema = options.validateJsonSchema
  const assertJsonSchema = options.assertJsonSchema
  // Optional local observation registry: a completed run can be dropped from the
  // board's "unread" list on the local half too (same local half the `/seen`
  // route uses), so the card disappears on the next poll instead of waiting for
  // a fetched listing to report the new `time.viewed`.
  const observation = options.observation
  const titleSuffix = typeof options.titleSuffix === 'string' ? options.titleSuffix : ''
  // Provenance line in the completion notice (server + session + web link);
  // external children have no clickable row in the dsh subagent list.
  const sessionLink = options.sessionLink !== false
  // `delegate.waitMs`: how long one awaited turn may take before the plugin
  // stops waiting. `0` = no deadline; undefined keeps `asyncPrompt`'s default.
  const waitMs = typeof options.waitMs === 'number' ? options.waitMs : undefined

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
    // Set once the remote session exists: a settle that arrives after an
    // unexpected throw still has to close the registry row (the session was
    // verifiably created by this plugin, so it stays archivable).
    let createdSessionId = null
    let registrySettled = false
    // Idempotent: settle() closes the row first; the error paths below only
    // close it when settle() never ran (duplicate guard, unexpected throw).
    const settleRegistry = function (stopReason) {
      if (createdSessionId === null || registrySettled) return
      if (delegationRegistry === undefined || delegationRegistry === null || typeof delegationRegistry.recordSettle !== 'function') return
      registrySettled = true
      try { delegationRegistry.recordSettle(server.id, createdSessionId, { stopReason: stopReason }) } catch (error) {}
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
      createdSessionId = sessionId
      if (delegationRegistry !== undefined && delegationRegistry !== null && typeof delegationRegistry.recordStart === 'function') {
        try { delegationRegistry.recordStart({ serverId: server.id, sessionId: sessionId }) } catch (error) {}
      }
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
      // Remote timestamp of the completion the wait observed (idle message
      // `time.created`); the read-marker freshness guard is built on it.
      let observedCompletionAt
      // Set once this run has a final result. dsh disposes a settled activation
      // to release its slot; `dispose()` must then leave the remote turn alone.
      let settled = false
      const settle = function (result, failure) {
        settled = true
        settleRegistry(result !== null && typeof result === 'object' ? result.stopReason : undefined)
        if (row !== null) ledger.finish(row, { stopReason: result.stopReason, error: failure === undefined ? result.diagnostic : failure, usage: sessionId === undefined ? undefined : snapshotUsage(server, sessionId) })
        stopTracking()
        detach()
        // dsh is about to consume this result: a completed run has been "looked
        // at", so clear the remote unread marker (failures stay unseen). The
        // wait itself is told `markViewed: false` — this is the one place that
        // knows the final stopReason (schema mismatch, abort, remote error) and
        // can also refresh the board snapshot.
        // Local half: dsh consumed the result, so stop showing a local reminder
        // even if the remote marker write fails (the next listing is authoritative
        // for the remote half). Opt-out and non-completed runs keep it. Only with
        // a usable idle watermark: without one `markSessionSeen` skips as
        // `unobserved`, so hiding the local card would make it reappear on the
        // next listing — leave that row to the remote marker / polling instead.
        // The predicate is shared with `markSessionSeen` (`isValidIdleWatermark`)
        // so the local and remote halves cannot drift apart; the watermark is
        // handed to `markSeen` as well so a later turn that already advanced the
        // row's `idle` is not cleared by this run's local marker.
        if (result !== null && typeof result === 'object' && result.stopReason === 'completed'
          && isValidIdleWatermark(observedCompletionAt)
          && server.autoSeenDelegations !== false
          && observation !== null && typeof observation === 'object' && typeof observation.markSeen === 'function') {
          try { observation.markSeen(server.id, sessionId, observedCompletionAt) } catch (error) {}
        }
        markDelegationSeen(server, sessionId, result !== null && typeof result === 'object' ? result.stopReason : undefined, observedCompletionAt)
        return result
      }
      const result = buildPrompt(server, task + instruction).then(function (body) {
        // `markViewed: false`: `settle()` below owns the read-marker write so a
        // failed/aborted run is not marked read and the board is refreshed.
        const promptOptions = {
          markViewed: false,
          onObserved: function (at) { observedCompletionAt = at },
        }
        if (waitMs !== undefined) promptOptions.waitMs = waitMs
        return asyncPrompt(server, sessionId, body, directory, controller.signal, subscribeIdle, promptOptions)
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
          // A settled run is not a cancellation. dsh disposes every activation
          // after its result lands, and a timed-out wait is exactly the case
          // where the remote turn is still doing useful work: interrupting it
          // there turned "we stopped waiting" into "we killed the run". Only an
          // unsettled activation (an explicit cancel / parent abort) is stopped.
          if (settled) {
            disposal = Promise.resolve(result)
            return disposal
          }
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
        // The session exists (it was created just before the guard), so the
        // durable registry keeps it — with the outcome it actually had.
        settleRegistry('error')
        throw error
      }
      // A start that never got a session (transport, 401, no directory) still
      // belongs in the ledger: "it never ran" is exactly what the user asks first.
      settleRegistry('error')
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

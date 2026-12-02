/**
 * Prompt construction and completion waiting for delegated OpenCode runs.
 *
 * OpenCode 2: `{text,files}` prompt (agent/model are session-level), completion
 * from `session.execution.*` events, the `/experimental/session/{id}/wait`
 * endpoint and the `idle` message `outcome`.
 */
import { ocCall } from './oc-client.js'
import { markSessionSeen, isAbortMarked, clearAbortMark } from './sessions.js'
import { invalidateSnapshot } from './snapshot.js'
import { WAIT_MS_DEFAULT } from './config.js'

function textPart(text) {
  return { type: 'text', text: text }
}

export function v2PromptBody(server, task, options) {
  const files = options !== undefined && Array.isArray(options.files) ? options.files : []
  const pieces = typeof task === 'string' && task !== '' ? [task] : []
  const attachments = []
  for (const file of files) {
    if (file === null || typeof file !== 'object') continue
    const mime = typeof file.mime === 'string' && file.mime !== '' ? file.mime : 'application/octet-stream'
    const filename = typeof file.filename === 'string' ? file.filename : 'attachment'
    const base64 = typeof file.base64 === 'string' ? file.base64 : ''
    if (base64 === '') continue
    attachments.push({ uri: typeof file.url === 'string' ? file.url : 'data:' + mime + ';base64,' + base64, name: filename })
  }
  // v2 has no text parts: inline small text attachments into the prompt text.
  for (const file of files) {
    if (file === null || typeof file !== 'object') continue
    const mime = typeof file.mime === 'string' && file.mime !== '' ? file.mime : 'application/octet-stream'
    if (!(mime.indexOf('text/') === 0 || mime === 'application/json')) continue
    const base64 = typeof file.base64 === 'string' ? file.base64 : ''
    if (base64 === '') continue
    try {
      const decoded = Buffer.from(base64, 'base64').toString('utf8')
      if (decoded !== '') pieces.push('Attached file ' + (typeof file.filename === 'string' ? file.filename : 'attachment') + ' (' + mime + '):\n\n' + decoded.slice(0, 20000))
    } catch (error) {}
  }
  const body = { text: pieces.join('\n\n') }
  if (attachments.length > 0) body.files = attachments
  // OpenCode 2.4 inbox semantics: `delivery` decides when a message reaches a
  // busy agent (steer = before its next model call, queue = after this work),
  // `resume:false` parks it in the inbox without starting the session.
  const optionsValue = options !== undefined && options !== null ? options : {}
  if (optionsValue.delivery === 'steer' || optionsValue.delivery === 'queue') body.delivery = optionsValue.delivery
  if (typeof optionsValue.resume === 'boolean') body.resume = optionsValue.resume
  return body
}

/** Build the prompt body for the detected API version (async: v2 needs a probe). */
export function buildPrompt(server, task, options) {
  return Promise.resolve(v2PromptBody(server, task, options))
}

/**
 * Finish reasons that unambiguously mean a normally completed remote turn.
 *
 * OpenCode's v2 `finish` is `stop | length | tool-calls | content-filter |
 * safety | error | unknown` (the 2.4.2 SDK types only list `content-filter`,
 * but some adapters report `safety` for the same intercepted-outcome case). A
 * whitelist, deliberately: an unknown, missing or intercepted finish is not
 * proof that dsh consumed a successful answer, and marking it read would hide
 * the remote unread dot for a turn the user never saw. Shared with
 * `lib/provider.js` `stopReasonFor` so the async and synchronous read-marker
 * rules cannot drift apart.
 */
const NORMAL_FINISHES = new Set(['stop', 'tool-calls'])

/**
 * Raw provider finish reasons (OpenCode's `rawFinish`) normalized onto the
 * canonical `finish` enum. OpenCode 2.4.2 marks `finish` optional while still
 * exposing the adapter's own reason, so a real successful turn must not be
 * mistaken for an unknown/abnormal end just because the canonical field is
 * missing. Keys are lower-cased with `_` folded to `-`; unknown raw values stay
 * unknown (missing + unrecognized raw is still not proof of success).
 */
const RAW_FINISH_ALIASES = {
  stop: 'stop',
  'end-turn': 'stop',
  'stop-sequence': 'stop',
  eos: 'stop',
  complete: 'stop',
  completed: 'stop',
  'tool-calls': 'tool-calls',
  'tool-call': 'tool-calls',
  'tool-use': 'tool-calls',
  'function-call': 'tool-calls',
  length: 'length',
  'max-tokens': 'length',
  'max-output-tokens': 'length',
  'content-filter': 'content-filter',
  'content-filtered': 'content-filter',
  safety: 'safety',
  recitation: 'content-filter',
  blocked: 'content-filter',
  error: 'error',
  unknown: 'unknown',
}

/**
 * Canonical `finish` for mapping: the explicit wire value when present,
 * otherwise the adapter's `rawFinish` mapped onto the same enum (e.g.
 * `end_turn` → `stop`, `tool_use` → `tool-calls`, `max_tokens` → `length`).
 * Still `undefined` when neither value is recognized — callers must treat that
 * as "not a proven completion", never as success.
 */
export function normalizeFinish(finish, rawFinish) {
  if (typeof finish === 'string' && finish !== '') return finish
  if (typeof rawFinish !== 'string' || rawFinish === '') return undefined
  const key = rawFinish.trim().toLowerCase().replace(/_/g, '-')
  return RAW_FINISH_ALIASES[key]
}

/** Whether a remote `finish` is an explicit normal completion. */
export function isNormalFinish(finish) {
  return typeof finish === 'string' && NORMAL_FINISHES.has(finish)
}

/**
 * Whether a waited turn is a normal completion: a whitelisted `finish` and no
 * remote `error`. This is the single rule the shared wait hook uses to decide
 * whether to push the read marker; it agrees with `provider.stopReasonFor` on
 * whether a turn is "completed" (the read-marker decision), though the labels
 * may differ for an intercepted finish that also carries an `error` field
 * (`stopReasonFor` reports `refusal`/`max-tokens` there, not `error`).
 */
export function isCompletedOutcome(outcome) {
  if (outcome === null || typeof outcome !== 'object') return false
  if (outcome.error !== undefined && outcome.error !== null) return false
  return isNormalFinish(normalizeFinish(outcome.finish, outcome.rawFinish))
}

/**
 * Outcome for "the turn settled but its assistant message could not be read".
 *
 * A transport/parse failure while fetching the answer used to resolve with a
 * bare `{text:'', structured:undefined}` (no `finish`), which downstream mapped
 * to `stopReason: 'error'` with a useless `finish=undefined` diagnostic — it
 * looked like the remote turn itself had failed abnormally. The synthetic
 * `finish: 'unreadable'` + `unreadable: true` marker lets `provider
 * turnDiagnostic` say "assistant unreadable" instead, and is deliberately not
 * whitelisted (no read marker: the answer was never consumed).
 */
export function unreadableAssistant(error) {
  const detail = error !== null && typeof error === 'object' && typeof error.message === 'string'
    ? error.message
    : (typeof error === 'string' ? error : 'unknown read error')
  return {
    text: '',
    structured: undefined,
    finish: 'unreadable',
    rawFinish: undefined,
    unreadable: true,
    error: { name: 'AssistantUnreadable', message: detail },
  }
}

/**
 * Flatten one assistant message. `finish` is OpenCode's native completion
 * reason (`stop|length|tool-calls|content-filter|safety|error|unknown` on v2,
 * the adapter-specific string on v1) and `error` is present on failed turns;
 * the subagent provider maps both onto dsh's `stopReason`. When `finish` is
 * absent the adapter's `rawFinish` is normalized onto the same enum.
 */
export function extractAssistant(entry) {
  if (entry === null || typeof entry !== 'object') return { text: '', structured: undefined, finish: undefined, rawFinish: undefined, error: undefined }
  if (entry.type === 'assistant') {
    const content = Array.isArray(entry.content) ? entry.content : []
    const text = content.filter(function (part) {
      return part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string'
    }).map(function (part) { return part.text }).join('\n').trim()
    return {
      text: text,
      structured: entry.structured,
      finish: normalizeFinish(entry.finish, entry.rawFinish),
      rawFinish: typeof entry.rawFinish === 'string' ? entry.rawFinish : undefined,
      error: entry.error !== undefined && entry.error !== null ? entry.error : undefined,
    }
  }
  const info = entry.info !== null && typeof entry.info === 'object' ? entry.info : {}
  const parts = Array.isArray(entry.parts) ? entry.parts : []
  const text = parts.filter(function (part) {
    return part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string'
  }).map(function (part) { return part.text }).join('\n').trim()
  return {
    text: text,
    structured: info.structured,
    finish: normalizeFinish(info.finish, info.rawFinish),
    rawFinish: typeof info.rawFinish === 'string' ? info.rawFinish : undefined,
    error: info.error !== undefined && info.error !== null ? info.error : undefined,
  }
}

/** Last `idle` message (newest first) or undefined. */
function readLastIdle(server, sessionId) {
  return ocCall(server, function (client, requestOptions) {
    return client.message.list({ sessionID: sessionId, type: 'idle', order: 'desc', limit: 1 }, requestOptions)
  }, 15000).then(function (response) {
    const list = response !== null && typeof response === 'object' && Array.isArray(response.data) ? response.data : []
    return list.length === 0 ? undefined : list[0]
  })
}

/**
 * Last assistant message of a session (newest first).
 *
 * `notAfter` (optional, remote clock) bounds the search to the turn this wait
 * selected: its assistant messages were created at/before the idle transition
 * that settled it, while a later turn's assistant message is created after it.
 * Without the bound, a request processed after a subsequent turn landed would
 * return that later turn's answer while the watermark still describes the
 * earlier one. With a bound, a message without a usable `time.created` cannot
 * be proven to belong to the frozen turn and is skipped (fail-closed, same
 * "rather lose than settle the wrong turn" direction as completion events);
 * without a bound the legacy behaviour keeps it.
 */
function readLastAssistantMessage(server, sessionId, notAfter) {
  return ocCall(server, function (client, requestOptions) {
    return client.message.list({ sessionID: sessionId, order: 'desc', limit: 50 }, requestOptions)
  }, 15000).then(function (response) {
    const list = response !== null && typeof response === 'object' && Array.isArray(response.data) ? response.data : []
    const bounded = typeof notAfter === 'number' && Number.isFinite(notAfter)
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object' || entry.type !== 'assistant') continue
      if (bounded) {
        const created = entry.time !== null && typeof entry.time === 'object' && typeof entry.time.created === 'number' && Number.isFinite(entry.time.created) ? entry.time.created : undefined
        if (created === undefined || created > notAfter) continue
      }
      return entry
    }
    return undefined
  })
}

function readLastAssistant(server, sessionId, notAfter) {
  return readLastAssistantMessage(server, sessionId, notAfter).then(function (entry) {
    return entry === undefined ? { text: '', structured: undefined, finish: undefined, error: undefined } : extractAssistant(entry)
  })
}

/**
 * Baseline used to tell this turn's `idle` message apart from the previous one.
 *
 * A failed read rejects: returning an empty baseline made "the old turn's idle"
 * look like a new completion (the very first idle message then settles the wait
 * instantly), which is how two concurrent prompts on one session crossed their
 * results (issue #98 B4).
 *
 * Returns `{ id, createdAt }`: `id` is the previous idle message id (poll
 * baseline), `createdAt` its remote `time.created` (the clock used to filter
 * late SSE completion events — both sides are the remote's clock, so local/remote
 * skew does not matter). An empty `id` means "no previous idle message"; then no
 * stale completion can exist either, and `createdAt` is undefined.
 */
export function captureTurnBaseline(server, sessionId) {
  return readLastIdle(server, sessionId).then(function (idle) {
    if (idle === undefined || typeof idle.id !== 'string') return { id: '', createdAt: undefined }
    const time = idle.time !== null && typeof idle.time === 'object' ? idle.time : {}
    return {
      id: idle.id,
      createdAt: typeof time.created === 'number' && Number.isFinite(time.created) ? time.created : undefined,
    }
  })
}

/**
 * Wait for a session's turn to complete.
 * Completion is normally detected through the SSE stream (subscribeIdle): v1
 * reports `idle`, v2 reports `succeeded`/`failed`/`interrupted` from
 * `session.execution.*`. Polling is a slow safety net, and falls back to 1.5s
 * when no subscriber exists. `baseline` is the previous turn's
 * `{ id, createdAt }` (see captureTurnBaseline): the id settles the poll, the
 * remote `createdAt` separates a late previous-turn event from this one.
 */
const FAILURE_CHARS = 400

/**
 * Error for a failed remote run, built from the `session.execution.failed`
 * payload. OpenCode carries `{ name, message, data }` on `error`; keeping name
 * and data means the ledger (and the parent agent) can tell a provider auth
 * failure from a tool crash instead of both reading "remote session failed".
 */
export function remoteFailure(payload) {
  const failed = payload !== null && typeof payload === 'object' ? payload.error : undefined
  const detail = failed !== null && typeof failed === 'object' ? failed : {}
  const message = typeof detail.message === 'string' ? detail.message : (typeof failed === 'string' ? failed : '')
  const truncated = message.length > FAILURE_CHARS ? message.slice(0, FAILURE_CHARS) + '…' : message
  const name = typeof detail.name === 'string' && detail.name !== '' ? detail.name : 'OpenCodeError'
  const data = detail.data !== undefined && detail.data !== null && typeof detail.data === 'object' ? detail.data : undefined
  const code = typeof detail.code === 'string' && detail.code !== ''
    ? detail.code
    : (data !== undefined && typeof data.code === 'string' ? data.code : 'opencode.execution_failed')
  const failure = new Error('opencode: remote session failed (' + name + ')' + (truncated === '' ? '' : ': ' + truncated))
  failure.name = 'OpenCodeError'
  failure.code = code
  failure.opencodeName = name
  if (data !== undefined) failure.data = data
  return failure
}

/**
 * The wait budget expired. The message keeps saying "timeout" (callers match it)
 * and adds what the timeout now means: only the wait stopped, the remote turn is
 * not interrupted, so it can still be read or continued.
 */
function timeoutError(timeoutMs) {
  const label = timeoutMs >= 60000
    ? Math.round(timeoutMs / 60000) + ' min'
    : Math.max(1, Math.round(timeoutMs / 1000)) + ' s'
  return new Error('opencode: timeout after ' + label + '; the remote turn may still be running (check opencode_progress)')
}

export function waitAssistant(server, sessionId, directory, signal, timeoutMs, subscribeIdle, baseline, options) {
  // Sink the wait lock here, not only in asyncPrompt: `runCommand`,
  // `initSession` and `syncPrompt` call this directly and used to race another
  // wait on the same session. `{ lock: false }` means the caller already holds
  // it (see withWaitLock) — never take it twice, that would self-reject.
  const lockHeld = options !== null && typeof options === 'object' && options.lock === false
  const releaseWait = lockHeld ? undefined : acquireWaitLock(server, sessionId)
  if (!lockHeld && releaseWait === undefined) return Promise.reject(waitLockError(sessionId))
  // `baseline` was a bare id before; both shapes are accepted so callers that
  // only care about the poll id keep working.
  const baselineValue = baseline !== null && typeof baseline === 'object' ? baseline : {}
  const baselineId = typeof baseline === 'string' ? baseline : (typeof baselineValue.id === 'string' ? baselineValue.id : '')
  const baselineCreatedAt = typeof baselineValue.createdAt === 'number' && Number.isFinite(baselineValue.createdAt) ? baselineValue.createdAt : undefined
  return new Promise(function (resolve, reject) {
    // `timeoutMs <= 0` (0 from `delegate.waitMs`) means no deadline at all: the
    // caller opted into waiting as long as the remote turn takes.
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity
    // Abort marks written before this wait belong to a previous turn: only an
    // interrupt that happens while we are waiting may settle this wait.
    const waitStartedAt = Date.now()
    /**
     * Should this completion event be ignored (settled by the id-baselined poll
     * instead)? Deliberately conservative — "rather lose it than settle the
     * wrong turn":
     *  - no wire `created` → cannot prove freshness → drop;
     *  - created at/before the previous idle message → previous-turn event;
     *  - created before this wait started (local clock) → a gap between the
     *    remote's `created` and the local wait start (clock skew) makes a
     *    genuinely current event look old; dropping only defers to the poll.
     */
    function staleCompletion(meta) {
      const at = meta !== null && typeof meta === 'object' && typeof meta.at === 'number' ? meta.at : undefined
      if (at === undefined) return true
      if (typeof baselineCreatedAt === 'number' && at <= baselineCreatedAt) return true
      if (at < waitStartedAt) return true
      return false
    }
    let done = false
    let timer
    let polling = false
    let unsubscribe
    let v2Misses = 0
    // Remote timestamp of the completion this wait observed (the idle message's
    // `time.created`, which equals `session.time.idle` on 2.4.2). Captured while
    // the wait lock is still held; missing means "no watermark to push", so the
    // read marker is skipped instead of reading a possibly newer idle. Written
    // exactly once, when `selectedIdleId` is chosen — never by a later poll.
    let observedAt
    // Idle message id this wait selected as the turn that just completed. A
    // completion event that arrives while `readLastAssistant` is still in flight
    // must not start another poll: that poll could observe a *later* turn's idle
    // message and overwrite the watermark this wait will push (or settle on the
    // wrong turn). Once a new idle message is selected no further poll runs.
    let selectedIdleId
    // With a live event stream completion is event-driven; keep a slow safety-net poll.
    // Without one (or while the stream reconnects) poll faster.
    const streamLive = server.sse !== undefined && server.sse.state === 'open'
    const interval = typeof subscribeIdle === 'function' && streamLive ? 5000 : 1500
    function finish(error, value) {
      if (done) return
      done = true
      if (releaseWait !== undefined) { releaseWait() }
      if (timer !== undefined) clearTimeout(timer)
      if (typeof unsubscribe === 'function') { try { unsubscribe() } catch (error) {} }
      if (error !== undefined && error !== null) {
        reject(error)
        return
      }
      // The provider needs the same observed timestamp to mark its own settlement
      // (it disables this hook); hand it over before anything else.
      if (options !== null && typeof options === 'object' && typeof options.onObserved === 'function') {
        try { options.onObserved(observedAt) } catch (error) {}
      }
      // dsh has just consumed this turn's output, so the run has been "looked at":
      // push OpenCode's own read marker (same call its UI makes) instead of leaving
      // an unread dot behind for every delegation. Only an explicit normal
      // completion qualifies (whitelist in `isCompletedOutcome`): a `length` /
      // `content-filter` / `safety` / `error` / `unknown` / missing finish is not
      // a success the user has seen the answer of, so it keeps the unread dot
      // (same rule as the async provider, whose `stopReasonFor` uses the same
      // whitelist). Failures must never fail the turn.
      const normalFinish = isCompletedOutcome(value)
      // The async subagent provider opts out (`markViewed: false`) and marks the
      // run from its own `settle()`, where it can tell a completed run from a
      // failed/aborted one and refresh the board snapshot — this hook is shared,
      // and firing both would write the same marker twice per turn.
      const viewMarked = options === null || typeof options !== 'object' || options.markViewed !== false
      if (viewMarked && normalFinish) {
        // `observedAt` was captured while this wait still owned the session (the
        // idle message's `time.created`). Passing that watermark — instead of
        // re-reading the session's current `time.idle` after the lock is
        // released — means a turn that finished in the meantime is never marked:
        // upstream `session.view` is monotonic over `time.viewed`. A wall-clock
        // body would be later than the idle and is a no-op. `server
        // .autoSeenDelegations: false` is honoured inside the helper too; it
        // never rejects, so a failed marker cannot fail the turn. The board's
        // cached listing is dropped after a successful write (the provider does
        // the same in its `settle()`) so the view state is not stale for 10 s.
        try {
          Promise.resolve(markSessionSeen(server, sessionId, observedAt)).then(function (result) {
            if (result !== null && typeof result === 'object' && result.ok === true) {
              try { invalidateSnapshot(server) } catch (error) {}
            }
          }).catch(function () {})
        } catch (error) {}
      }
      resolve(value)
    }
    /**
     * Settle the frozen turn after `readLastAssistant` returned.
     *
     * Once an idle message is selected, `poll()` is permanently short-circuited
     * (it must not observe a later turn), so a hung assistant read would
     * otherwise be bounded only by `ocCall`'s 15 s transport timeout — past the
     * caller's own `timeoutMs`. Re-check the deadline (and the caller signal)
     * here: timeout wins over a slow-but-eventual read, abort still settles the
     * wait immediately.
     */
    /**
     * Arm the frozen-turn deadline without letting Node's timer ceiling turn a
     * very long budget into an immediate timeout: a `setTimeout` delay above
     * 2^31-1 ms (~24.8 days) is clamped to 1 ms. Re-arm in chunks and re-check
     * the real deadline on every wake-up, so only an actual expiry calls finish.
     */
    function armDeadline() {
      if (done) return
      const remaining = deadline - Date.now()
      if (remaining <= 0) { finish(timeoutError(timeoutMs)); return }
      timer = setTimeout(function () {
        if (done) return
        if (Date.now() > deadline) { finish(timeoutError(timeoutMs)); return }
        armDeadline()
      }, Math.min(remaining, 0x7fffffff))
    }
    function settleSelected(value) {
      if (done) return
      if (signal !== undefined && signal !== null && signal.aborted) { finish(new Error('opencode: aborted')); return }
      if (Date.now() > deadline) { finish(timeoutError(timeoutMs)); return }
      finish(undefined, value)
    }
    function pollV2() {
      polling = true
      readLastIdle(server, sessionId).then(function (idle) {
        polling = false
        // Another poll selected this turn while this read was in flight: its
        // watermark/outcome wins and this one must not start a second settle.
        if (done || selectedIdleId !== undefined) return
        if (idle !== undefined && typeof idle.id === 'string' && idle.id !== baselineId) {
          v2Misses = 0
          // Freeze the selection before any async work: the first new idle
          // message belongs to the turn this wait consumed. A completion event
          // arriving while `readLastAssistant` is pending (a later turn may have
          // finished) must not replace it, so `poll()` is disabled from here on.
          selectedIdleId = idle.id
          // With polling frozen, arm the deadline directly: a hung assistant
          // read would otherwise be bounded only by `ocCall`'s transport timeout
          // (15 s), past the caller's `timeoutMs`. `finish` is idempotent and
          // clears this timer, so a late read result is simply discarded.
          if (Number.isFinite(deadline)) armDeadline()
          // The idle message's `time.created` is this turn's idle transition on
          // the remote clock; it is the watermark the read marker may push.
          const idleTime = idle.time !== null && typeof idle.time === 'object' ? idle.time : {}
          if (typeof idleTime.created === 'number' && Number.isFinite(idleTime.created) && idleTime.created > 0) observedAt = idleTime.created
          const outcome = typeof idle.outcome === 'string' ? idle.outcome : 'succeeded'
          if (outcome === 'failed') {
            finish(remoteFailure({ error: idle.error }))
            return
          }
          if (outcome === 'interrupted') {
            finish(new Error('opencode: aborted'))
            return
          }
          // Bound the assistant read to the frozen turn (`observedAt`): a
          // request processed after a later turn landed must not return that
          // turn's answer under the earlier watermark. Unknown watermark → no
          // bound (legacy behaviour).
          readLastAssistant(server, sessionId, observedAt).then(function (outcomeValue) {
            settleSelected(outcomeValue)
          }, function (error) {
            // A transport/read failure is not "the remote turn ended abnormally":
            // settle with a synthetic `finish: 'unreadable'` so the provider can
            // report "assistant unreadable" instead of `finish=undefined`.
            settleSelected(unreadableAssistant(error))
          })
          return
        }
        // The execution event can arrive just before the idle message is visible;
        // retry briefly before falling back to the slow interval.
        v2Misses += 1
        timer = setTimeout(poll, v2Misses < 3 ? 300 : interval)
      }, function () {
        polling = false
        if (!done) timer = setTimeout(poll, interval * 2)
      })
    }
    function poll() {
      // `selectedIdleId` freezes the turn: once chosen, no later completion
      // event may start another poll that could observe a newer idle message.
      if (done || polling || selectedIdleId !== undefined) return
      if (signal !== undefined && signal !== null && signal.aborted) { finish(new Error('opencode: aborted')); return }
      if (isAbortMarked(server, sessionId, waitStartedAt)) {
        clearAbortMark(server, sessionId)
        finish(new Error('opencode: aborted by request'))
        return
      }
      if (Date.now() > deadline) { finish(timeoutError(timeoutMs)); return }
      pollV2()
    }
    try {
    if (typeof subscribeIdle === 'function') {
      try {
        unsubscribe = subscribeIdle(server, sessionId, function (kind, data, meta) {
          // `session.execution.*` carries no turn/message id, so freshness is
          // inferred from the wire `created` (previous idle message's remote
          // `time.created` + this wait's local start). Anything doubtful is
          // ignored and the id-baselined poll settles the turn; the reverse
          // mistake (settling on a late previous-turn `failed`) is unrecoverable.
          if (staleCompletion(meta)) {
            poll()
            return
          }
          // Once an idle message is frozen, this wait owns *that* turn: a
          // `failed`/`interrupted` event can only belong to it when it was
          // created at or before the selected idle transition. A later event is
          // a subsequent turn's failure (the remote session can be driven by
          // another client / follow-up prompt) and must not reject the turn dsh
          // already consumed — the in-flight `readLastAssistant` settles it.
          // Events without a usable timestamp cannot prove they belong to the
          // frozen turn either, so they are ignored too.
          if (selectedIdleId !== undefined) {
            const at = meta !== null && typeof meta === 'object' && typeof meta.at === 'number' ? meta.at : undefined
            const belongsToSelectedTurn = at !== undefined && typeof observedAt === 'number' && at <= observedAt
            if (belongsToSelectedTurn !== true) return
          }
          if (kind === 'failed' || kind === 'error') finish(remoteFailure(data))
          else if (kind === 'interrupted' || kind === 'aborted') finish(new Error('opencode: aborted'))
          else poll()
        })
      } catch (error) {}
    }
    timer = setTimeout(poll, 300)
    if (signal !== undefined && signal !== null) {
      if (signal.aborted) { finish(new Error('opencode: aborted')); return }
      signal.addEventListener('abort', function () { finish(new Error('opencode: aborted')) }, { once: true })
    }
    } catch (error) {
      // Any unexpected setup failure must still release the wait lock (finish is
      // idempotent): otherwise the session stays locked forever and every later
      // wait is rejected.
      finish(error instanceof Error ? error : new Error('opencode: wait setup failed: ' + String(error)))
    }
  })
}

/**
 * Turn a prompt failure into an actionable line. OpenCode happily creates a
 * session for a directory it cannot see and only rejects the prompt with
 * `LocationNotFoundError` (HTTP 404); without this hint the caller just sees
 * "answered HTTP 404" and has no idea the child cwd is the problem.
 */
export function promptFailureMessage(error, server, directory) {
  const message = error !== null && typeof error === 'object' && error.message !== undefined ? String(error.message) : String(error)
  const body = error !== null && typeof error === 'object' && typeof error.bodySnippet === 'string' ? error.bodySnippet : ''
  if (body.indexOf('LocationNotFoundError') >= 0 || message.indexOf('Location not found') >= 0) {
    return 'opencode: ' + server.id + ' cannot see directory ' + (typeof directory === 'string' && directory !== '' ? directory : '(unknown)') + ' (LocationNotFoundError); configure pathMap so the child cwd exists on the remote, or start the child in a directory that server mounts'
  }
  return message
}

export function syncPrompt(server, id, body, directory, signal) {
  // Lock before sending: a rejected concurrent wait must not leave a prompt
  // running remotely that nobody is accounting for.
  return withWaitLock(server, id, function () {
    return captureTurnBaseline(server, id).then(function (baseline) {
      return ocCall(server, function (client, requestOptions) {
        return client.session.prompt(Object.assign({ sessionID: id }, body), requestOptions)
      }, 20000).then(function () {
        return waitAssistant(server, id, directory, signal, WAIT_MS_DEFAULT, undefined, baseline, { lock: false })
      })
    })
  })
}

// One awaited turn per `(server, session)`. Two waits on the same session share
// the same baseline, so the first idle settles both and each caller gets the
// other's result (issue #98 B4). Serialise explicitly instead of guessing.
const WAIT_LOCKS = new Map()

function waitLockKey(server, id) {
  return String(server.id) + '\u0000' + String(id)
}

/** Human-readable rejection for a second concurrent wait on one session. */
export function waitLockError(sessionId) {
  return new Error('opencode: another turn is already being awaited on session ' + sessionId + '; wait for it to settle before prompting again')
}

function acquireWaitLock(server, id) {
  const key = waitLockKey(server, id)
  if (WAIT_LOCKS.has(key)) return undefined
  WAIT_LOCKS.set(key, true)
  let released = false
  return function () {
    // Idempotent: a double release must not delete a *newer* lock the next
    // caller has already acquired for the same session.
    if (released) return
    released = true
    WAIT_LOCKS.delete(key)
  }
}

/**
 * Run `work` while holding the one-wait-per-session lock.
 *
 * The lock is taken **before** the caller sends anything remote, so "the prompt
 * was already sent but the lock could not be acquired" cannot happen: a
 * concurrent caller is rejected before it has a remote side effect to roll back.
 * Direct `waitAssistant` callers get the same protection inside the wait itself
 * (`{ lock: false }` is only for callers that already hold it through this
 * helper).
 */
export function withWaitLock(server, id, work) {
  const release = acquireWaitLock(server, id)
  if (release === undefined) return Promise.reject(waitLockError(id))
  let result
  try {
    result = work()
  } catch (error) {
    release()
    return Promise.reject(error)
  }
  return Promise.resolve(result).then(function (value) {
    release()
    return value
  }, function (error) {
    release()
    throw error
  })
}

/**
 * Send one turn and wait for it to finish.
 * v1: `prompt_async` + SSE/poll wait, falling back to the blocking prompt endpoint.
 * v2: `prompt` (200 Inbox) + execution events/poll wait.
 *
 * `options.lock === false` means the caller already holds the one-wait-per-session
 * lock *before* its own remote side effects (e.g. `sendSessionMessage` takes it
 * before `prepareTurn`, so a concurrent caller is rejected before it switches
 * agent/model). Everyone else gets the lock here, before the prompt is sent.
 * `options.markViewed === false` skips the completion read-marker write
 * (`waitAssistant`'s default) for callers that push it themselves; the async
 * subagent provider does, so one turn never sends two `view` requests.
 * `options.onObserved(at)` receives the remote timestamp of the observed
 * completion (idle message's `time.created`) so that caller can push the same
 * watermark at its own settlement (`markSessionSeen`).
 */
export function asyncPrompt(server, id, body, directory, signal, subscribeIdle, options) {
  const viewMarked = options === null || typeof options !== 'object' || options.markViewed !== false
  // `delegate.waitMs` reaches this call through `options`; a direct caller keeps
  // the historical 15-minute default. `0` means "no deadline".
  const waitMs = options !== null && typeof options === 'object' && typeof options.waitMs === 'number'
    ? options.waitMs
    : WAIT_MS_DEFAULT
  const start = function () {
    // The wait owns its own signal so every early-exit path can settle it:
    // abandoning a pending `waitAssistant` would leave its abort listener to
    // reject a promise nobody observes (an unhandled rejection that can crash
    // the host after the run was already settled as an error).
    const controller = new AbortController()
    const callerSignal = signal !== undefined && signal !== null ? signal : undefined
    const onAbort = function () { controller.abort() }
    if (callerSignal !== undefined) {
      if (callerSignal.aborted) controller.abort()
      else callerSignal.addEventListener('abort', onAbort, { once: true })
    }
    const release = function () {
      if (callerSignal !== undefined) callerSignal.removeEventListener('abort', onAbort)
    }
    const dropWait = function () {
      controller.abort()
      release()
      clearAbortMark(server, id)
    }
    const waitSignal = controller.signal
    const waitOptions = { lock: false, markViewed: viewMarked }
    if (options !== null && typeof options === 'object' && typeof options.onObserved === 'function') waitOptions.onObserved = options.onObserved
    const run = captureTurnBaseline(server, id).then(function (baseline) {
      const waited = waitAssistant(server, id, directory, waitSignal, waitMs, subscribeIdle, baseline, waitOptions)
      // Mark handled: the failure branch below abandons `waited` on purpose.
      waited.catch(function () {})
      const settled = waited.then(function (value) { release(); return value }, function (error) { release(); throw error })
      settled.catch(function () {})
      return ocCall(server, function (client, requestOptions) {
        return client.session.prompt(Object.assign({ sessionID: id }, body), requestOptions)
      }, 20000).then(function () {
        return settled
      }).catch(function (error) {
        // Stop the pending wait so it does not leak when the prompt was refused.
        dropWait()
        throw error
      })
    })
    return run.then(function (value) { release(); return value }, function (error) {
      // Baseline failure happens before `settled` exists, so the caller-signal
      // listener would otherwise leak until that signal ends.
      release()
      throw error
    })
  }
  if (options !== null && typeof options === 'object' && options.lock === false) return start()
  return withWaitLock(server, id, start)
}


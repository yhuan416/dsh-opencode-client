/**
 * Per-server SSE subscription.
 *
 * The wire protocol is owned by `@opencode/client@2.4.2`:
 * `client.event.subscribe({signal})` returns an `AsyncIterable` of
 * `{id, type, data, …}` objects parsed by the SDK. This module keeps the
 * supervisor the SDK does not provide — reconnect/backoff, health state,
 * `subscribeIdle`, retry/dispose — plus the two protections the old hand-written
 * parser had and the SDK does not:
 *
 *  - **Single-frame ceiling.** The SDK's parser rejects the whole subscription
 *    when one frame exceeds 16 MiB (`SseEventTooLarge`); OpenCode tool/text
 *    events can legitimately be megabytes, and one oversized frame must not tear
 *    the stream down for every other session. A `fetch` hook guards the body and
 *    drops only the oversized frame: `droppedFrames` counts every dropped frame
 *    (including a complete one), while `skipping` only tracks an *unterminated*
 *    oversized frame the guard is skipping towards its terminator.
 *  - **Current-state diagnostics.** 401 (the SDK's declared error carries no
 *    status), 403/404 and non-SSE 200s are classified from the hook's response
 *    status/content type, so the board keeps reporting the same codes/messages.
 *
 * Event normalisation stays in `lib/events.js` (`normalizeEvent`), so board /
 * observation / HTTP consumers do not change.
 *
 * Feasibility evidence: `docs/plans/2026-12-01-sdk-phase2-event-subscribe-spike.md`.
 */
import { describeProbeProblem, ensureApiVersion, resetApiVersion, transportFor } from './http.js'
import { completionKind, eventTarget, normalizeEvent } from './events.js'
import { createOcClient, ocCall } from './oc-client.js'
import { collectRunningTool } from './sessions.js'
import { runKey } from './session-run.js'
import { invalidateArchiveCaches, invalidateSnapshot } from './snapshot.js'
import { addStepUsage, deleteSessionUsage } from './run-usage.js'

/**
 * Health tuning. A stream must stay up for `SHORT_LIVED_MS` before it counts as
 * a healthy connect; repeated failures give up after `GIVE_UP_MS` (or
 * `MAX_ATTEMPTS`), and a recovered stream only shows a "just reconnected" hint
 * for `RECENT_RECONNECT_MS`. These defaults are what make the board report the
 * *current* state instead of a permanent "it reconnected once" badge.
 */
const SHORT_LIVED_MS = 3000
const GIVE_UP_MS = 10 * 60 * 1000
const MAX_ATTEMPTS = 20
const RECENT_RECONNECT_MS = 10 * 60 * 1000
/** A TCP/proxy that accepts but never answers must not hang the stream forever. */
const CONNECT_TIMEOUT_MS = 10000
/** OpenCode emits `: heartbeat` every ~15s; silence past this means half-open. */
const IDLE_TIMEOUT_MS = 40000
/**
 * Duplicated from the SDK (not exported there): `maxSseEventBytes = 16 MiB`.
 * The body guard must never forward a frame the SDK parser would reject.
 */
const SDK_MAX_SSE_EVENT_BYTES = 16 * 1024 * 1024
/**
 * A frame that never ends must not grow the parse buffer forever. The ceiling is
 * the OpenCode client's own (`maxSseEventBytes = 16 MiB`): `session.text.ended`
 * and `session.tool.success` carry full text/tool output, so a single legal
 * event can be megabytes. Oversized frames are dropped (SSE has no replay
 * anyway); the *stream* keeps running for every other session.
 */
const MAX_BUFFER_BYTES = SDK_MAX_SSE_EVENT_BYTES

/**
 * Parse failures are counted over a sliding window, not for the lifetime of the
 * stream: a long-lived stream can hit an occasional corrupt frame without ever
 * being unhealthy, and a lifetime counter would eventually reach `maxAttempts`
 * and report `gave-up` on a server that has been healthy for hours. A server
 * that keeps corrupting frames still hits the ceiling inside the window.
 */
export const PARSE_FAILURE_WINDOW_MS = 10 * 60 * 1000

/** Window a stream's parse-failure count is measured over (per-stream override). */
export function parseFailureWindowMs(sse) {
  return sse !== null && sse !== undefined && typeof sse.parseFailureWindowMs === 'number' && sse.parseFailureWindowMs > 0
    ? sse.parseFailureWindowMs
    : PARSE_FAILURE_WINDOW_MS
}

/** Parse failures inside the current window; the lifetime counter is never used. */
export function recentParseFailures(sse, now) {
  if (sse === null || sse === undefined) return 0
  const at = typeof now === 'number' ? now : Date.now()
  const windowMs = parseFailureWindowMs(sse)
  const times = Array.isArray(sse.parseFailureTimes) ? sse.parseFailureTimes : []
  let count = 0
  for (const value of times) {
    if (typeof value === 'number' && at - value <= windowMs) count += 1
  }
  return count
}

/**
 * Find the blank line that ends one SSE frame.
 *
 * The spec allows CRLF, LF and CR line endings (mixed too), and a terminator may
 * be split across chunks — the caller keeps the buffer, so an incomplete
 * terminator at the end simply yields no match until the rest arrives. The old
 * `indexOf('\n\n')` silently never matched a CRLF stream.
 *
 * `start` skips already-scanned leading bytes: the guard only re-scans the tail
 * that can contain a terminator spanning the last chunk boundary, so a
 * multi-megabyte frame does not turn the whole stream into O(n²) work.
 *
 * @returns `{ end, next }` — frame body ends at `end`, next frame starts at `next`.
 */
function frameBoundary(buffer, start) {
  const from = typeof start === 'number' && start > 0 ? start : 0
  for (let index = from; index < buffer.length; index += 1) {
    const char = buffer.charAt(index)
    if (char !== '\n' && char !== '\r') continue
    const width = char === '\r' && buffer.charAt(index + 1) === '\n' ? 2 : 1
    const after = index + width
    const next = buffer.charAt(after)
    if (next === '\n') return { end: index, next: after + 1 }
    if (next === '\r') return { end: index, next: after + (buffer.charAt(after + 1) === '\n' ? 2 : 1) }
  }
  return undefined
}

/**
 * Guard one `text/event-stream` response body before the SDK parser sees it.
 *
 * This does NOT parse events (no JSON, no normalisation): it only finds frame
 * terminators so an oversized frame can be dropped whole instead of reaching
 * `SseEventTooLarge`. Complete frames are forwarded as `body + '\n\n'`; a
 * partial trailing frame is kept for the next chunk and discarded at stream end
 * (SSE has no replay), mirroring the old parser.
 *
 * **One frame per enqueue.** The SDK parser appends each received chunk to its
 * own buffer and rejects the subscription when that buffer exceeds its 16 MiB
 * ceiling *before* splitting frames. Enqueueing two frames in one chunk would
 * therefore reject a perfectly legal near-limit frame followed by a tiny one;
 * every frame is enqueued separately so one read holds exactly one frame.
 *
 * Hooks: `activity` on every raw chunk (drives the heartbeat watchdog even while
 * one huge frame is still arriving), `drop` when a frame is discarded, `skip`
 * when the parser has to skip the rest of an unterminated oversized frame,
 * `resume` when that skip ends.
 */
function limitEventFrames(response, maxFrameBytes, hooks) {
  const reader = response.body === null ? undefined : response.body.getReader()
  if (reader === undefined) return response
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ''
  let skipping = false
  let skipTail = ''
  const stream = new ReadableStream({
    async pull(controller) {
      while (true) {
        let step
        try {
          step = await reader.read()
        } catch (error) {
          controller.error(error)
          return
        }
        if (step.done === true) {
          // Only complete frames were ever consumed; a trailing partial frame
          // cannot be delivered and is dropped like the old parser did.
          controller.close()
          return
        }
        if (typeof hooks.activity === 'function') hooks.activity()
        let chunk = decoder.decode(step.value, { stream: true })
        if (skipping === true) {
          // Resume after the blank line that ends an oversized frame. Nothing
          // before it is parseable, and SSE cannot replay it, so the frame is
          // dropped — but the stream survives for every other session.
          const probe = skipTail + chunk
          const resume = frameBoundary(probe)
          if (resume === undefined) {
            skipTail = probe.slice(-3)
            continue
          }
          skipping = false
          skipTail = ''
          if (typeof hooks.resume === 'function') hooks.resume()
          chunk = probe.slice(resume.next)
        }
        const scanned = buffer.length
        buffer += chunk
        const frames = []
        let searchFrom = scanned > 3 ? scanned - 3 : 0
        let boundary
        while ((boundary = frameBoundary(buffer, searchFrom)) !== undefined) {
          const block = buffer.slice(0, boundary.end)
          buffer = buffer.slice(boundary.next)
          searchFrom = 0
          if (block.length + 2 > maxFrameBytes) {
            // A complete frame that is too large to hand to the SDK can only be
            // dropped; the stream continues with the next frame (no skip state:
            // its terminator was already consumed).
            if (typeof hooks.drop === 'function') hooks.drop()
            continue
          }
          frames.push(block)
        }
        if (buffer.length + 2 > maxFrameBytes) {
          // Unterminated frame past the ceiling: drop it and skip to the next
          // blank line; do NOT count this as a connect failure, and do NOT tear
          // the stream down.
          if (typeof hooks.drop === 'function') hooks.drop()
          if (typeof hooks.skip === 'function') hooks.skip()
          buffer = ''
          skipping = true
          skipTail = ''
        }
        if (frames.length > 0) {
          // One enqueue per frame: see the "One frame per enqueue" note above.
          for (const block of frames) controller.enqueue(encoder.encode(block + '\n\n'))
          return
        }
        // No complete frame yet: read the next chunk.
      }
    },
    cancel(reason) {
      try {
        const cancelled = reader.cancel(reason)
        if (cancelled !== undefined && cancelled !== null && typeof cancelled.catch === 'function') cancelled.catch(function () {})
      } catch (error) {}
    },
  })
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: headers })
}

function errorText(error) {
  if (error === null || error === undefined) return 'unknown error'
  if (typeof error === 'object' && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

function errorCode(error) {
  if (error !== null && typeof error === 'object') {
    // Prefer an OS/undici code (ECONNREFUSED, ENOTFOUND, UND_ERR_SOCKET, …) so the
    // diagnostic keeps naming the real transport failure; the SDK's `reason` is
    // only the error class (`Transport`, `MalformedResponse`, …). The generated
    // client nests the useful code one or two `cause` levels down.
    let current = error
    for (let depth = 0; current !== null && typeof current === 'object' && depth < 4; depth += 1) {
      if (typeof current.code === 'string' && current.code !== '') return current.code
      current = current.cause
    }
    // Parse failures (`MalformedResponse`, `SseEventTooLarge`) only exist as the
    // SDK class name; they are still meaningful diagnostics.
    if (typeof error.reason === 'string' && error.reason !== '') return error.reason
  }
  return 'error'
}

export function createEventStream(options) {
  const activeRuns = options.activeRuns
  const handlePermission = options.handlePermission
  const handleQuestion = options.handleQuestion
  const idleListeners = new Map()

  function notifyIdle(server, sessionId, kind, data, meta) {
    const key = server.id + ':' + sessionId
    const listeners = idleListeners.get(key)
    if (listeners === undefined) return
    for (const listener of Array.from(listeners)) {
      // The payload rides along so a failed run can name its error instead of
      // collapsing every failure into "remote session failed" (issue: ledger).
      // `meta` carries the event's own clock/id so a wait can tell a late event
      // from the previous turn apart from this turn's completion.
      try { listener(kind, data, meta) } catch (error) {}
    }
  }

  function subscribeIdle(server, sessionId, listener) {
    const key = server.id + ':' + sessionId
    let listeners = idleListeners.get(key)
    if (listeners === undefined) {
      listeners = new Set()
      idleListeners.set(key, listeners)
    }
    listeners.add(listener)
    return function () {
      listeners.delete(listener)
      if (listeners.size === 0) idleListeners.delete(key)
    }
  }

  /** Apply one canonical event to the per-session live state and idle listeners. */
  function handleEvent(server, version, event) {
    const sessionId = event.sessionId
    server.events = Array.isArray(server.events) ? server.events : []
    server.events.push({
      at: Date.now(),
      type: event.kind,
      wireType: event.wireType,
      sessionId: sessionId === undefined ? null : sessionId,
      version: version,
    })
    if (server.events.length > 200) server.events.splice(0, server.events.length - 200)

    // Observation hook (lib/observation.js). Runs before the state switch so a
    // `session.deleted` that returns early is still seen by the registry.
    if (typeof options.onEvent === 'function') {
      try { options.onEvent(server, event) } catch (error) {}
    }

    if (sessionId !== undefined) {
      if (!(server.sessionState instanceof Map)) server.sessionState = new Map()
      if (!(server.progress instanceof Map)) server.progress = new Map()
      const current = server.sessionState.get(sessionId) || {}
      const progress = server.progress.get(sessionId) || { status: 'idle', tool: null, tail: '', since: Date.now() }
      current.lastAt = Date.now()
      current.lastType = event.wireType
      switch (event.kind) {
        case 'session.deleted':
          server.sessionState.delete(sessionId)
          server.progress.delete(sessionId)
          // The per-session token/cost counters would otherwise keep one entry
          // per session that ever reported `step.ended`.
          deleteSessionUsage(server, sessionId)
          // Drop the cached session listing: it still contains this session and
          // the next refresh would re-add the row we are about to forget.
          invalidateSnapshot(server)
          notifyIdle(server, sessionId, 'deleted')
          return
        case 'tool.started':
          progress.status = 'tool'
          progress.tool = typeof event.data.tool === 'string' && event.data.tool !== '' ? event.data.tool : (progress.tool === undefined ? 'tool' : progress.tool)
          progress.callID = event.data.callID === undefined ? (progress.callID === undefined ? null : progress.callID) : event.data.callID
          progress.since = typeof event.data.since === 'number' ? event.data.since : event.at
          progress.tail = ''
          break
        case 'tool.input.started':
          progress.status = 'tool'
          progress.callID = event.data.callID === undefined ? (progress.callID === undefined ? null : progress.callID) : event.data.callID
          progress.since = event.at
          progress.tail = ''
          break
        case 'tool.progress':
          progress.status = 'tool'
          break
        case 'tool.finished':
          progress.status = event.data.ok === true ? 'tool-done' : 'tool-failed'
          progress.endedAt = event.at
          if (event.data.callID !== undefined) progress.callID = event.data.callID
          if (typeof event.data.tail === 'string' && event.data.tail !== '') progress.tail = event.data.tail.slice(-400)
          break
        case 'text.updated':
          if (progress.status !== 'tool' && progress.status !== 'tool-done' && progress.status !== 'tool-failed') progress.status = 'text'
          break
        case 'text.started':
          if (progress.status === 'idle' || progress.status === 'text') progress.status = 'text'
          break
        case 'text.delta': {
          const delta = typeof event.data.delta === 'string' ? event.data.delta : ''
          if (delta !== '') progress.tail = (typeof progress.tail === 'string' ? progress.tail + delta : delta).slice(-400)
          if (progress.status === 'idle') progress.status = 'text'
          break
        }
        case 'text.ended':
          if (typeof event.data.text === 'string' && event.data.text !== '' && (typeof progress.tail !== 'string' || progress.tail === '')) {
            progress.tail = event.data.text.slice(-400)
          }
          break
        case 'thinking.started':
        case 'thinking.updated':
        case 'thinking.delta':
          if (progress.status === 'idle' || progress.status === 'text') progress.status = 'thinking'
          break
        case 'step.started':
          progress.status = 'thinking'
          progress.tool = null
          progress.since = event.at
          progress.tail = ''
          break
        case 'step.first-token':
        case 'step.streamed':
          // Progress ticks only: no tokens, no cost, MUST NOT count as a step.
          break
        case 'step.ended':
          // Token/cost counters for the ledger (lib/run-usage.js), keyed by
          // session; a run's cost is the delta of its own session between
          // attach and settle.
          addStepUsage(server, sessionId, event.data)
          break
        case 'step.failed':
          break
        case 'run.started':
          current.running = true
          if (progress.status === 'idle') progress.status = 'thinking'
          break
        case 'run.finished': {
          const outcome = event.data.outcome
          current.running = false
          current.outcome = outcome
          progress.status = outcome === 'failed' ? 'error' : 'idle'
          progress.endedAt = Date.now()
          const kind = completionKind(version, event)
          if (kind !== undefined) notifyIdle(server, sessionId, kind, event.data, { at: event.created })
          break
        }
        case 'session.status': {
          const status = event.data.status
          current.running = status !== 'idle'
          current.status = status === undefined ? null : status
          if (current.running === false) {
            progress.status = 'idle'
            progress.endedAt = Date.now()
            const kind = completionKind(version, event)
            if (kind !== undefined) notifyIdle(server, sessionId, kind, event.data, { at: event.created })
          } else if (progress.status === 'idle' || progress.status === 'text') {
            progress.status = 'thinking'
          }
          break
        }
        // Present in the v2 schema but not a v2 completion signal (2.3.0 does not emit it).
        case 'session.idle':
        case 'session.created':
        case 'part.updated':
        case 'permission.replied':
          break
        // A session moved across the archive boundary (our PATCH, another
        // client's, or the server). The listing snapshots still contain the row
        // on the wrong side, and the archived-partition caches (archive count
        // 300 s, truncated-board correction scan 60 s) are stale too: drop all
        // of them so the board and `/list` flip immediately instead of waiting
        // out the TTLs.
        case 'session.archived':
        case 'session.unarchived':
          invalidateSnapshot(server)
          invalidateArchiveCaches(server)
          break
        default:
          break
      }
      server.sessionState.set(sessionId, current)
      server.progress.set(sessionId, progress)
    }

    // Both wire formats map to the same canonical permission/question kinds, so the
    // interaction bridge (session-scoped permission/form replies)
    // is driven by the event stream for both API versions.
    if (event.kind === 'permission.asked') {
      const run = sessionId === undefined ? undefined : activeRuns.get(runKey(server, sessionId))
      handlePermission(server, run, event.data)
    }
    if (event.kind === 'question.asked') {
      const run = sessionId === undefined ? undefined : activeRuns.get(runKey(server, sessionId))
      handleQuestion(server, run, event.data)
    }
  }

  /**
   * Subscribe with reconnect/backoff; returns a disposal function.
   *
   * Health model: `state` (`connecting|open|reconnecting|failed`) plus event
   * timestamps is the user-facing signal; the lifetime counters (`connects`) are
   * diagnostics only. A 200 that dies before `shortLivedMs` is a failure, not a
   * successful connect — otherwise a buffering proxy that accepts and closes on
   * every attempt pins a permanently growing "reconnected Nx" warning on the
   * board. Repeated failures end in `failed` (with the reason) instead of
   * retrying forever; `sse.retry()` is the manual way back.
   */
  function subscribeEvents(server) {
    // Seed the shared maps up front: callers read them while `connect()` is still
    // probing, and the catch-up path fills progress before the first event.
    if (!(server.progress instanceof Map)) server.progress = new Map()
    if (!(server.sessionState instanceof Map)) server.sessionState = new Map()
    const health = options.health !== undefined && options.health !== null ? options.health : {}
    const shortLivedMs = typeof health.shortLivedMs === 'number' && health.shortLivedMs > 0 ? health.shortLivedMs : SHORT_LIVED_MS
    const giveUpMs = typeof health.giveUpMs === 'number' && health.giveUpMs > 0 ? health.giveUpMs : GIVE_UP_MS
    const maxAttempts = typeof health.maxAttempts === 'number' && health.maxAttempts > 0 ? Math.floor(health.maxAttempts) : MAX_ATTEMPTS
    const recentReconnectMs = typeof health.recentReconnectMs === 'number' && health.recentReconnectMs >= 0 ? health.recentReconnectMs : RECENT_RECONNECT_MS
    // Tests drive reconnect timing deterministically; production uses exponential backoff.
    const fixedBackoffMs = typeof health.backoffMs === 'number' && health.backoffMs >= 0 ? health.backoffMs : undefined
    const connectTimeoutMs = typeof health.connectTimeoutMs === 'number' && health.connectTimeoutMs > 0 ? health.connectTimeoutMs : CONNECT_TIMEOUT_MS
    const idleTimeoutMs = typeof health.idleTimeoutMs === 'number' && health.idleTimeoutMs > 0 ? health.idleTimeoutMs : IDLE_TIMEOUT_MS
    // `maxFrameBytes` bounds one forwarded *read chunk*, i.e. the frame body
    // PLUS the `\n\n` terminator the guard re-adds (the SDK parser bounds the
    // read chunk). The guard therefore keeps a frame while
    // `body.length + 2 <= maxFrameBytes`; the `health.maxBufferBytes` test hook
    // keeps the old meaning of a body-only ceiling, which is why the ceiling is
    // the configured value itself (not `- 2`).
    const configuredMaxBufferBytes = typeof health.maxBufferBytes === 'number' && health.maxBufferBytes > 0 ? Math.floor(health.maxBufferBytes) : MAX_BUFFER_BYTES
    const maxFrameBytes = Math.max(2, Math.min(configuredMaxBufferBytes, SDK_MAX_SSE_EVENT_BYTES))
    const sse = {
      state: 'connecting',
      // Coarse machine phase, used to reject duplicate manual retries: a retry
      // while the version probe or the request handshake is still in flight
      // would race the generation guards and leak a second stream.
      phase: 'probing',
      attempts: 0,
      // Diagnostics only (lifetime): `connects` counts healthy opens, i.e.
      // streams that stayed up past `shortLivedMs`. Never drive a warning
      // from these — the board must not turn history into a permanent badge.
      connects: 0,
      openedAt: undefined,
      healthy: false,
      lastDataAt: undefined,
      healthySince: undefined,
      lastOpenAt: undefined,
      lastCloseAt: undefined,
      lastError: undefined,
      lastErrorCode: undefined,
      lastErrorAt: undefined,
      failingSince: undefined,
      reconnectAt: undefined,
      recentReconnectUntil: undefined,
      failedAt: undefined,
      timer: undefined,
      healthyTimer: undefined,
      connectTimer: undefined,
      idleTimer: undefined,
      // AbortController of the current connection attempt. Named `request` for
      // the previous transport (tests/diagnostics may still read the field).
      request: undefined,
      disposed: false,
      // Bumped on every attempt and on teardown so a stale connection's events
      // (its abort rejection may fire after teardown) can never re-arm the stream.
      generation: 0,
      version: undefined,
      target: undefined,
      // Frame-guard state exposed for diagnostics; reset per connection attempt.
      skipping: false,
      // Parse failures (`MalformedResponse` / `SseEventTooLarge`) reset the
      // generic attempt streak when a stream turns healthy again, so they get
      // their own counter — but over a sliding window (`parseFailureTimes`):
      // a lifetime count would eventually give up on a stream that has been
      // healthy for hours. `parseFailures` mirrors the current window for
      // diagnostics/tests; `recentParseFailures()` is the source of truth.
      parseFailures: 0,
      parseFailureTimes: [],
      parseFailureWindowMs: typeof health.parseFailureWindowMs === 'number' && health.parseFailureWindowMs > 0
        ? Math.floor(health.parseFailureWindowMs)
        : PARSE_FAILURE_WINDOW_MS,
      lastParseError: undefined,
      lastParseErrorCode: undefined,
      lastParseErrorAt: undefined,
    }
    server.sse = sse

    function clearTimers() {
      if (sse.timer !== undefined) { clearTimeout(sse.timer); sse.timer = undefined }
      if (sse.healthyTimer !== undefined) { clearTimeout(sse.healthyTimer); sse.healthyTimer = undefined }
      if (sse.connectTimer !== undefined) { clearTimeout(sse.connectTimer); sse.connectTimer = undefined }
      if (sse.idleTimer !== undefined) { clearTimeout(sse.idleTimer); sse.idleTimer = undefined }
    }

    /** Abort the current connection attempt (dispose/retry/fail/watchdogs). */
    function abortRequest() {
      try {
        if (sse.request !== undefined && typeof sse.request.abort === 'function') sse.request.abort()
      } catch (error) {}
    }

    function noteFailure(message, code) {
      const at = Date.now()
      if (sse.failingSince === undefined) sse.failingSince = at
      sse.lastError = message
      sse.lastErrorCode = code
      sse.lastErrorAt = at
    }

    /** Stop retrying: the same request cannot fix an auth/version/give-up error. */
    function fail(message, code) {
      noteFailure(message, code)
      clearTimers()
      sse.generation += 1
      abortRequest()
      sse.state = 'failed'
      sse.phase = 'failed'
      sse.failedAt = Date.now()
    }

    function backoff() {
      sse.attempts += 1
      if (fixedBackoffMs !== undefined) return fixedBackoffMs
      return Math.min(30000, 1000 * Math.pow(2, Math.min(sse.attempts, 5)))
    }

    function schedule(delay) {
      if (sse.disposed) return
      let reason
      if (sse.attempts >= maxAttempts) {
        reason = 'gave up after ' + sse.attempts + ' attempts'
      } else if (sse.failingSince !== undefined && Date.now() - sse.failingSince >= giveUpMs) {
        reason = 'gave up after ' + Math.round((Date.now() - sse.failingSince) / 1000) + 's of failures'
      }
      if (reason !== undefined) { fail(reason, 'gave-up'); return }
      if (sse.timer !== undefined) clearTimeout(sse.timer)
      sse.state = 'reconnecting'
      sse.phase = 'reconnecting'
      sse.timer = setTimeout(connect, delay)
    }

    /**
     * Manual retry from the settings row / HTTP API (re-probes the version too).
     * Returns false when a probe/handshake is already in flight: the caller must
     * not start a second stream on top of it.
     */
    function retry() {
      if (sse.disposed) return false
      if (sse.phase === 'probing' || sse.phase === 'opening') return false
      clearTimers()
      sse.generation += 1
      abortRequest()
      resetApiVersion(server)
      // Restart the backoff ladder, but keep `failedAt`/`lastError` until the
      // stream is healthy again: they say why this retry is happening and keep
      // the chip up while the re-probe runs instead of dropping to "connecting".
      sse.attempts = 0
      sse.parseFailures = 0
      sse.parseFailureTimes = []
      sse.failingSince = undefined
      sse.state = 'reconnecting'
      sse.phase = 'probing'
      connect()
      return true
    }
    sse.retry = retry

    function backfillProgress() {
      // SSE has no replay: seed progress for sessions that were already running
      // when this stream opened, without overwriting live progress.
      if (!(server.progress instanceof Map)) server.progress = new Map()
      ocCall(server, function (client, requestOptions) {
        return client.session.active(requestOptions)
      }, 5000).then(function (active) {
        const ids = active !== null && typeof active === 'object' ? Object.keys(active) : []
        let chain = Promise.resolve()
        for (const sessionId of ids) {
          chain = chain.then(function () {
            const current = server.progress instanceof Map ? server.progress.get(sessionId) : undefined
            if (current !== undefined && current.status !== 'idle') return
            return collectRunningTool(server, sessionId).then(function (progress) {
              if (progress !== undefined && server.progress instanceof Map) server.progress.set(sessionId, progress)
            })
          })
        }
        return chain
      }).catch(function () {})
    }
    function connect() {
      if (sse.disposed) return
      // Capture the generation BEFORE the async probe: a retry (or a newer
      // attempt) bumps it, and this attempt must then do nothing at all.
      const generation = sse.generation
      sse.phase = 'probing'
      if (sse.state !== 'open') {
        sse.state = sse.attempts > 0 || sse.failingSince !== undefined || sse.failedAt !== undefined ? 'reconnecting' : 'connecting'
      }
      ensureApiVersion(server, { ignoreTransientCache: true }).then(function (info) {
        if (sse.disposed || generation !== sse.generation) return
        if (info === null || typeof info !== 'object' || info.version !== '2') {
          const code = info !== null && typeof info === 'object' && typeof info.reason === 'string' ? info.reason : 'unsupported'
          // A definitive answer (v1, credentials, HTML instead of JSON): retrying
          // the same request cannot help. Transient failures reject below instead
          // of reaching this branch, so they keep backing off.
          fail(describeProbeProblem(server, info), code)
          return
        }
        sse.version = info.version
        sse.target = eventTarget(info.version)
        open(generation)
      }, function (error) {
        if (sse.disposed || generation !== sse.generation) return
        noteFailure('version probe failed: ' + errorText(error), errorCode(error))
        schedule(backoff())
      })
    }

    /**
     * Start one connection attempt with `client.event.subscribe`.
     *
     * The SDK owns the wire parsing but not the connection lifecycle: it never
     * reconnects, and it folds the HTTP failure into a typed error. A `fetch`
     * hook observes the raw response (status/content type, headers-arrived) and
     * guards the body, while `pump()` classifies the iteration outcome with the
     * same health model the hand-written transport used.
     */
    function open(generation) {
      if (sse.disposed || generation !== sse.generation) return
      let url
      try { url = new URL(server.url + sse.target) } catch {
        fail('invalid server URL: ' + String(server.url), 'invalid-url')
        return
      }
      // Never downgrade: an https:// server must be reached over TLS, not as
      // plaintext HTTP on port 80 (that leaked the Basic password before).
      if (transportFor(url) === undefined) {
        fail('unsupported server URL scheme in ' + String(server.url) + ' (only http:// and https:// are supported)', 'invalid-url')
        return
      }
      sse.phase = 'opening'
      // A dropped-oversized-frame skip must never leak into the next stream.
      sse.skipping = false
      // "Recovering" means this is not the very first healthy connect: any
      // earlier healthy open, failure streak or terminal failure counts.
      const recovering = sse.connects > 0 || sse.attempts > 0 || sse.failingSince !== undefined || sse.failedAt !== undefined
      sse.openedAt = undefined
      sse.healthy = false
      sse.lastDataAt = undefined
      if (sse.healthyTimer !== undefined) { clearTimeout(sse.healthyTimer); sse.healthyTimer = undefined }
      if (sse.connectTimer !== undefined) { clearTimeout(sse.connectTimer); sse.connectTimer = undefined }
      if (sse.idleTimer !== undefined) { clearTimeout(sse.idleTimer); sse.idleTimer = undefined }
      // A previous attempt may still be open when a manual retry raced the
      // close handler; never leave two live streams behind.
      abortRequest()
      const attempt = {
        closed: false,
        sawData: false,
        status: undefined,
        contentType: undefined,
        headersAt: undefined,
      }
      sse.request = new AbortController()

      function release() {
        if (sse.connectTimer !== undefined) { clearTimeout(sse.connectTimer); sse.connectTimer = undefined }
        if (sse.idleTimer !== undefined) { clearTimeout(sse.idleTimer); sse.idleTimer = undefined }
        if (sse.healthyTimer !== undefined) { clearTimeout(sse.healthyTimer); sse.healthyTimer = undefined }
      }
      /** A raw transport chunk (heartbeat included) is the idle/health liveness signal. */
      function noteActivity() {
        if (attempt.closed || sse.disposed || generation !== sse.generation) return
        attempt.sawData = true
        sse.lastDataAt = Date.now()
        armIdle()
        maybeHealthy()
      }
      /** Arm the heartbeat watchdog: OpenCode sends `: heartbeat` every ~15s. */
      function armIdle() {
        if (sse.idleTimer !== undefined) clearTimeout(sse.idleTimer)
        sse.idleTimer = setTimeout(function () {
          if (attempt.closed || sse.disposed || generation !== sse.generation || sse.state !== 'open') return
          attempt.closed = true
          release()
          abortRequest()
          noteFailure('event stream silent for ' + Math.round(idleTimeoutMs / 1000) + 's (no heartbeat)', 'idle-timeout')
          sse.state = 'reconnecting'
          sse.phase = 'reconnecting'
          schedule(backoff())
        }, idleTimeoutMs)
      }
      /**
       * Healthy needs both: survived shortLivedMs AND delivered at least one
       * chunk. Headers alone are not a connection — a silent half-open stream
       * would otherwise be reported healthy for as long as the socket lives.
       */
      function maybeHealthy() {
        if (sse.healthyTimer !== undefined) { clearTimeout(sse.healthyTimer); sse.healthyTimer = undefined }
        if (sse.healthy === true) return
        if (attempt.closed || sse.disposed || generation !== sse.generation || sse.state !== 'open' || sse.openedAt === undefined) return
        const elapsed = Date.now() - sse.openedAt
        if (elapsed < shortLivedMs) {
          sse.healthyTimer = setTimeout(maybeHealthy, shortLivedMs - elapsed)
          return
        }
        if (attempt.sawData !== true) return
        sse.attempts = 0
        // Health proves the stream is usable again; parse failures that already
        // aged out of the window stop counting (a healthy hour resets the view).
        sse.parseFailures = recentParseFailures(sse)
        sse.failingSince = undefined
        sse.lastError = undefined
        sse.lastErrorCode = undefined
        sse.lastErrorAt = undefined
        sse.failedAt = undefined
        sse.connects += 1
        sse.healthy = true
        sse.healthySince = Date.now()
        if (recovering === true) {
          sse.reconnectAt = sse.healthySince
          sse.recentReconnectUntil = sse.reconnectAt + recentReconnectMs
        }
      }
      /** Response headers received: this is the "open" moment (same as the old transport). */
      function markOpen() {
        if (attempt.closed || sse.disposed || generation !== sse.generation || sse.state === 'failed') return
        const openAt = Date.now()
        sse.state = 'open'
        sse.phase = 'open'
        sse.openedAt = openAt
        sse.lastOpenAt = openAt
        sse.healthy = false
        sse.lastDataAt = undefined
        armIdle()
        // Do NOT clear the failure streak here: a 200 that dies immediately is
        // still a failure, and resetting on open masked that (the "growing
        // reconnect count" bug). Clear it only once the stream is healthy.
        backfillProgress()
        maybeHealthy()
      }
      function finishAttempt(kind, error) {
        if (attempt.closed || sse.disposed || generation !== sse.generation || sse.state === 'failed') return
        attempt.closed = true
        release()
        const lived = sse.openedAt === undefined ? 0 : Date.now() - sse.openedAt
        sse.lastCloseAt = Date.now()
        const code = kind === 'error' ? errorCode(error) : undefined
        // A parse failure is a real defect, not a network lifecycle event: keep
        // its code/message and count it separately. Otherwise a long-lived stream
        // that keeps corrupting frames would look like a normal reconnect and
        // never give up (a healthy 3 s window also resets the attempt streak).
        const parseFailure = kind === 'error' && (code === 'MalformedResponse' || code === 'SseEventTooLarge')
        if (parseFailure) {
          const at = Date.now()
          sse.lastParseError = errorText(error)
          sse.lastParseErrorCode = code
          sse.lastParseErrorAt = at
          sse.parseFailureTimes = Array.isArray(sse.parseFailureTimes) ? sse.parseFailureTimes : []
          sse.parseFailureTimes.push(at)
          // Bound the bookkeeping itself: keep only the current window plus a
          // little slack instead of one timestamp per corrupt frame forever.
          const windowMs = parseFailureWindowMs(sse)
          const cutoff = at - windowMs
          const recent = sse.parseFailureTimes.filter(function (value) { return typeof value === 'number' && value >= cutoff })
          sse.parseFailureTimes = recent.slice(-Math.max(8, maxAttempts * 2))
          sse.parseFailures = recentParseFailures(sse, at)
          if (sse.parseFailures >= maxAttempts) {
            fail('gave up after ' + sse.parseFailures + ' parse errors (' + code + ')', 'gave-up')
            return
          }
        }
        if (parseFailure || sse.state !== 'open' || lived < shortLivedMs) {
          // Died before it could be trusted (or never opened at all).
          noteFailure(
            kind === 'error'
              ? (parseFailure ? 'event stream parse error: ' : 'event stream error: ') + errorText(error)
              : 'event stream closed after ' + lived + 'ms',
            kind === 'error' ? code : 'short-lived',
          )
          schedule(backoff())
          return
        }
        // A long-lived stream ended (server restart, network change, proxy idle
        // timeout). That is normal lifecycle: reconnect without a failure streak
        // and keep the close as diagnostics only.
        sse.state = 'reconnecting'
        sse.attempts = 0
        sse.lastError = 'stream closed after ' + Math.round(lived / 1000) + 's'
        sse.lastErrorCode = 'closed'
        sse.lastErrorAt = Date.now()
        schedule(2000)
      }
      /** Classify one rejected/ended iteration with the attempt's HTTP metadata. */
      function settle(kind, error) {
        if (attempt.closed || sse.disposed || generation !== sse.generation || sse.state === 'failed') return
        const status = attempt.status
        if (status === 401 || status === 403) {
          attempt.closed = true
          release()
          fail('event stream rejected with HTTP ' + status + ' (check the password)', 'unauthorized')
          return
        }
        if (status === 404) {
          attempt.closed = true
          release()
          fail('event stream not found (HTTP 404)', 'not-found')
          return
        }
        if (typeof status === 'number' && status !== 200) {
          attempt.closed = true
          release()
          noteFailure('event stream answered HTTP ' + status, 'http-' + status)
          sse.state = 'reconnecting'
          sse.phase = 'reconnecting'
          schedule(backoff())
          return
        }
        if (status === 200 && typeof attempt.contentType === 'string' && !/text\/event-stream/i.test(attempt.contentType)) {
          // A 200 HTML/JSON page (wrong port, proxy) is transient: retrying is
          // what the old transport also did (it parsed nothing and reconnected).
          attempt.closed = true
          release()
          noteFailure('event stream answered ' + (attempt.contentType === '' ? 'no content-type' : attempt.contentType) + ' instead of text/event-stream', 'bad-content-type')
          sse.state = 'reconnecting'
          sse.phase = 'reconnecting'
          schedule(backoff())
          return
        }
        finishAttempt(kind, error)
      }
      /** Consume SDK events until the iteration ends; the supervisor owns reconnects. */
      async function pump(iterator) {
        try {
          while (true) {
            if (attempt.closed || sse.disposed || generation !== sse.generation) return
            let step
            try {
              step = await iterator.next()
            } catch (error) {
              settle('error', error)
              return
            }
            if (attempt.closed || sse.disposed || generation !== sse.generation) return
            if (step.done === true) {
              settle('end')
              return
            }
            try {
              // The SDK already parsed the JSON frame; normalisation is still
              // ours so every consumer keeps the canonical event shape.
              const event = normalizeEvent(sse.version, step.value)
              if (event !== null) handleEvent(server, sse.version, event)
            } catch (error) {}
          }
        } finally {
          try { await iterator.return() } catch (error) {}
        }
      }

      const frameHooks = {
        activity: noteActivity,
        drop: function () {
          sse.droppedFrames = (typeof sse.droppedFrames === 'number' ? sse.droppedFrames : 0) + 1
          sse.lastDroppedAt = Date.now()
        },
        // Only an unterminated oversized frame needs the skip state; a complete
        // frame was consumed whole and must not leave `skipping` set.
        skip: function () { sse.skipping = true },
        resume: function () { sse.skipping = false },
      }
      let client
      try {
        client = createOcClient(server, {
          // The old transport always sent this; the generated event descriptor
          // has no `accept` header of its own.
          headers: { accept: 'text/event-stream' },
          fetch: function (input, init) {
            // Never follow redirects: a cross-origin 302→401 would otherwise be
            // reported as a terminal "check the password" failure, while the old
            // `node:http` transport saw the 3xx and backed off (`http-3xx`).
            // Same rule as the Phase 1 probe client.
            return globalThis.fetch(input, Object.assign({}, init, { redirect: 'manual' })).then(function (response) {
              if (attempt.closed || sse.disposed || generation !== sse.generation) return response
              attempt.status = response.status
              attempt.contentType = String(response.headers.get('content-type') === null ? '' : response.headers.get('content-type'))
              if (sse.connectTimer !== undefined) { clearTimeout(sse.connectTimer); sse.connectTimer = undefined }
              if (response.status !== 200 || !/text\/event-stream/i.test(attempt.contentType)) {
                // Let the SDK raise its typed error; `settle()` classifies it
                // with the metadata recorded above.
                return response
              }
              attempt.headersAt = Date.now()
              markOpen()
              return limitEventFrames(response, maxFrameBytes, frameHooks)
            }, function (error) {
              throw error
            })
          },
        })
      } catch (error) {
        fail('cannot create event stream client: ' + errorText(error), 'client-error')
        return
      }
      // Proxy that accepts TCP but never answers headers (SYN black hole / fake
      // alive): without our own timer the stream would stay "connecting" forever.
      sse.connectTimer = setTimeout(function () {
        if (attempt.closed || sse.disposed || generation !== sse.generation || attempt.headersAt !== undefined) return
        attempt.closed = true
        release()
        abortRequest()
        noteFailure('event stream did not answer within ' + Math.round(connectTimeoutMs / 1000) + 's', 'connect-timeout')
        sse.state = 'reconnecting'
        sse.phase = 'reconnecting'
        schedule(backoff())
      }, connectTimeoutMs)
      // Runtime signature note: `client.event` is the `SharedEvents` wrapper,
      // whose `subscribe(options)` is called with `{ signal, types, onActivity }`
      // (the signal lives in the FIRST argument). The generated `.d.ts` describes
      // the low-level event API as `subscribe(input, requestOptions)`; do not
      // "fix" this call to `subscribe(undefined, { signal })` — that would drop
      // the abort signal silently. `onActivity` fires for keepalive chunks the
      // SDK parser drops; the body guard already reports raw chunks, but both
      // funnel into one liveness path.
      const iterable = client.event.subscribe({ signal: sse.request.signal, onActivity: noteActivity })
      pump(iterable[Symbol.asyncIterator]()).catch(function () {})
    }
    connect()
    return function () {
      sse.disposed = true
      sse.generation += 1
      clearTimers()
      abortRequest()
    }
  }

  return { subscribeEvents: subscribeEvents, subscribeIdle: subscribeIdle }
}
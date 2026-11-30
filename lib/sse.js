/** Per-server SSE subscription: OpenCode 2 `GET /api/event` (+ Basic auth). */
import { describeProbeProblem, ensureApiVersion, resetApiVersion, serverHeaders, transportFor } from './http.js'
import { completionKind, eventTarget, normalizeEvent } from './events.js'
import { ocCall } from './oc-client.js'
import { collectRunningTool } from './sessions.js'
import { invalidateSnapshot } from './snapshot.js'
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
 * A frame that never ends must not grow the parse buffer forever. The ceiling is
 * the OpenCode client's own (`maxSseEventBytes = 16 MiB`): `session.text.ended`
 * and `session.tool.success` carry full text/tool output, so a single legal
 * event can be megabytes. Oversized frames are dropped (SSE has no replay
 * anyway); the *stream* keeps running for every other session.
 */
const MAX_BUFFER_BYTES = 16 * 1024 * 1024

/**
 * Find the blank line that ends one SSE frame.
 *
 * The spec allows CRLF, LF and CR line endings (mixed too), and a terminator may
 * be split across chunks — the caller keeps the buffer, so an incomplete
 * terminator at the end simply yields no match until the rest arrives. The old
 * `indexOf('\n\n')` silently never matched a CRLF stream.
 *
 * @returns `{ end, next }` — frame body ends at `end`, next frame starts at `next`.
 */
function frameBoundary(buffer) {
  for (let index = 0; index < buffer.length; index += 1) {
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

function errorText(error) {
  if (error === null || error === undefined) return 'unknown error'
  if (typeof error === 'object' && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

function errorCode(error) {
  if (error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code !== '') return error.code
  return 'error'
}

export function createEventStream(options) {
  const activeRuns = options.activeRuns
  const handlePermission = options.handlePermission
  const handleQuestion = options.handleQuestion
  const idleListeners = new Map()

  function notifyIdle(server, sessionId, kind, data) {
    const key = server.id + ':' + sessionId
    const listeners = idleListeners.get(key)
    if (listeners === undefined) return
    for (const listener of Array.from(listeners)) {
      // The payload rides along so a failed run can name its error instead of
      // collapsing every failure into "remote session failed" (issue: ledger).
      try { listener(kind, data) } catch (error) {}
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
          if (kind !== undefined) notifyIdle(server, sessionId, kind, event.data)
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
            if (kind !== undefined) notifyIdle(server, sessionId, kind, event.data)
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
      const run = sessionId === undefined ? undefined : activeRuns.get(sessionId)
      handlePermission(server, run, event.data)
    }
    if (event.kind === 'question.asked') {
      const run = sessionId === undefined ? undefined : activeRuns.get(sessionId)
      handleQuestion(server, run, event.data)
    }
  }

  function handleEventBlock(server, version, block) {
    const lines = block.split('\n')
    const dataLines = []
    for (const line of lines) if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    if (dataLines.length === 0) return
    let parsed
    try { parsed = JSON.parse(dataLines.join('\n')) } catch { return }
    const event = normalizeEvent(version, parsed)
    if (event === null) return
    handleEvent(server, version, event)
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
    // Test hook: production keeps the SDK's 16 MiB ceiling.
    const maxBufferBytes = typeof health.maxBufferBytes === 'number' && health.maxBufferBytes > 0 ? Math.floor(health.maxBufferBytes) : MAX_BUFFER_BYTES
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
      request: undefined,
      disposed: false,
      // Bumped on every attempt and on teardown so a stale request's events
      // (its `error` may fire after destroy) can never re-arm the stream.
      generation: 0,
      buffer: '',
      version: undefined,
      target: undefined,
    }
    server.sse = sse

    function clearTimers() {
      if (sse.timer !== undefined) { clearTimeout(sse.timer); sse.timer = undefined }
      if (sse.healthyTimer !== undefined) { clearTimeout(sse.healthyTimer); sse.healthyTimer = undefined }
      if (sse.connectTimer !== undefined) { clearTimeout(sse.connectTimer); sse.connectTimer = undefined }
      if (sse.idleTimer !== undefined) { clearTimeout(sse.idleTimer); sse.idleTimer = undefined }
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
      try { if (sse.request !== undefined) sse.request.destroy() } catch (error) {}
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
      try { if (sse.request !== undefined) sse.request.destroy() } catch (error) {}
      resetApiVersion(server)
      // Restart the backoff ladder, but keep `failedAt`/`lastError` until the
      // stream is healthy again: they say why this retry is happening and keep
      // the chip up while the re-probe runs instead of dropping to "connecting".
      sse.attempts = 0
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

    /** Start one attempt. `generation` is the current stream generation. */
    function open(generation) {
      if (sse.disposed || generation !== sse.generation) return
      let url
      try { url = new URL(server.url + sse.target) } catch {
        fail('invalid server URL: ' + String(server.url), 'invalid-url')
        return
      }
      // Never downgrade: an https:// server must be reached over TLS, not as
      // plaintext HTTP on port 80 (that leaked the Basic password before).
      const transport = transportFor(url)
      if (transport === undefined) {
        fail('unsupported server URL scheme in ' + String(server.url) + ' (only http:// and https:// are supported)', 'invalid-url')
        return
      }
      sse.phase = 'opening'
      // A previous stream may have died mid-frame; its leftover bytes must not
      // be glued onto this stream's first event (the watchdog reconnects more
      // often, so a stale partial frame would silently eat one event).
      sse.buffer = ''
      // A dropped-oversized-frame skip must never leak into the next stream: the
      // first frame after a reconnect would otherwise be treated as the tail of
      // the old oversized frame and silently dropped.
      sse.skipping = false
      sse.skipTail = ''
      // "Recovering" means this is not the very first healthy connect: any
      // earlier healthy open, failure streak or terminal failure counts.
      const recovering = sse.connects > 0 || sse.attempts > 0 || sse.failingSince !== undefined || sse.failedAt !== undefined
      sse.openedAt = undefined
      sse.healthy = false
      sse.lastDataAt = undefined
      if (sse.healthyTimer !== undefined) { clearTimeout(sse.healthyTimer); sse.healthyTimer = undefined }
      if (sse.connectTimer !== undefined) { clearTimeout(sse.connectTimer); sse.connectTimer = undefined }
      if (sse.idleTimer !== undefined) { clearTimeout(sse.idleTimer); sse.idleTimer = undefined }
      // A previous request may still be open when a manual retry raced the
      // close handler; never leave two live streams behind.
      try { if (sse.request !== undefined) sse.request.destroy() } catch (error) {}
      let closed = false
      let sawData = false

      function release() {
        if (sse.connectTimer !== undefined) { clearTimeout(sse.connectTimer); sse.connectTimer = undefined }
        if (sse.idleTimer !== undefined) { clearTimeout(sse.idleTimer); sse.idleTimer = undefined }
        if (sse.healthyTimer !== undefined) { clearTimeout(sse.healthyTimer); sse.healthyTimer = undefined }
      }
      function onClose(kind, error) {
        // `fail()` destroys the request on purpose; that teardown must not look
        // like a new failure (it would re-arm a timer on a terminal stream).
        if (closed || sse.disposed || generation !== sse.generation || sse.state === 'failed') return
        closed = true
        release()
        const lived = sse.openedAt === undefined ? 0 : Date.now() - sse.openedAt
        sse.lastCloseAt = Date.now()
        if (sse.state !== 'open' || lived < shortLivedMs) {
          // Died before it could be trusted (or never opened at all).
          noteFailure(
            kind === 'error' ? 'event stream error: ' + errorText(error) : 'event stream closed after ' + lived + 'ms',
            kind === 'error' ? errorCode(error) : 'short-lived',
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
      /** Arm the heartbeat watchdog: OpenCode sends `: heartbeat` every ~15s. */
      function armIdle() {
        if (sse.idleTimer !== undefined) clearTimeout(sse.idleTimer)
        sse.idleTimer = setTimeout(function () {
          if (closed || sse.disposed || generation !== sse.generation || sse.state !== 'open') return
          closed = true
          release()
          try { if (sse.request !== undefined) sse.request.destroy() } catch (error) {}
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
        if (closed || sse.disposed || generation !== sse.generation || sse.state !== 'open' || sse.openedAt === undefined) return
        const elapsed = Date.now() - sse.openedAt
        if (elapsed < shortLivedMs) {
          sse.healthyTimer = setTimeout(maybeHealthy, shortLivedMs - elapsed)
          return
        }
        if (sawData !== true) return
        sse.attempts = 0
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
      const request = transport.transport.request({
        host: url.hostname,
        port: transport.port,
        method: 'GET',
        path: url.pathname + url.search,
        headers: Object.assign(serverHeaders(server), { accept: 'text/event-stream' }),
      }, function (response) {
        if (sse.disposed || generation !== sse.generation) {
          response.resume()
          return
        }
        if (sse.connectTimer !== undefined) { clearTimeout(sse.connectTimer); sse.connectTimer = undefined }
        if (response.statusCode !== 200) {
          response.resume()
          const status = response.statusCode
          if (status === 401 || status === 403) {
            fail('event stream rejected with HTTP ' + status + ' (check the password)', 'unauthorized')
            return
          }
          if (status === 404) {
            fail('event stream not found (HTTP 404)', 'not-found')
            return
          }
          noteFailure('event stream answered HTTP ' + status, 'http-' + status)
          schedule(backoff())
          return
        }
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
        response.setEncoding('utf8')
        response.on('data', function (chunk) {
          if (closed || sse.disposed || generation !== sse.generation) return
          sawData = true
          sse.lastDataAt = Date.now()
          armIdle()
          if (sse.skipping === true) {
            // Resume after the blank line that ends an oversized frame. Nothing
            // before it is parseable, and SSE cannot replay it, so the frame is
            // dropped — but the stream survives for every other session.
            const probe = sse.skipTail + chunk
            const resume = frameBoundary(probe)
            if (resume === undefined) {
              sse.skipTail = probe.slice(-3)
              return
            }
            sse.skipping = false
            sse.skipTail = ''
            chunk = probe.slice(resume.next)
          }
          sse.buffer += chunk
          let boundary
          while ((boundary = frameBoundary(sse.buffer)) !== undefined) {
            // Normalize the block's line endings: a CRLF stream must parse the
            // same way `data: ...` does with LF.
            const block = sse.buffer.slice(0, boundary.end).replace(/\r\n?/g, '\n')
            sse.buffer = sse.buffer.slice(boundary.next)
            try { handleEventBlock(server, sse.version, block) } catch (error) {}
          }
          if (sse.buffer.length > maxBufferBytes) {
            // Drop the frame (and its buffered prefix) and skip to the next
            // blank line; do NOT count this as a connect failure, and do NOT
            // tear the stream down.
            sse.droppedFrames = (typeof sse.droppedFrames === 'number' ? sse.droppedFrames : 0) + 1
            sse.lastDroppedAt = Date.now()
            sse.buffer = ''
            sse.skipping = true
            sse.skipTail = ''
            return
          }
          maybeHealthy()
        })
        response.on('end', function () { onClose('end') })
        response.on('error', function (error) { onClose('error', error) })
      })
      request.on('error', function (error) {
        if (closed || sse.disposed || generation !== sse.generation || sse.state === 'failed') return
        closed = true
        release()
        noteFailure('cannot open event stream: ' + errorText(error), errorCode(error))
        sse.state = 'reconnecting'
        sse.phase = 'reconnecting'
        schedule(backoff())
      })
      request.end()
      sse.request = request
      // Proxy that accepts TCP but never answers headers (SYN black hole / fake
      // alive): without our own timer the stream would stay "connecting" forever.
      sse.connectTimer = setTimeout(function () {
        if (closed || sse.disposed || generation !== sse.generation || sse.phase !== 'opening') return
        closed = true
        release()
        try { request.destroy() } catch (error) {}
        noteFailure('event stream did not answer within ' + Math.round(connectTimeoutMs / 1000) + 's', 'connect-timeout')
        sse.state = 'reconnecting'
        sse.phase = 'reconnecting'
        schedule(backoff())
      }, connectTimeoutMs)
    }
    connect()
    return function () {
      sse.disposed = true
      sse.generation += 1
      clearTimers()
      try { if (sse.request !== undefined) sse.request.destroy() } catch (error) {}
    }
  }

  return { subscribeEvents: subscribeEvents, subscribeIdle: subscribeIdle }
}
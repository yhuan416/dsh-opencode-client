/** Model-facing dsh tools for the OpenCode client. */
import { parseModel, modelLabel } from './config.js'
import { hasModelAllowlist, MODEL_NOT_ALLOWED, modelChoices, modelViolation } from './model-policy.js'
import { collectStatus, abortSession, sessionContextCompatibilityHint, SESSION_MAX_SESSIONS } from './sessions.js'
import { collectJobs } from './jobs.js'
import { buildPrompt } from './delegate.js'
import { apiVersionOf } from './http.js'
import { readSessionSelection, sendSessionMessage } from './session-run.js'
import { createActivationDelegate } from './activation.js'
import { selectServer, serverIds } from './server-select.js'
import { recentParseFailures } from './sse.js'
import { cancelInbox, describeInboxItem, inboxCompatibilityHint, inboxCompatibilityHintFromProbe, listInbox, updateInboxDelivery } from './inbox.js'
import { ARCHIVE_LIST_LIMIT, collectSessionArchiveStates, describeArchiveFailure, readSessionState, renderArchiveList, setSessionArchived } from './session-archive.js'
import { describeAutoArchive } from './auto-archive.js'

function compactCount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1e9) return (value / 1e9).toFixed(2) + 'B'
  if (value >= 1e6) return (value / 1e6).toFixed(2) + 'M'
  if (value >= 1e3) return (value / 1e3).toFixed(1) + 'k'
  return String(Math.round(value))
}


/**
 * One health line per server. Current state + reason, never a lifetime count:
 * a stream that reconnected once an hour ago is healthy. Dropped oversized
 * frames are reported only for a recent window — one legal big frame must not
 * leave a permanent warning in front of the model.
 */
export const DROPPED_FRAMES_WINDOW_MS = 10 * 60 * 1000

export function sseHealthBits(sse, now) {
  const bits = []
  const at = typeof now === 'number' ? now : Date.now()
  const reason = typeof sse.lastError === 'string' && sse.lastError !== '' ? ' (' + sse.lastError + ')' : ''
  if (sse.state === 'failed') bits.push('reconnect stopped' + reason)
  else if (sse.state === 'reconnecting' || (sse.state !== 'open' && sse.attempts > 0)) bits.push('reconnecting' + (sse.attempts > 0 ? ' (try ' + sse.attempts + ')' : '') + reason)
  else if (sse.recentReconnectUntil !== undefined && at < sse.recentReconnectUntil) bits.push('just reconnected' + reason)
  const lastDroppedAt = typeof sse.lastDroppedAt === 'number' ? sse.lastDroppedAt : 0
  const dropped = typeof sse.droppedFrames === 'number' ? sse.droppedFrames : 0
  if (dropped > 0 && at - lastDroppedAt <= DROPPED_FRAMES_WINDOW_MS) {
    bits.push('dropped ' + dropped + ' oversized SSE frame' + (dropped === 1 ? '' : 's') + ' (last ' + Math.max(0, Math.round((at - lastDroppedAt) / 1000)) + 's ago)')
  }
  // Parse failures are windowed too (lib/sse.js); expose the count and the last
  // error so a field report can tell "corrupt stream" from "network died".
  const parseFailures = recentParseFailures(sse, at)
  if (parseFailures > 0) {
    const lastParseError = typeof sse.lastParseError === 'string' && sse.lastParseError !== '' ? ' (' + sse.lastParseError.slice(0, 120) + ')' : ''
    bits.push(parseFailures + ' SSE parse failure' + (parseFailures === 1 ? '' : 's') + ' in the last ' + Math.round((typeof sse.parseFailureWindowMs === 'number' ? sse.parseFailureWindowMs : 600000) / 60000) + 'm' + lastParseError)
  }
  return bits
}

export function registerTools(options) {
  const tools = options.toolsService
  const dshTools = options.dshTools
  const servers = options.servers
  const board = options.board
  const collectStats = options.collectStats
  const collectSessionRows = options.collectSessionRows
  const readMessages = options.readMessages
  const collectAgents = options.collectAgents
  const collectSessionInfo = options.collectSessionInfo
  const collectSessionContext = options.collectSessionContext
  const collectModels = options.collectModels
  const collectCommands = options.collectCommands
  const collectSkills = options.collectSkills
  const collectReferences = options.collectReferences
  const runCommand = options.runCommand
  const runShell = options.runShell
  const gitStatus = options.gitStatus
  const gitDiff = options.gitDiff
  const readRemoteFile = options.readRemoteFile
  const findFiles = options.findFiles
  const findText = options.findText
  const forkSession = options.forkSession
  const summarize = options.summarize
  const initSession = options.initSession
  const sessionChildren = options.sessionChildren
  const collectSessionSearch = options.collectSessionSearch
  const collectMcpStatus = options.collectMcpStatus
  const delegations = options.delegations
  const delegationRegistry = options.delegationRegistry
  const autoArchive = options.autoArchive
  const getSubagents = options.getSubagents
  const logger = options.logger
  // `delegate.waitMs` (0 = no deadline) applies to every awaited turn this tool
  // layer starts, not only to `opencode_delegate`.
  const waitMs = typeof options.waitMs === 'number' ? options.waitMs : undefined
  const startActivation = createActivationDelegate({ servers: servers, getSubagents: getSubagents })
  // Allowed model refs, when any server restricts delegation models: advertised
  // as a parameter `enum`, so the host's schema validation refuses an illegal
  // value before the tool runs. The per-server check still runs, because a ref
  // may be legal on one machine and not on another.
  const modelEnum = modelChoices(servers)
  function modelParameter(description) {
    const spec = { type: 'string', description: description }
    if (modelEnum !== undefined) spec.enum = modelEnum
    return spec
  }
  const effect = options.effect

  /** Best-effort host log line ("日志可查") for async archive-tool outcomes. */
  function log(level, message) {
    if (logger === undefined || logger === null || typeof logger[level] !== 'function') return
    try { logger[level]('opencode-client: ' + message) } catch (error) {}
  }

  // Shared server contract (see lib/server-select.js): explicit unknown ids and
  // an omitted id with several remotes are errors, never a silent fallback to
  // the first server. Filter-style tools keep "omitted = every server".
  function resolveTarget(tool, rawId) {
    const picked = selectServer(servers, rawId)
    if (picked === null) {
      return { error: tool + ': ' + (typeof rawId === 'string' && rawId !== ''
        ? 'unknown server ' + rawId + ' (configured: ' + serverIds(servers) + ')'
        : 'no opencode server is configured') }
    }
    if (picked === undefined) {
      return { error: tool + ': server is required when several servers are configured (configured: ' + serverIds(servers) + ')' }
    }
    return { server: picked }
  }

  function resolveFilter(tool, rawId) {
    if (typeof rawId !== 'string' || rawId === '') return {}
    const found = servers.some(function (candidate) { return candidate.id === rawId })
    if (!found) return { error: tool + ': unknown server ' + rawId + ' (configured: ' + serverIds(servers) + ')' }
    return { id: rawId }
  }

  /**
   * Best-effort live liveness of one remote session, for the manual archive
   * guard ("completed in the ledger but the remote is still working").
   *
   * Order: a fresh board observation row is free and is the same fact the board
   * shows (running / background / waiting-*); otherwise one `session.get` reads
   * `time.busy` vs `time.idle` (`busy > idle` = a turn started after the last
   * settle, `busy` without `idle` = the first turn never ended). Any failure
   * resolves `{ busy: undefined }` so the caller keeps the ledger-only behaviour
   * rather than turning a transient read error into a refusal.
   */
  const LIVE_BUSY_STATUSES = ['running', 'background', 'waiting-permission', 'waiting-question']
  function liveSessionBusy(server, sessionId) {
    const observation = board !== undefined && board !== null ? board.observation : undefined
    if (observation !== undefined && observation !== null && typeof observation.rows === 'function') {
      try {
        const row = observation.rows(server.id).find(function (candidate) { return candidate.sessionId === sessionId })
        if (row !== undefined && row.stale !== true) {
          if (row.status === 'idle' || row.status === 'error') return Promise.resolve({ busy: false, source: 'observation' })
          if (LIVE_BUSY_STATUSES.indexOf(row.status) >= 0) return Promise.resolve({ busy: true, source: 'observation' })
        }
      } catch (ignored) {}
    }
    return readSessionState(server, sessionId).then(function (state) {
      // `unreadable: false` = the read succeeded; "busy unknown" is then a
      // server-shape fact (no time.busy), never a transport failure.
      if (state === null || typeof state !== 'object' || state.found !== true) return { busy: undefined, source: 'session.get', unreadable: false }
      const busyAt = state.busyAt
      const idleAt = state.idleAt
      if (typeof busyAt !== 'number') return { busy: undefined, source: 'session.get', unreadable: false }
      if (typeof idleAt !== 'number') return { busy: true, source: 'session.get', unreadable: false }
      return { busy: busyAt > idleAt, source: 'session.get', unreadable: false }
    }, function () {
      // The live state could not be read at all: callers must be able to tell
      // this apart from "read succeeded, server reports no liveness field".
      return { busy: undefined, source: 'session.get', unreadable: true }
    })
  }

  /**
   * `opencode_fork` copies the session's selection into a new session, so a fork
   * of a session someone re-pinned outside the allowlist would create a second
   * session on that model. Same best-effort read as the prompt continuation check
   * in `sendSessionMessage` (unreadable = nothing to object to).
   */
  function pinnedSessionRefusal(server, sessionId) {
    if (!hasModelAllowlist(server)) return Promise.resolve(undefined)
    return readSessionSelection(server, sessionId).then(function (current) {
      if (current.unreadable === true || current.model === undefined) return undefined
      const violation = modelViolation(server, current.model)
      return violation === undefined ? undefined : 'session ' + sessionId + ' is pinned to a model outside the allowlist: ' + violation
    })
  }

  function catalogTool(name, description, collector, label) {
    effect(function () {
      const dispose = tools.register(dshTools.defineTool({
        name: name,
        description: description,
        parameters: {
          server: { type: 'string', description: 'Only this OpenCode server id; omit for all.' },
        },
        output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
        execute: function (args) {
          const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' && args.server !== '' ? args.server : undefined
          const filter = resolveFilter(name, serverId)
          if (filter.error !== undefined) return Promise.resolve(filter.error)
          return collector(servers, filter.id).then(function (result) {
            return result.count + ' ' + label + ':\n' + result.text
          }, function (error) {
            return name + ' failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
          })
        },
      }))
      return function () { try { dispose() } catch {} }
    }, 'opencode-client: ' + name + ' tool')
  }


  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_delegate',
      description: 'Start a remote OpenCode agent as a native dsh subagent and return immediately: the child runs in the background, dsh delivers a completion notice with its final answer to this session (and wakes an idle session), and several calls in one message run concurrently. Pick the machine per call with server= — no routing, no per-server tool rows. Optionally select the remote agent/model and an explicit session title, and request structured output with schema= (the validated result arrives in the completion notice). One-shot: dsh cannot send it follow-up messages; continue the remote session later with opencode_prompt(session=...). Attachments are not supported yet.',
      parameters: {
        task: { type: 'string', required: true, description: 'The complete, self-contained task for the remote agent. It does not see this conversation, so include everything it needs.' },
        server: { type: 'string', description: 'OpenCode server id (explicit machine choice). Omit only when a single server is configured.' },
        directory: { type: 'string', description: 'Optional absolute remote working directory; the plugin maps it through pathMap like the other delegation paths.' },
        label: { type: 'string', description: 'Optional short task label shown in the dsh subagent tree and completion notice (default: the task first line, bounded).' },
        name: { type: 'string', description: 'Optional child name: 1-32 lower-case letters, digits or hyphens, starting with a letter (default: agent-N).' },
        title: { type: 'string', description: 'Optional explicit title for the remote session (default: derived from the label and task).' },
        agent: { type: 'string', description: 'Optional remote OpenCode agent name (e.g. build, plan); omit for the server default.' },
        model: modelParameter('Optional remote model as "providerID/modelID" (append "#variant" for a reasoning variant); omit for the server default. When the plugin configures delegate.allowedModels / servers[].allowedModels, the value must be one of those refs and omitting it is refused unless servers[].model is an allowed default (the schema advertises an enum only when every server is restricted and no entry uses "#*"; "#*" itself is a list marker and cannot be passed here).'),
        schema: { type: 'string', description: 'Optional JSON schema (JSON string) for structured output; the root must declare type: "object". The remote answer is validated against it before the child settles; the validated value arrives in the completion notice as "Structured result: …", and a mismatch settles the child as an error.' },
        files: { type: 'string', description: 'Unsupported for async delegation (attachments need dsh attachment refs). Passing a value returns a clear error; put files in the remote workspace instead.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      // Parallel fan-out is the whole point; each call publishes its own child
      // before returning, so concurrent calls cannot interleave state.
      isConcurrencySafe: function () { return true },
      execute: function (args, exec) { return startActivation(args, exec) },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_delegate tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_usage',
      description: 'Token and cost usage of the remote OpenCode servers (OpenCode 2 only). Reports per-server and combined totals for a time range: sessions, steps, input/output/reasoning/cache tokens, cost, tool call success rate and per-model cost attribution (the `models:` lines, priced models only). Read-only.',
      parameters: {
        server: { type: 'string', description: 'Only this OpenCode server id; omit for every configured server.' },
        days: { type: 'number', description: 'Look back this many days (default 7, 0 = all recorded history).' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const filter = resolveFilter('opencode_usage', args !== null && typeof args === 'object' && typeof args.server === 'string' && args.server !== '' ? args.server : undefined)
        if (filter.error !== undefined) return Promise.resolve(filter.error)
        const wanted = filter.id
        const rawDays = args !== null && typeof args === 'object' && typeof args.days === 'number' ? args.days : 7
        const days = Number.isFinite(rawDays) && rawDays >= 0 ? rawDays : 7
        const from = days === 0 ? 0 : Date.now() - days * 86400000
        const picked = wanted === undefined ? servers : servers.filter(function (server) { return server.id === wanted })
        const chain = picked.map(function (server) {
          return collectStats(server, { from: from }).then(function (value) { return { server: server, value: value } })
        })
        return Promise.all(chain).then(function (results) {
          const lines = ['opencode usage · last ' + (days === 0 ? 'all time' : days + ' days')]
          let supported = 0
          for (const item of results) {
            const value = item.value
            if (value === undefined || value.supported !== true) {
              lines.push('- ' + item.server.id + ': stats unavailable' + (value !== undefined && value.error ? ' (' + value.error + ')' : ''))
              continue
            }
            supported += 1
            lines.push('- ' + item.server.id + ': ' + value.sessions + ' sessions · ' + value.steps + ' steps · in ' + compactCount(value.tokens.input) + ' · out ' + compactCount(value.tokens.output) + ' · reasoning ' + compactCount(value.tokens.reasoning) + ' · cache read ' + compactCount(value.tokens.cacheRead) + ' · cost ' + value.cost.toFixed(2) + ' · tools ' + value.tools.succeeded + '/' + value.tools.calls + ' ok')
            const models = Array.isArray(value.models) ? value.models.filter(function (entry) { return entry.cost > 0 }).slice(0, 3) : []
            if (models.length > 0) lines.push('  models: ' + models.map(function (entry) { return entry.model + ' $' + entry.cost.toFixed(2) }).join(' · '))
          }
          if (supported === 0) lines.push('note: cost is only meaningful where the server has a pricing mapping; tokens are always reported as recorded.')
          return lines.join('\n')
        }, function (error) {
          return 'opencode_usage failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_usage tool')

  // Delegation ledger: the runs that already settled, which /board cannot show.
  if (delegations !== undefined && delegations !== null) effect(function () {
    function span(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
      if (ms < 1000) return ms + 'ms'
      if (ms < 60000) return (ms / 1000).toFixed(1) + 's'
      return Math.round(ms / 60000) + 'm'
    }
    function ago(at) {
      const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
      if (seconds < 60) return seconds + 's'
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) return minutes + 'm'
      const hours = Math.round(minutes / 60)
      if (hours < 48) return hours + 'h'
      return Math.round(hours / 24) + 'd'
    }
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_delegations',
      description: 'Delegation ledger of this dsh process: every run handed to a remote OpenCode agent (the native `opencode-<server>` provider), newest first, with server, task, directory, model, duration, status and failure reason. Cost/tokens are the session usage delta between the run start and settle, so one session can only have one live run at a time (a second concurrent run on the same session is rejected rather than double-counted). In-memory: it resets when dsh restarts, and the durable record of a run is the remote session itself. Read-only.',
      parameters: {
        limit: { type: 'number', description: 'Rows to return (default 20, cap 100).' },
        server: { type: 'string', description: 'Only rows recorded against this OpenCode server id. The ledger is local history, so an unknown or no-longer-configured id does not fail: rows recorded for a removed server still match, and an id with no history matches nothing.' },
        status: { type: 'string', description: 'Only one status: ok | failed | aborted | running.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const value = args !== null && typeof args === 'object' ? args : {}
        const limit = typeof value.limit === 'number' && value.limit > 0 ? Math.min(Math.floor(value.limit), 100) : 20
        const result = delegations.list({
          limit: limit,
          server: typeof value.server === 'string' && value.server !== '' ? value.server : undefined,
          status: typeof value.status === 'string' && value.status !== '' ? value.status : undefined,
        })
        const summary = result.summary
        const spend = summary.cost > 0 ? ' · $' + summary.cost.toFixed(4) + ' / ' + summary.steps + ' steps' : (summary.steps > 0 ? ' · ' + summary.steps + ' steps (unpriced)' : '')
        const lines = ['delegations · ' + summary.total + ' total · ok ' + summary.ok + ' · failed ' + summary.failed + ' · aborted ' + summary.aborted + ' · running ' + summary.running + spend]
        if (result.rows.length === 0) lines.push('(none yet — a row appears as soon as a run starts)')
        for (const row of result.rows) {
          const head = '#' + row.id + ' ' + row.server + ' ' + row.kind + (row.sessionId === null ? '' : ' ' + row.sessionId.slice(0, 12)) + ' — ' + row.status
          const timing = row.endedAt === null ? 'running for ' + span(Date.now() - row.startedAt) : span(row.durationMs) + ', started ' + ago(row.startedAt) + ' ago'
          const tokens = row.tokens === null ? '' : ' (' + compactCount(row.tokens.input) + ' in / ' + compactCount(row.tokens.output) + ' out)'
          const rowSpend = row.cost === null ? '' : (row.cost > 0 ? ' · $' + row.cost.toFixed(4) : ' · unpriced') + tokens
          const parent = row.parent === null ? '' : ' · parent ' + row.parent.slice(0, 12)
          const model = row.model === null || row.model === undefined ? '' : ' · ' + row.model
          lines.push(head + ' · ' + timing + rowSpend + parent + model + ' · ' + (row.task === null ? '(no task text)' : row.task))
          if (row.error !== null) {
            const identity = row.errorName === null ? '' : '[' + row.errorName + (row.errorCode === null ? '' : ' · ' + row.errorCode) + '] '
            lines.push('  error: ' + identity + row.error)
          }
        }
        const servers = summary.byServer.slice(0, 5).map(function (bucket) {
          return bucket.server + ' ' + bucket.total + (bucket.failed > 0 ? ' (' + bucket.failed + ' failed)' : '') + (bucket.avgMs === null ? '' : ', avg ' + span(bucket.avgMs))
        })
        if (servers.length > 0) lines.push('by server: ' + servers.join(' · '))
        return Promise.resolve(lines.join('\n'))
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_delegations tool')

  // Reversible archive for the sessions this plugin created by delegation. The
  // durable registry (lib/delegation-registry.js) is the only eligibility
  // source: a session the user created by hand is refused, never guessed from
  // its shape. Deleting a session stays out of scope (irreversible, owned by
  // OpenCode/the user).
  if (delegationRegistry !== undefined && delegationRegistry !== null) effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_session_archive',
      description: 'List, archive or unarchive the OpenCode sessions this plugin created by delegation (PATCH /session/{id} {archived:true|false}; reversible, no deletion). action=list shows at most 50 delegated sessions with server/session/title/createdAt/stopReason/archived and never message bodies; a delegation whose owning process died before settling is loaded as aborted (stale) after 24 h, so it converges instead of reading running forever and does not need force=true to archive (its live state is still checked; when that read fails, force=true is required so a possibly-active session is not hidden). action=archive|unarchive requires session=. A session this plugin did not create by delegation is refused with the reason and no request is sent. action=archive refuses a session that is still live unless force=true: a delegation whose ledger stopReason is empty (unsettled) is refused, and a settled delegation is also refused when the live state says the remote is still busy (a fresh board observation row, else a session.get read of time.busy > time.idle). When no live state can be read (older server/transport error) only the ledger stopReason decides. action=unarchive does not need a liveness check. Archived rows are kept in the durable registry past the live-row cap (up to 5000 tombstones) so a session stays restorable for a long time. On a pre-2.4 server or a strict proxy that rejects the archived list filter, action=list reports archived=unknown for sessions without an explicit archived marker (never active).',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        action: { type: 'string', description: 'list (default) | archive (hide from the default session list) | unarchive (restore).' },
        session: { type: 'string', description: 'Remote session id; required for archive / unarchive, optional filter for list.' },
        force: { type: 'boolean', description: 'archive a delegation whose run is still in progress (default false: running sessions are refused because hiding them would lose the live board row).' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const value = args !== null && typeof args === 'object' ? args : {}
        const serverId = typeof value.server === 'string' ? value.server : ''
        const session = typeof value.session === 'string' ? value.session : ''
        const action = typeof value.action === 'string' && value.action !== '' ? value.action : 'list'
        const force = value.force === true
        const pickedServer = resolveTarget('opencode_session_archive', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (action !== 'list' && action !== 'archive' && action !== 'unarchive') {
          return Promise.resolve('opencode_session_archive: action must be list, archive or unarchive')
        }
        if (action !== 'list') {
          if (session === '') return Promise.resolve('opencode_session_archive: session is required for action=' + action)
          // Never touch a session this plugin cannot prove it created. The
          // registry is the only source of that proof — no guessing.
          const registryRow = typeof delegationRegistry.get === 'function' ? delegationRegistry.get(server.id, session) : undefined
          if (registryRow === undefined && delegationRegistry.has(server.id, session) !== true) {
            return Promise.resolve('opencode_session_archive: ' + session + ' on server ' + server.id
              + ' is not a session this plugin created by delegation; only delegated sessions can be ' + (action === 'archive' ? 'archived' : 'unarchived')
              + ' (refusing, no request was sent)')
          }
          const archived = action === 'archive'
          // A delegation that has not settled (`stopReason` empty) is a live
          // run: archiving it would remove a running session from the board's
          // default view. Refuse by default; `force=true` is the explicit opt-in.
          const running = registryRow !== undefined && (registryRow.stopReason === null || registryRow.stopReason === undefined || registryRow.stopReason === '')
          if (archived === true && running === true && force !== true) {
            return Promise.resolve('opencode_session_archive: ' + session + ' on ' + server.id
              + ' is still running (the delegation has not settled); a running session must not be archived — refusing (pass force=true to archive anyway)')
          }
          // A settled ledger only says the *delegation* finished; the session can
          // have been continued since (the board would show it running). Ask the
          // live state when it is cheaply available and refuse by default. When
          // that read is unavailable (older server / transport error) keep the
          // legacy ledger-only behaviour instead of turning uncertainty into a
          // refusal — the tool description documents that fallback.
          function proceed() {
            const done = archived ? 'archived ' : 'unarchived '
            return setSessionArchived(server, session, archived).then(function () {
            // PATCH answers 204 with no body; confirm the state when the server
            // allows a read so the output states a fact, not a hope.
            return readSessionState(server, session).then(function (state) {
              if (state !== null && state.found === true && state.archived === archived) {
                delegationRegistry.markArchived(server.id, session, archived ? (typeof state.archivedAt === 'number' ? state.archivedAt : Date.now()) : null)
                return done + session + ' on ' + server.id + ' (PATCH accepted; session.get confirms ' + (archived ? 'time.archived' : 'no time.archived') + ')'
                  + (archived && force === true && running === true ? ' [forced while the delegation was still running]' : '')
              }
              if (state !== null && state.found === true) {
                // The write was accepted but the read contradicts it: report that
                // instead of claiming success, and leave the registry untouched.
                log('warn', 'opencode_session_archive: ' + server.id + '/' + session + ' PATCH accepted but session.get reports archived=' + String(state.archived) + ' (registry not updated)')
                return done + session + ' on ' + server.id + '? PATCH was accepted (HTTP 204) but session.get still reports archived=' + String(state.archived)
                  + '; this server may ignore the field (session archiving requires OpenCode >= 2.4), registry not updated'
              }
              if (state !== null && state.found === false) {
                if (archived !== true) {
                  // Unarchiving something the server no longer has: nothing
                  // permanent to claim either way.
                  log('warn', 'opencode_session_archive: ' + server.id + '/' + session + ' PATCH ' + String(action) + ' accepted but session.get returned 404 (no registry change)')
                  return done + session + ' on ' + server.id + '? PATCH was accepted (HTTP 204) but session.get returned 404; no registry change was recorded'
                }
                // The archive PATCH was accepted but the session vanished. Only
                // the durable "dealt with" marker is written, never `archivedAt`
                // — the same rule the scope-D sweep applies to a 404.
                delegationRegistry.markArchiveHandled(server.id, session, { at: Date.now(), error: 'session.get returned 404 after the archive PATCH was accepted' })
                log('info', 'opencode_session_archive: ' + server.id + '/' + session + ' PATCH accepted but session.get returned 404; archiveHandledAt recorded, archivedAt not written')
                return done + session + ' on ' + server.id + ' (PATCH accepted; session.get returned 404 — archiveHandledAt recorded, archivedAt not written)'
              }
              // Unverifiable answer (unexpected shape): never record a
              // permanent marker; the next read or the sweep can retry.
              if (archived === true) {
                delegationRegistry.markArchiveFailure(server.id, session, { at: Date.now(), error: 'session.get returned an unreadable state after the archive PATCH' })
              }
              log('warn', 'opencode_session_archive: ' + server.id + '/' + session + ' state not verified after PATCH (unreadable session.get answer)')
              return done + session + ' on ' + server.id + '? PATCH was accepted (HTTP 204) but session.get returned an unreadable state; no permanent marker was written'
            }, function (error) {
              // The confirmation read failed: mirror the sweep policy — record
              // retry bookkeeping for an archive, never a permanent marker, and
              // leave an unarchive untouched (its archivedAt stays authoritative).
              const message = String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
              if (archived === true) {
                delegationRegistry.markArchiveFailure(server.id, session, { at: Date.now(), error: 'session.get after the archive PATCH failed: ' + message })
              }
              log('warn', 'opencode_session_archive: ' + server.id + '/' + session + ' state not verified after PATCH: ' + message)
              return done + session + ' on ' + server.id + ' (PATCH accepted; state not verified: ' + message + ')'
                + (archived === true ? ' — retry bookkeeping recorded, archivedAt not written' : ' — registry not updated')
            })
          }, function (error) {
            return 'opencode_session_archive failed: ' + describeArchiveFailure(error)
          })
          }
          if (archived !== true || force === true) return proceed()
          return liveSessionBusy(server, session).then(function (live) {
            if (live.busy === true) {
              const source = live.source === 'observation' ? 'the board observation' : 'session.get (time.busy > time.idle)'
              return 'opencode_session_archive: ' + session + ' on ' + server.id
                + ' is still running on the remote (the delegation settled, but ' + source + ' reports it busy); a live session must not be archived — refusing (pass force=true to archive anyway)'
            }
            // A stale orphan is the one row where the ledger cannot vouch for
            // "not running": if the liveness read itself fails, do not hide a
            // session that might still be active. `force=true` remains the
            // explicit override.
            if (live.unreadable === true && registryRow !== undefined && registryRow.stale === true && force !== true) {
              return 'opencode_session_archive: ' + session + ' on ' + server.id
                + ' is a stale orphan (its owning process died before settling) and its live state could not be read; refusing to hide a session that might still be active — pass force=true to archive anyway'
            }
            return proceed()
          })
        }
        // list: registry rows are the truth, the server only adds title +
        // archive state. A session= filter on an unregistered id is an explicit
        // "not delegated", not an empty list.
        if (session !== '' && delegationRegistry.has(server.id, session) !== true) {
          return Promise.resolve('opencode_session_archive: ' + session + ' on server ' + server.id
            + ' is not a session this plugin created by delegation (the registry only knows plugin-delegated sessions; no request was sent)')
        }
        const listed = delegationRegistry.list({
          serverId: server.id,
          sessionId: session === '' ? undefined : session,
          limit: ARCHIVE_LIST_LIMIT,
        })
        return collectSessionArchiveStates(server, listed.rows.map(function (row) { return row.sessionId })).then(function (result) {
          const rendered = renderArchiveList({
            server: server,
            rows: listed.rows,
            total: listed.total,
            result: result,
            storage: delegationRegistry.describeStorage(),
          })
          // Scope D: the list is the natural place to report the last automatic
          // sweep (archived count / last error), without a second tool.
          if (autoArchive !== undefined && autoArchive !== null && typeof autoArchive.snapshot === 'function') {
            const sweep = describeAutoArchive(autoArchive.snapshot())
            return sweep === undefined ? rendered : rendered + '\nauto-archive: ' + sweep
          }
          return rendered
        }, function (error) {
          return 'opencode_session_archive failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_session_archive tool')


  effect(function () {
    function ago(at) {
      if (typeof at !== 'number' || !Number.isFinite(at)) return ''
      const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
      if (seconds < 60) return seconds + 's'
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) return minutes + 'm'
      const hours = Math.round(minutes / 60)
      if (hours < 48) return hours + 'h'
      return Math.round(hours / 24) + 'd'
    }
    function one(row) {
      const title = typeof row.title === 'string' && row.title !== '' ? row.title : row.sessionId.slice(0, 14)
      const directory = typeof row.directory === 'string' && row.directory !== '' ? ' (' + row.directory + ')' : ''
      const child = row.childCount > 0 ? ' +' + row.childCount + 'child' : ''
      return row.serverId + ' ' + row.sessionId + ' ' + title + directory + child + ' — ' + row.status
    }
    function detail(row) {
      if (row.pending !== null && row.pending !== undefined) return ' · ' + row.pending.detail + ' (waited ' + ago(row.pending.at) + ')'
      if (row.job !== null && row.job !== undefined) {
        // Background jobs outlive the turn: show what is running and for how long.
        const label = row.job.command !== '' ? row.job.command : (row.job.title !== '' ? row.job.title : row.job.kind)
        const extra = row.jobCount > 1 ? ' +' + String(row.jobCount - 1) + ' more' : ''
        return ' · background ' + row.job.kind + ': ' + label.slice(0, 120) + ' (' + ago(row.job.startedAt !== undefined ? row.job.startedAt : row.since) + ')' + extra
      }
      if (row.progress !== null && row.progress !== undefined && row.progress.tool) return ' · tool ' + row.progress.tool + ' (' + ago(row.since) + ')'
      if (typeof row.childBackground === 'number' && row.childBackground > 0) return ' · ' + row.childBackground + ' child job(s) in background'
      if (row.stale === true) return ' · stale'
      return row.updatedAt !== undefined && row.updatedAt !== null ? ' · ' + ago(row.updatedAt) : ''
    }
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_board',
      description: 'Session board across every configured OpenCode server: which sessions are running right now, which are waiting for the user (permission or question), and which have background jobs still working after their turn ended (shell scripts etc., OpenCode 2 only). Read-only. Prefer this over guessing when the user asks what remote OpenCode is doing or whether anything needs them.',
      parameters: {
        server: { type: 'string', description: 'Only this OpenCode server id; omit for every configured server.' },
        idle: { type: 'number', description: 'How many idle sessions to include (default 5, cap 30).' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const filter = resolveFilter('opencode_board', args !== null && typeof args === 'object' && typeof args.server === 'string' && args.server !== '' ? args.server : undefined)
        if (filter.error !== undefined) return Promise.resolve(filter.error)
        const wanted = filter.id
        const rawIdle = args !== null && typeof args === 'object' && typeof args.idle === 'number' ? args.idle : 5
        const idleLimit = Number.isFinite(rawIdle) && rawIdle >= 0 ? Math.min(Math.floor(rawIdle), 30) : 5
        return board.refreshAll().then(function () {
          // Filter before partitioning, not after: the counts in the title and
          // in "finished, not looked at"/"idle" must describe the selected
          // server, not a global partition whose visible rows were then sliced.
          const snapshot = board.snapshot({ idleLimit: idleLimit, serverId: wanted })
          const pick = function (rows) {
            return wanted === undefined ? rows : rows.filter(function (row) { return row.serverId === wanted })
          }
          // Header/health only describe what this call was asked about: a
          // filtered board must not claim another machine is live or unhealthy.
          const scope = wanted === undefined ? servers : servers.filter(function (server) { return server.id === wanted })
          const live = scope.filter(function (server) { return server.sse !== undefined && server.sse.state === 'open' }).map(function (server) { return server.id })
          const heading = wanted === undefined ? 'opencode board' : 'opencode board · ' + wanted
          const lines = [heading + ' · ' + live.length + '/' + scope.length + ' live (' + (live.join(', ') || 'none') + ')']
          // Listing size per remote, and whether the aggregation cap cut it
          // short: a >cap fleet used to look complete while missing sessions.
          // A server whose info is missing (first refresh not finished) omits the
          // row instead of reporting a misleading `0`.
          const sessionCounts = scope.map(function (server) {
            const info = typeof board.serverInfo === 'function' ? board.serverInfo(server.id) : undefined
            if (info === undefined || typeof info.sessions !== 'number') return null
            const notes = []
            if (info.truncated === true) {
              // Print the rows actually aggregated, not an assumed 1500: the
              // request cap can bind before the row cap when a server/proxy
              // serves pathologically small pages.
              const shown = typeof info.sessions === 'number' ? info.sessions : SESSION_MAX_SESSIONS
              const reason = info.limitReason === 'pages' ? ', request cap reached' : (info.limitReason === 'loop' ? ', cursor repeated' : '')
              notes.push('truncated, showing first ' + shown + ' (cap ' + SESSION_MAX_SESSIONS + reason + ')')
            }
            // Default-visible listing fell back to the 2.2.1 shape: a pre-2.4
            // server/proxy rejected `archived:false`, so archived sessions stay in
            // this view. Say it instead of pretending the filter is applied.
            if (info.archivedFilter === 'unsupported') notes.push('archived filter unsupported, archived sessions included')
            return server.id + ' ' + info.sessions + (notes.length === 0 ? '' : ' (' + notes.join('; ') + ')')
          }).filter(function (row) { return row !== null })
          if (sessionCounts.length > 0) lines.push('sessions: ' + sessionCounts.join(' | '))
          // Health: generation drift, probe reasons, SSE reconnects.
          const health = scope.map(function (server) {
            const bits = []
            if (apiVersionOf(server) === '1') bits.push('API v1 (unsupported)')
            const probe = server.versionProbe
            if (probe !== undefined && probe !== null && typeof probe.reason === 'string' && probe.reason !== 'probe-ok') bits.push('probe: ' + probe.reason + (probe.detail ? ' (' + probe.detail + ')' : ''))
            if (server.sse !== undefined && server.sse !== null) {
              for (const bit of sseHealthBits(server.sse)) bits.push(bit)
            }
            return bits.length === 0 ? null : server.id + ': ' + bits.join(' · ')
          }).filter(Boolean)
          if (health.length > 0) lines.push('health: ' + health.join(' | '))
          // Scope D: surface the auto-archive status on the board tool when the
          // operator enabled it; the default (off) stays out of the way.
          if (autoArchive !== undefined && autoArchive !== null && typeof autoArchive.snapshot === 'function') {
            const sweep = describeAutoArchive(autoArchive.snapshot())
            if (sweep !== undefined) lines.push('auto-archive: ' + sweep)
          }
          const needsMe = pick(snapshot.needsMe)
          const unseen = pick(snapshot.unseen === undefined ? [] : snapshot.unseen)
          const running = pick(snapshot.running)
          const background = pick(snapshot.background === undefined ? [] : snapshot.background)
          const broken = pick(snapshot.unknown)
          const idle = pick(snapshot.idle)
          lines.push('')
          lines.push('needs you (' + needsMe.length + ')')
          if (needsMe.length === 0) lines.push('- none')
          for (const row of needsMe) lines.push('- ' + one(row) + detail(row))
          lines.push('')
          lines.push('finished, not looked at (' + (snapshot.unseenCount === undefined ? unseen.length : snapshot.unseenCount) + ')')
          if (unseen.length === 0) lines.push('- none')
          for (const row of unseen) lines.push('- ' + one(row) + detail(row))
          lines.push('')
          lines.push('running (' + running.length + ')')
          if (running.length === 0) lines.push('- none')
          for (const row of running) lines.push('- ' + one(row) + detail(row))
          lines.push('')
          lines.push('background (' + background.length + ')')
          if (background.length === 0) lines.push('- none')
          for (const row of background) lines.push('- ' + one(row) + detail(row))
          if (broken.length > 0) {
            lines.push('')
            lines.push('error/unknown (' + broken.length + ')')
            for (const row of broken) lines.push('- ' + one(row))
          }
          lines.push('')
          lines.push('idle ' + snapshot.idleCount + ' (showing ' + idle.length + ')')
          for (const row of idle) lines.push('- ' + one(row) + detail(row))
          return lines.join('\n')
        }, function (error) {
          return 'opencode_board failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_board tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_sessions',
      description: 'List sessions (conversations) on the configured remote OpenCode servers: server, workspace directory, title, last update and session id. Read-only.',
      parameters: {
        server: { type: 'string', description: 'Only this OpenCode server id; omit to list every configured server.' },
        directory: { type: 'string', description: 'Only sessions whose absolute directory starts with this prefix.' },
        query: { type: 'string', description: 'Only sessions whose title contains this text.' },
        limit: { type: 'number', description: 'Maximum rows (default 50, cap 200).' },
        archived: { type: 'boolean', description: 'List archived sessions instead of active ones.' },
        cursor: { type: 'string', description: 'Opaque page cursor from a previous call; requires a single server.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const filter = resolveFilter('opencode_sessions', args !== null && typeof args === 'object' && typeof args.server === 'string' && args.server !== '' ? args.server : undefined)
        if (filter.error !== undefined) return Promise.resolve(filter.error)
        const server = filter.id
        const directory = args !== null && typeof args === 'object' && typeof args.directory === 'string' && args.directory !== '' ? args.directory : undefined
        const query = args !== null && typeof args === 'object' && typeof args.query === 'string' && args.query !== '' ? args.query : undefined
        const rawLimit = args !== null && typeof args === 'object' && typeof args.limit === 'number' ? args.limit : 50
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : 50
        const archived = args !== null && typeof args === 'object' && args.archived === true
        const cursor = args !== null && typeof args === 'object' && typeof args.cursor === 'string' && args.cursor !== '' ? args.cursor : undefined
        return collectSessionRows(servers, server, directory, query, limit, { archived: archived, cursor: cursor }).then(function (result) {
          // Natural paging: each call serves one server page (limit <= 200) and
          // the cursor continues right after the last printed row. A cursor is
          // server-specific, so with several servers the tool says to pass
          // `server=` instead of pretending the listing is complete.
          const moreNote = result.truncated === true
            ? '\nnote: more sessions exist'
              + (Array.isArray(result.truncatedServers) && result.truncatedServers.length > 0 ? ' on ' + result.truncatedServers.join(', ') : '')
              + (result.nextCursor !== undefined
                ? '; the next cursor continues after the last row shown'
                : (result.cursorUnsafe === true
                  ? '; this server returned more rows than the requested limit, so no cursor is handed out (it would skip rows) — raise limit or narrow with query=/directory='
                  : '; a cursor addresses one server — pass server=<id> to page it, or narrow with query=/directory='))
            : ''
          return result.count + ' remote session(s), showing ' + result.shown + ':\n' + result.text
            + (result.archivedFilterUnsupported === true ? '\nnote: this server does not support the archived filter; the default view may include archived sessions' : '')
            + moreNote
            + (result.nextCursor === undefined ? '' : '\n(next cursor: ' + result.nextCursor + ')')
        }, function (error) {
          return 'opencode_sessions failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_sessions tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_messages',
      description: 'Read the last messages of one remote OpenCode session (text, tool and file content; tool lines include the input summary and the first output line). Read-only. Use it to decide whether a session is the right one to continue. On OpenCode 2 pass type= to read only one message kind (e.g. assistant, user, shell, system, synthetic, idle); without type, bookkeeping messages are hidden.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        session: { type: 'string', required: true, description: 'Remote session id from opencode_sessions.' },
        limit: { type: 'number', description: 'Number of latest messages (default 20, cap 200).' },
        type: { type: 'string', description: 'Optional message type filter: user | assistant | synthetic | system | shell | skill | idle | compaction | agent-switched | model-switched | location-switched. OpenCode 2 filters server-side.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const session = args !== null && typeof args === 'object' && typeof args.session === 'string' ? args.session : ''
        const pickedServer = resolveTarget('opencode_messages', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (session === '') return Promise.resolve('opencode_messages: session is required')
        const rawLimit = args !== null && typeof args === 'object' && typeof args.limit === 'number' ? args.limit : 20
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : 20
        const type = args !== null && typeof args === 'object' && typeof args.type === 'string' && args.type !== '' ? args.type : undefined
        return readMessages(server, session, limit, type).then(function (messages) {
          const lines = messages.map(function (message) { return '[' + message.role + '] ' + message.text })
          return 'server ' + server.id + ' session ' + session + ' (' + messages.length + ' message(s)):\n' + (lines.length === 0 ? '(no text messages)' : lines.join('\n'))
        }, function (error) {
          return 'opencode_messages failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_messages tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_agents',
      description: 'List agents advertised by the configured OpenCode servers (primary and subagent, native/custom). Read-only. Use it before opencode_delegate when you need to pick an agent name (build/plan/explore/general/...).',
      parameters: {
        server: { type: 'string', description: 'Only this OpenCode server id; omit for all.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' && args.server !== '' ? args.server : undefined
        const filter = resolveFilter('opencode_agents', serverId)
        if (filter.error !== undefined) return Promise.resolve(filter.error)
        return collectAgents(servers, filter.id).then(function (result) {
          return result.count + ' agent(s):\n' + result.text
        }, function (error) {
          return 'opencode_agents failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_agents tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_session_info',
      description: 'Read the metadata, todo list, outcome/cost/tokens and changed-file diff of one remote OpenCode session. Read-only. OpenCode 2 has no todo endpoint, so the todo list is derived from the last todowrite tool call in the session. Use it to judge what a session did before continuing it.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        session: { type: 'string', required: true, description: 'Remote session id.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const session = args !== null && typeof args === 'object' && typeof args.session === 'string' ? args.session : ''
        const pickedServer = resolveTarget('opencode_session_info', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (session === '') return Promise.resolve('opencode_session_info: session is required')
        return collectSessionInfo(server, session).then(function (info) {
          const data = info.session
          const lines = []
          lines.push('session ' + session + ' on ' + server.id)
          lines.push('title: ' + (typeof data.title === 'string' ? data.title : '(untitled)'))
          const infoDirectory = typeof data.directory === 'string' ? data.directory : (data.location !== null && typeof data.location === 'object' && typeof data.location.directory === 'string' ? data.location.directory : undefined)
          lines.push('directory: ' + (infoDirectory === undefined ? '?' : infoDirectory))
          if (typeof data.agent === 'string') lines.push('agent: ' + data.agent)
          if (data.model !== null && typeof data.model === 'object') {
            const label = modelLabel(data.model)
            lines.push('model: ' + (label === undefined ? String(data.model.providerID) + '/' + String(data.model.id) : label))
          } else {
            lines.push('model: (server default)')
          }
          if (typeof data.parentID === 'string' && data.parentID !== '') lines.push('parent session: ' + data.parentID)
          if (data.fork !== null && typeof data.fork === 'object' && typeof data.fork.sessionID === 'string') lines.push('forked from: ' + data.fork.sessionID)
          if (data.time !== null && typeof data.time === 'object') {
            const created = typeof data.time.created === 'number' ? new Date(data.time.created).toISOString().replace('T', ' ').slice(0, 19) : undefined
            const updated = typeof data.time.updated === 'number' ? new Date(data.time.updated).toISOString().replace('T', ' ').slice(0, 19) : undefined
            if (created !== undefined) lines.push('created: ' + created)
            if (updated !== undefined) lines.push('updated: ' + updated)
          }
          if (data.summary !== null && typeof data.summary === 'object') lines.push('summary: +' + String(data.summary.additions) + ' -' + String(data.summary.deletions) + ' (' + String(data.summary.files) + ' files)')
          if (data.cost !== undefined) lines.push('cost: ' + String(data.cost))
          if (info.todosSupported === false) {
            lines.push('todos: not available on this server')
          } else {
            lines.push('todos (' + info.todos.length + ')' + (info.todosDerived === true ? ' [derived from the last todowrite call]' : '') + ':')
            for (const todo of info.todos.slice(0, 20)) lines.push('  - [' + (typeof todo.status === 'string' ? todo.status : '?') + '] ' + (typeof todo.content === 'string' ? todo.content : ''))
          }
          if (typeof data.outcome === 'string') lines.push('outcome: ' + data.outcome)
          if (data.tokens !== null && typeof data.tokens === 'object') lines.push('tokens: in ' + String(data.tokens.input) + ', out ' + String(data.tokens.output) + (data.tokens.reasoning === undefined ? '' : ', reasoning ' + String(data.tokens.reasoning)))
          lines.push('diff (' + info.diffs.length + '):')
          for (const diff of info.diffs.slice(0, 20)) lines.push('  - ' + (typeof diff.file === 'string' ? diff.file : '?') + ' (+' + String(diff.additions) + ' -' + String(diff.deletions) + ')')
          return lines.join('\n')
        }, function (error) {
          return 'opencode_session_info failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_session_info tool')

  // Context occupancy: the messages the remote model is actually carrying.
  // Read-only metadata only — the endpoint returns the whole context window, so
  // the tool prints counts/tokens/times instead of message bodies.
  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_session_context',
      description: 'Summarize the model context of one remote OpenCode session (requires OpenCode >= 2.4): total messages, counts by type, earliest/latest time, cost, the last few message ids and two token views — per-step sums measure consumption, not the current window (cached context repeats), while `window` approximates the current window from the last assistant input + cache read. Message text and tool output are NOT returned. Read-only: one GET (plus the cached version probe), never writes remote state.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        session: { type: 'string', required: true, description: 'Remote session id.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const session = args !== null && typeof args === 'object' && typeof args.session === 'string' ? args.session : ''
        const pickedServer = resolveTarget('opencode_session_context', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (session === '') return Promise.resolve('opencode_session_context: session is required')
        // The endpoint landed in 2.4: answer 2.0–2.3 with the version hint
        // before calling (same policy as opencode_inbox), so an old server is
        // never reported as "session not found" because of a bare 404.
        return sessionContextCompatibilityHint(server).then(function (hint) {
          if (hint !== null) return hint
          return collectSessionContext(server, session).then(function (result) {
            return result.text
          }, function (error) {
            return 'opencode_session_context failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
          })
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_session_context tool')


  catalogTool('opencode_models', 'List LLM providers and model ids available on the configured OpenCode servers (credentials are never returned). Read-only. Use it to pick a "provider/model" for opencode_delegate.', collectModels, 'provider(s)')
  catalogTool('opencode_commands', 'List custom OpenCode commands (name, description, agent/model) available on the configured servers. Read-only. Execute one with opencode_command.', collectCommands, 'command(s)')
  catalogTool('opencode_skills', 'List Agent Skills visible to the configured OpenCode servers (name, description, location; contents omitted). Read-only.', collectSkills, 'skill(s)')
  catalogTool('opencode_references', 'List project references configured on the configured OpenCode servers. Read-only.', collectReferences, 'reference(s)')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_command',
      description: 'Run one OpenCode command (for example /init) inside an existing remote session and return its final text. The session id comes from opencode_sessions.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        session: { type: 'string', required: true, description: 'Remote session id.' },
        command: { type: 'string', required: true, description: 'Command name without the leading slash (e.g. init).' },
        arguments: { type: 'string', description: 'Optional command arguments (may be empty).' },
        directory: { type: 'string', description: 'Optional remote directory override.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const session = args !== null && typeof args === 'object' && typeof args.session === 'string' ? args.session : ''
        const command = args !== null && typeof args === 'object' && typeof args.command === 'string' ? args.command.replace(/^\//, '') : ''
        const pickedServer = resolveTarget('opencode_command', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (session === '' || command === '') return Promise.resolve('opencode_command: session and command are required')
        const commandArguments = args !== null && typeof args === 'object' && typeof args.arguments === 'string' ? args.arguments : ''
        const directory = args !== null && typeof args === 'object' && typeof args.directory === 'string' && args.directory !== '' ? args.directory : undefined
        return runCommand(server, session, command, commandArguments, directory, waitMs).then(function (result) {
          return 'server ' + server.id + ' session ' + result.sessionId + ' /' + command + ':\n\n' + result.text
        }, function (error) {
          return 'opencode_command failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_command tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_shell',
      description: 'Run a shell command inside an existing remote OpenCode session and return its output. Use it for deterministic verification (git status, ls, build commands) without asking the remote agent to plan.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        session: { type: 'string', required: true, description: 'Remote session id.' },
        command: { type: 'string', required: true, description: 'Shell command to run on the remote machine.' },
        directory: { type: 'string', description: 'Optional remote directory override. The shell runs in this directory when given, else in the session workspace.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const session = args !== null && typeof args === 'object' && typeof args.session === 'string' ? args.session : ''
        const command = args !== null && typeof args === 'object' && typeof args.command === 'string' ? args.command : ''
        const pickedServer = resolveTarget('opencode_shell', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (session === '' || command === '') return Promise.resolve('opencode_shell: session and command are required')
        const directory = args !== null && typeof args === 'object' && typeof args.directory === 'string' && args.directory !== '' ? args.directory : undefined
        return runShell(server, session, command, directory).then(function (result) {
          return 'server ' + server.id + ' session ' + result.sessionId + ' $ ' + command + '\n\n' + result.text
        }, function (error) {
          return 'opencode_shell failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_shell tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_git_status',
      description: 'Read the git working-tree status of a remote OpenCode workspace (changed files with additions/deletions). Read-only. Use it to verify what a remote agent changed.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        directory: { type: 'string', description: 'Remote directory; defaults to the server directory.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const pickedServer = resolveTarget('opencode_git_status', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        const directory = args !== null && typeof args === 'object' && typeof args.directory === 'string' && args.directory !== '' ? args.directory : server.directory
        return gitStatus(server, directory).then(function (result) {
          return 'server ' + server.id + (directory === undefined ? '' : ' ' + directory) + ': ' + result.files.length + ' changed file(s)\n' + result.text
        }, function (error) {
          return 'opencode_git_status failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_git_status tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_git_diff',
      description: 'Read the changed-file summary of a remote OpenCode workspace. mode=git (default, working tree), branch or committed; patch=true also includes per-file patches (truncated). Read-only.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        directory: { type: 'string', description: 'Remote directory; defaults to the server directory.' },
        mode: { type: 'string', description: 'git (default, working tree), branch or committed.' },
        patch: { type: 'boolean', description: 'Include per-file patches (truncated to 20k characters).' },
        untracked: { type: 'string', description: 'Include untracked files ("files") or folders ("folders") in the diff.' },
        base: { type: 'string', description: 'Optional base revision/ref for the diff.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const pickedServer = resolveTarget('opencode_git_diff', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        const directory = args !== null && typeof args === 'object' && typeof args.directory === 'string' && args.directory !== '' ? args.directory : server.directory
        const requestedMode = args !== null && typeof args === 'object' && typeof args.mode === 'string' ? args.mode : 'git'
        const mode = requestedMode === 'branch' || requestedMode === 'committed' ? requestedMode : 'git'
        const patch = args !== null && typeof args === 'object' && args.patch === true
        const rawUntracked = args !== null && typeof args === 'object' && typeof args.untracked === 'string' ? args.untracked : undefined
        const untracked = rawUntracked === 'files' || rawUntracked === 'folders' ? rawUntracked : (args !== null && typeof args === 'object' && args.untracked === true ? 'files' : undefined)
        const base = args !== null && typeof args === 'object' && typeof args.base === 'string' && args.base !== '' ? args.base : undefined
        return gitDiff(server, directory, mode, patch, { untracked: untracked, base: base }).then(function (result) {
          return 'server ' + server.id + ' diff (' + mode + '):\n\n' + result.text
        }, function (error) {
          return 'opencode_git_diff failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_git_diff tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_read_file',
      description: 'Read one file from a remote OpenCode workspace (text). Read-only. Path is relative to the remote directory.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        directory: { type: 'string', description: 'Remote directory; defaults to the server directory.' },
        path: { type: 'string', required: true, description: 'File path relative to the remote directory.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const path = args !== null && typeof args === 'object' && typeof args.path === 'string' ? args.path : ''
        const pickedServer = resolveTarget('opencode_read_file', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (path === '') return Promise.resolve('opencode_read_file: path is required')
        const directory = args !== null && typeof args === 'object' && typeof args.directory === 'string' && args.directory !== '' ? args.directory : server.directory
        return readRemoteFile(server, directory, path).then(function (result) {
          return 'server ' + server.id + ' ' + path + (result.binary ? ' (binary)' : '') + ':\n\n' + result.text
        }, function (error) {
          return 'opencode_read_file failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_read_file tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_find',
      description: 'Search a remote OpenCode workspace. kind=file (default) searches file paths; kind=text searches file contents. Read-only. query is a plain substring on OpenCode 2 (glob characters are stripped as a fallback for file search). OpenCode 2 removed content search, so kind=text there runs a workspace grep through the shell and returns path:line: text (literal substring, first 100 matches).',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        directory: { type: 'string', description: 'Remote directory; defaults to the server directory.' },
        query: { type: 'string', required: true, description: 'Glob (file path search) or text pattern (content search).' },
        kind: { type: 'string', description: 'file (default), dir (directory paths) or text (content search).' },
        limit: { type: 'number', description: 'Maximum file results (default 50, cap 200).' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const query = args !== null && typeof args === 'object' && typeof args.query === 'string' ? args.query : ''
        const pickedServer = resolveTarget('opencode_find', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (query === '') return Promise.resolve('opencode_find: query is required')
        const directory = args !== null && typeof args === 'object' && typeof args.directory === 'string' && args.directory !== '' ? args.directory : server.directory
        const rawKind = args !== null && typeof args === 'object' && typeof args.kind === 'string' ? args.kind : 'file'
        const kind = rawKind === 'text' ? 'text' : (rawKind === 'dir' || rawKind === 'directory' ? 'dir' : 'file')
        const rawLimit = args !== null && typeof args === 'object' && typeof args.limit === 'number' ? args.limit : 50
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : 50
        const pending = kind === 'text' ? findText(server, directory, query) : findFiles(server, directory, query, limit, kind)
        return pending.then(function (result) {
          return 'server ' + server.id + ' ' + kind + ' search "' + query + '": ' + result.count + ' result(s)\n' + result.text
        }, function (error) {
          return 'opencode_find failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_find tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_fork',
      description: 'Fork one remote OpenCode session into a new branch conversation. Read-mostly: it only creates a new session. Use opencode_sessions afterwards to find the new id.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        session: { type: 'string', required: true, description: 'Remote session id to fork.' },
        message: { type: 'string', description: 'Optional message id to fork at.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const session = args !== null && typeof args === 'object' && typeof args.session === 'string' ? args.session : ''
        const pickedServer = resolveTarget('opencode_fork', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (session === '') return Promise.resolve('opencode_fork: session is required')
        const message = args !== null && typeof args === 'object' && typeof args.message === 'string' ? args.message : undefined
        return pinnedSessionRefusal(server, session).then(function (refusal) {
          if (refusal !== undefined) return 'opencode_fork: ' + refusal
          return forkSession(server, session, message).then(function (created) {
            return 'forked ' + session + ' -> ' + created.id + ' | ' + created.title
          }, function (error) {
            return 'opencode_fork failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
          })
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_fork tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_summarize',
      description: 'Summarize/compact one remote OpenCode session. Mutating: it updates the session history summary. OpenCode 1 requires model "provider/model" from opencode_models; OpenCode 2 maps this to compact and uses the session\'s own model.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        session: { type: 'string', required: true, description: 'Remote session id.' },
        model: { type: 'string', description: 'Model as "providerID/modelID" (from opencode_models); OpenCode 2 also accepts "providerID/modelID#variant".' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const session = args !== null && typeof args === 'object' && typeof args.session === 'string' ? args.session : ''
        const pickedServer = resolveTarget('opencode_summarize', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        const model = parseModel(args !== null && typeof args === 'object' ? args.model : undefined)
        if (session === '') return Promise.resolve('opencode_summarize: session is required')
        return summarize(server, session, model === undefined ? undefined : model.providerID, model === undefined ? undefined : model.modelID).then(function (done) {
          return done ? 'summarized ' + session + ' on ' + server.id : 'summarize returned false for ' + session
        }, function (error) {
          return 'opencode_summarize failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_summarize tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_init',
      description: 'Run the remote /init flow (writes/updates AGENTS.md in the session workspace). Mutating: requires confirm=true. OpenCode 2 runs the built-in init command with the session\'s own agent/model.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        session: { type: 'string', required: true, description: 'Remote session id whose directory receives AGENTS.md.' },
        model: { type: 'string', description: 'Model as "providerID/modelID".' },
        confirm: { type: 'boolean', required: true, description: 'Must be true; init writes AGENTS.md.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const session = args !== null && typeof args === 'object' && typeof args.session === 'string' ? args.session : ''
        const pickedServer = resolveTarget('opencode_init', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        const model = parseModel(args !== null && typeof args === 'object' ? args.model : undefined)
        if (args === null || typeof args !== 'object' || args.confirm !== true) return Promise.resolve('opencode_init: confirm must be true (it writes AGENTS.md)')
        if (session === '') return Promise.resolve('opencode_init: session is required')
        return initSession(server, session, model === undefined ? undefined : model.providerID, model === undefined ? undefined : model.modelID, waitMs).then(function (done) {
          return done ? 'initialized ' + session + ' on ' + server.id + ' (AGENTS.md written)' : 'init returned false for ' + session
        }, function (error) {
          return 'opencode_init failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_init tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_children',
      description: 'List child sessions created from one remote OpenCode session (e.g. by opencode subagents). Read-only. Each row shows the model, agent, outcome and cost the server reports for the child (omitted when absent; cost only above zero).',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        session: { type: 'string', required: true, description: 'Remote parent session id.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const session = args !== null && typeof args === 'object' && typeof args.session === 'string' ? args.session : ''
        const pickedServer = resolveTarget('opencode_children', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (session === '') return Promise.resolve('opencode_children: session is required')
        return sessionChildren(server, session).then(function (result) {
          return 'server ' + server.id + ' session ' + session + ': ' + result.count + ' child session(s)\n' + result.text
        }, function (error) {
          return 'opencode_children failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_children tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_progress',
      description: 'Show live progress of active remote OpenCode runs (current tool/step, elapsed time, output tail). Read-only. Use it while a long delegation is running.',
      parameters: {
        server: { type: 'string', description: 'Only this OpenCode server id; omit for all.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const filter = resolveFilter('opencode_progress', args !== null && typeof args === 'object' && typeof args.server === 'string' && args.server !== '' ? args.server : undefined)
        if (filter.error !== undefined) return Promise.resolve(filter.error)
        const serverId = filter.id
        const lines = []
        let chain = Promise.resolve()
        for (const server of servers) {
          if (serverId !== undefined && server.id !== serverId) continue
          chain = chain.then(function () {
            const rows = []
            const seen = new Set()
            if (server.progress instanceof Map) {
              for (const entry of server.progress.entries()) {
                const progress = entry[1]
                if (progress === null || typeof progress !== 'object' || progress.status === 'idle') continue
                seen.add(entry[0])
                const elapsed = typeof progress.since === 'number' ? Math.max(0, Math.round((Date.now() - progress.since) / 1000)) : null
                rows.push('- [' + server.id + '] ' + entry[0] + ': ' + (progress.tool === null || progress.tool === undefined ? progress.status : progress.status + ' · ' + progress.tool) + (elapsed === null ? '' : ' (' + String(elapsed) + 's)') + (typeof progress.tail === 'string' && progress.tail !== '' ? '\n  tail: ' + progress.tail.replace(/\s+/g, ' ').slice(-200) : ''))
              }
            }
            function flush(withStatus) {
              if (withStatus === true && rows.length === 0) {
                return collectStatus(server).then(function (statuses) {
                  const running = Object.keys(statuses).filter(function (sessionId) {
                    const status = statuses[sessionId]
                    return status !== null && typeof status === 'object' && status.type !== 'idle'
                  })
                  if (running.length === 0) {
                    // fall through to background jobs below
                  } else {
                    for (const sessionId of running) rows.push('- [' + server.id + '] ' + sessionId + ': ' + String(statuses[sessionId].type) + ' (no progress event yet)')
                  }
                  return appendJobs()
                }, function () {
                  // Liveness unavailable is not the same as "no work": keep the
                  // background-job view (and say why the busy list is missing).
                  lines.push('- [' + server.id + '] liveness unavailable (session/active failed)')
                  return appendJobs(true)
                })
              }
              return appendJobs()
            }
            function appendJobs(livenessUnknown) {
              return collectJobs(server).then(function (result) {
                if (result.supported === true) {
                  for (const job of result.jobs) {
                    if (seen.has(job.sessionID)) continue
                    seen.add(job.sessionID)
                    const elapsed = typeof job.startedAt === 'number' ? Math.max(0, Math.round((Date.now() - job.startedAt) / 1000)) : null
                    const label = (job.command !== '' ? job.command : job.title).replace(/\s+/g, ' ').slice(-160)
                    rows.push('- [' + server.id + '] ' + job.sessionID + ': background · ' + job.kind + ' · ' + label + (elapsed === null ? '' : ' (' + String(elapsed) + 's)'))
                  }
                }
                // "no active run" is a claim about liveness; skip it when that
                // read failed (the line above already said it is unavailable).
                if (rows.length === 0 && livenessUnknown !== true) lines.push('- [' + server.id + '] no active run')
                else for (const line of rows) lines.push(line)
              }, function () {
                if (rows.length === 0) lines.push('- [' + server.id + '] offline')
                else for (const line of rows) lines.push(line)
              })
            }
            return flush(rows.length === 0)
          })
        }
        return chain.then(function () { return lines.length === 0 ? 'no active run' : lines.join('\n') })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_progress tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_search',
      description: 'Search sessions on the configured OpenCode servers by title text (v2 API, falls back to v1 filtering). Read-only. Use it when there are many sessions and opencode_sessions is too broad.',
      parameters: {
        server: { type: 'string', description: 'Only this OpenCode server id; omit for all.' },
        query: { type: 'string', required: true, description: 'Text to search for in session titles.' },
        directory: { type: 'string', description: 'Optional directory filter.' },
        limit: { type: 'number', description: 'Maximum results (default 20, cap 100).' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' && args.server !== '' ? args.server : undefined
        const filter = resolveFilter('opencode_search', serverId)
        if (filter.error !== undefined) return Promise.resolve(filter.error)
        const query = args !== null && typeof args === 'object' && typeof args.query === 'string' ? args.query : ''
        if (query === '') return Promise.resolve('opencode_search: query is required')
        const directory = args !== null && typeof args === 'object' && typeof args.directory === 'string' && args.directory !== '' ? args.directory : undefined
        const rawLimit = args !== null && typeof args === 'object' && typeof args.limit === 'number' ? args.limit : 20
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 100) : 20
        return collectSessionSearch(servers, filter.id, query, limit, directory).then(function (result) {
          return result.count + ' session(s) matching "' + query + '":\n' + result.text
        }, function (error) {
          return 'opencode_search failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_search tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_mcp',
      description: 'List MCP server status on the configured OpenCode servers (connected/needs_auth/disabled). Read-only; connect/disconnect/auth is a remote-admin operation and is not exposed.',
      parameters: {
        server: { type: 'string', description: 'Only this OpenCode server id; omit for all.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' && args.server !== '' ? args.server : undefined
        const filter = resolveFilter('opencode_mcp', serverId)
        if (filter.error !== undefined) return Promise.resolve(filter.error)
        return collectMcpStatus(servers, filter.id).then(function (result) {
          return result.count + ' MCP server(s):\n' + result.text
        }, function (error) {
          return 'opencode_mcp failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_mcp tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_abort',
      description: 'Abort a running remote OpenCode session (v1 POST /session/{id}/abort, v2 POST /session/{id}/interrupt). Use it to stop a stuck or runaway remote run. NOTE: dsh serializes tool calls inside one turn, so call this from ANOTHER session/agent (or while the run was started asynchronously); calling it in the same turn as a blocking `opencode_prompt(wait=true)` queues behind that call, which then returns an abort error instead of hanging.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        session: { type: 'string', required: true, description: 'Remote session id to abort.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const session = args !== null && typeof args === 'object' && typeof args.session === 'string' ? args.session : ''
        const pickedServer = resolveTarget('opencode_abort', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (session === '') return Promise.resolve('opencode_abort: session is required')
        return abortSession(server, session).then(function (aborted) {
          return aborted
            ? 'aborted ' + session + ' on ' + server.id
            : 'nothing to interrupt: ' + session + ' on ' + server.id + ' is idle (interrupted=false)' 
        }, function (error) {
          return 'opencode_abort failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_abort tool')

  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_prompt',
      description: 'Send one message to an existing remote OpenCode session. Default is fire-and-forget: the remote keeps working and you read the turn later with opencode_messages / opencode_progress, then send the next message (a remote session stays continuable across dsh turns). When the server reports one (OpenCode 2.4), the result carries the appended session-inbox id (inboxId=...), so delivery=steer|queue messages can be cancelled/re-routed with opencode_inbox without listing the inbox first. wait=true blocks until this turn finishes and returns its text; only one awaited turn per session is allowed (a second wait=true while it settles is rejected) so two turns cannot cross their results.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        session: { type: 'string', required: true, description: 'Remote session id (existing).' },
        message: { type: 'string', required: true, description: 'Message to send to the remote agent.' },
        wait: { type: 'boolean', description: 'Block until this turn finishes and return the final text (default false). Bounded by delegate.waitMs (default 15 min; 0 = no deadline); on expiry the tool returns a timeout and the remote turn keeps running, so read it later with opencode_progress.' },
        agent: { type: 'string', description: 'Optional remote agent name for this turn.' },
        model: modelParameter('Optional remote model as "providerID/modelID" (append "#variant" for a reasoning variant). Omitted = keep the session\'s current model, which must itself be allowed when the server has an allowlist. "#*" is a list marker and cannot be passed here.'),
        directory: { type: 'string', description: 'Optional remote directory override.' },
        delivery: { type: 'string', description: 'Optional inbox delivery when the remote is busy: "steer" (insert before its next model call) or "queue" (after the current work finishes). Server default is steer. Note: agent/model above are written to the session immediately, so they also affect the currently running turn; with wait=true the returned text is the next execution that settles, not necessarily the queued message.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const serverId = args !== null && typeof args === 'object' && typeof args.server === 'string' ? args.server : ''
        const session = args !== null && typeof args === 'object' && typeof args.session === 'string' ? args.session : ''
        const message = args !== null && typeof args === 'object' && typeof args.message === 'string' ? args.message : ''
        const pickedServer = resolveTarget('opencode_prompt', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (session === '' || message === '') return Promise.resolve('opencode_prompt: session and message are required')
        const turn = {}
        if (args !== null && typeof args === 'object' && typeof args.agent === 'string' && args.agent !== '') turn.agent = args.agent
        const modelRaw = args !== null && typeof args === 'object' && typeof args.model === 'string' ? args.model.trim() : ''
        const model = parseModel(modelRaw)
        // A malformed value must not fall through to "model omitted": the turn
        // would then run on the session's model instead of being refused.
        if (modelRaw !== '' && model === undefined) {
          return Promise.resolve('opencode_prompt: model must be providerID/modelID (optionally #variant), got ' + JSON.stringify(modelRaw))
        }
        if (model !== undefined) turn.model = model
        const wait = args !== null && typeof args === 'object' && args.wait === true
        const directory = args !== null && typeof args === 'object' && typeof args.directory === 'string' && args.directory !== '' ? args.directory : undefined
        const deliveryRaw = args !== null && typeof args === 'object' && typeof args.delivery === 'string' ? args.delivery : ''
        // Reject before any request: a dropped `delivery` would silently fall
        // back to the server default (steer), i.e. interrupt a busy agent when
        // the caller asked to queue.
        if (deliveryRaw !== '' && deliveryRaw !== 'steer' && deliveryRaw !== 'queue') {
          return Promise.resolve('opencode_prompt: delivery must be "steer" or "queue"')
        }
        // `wait` settles on the next execution end, not on one queued message;
        // queue+wait would return the wrong turn's text (or time out).
        if (wait === true && deliveryRaw === 'queue') {
          return Promise.resolve('opencode_prompt: wait=true cannot be combined with delivery="queue" (wait tracks the next execution end); use wait=false and poll opencode_messages / opencode_progress')
        }
        const delivery = deliveryRaw === '' ? undefined : deliveryRaw
        // An explicit `model=` is refused here in the tool's own wording (the
        // switch itself is checked again by prepareTurn before any remote write).
        // A continuation keeps the session's model; `sendSessionMessage` checks
        // that against the allowlist for every caller of the shared lifecycle.
        const explicitRefusal = model === undefined ? undefined : modelViolation(server, model)
        if (explicitRefusal !== undefined) return Promise.resolve('opencode_prompt: ' + explicitRefusal)
        return buildPrompt(server, message, Object.assign({}, turn, delivery === undefined ? {} : { delivery: delivery })).then(function (body) {
          return sendSessionMessage(server, session, body, {
            wait: wait,
            directory: directory,
            agent: turn.agent,
            model: turn.model,
            ...(waitMs === undefined ? {} : { waitMs: waitMs }),
          })
        }).then(function (result) {
          if (result.waited === true) return 'server ' + server.id + ' session ' + session + ':\n\n' + (result.text === '' ? '(no text)' : result.text)
          if (result.accepted !== true) return 'opencode_prompt: server did not accept the message (status ' + String(result.status) + ')'
          if (typeof result.inboxId !== 'string' || result.inboxId === '') {
            // No id (non-inbox path / older build): not an error, only the
            // list round-trip stays necessary. Keep the previous output shape.
            return 'sent to ' + session + ' on ' + server.id + ' (no inbox id returned by this server); read the reply with opencode_messages or opencode_progress, then send the next message'
          }
          // The inbox id is only actionable until the agent consumes the item.
          // `delivery` is echoed by OpenCode 2.4: only then is it safe to say
          // which mode the message is in — never invent the default.
          const echoed = result.delivery === 'steer' || result.delivery === 'queue'
          if (!echoed) {
            return 'sent to ' + session + ' on ' + server.id + ' (inboxId=' + result.inboxId + '); read the reply with opencode_messages or opencode_progress, then send the next message'
          }
          return 'sent to ' + session + ' on ' + server.id + ' (inboxId=' + result.inboxId + ', delivery=' + result.delivery + '); while the message is still unconsumed you can change its delivery or drop it with opencode_inbox(action=steer|queue|cancel, id=' + result.inboxId + '), then read the reply with opencode_messages or opencode_progress'
        }, function (error) {
          const message = error !== null && typeof error === 'object' && error.message !== undefined ? error.message : String(error)
          // A policy refusal is not a failed turn; keep it in the tool's voice.
          if (error !== null && typeof error === 'object' && error.code === MODEL_NOT_ALLOWED) return 'opencode_prompt: ' + message
          return 'opencode_prompt failed: ' + message
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_prompt tool')

  // Inbox: what is queued/steered into a remote session before it is delivered.
  effect(function () {
    const dispose = tools.register(dshTools.defineTool({
      name: 'opencode_inbox',
      description: 'Inspect and manage the inbox of a remote OpenCode session: messages queued or steered into it that the agent has not consumed yet. action=list shows id / type / delivery / text preview; action=steer|queue changes how one pending item is delivered (steer inserts before the next model call, queue waits for the current work); action=cancel drops it. Add messages with opencode_prompt(delivery=...). Read-mostly; only steer/queue/cancel change remote state.',
      parameters: {
        server: { type: 'string', description: 'OpenCode server id; required when several servers are configured (otherwise the only configured server is used).' },
        session: { type: 'string', required: true, description: 'Remote session id.' },
        action: { type: 'string', description: 'list (default) | steer | queue | cancel.' },
        id: { type: 'string', description: 'Inbox item id, required for steer / queue / cancel.' },
      },
      output: { schema: { type: 'string' }, render: function (_args, result) { return [{ type: 'text', text: result }] } },
      execute: function (args) {
        const value = args !== null && typeof args === 'object' ? args : {}
        const serverId = typeof value.server === 'string' ? value.server : ''
        const session = typeof value.session === 'string' ? value.session : ''
        const action = typeof value.action === 'string' && value.action !== '' ? value.action : 'list'
        const id = typeof value.id === 'string' && value.id !== '' ? value.id : ''
        const pickedServer = resolveTarget('opencode_inbox', serverId)
        if (pickedServer.error !== undefined) return Promise.resolve(pickedServer.error)
        const server = pickedServer.server
        if (session === '') return Promise.resolve('opencode_inbox: session is required')
        // Validate the action before the id, otherwise an unknown action with no
        // id reports the misleading "id is required" error.
        if (action !== 'list' && action !== 'steer' && action !== 'queue' && action !== 'cancel') {
          return Promise.resolve('opencode_inbox: action must be list, steer, queue or cancel')
        }
        if (action !== 'list' && id === '') return Promise.resolve('opencode_inbox: id is required for action=' + action)
        // Build the request lazily: when the probe proves <2.4, no inbox request
        // may be started at all (an eager `listInbox` would race the hint).
        const startCall = function () {
          return action === 'list'
            ? listInbox(server, session).then(function (items) {
                const lines = ['inbox · ' + server.id + ' ' + session + ' · ' + items.length + ' pending']
                if (items.length === 0) lines.push('(empty — nothing waiting to be delivered)')
                for (const item of items) lines.push('- ' + describeInboxItem(item))
                return lines.join('\n')
              })
            : (action === 'cancel'
                ? cancelInbox(server, session, id).then(function () { return 'cancelled ' + id + ' on ' + server.id })
                : updateInboxDelivery(server, session, id, action).then(function () { return id + ' on ' + server.id + ' will now be delivered with ' + action }))
        }
        // The startup probe is fire-and-forget, so a first inbox call may run
        // before it lands; probe here (cached afterwards) and only claim <2.4
        // when the probe actually reports that version. A probe failure is left
        // to the real call — it must never become a version claim.
        return inboxCompatibilityHint(server).then(function (hint) {
          return hint !== null ? hint : startCall()
        }).catch(function (error) {
          // A probe may have finished while the request was in flight; re-read it
          // through the same helper (never infer the version from an HTTP status).
          const lateHint = inboxCompatibilityHintFromProbe(server)
          if (lateHint !== null) return lateHint
          return 'opencode_inbox failed: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
        })
      },
    }))
    return function () { try { dispose() } catch {} }
  }, 'opencode-client: opencode_inbox tool')
}
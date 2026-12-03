#!/usr/bin/env node
/**
 * Live acceptance run against a real OpenCode server — v1 (1.18.x) or v2 (2.x).
 * Everything offline lives in `npm test`; this is the part that needs a running
 * `opencode serve` and real models.
 *
 * Usage:
 *   OPC_LIVE_URL=http://127.0.0.1:4199 \
 *   OPC_LIVE_PASSWORD='<OPENCODE_SERVER_PASSWORD, v2 only>' \
 *   OPC_LIVE_DIR=/tmp \
 *   [OPC_LIVE_INTERACTIONS=1] \
 *   [OPC_LIVE_ARCHIVE_ONLY=1] \
 *   [OPC_LIVE_URL2=http://other:4096 OPC_LIVE_PASSWORD2=...] \
 *   node scripts/e2e-live.mjs
 *
 * OPC_LIVE_DIR must exist on the remote machine. Steps: probe, read surface,
 * create session, delegate a "reply with PONG" turn (prompt + completion),
 * follow-up turn, shell, read-only workspace calls, fork/children/compact,
 * abort a long turn, a repeatable archive/unarchive round trip on a test
 * session, and the version-specific unsupported paths. Exits non-zero when a
 * step fails. `OPC_LIVE_ARCHIVE_ONLY=1` runs only the probe plus the archive
 * round trip (cheap, no model turns — useful as a deploy smoke test); the test
 * session is always left active because OpenCode 2 has no delete endpoint.
 */
import { normalizeServers } from '../lib/config.js'
import { ensureApiVersion, describeApiVersion, opencodeValue } from '../lib/http.js'
import {
  collectServer, collectSessionRows, readMessages, collectAgents, collectSessionInfo, SNAPSHOT_TTL_MS,
  collectStatus, abortSession, shareSession,
} from '../lib/sessions.js'
import {
  collectModels, collectCommands, collectSkills, collectReferences, collectMcpStatus,
  collectToolIds, collectSessionSearch,
} from '../lib/catalog.js'
import { runShell, gitStatus, gitDiff, findFiles, findText } from '../lib/workspace.js'
import { forkSession, summarize, sessionChildren } from '../lib/manage.js'
import { createEventStream } from '../lib/sse.js'
import { createLedger } from '../lib/ledger.js'
import { createProvider, createRoutedProvider } from '../lib/provider.js'
import { normalizeRouting } from '../lib/routing.js'
import { createInteractions } from '../lib/interactions.js'
import { buildPrompt } from '../lib/delegate.js'
import { ensureSession, sendSessionMessage, trackRun } from '../lib/session-run.js'
import { archiveFailureInfo, readSessionState, setSessionArchived } from '../lib/session-archive.js'
import { invalidateArchiveCaches, invalidateSnapshot } from '../lib/snapshot.js'
import { warm } from '../lib/warm.js'

const url = process.env.OPC_LIVE_URL || process.env.OCV2_URL
if (url === undefined || url === '') {
  console.error('OPC_LIVE_URL is required (e.g. http://server-a:4096)')
  process.exit(2)
}
const password = process.env.OPC_LIVE_PASSWORD || process.env.OCV2_PASSWORD
const directory = process.env.OPC_LIVE_DIR || process.env.OCV2_DIR || '/tmp'
const wantInteractions = process.env.OPC_LIVE_INTERACTIONS === '1' || process.env.OCV2_INTERACTIONS === '1'
// Cheap deploy smoke test: probe + the archive round trip only (no model turns).
const archiveOnly = process.env.OPC_LIVE_ARCHIVE_ONLY === '1'

const results = []
function record(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' — ' + detail))
}

async function step(name, fn) {
  const started = Date.now()
  try {
    const detail = await fn()
    record(name, true, (detail === undefined ? '' : String(detail) + ' ') + '(' + ((Date.now() - started) / 1000).toFixed(1) + 's)')
  } catch (error) {
    record(name, false, String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error))
  }
}

// In archive-only mode every other step is skipped (no model turns, no writes to
// unrelated sessions); the probe and the archive round trip still run.
const maybeStep = archiveOnly ? async function () {} : step

const [server] = normalizeServers([{ id: 'live', url, password, directory }])
if (server === undefined) {
  console.error('invalid OPC_LIVE_URL')
  process.exit(2)
}
const secondUrl = process.env.OPC_LIVE_URL2
const secondPassword = process.env.OPC_LIVE_PASSWORD2 || password
const [secondServer] = secondUrl === undefined || secondUrl === ''
  ? []
  : normalizeServers([{ id: 'live2', url: secondUrl, password: secondPassword, directory }])

const activeRuns = new Map()
const approvals = []
const questions = []
const interactions = createInteractions({
  permissionMode: 'ask',
  questionPolicy: 'reject',
  activeRuns,
  getUserQuestions: function () {
    return {
      ask: function (request) {
        questions.push(request.questions)
        return Promise.resolve({
          answers: request.questions.map(function (question) {
            const hasOptions = question.options !== undefined && question.options.length > 0
            return { id: question.id, selected: hasOptions ? [question.options[0].label] : [], custom: hasOptions ? '' : 'e2e' }
          }),
        })
      },
    }
  },
  getApproval: function () {
    return { request: function (request) { approvals.push(request); return Promise.resolve('allowed-once') } }
  },
})
// 2.0 removed the blocking tool; the live script still exercises the same
// primitives locally (create/continue a session and wait for this turn).
async function delegate(server, directory, task, sessionId, opts) {
  const options = opts !== undefined && opts !== null ? opts : {}
  const id = typeof sessionId === 'string' && sessionId !== ''
    ? sessionId
    : await ensureSession(server, { title: options.title !== undefined ? options.title : 'e2e', directory: directory, agent: options.agent, model: options.model })
  const fresh = typeof sessionId !== 'string' || sessionId === ''
  const body = await buildPrompt(server, task, options.model === undefined ? {} : { model: options.model })
  // The interaction bridge needs an active run + interaction watcher, exactly
  // like the removed createDelegate registered for its blocking wait.
  const stop = trackRun(server, id, { agent: options.dshAgent, activeRuns, watchInteractions: interactions.watchInteractions, directory: fresh ? directory : undefined })
  try {
    const sent = await sendSessionMessage(server, id, body, { wait: true, directory: fresh ? directory : undefined, agent: options.agent, model: options.model })
    return { sessionId: id, text: sent.text }
  } finally {
    stop()
  }
}

let version = '?'
let sessionId

await step('probe API version', async function () {
  const info = await ensureApiVersion(server)
  version = info.version
  if (version !== '1' && version !== '2') throw new Error('unexpected probe: ' + describeApiVersion(info))
  return describeApiVersion(info)
})

await maybeStep('warm cache: primed listing answers the first board read', async function () {
  // The claim: after preheating, the *first* board read is answered by the primed
  // object (no listing walk), and the cache still expires afterwards. The
  // deterministic warm->hit assertion is also covered by test/warm-cache.test.js;
  // this one measures the live layering.
  invalidateSnapshot(server)
  const warmStarted = Date.now()
  await warm([server])
  const warmMs = Date.now() - warmStarted
  const primed = server.visibleSnapshot
  if (primed === undefined) throw new Error('warm() did not prime the archived:false listing')
  const primedAge = Date.now() - primed.at
  // `warm()` also scans insights; on a slow server that can eat most of the
  // snapshot TTL, in which case the read below may legitimately refetch. Keep a
  // one-second margin and say so instead of reporting a misleading cache miss.
  if (primedAge >= SNAPSHOT_TTL_MS - 1000) {
    throw new Error('warm() left the listing too close to the TTL (' + primedAge + 'ms of ' + SNAPSHOT_TTL_MS + 'ms); cannot observe the warm hit reliably')
  }

  const primedStarted = Date.now()
  const warmed = await collectServer(server, { archived: false })
  const primedMs = Date.now() - primedStarted
  if (warmed !== primed.value) throw new Error('the first board read after warm() was not served from the primed snapshot')

  invalidateSnapshot(server)
  const coldStarted = Date.now()
  const cold = await collectServer(server, { archived: false })
  const coldMs = Date.now() - coldStarted
  if (cold.state !== 'online') throw new Error('cold board read is not online')
  const cached = await collectServer(server, { archived: false })
  if (cached !== cold) throw new Error('a second board read is not served from the snapshot cache')

  invalidateSnapshot(server)
  const miss = await collectServer(server, { archived: false })
  if (miss === cold) throw new Error('an invalidated snapshot must be refetched')

  return 'warm ' + warmMs + 'ms, primed read ' + primedMs + 'ms, cold ' + coldMs + 'ms'
})

await maybeStep('read surface', async function () {
  const snapshot = await collectServer(server)
  if (snapshot.state !== 'online') throw new Error('server not online')
  const rows = await collectSessionRows([server], undefined, undefined, undefined, 5)
  if (rows.errors.length > 0) throw new Error(rows.errors[0].message)
  const agents = await collectAgents([server])
  const models = await collectModels([server])
  const commands = await collectCommands([server])
  const skills = await collectSkills([server])
  const mcp = await collectMcpStatus([server])
  await collectReferences([server])
  await collectToolIds([server])
  await collectSessionSearch([server], undefined, 'session', 5).catch(function () {})
  await collectStatus(server)
  return snapshot.projects.length + ' groups, ' + rows.count + ' sessions, ' + agents.count + ' agents, ' + models.count + ' providers, ' + commands.count + ' commands, ' + skills.count + ' skills, ' + mcp.count + ' mcp'
})

await maybeStep('create session + delegate', async function () {
  const outcome = await delegate(server, directory, 'Reply with exactly: E2E_PONG', undefined, { dshAgent: 'e2e' })
  sessionId = outcome.sessionId
  if (!/E2E_PONG/.test(outcome.text)) throw new Error('unexpected answer: ' + outcome.text.slice(0, 120))
  return outcome.sessionId
})

// Archive round trip on a **dedicated test session**: create → archive → gone from
// the default listing → unarchive → restored. Repeatable on every run; the session
// is restored active at the end (OpenCode 2 has no delete endpoint) and reported by
// id, so no user session is ever touched.
let archiveTestSession
await step('archive / unarchive round trip', async function () {
  if (version !== '2') return 'skipped: session archiving requires OpenCode >= 2.4'
  const asIds = function (snapshot) {
    const ids = []
    for (const group of Array.isArray(snapshot.projects) ? snapshot.projects : []) {
      for (const session of Array.isArray(group.sessions) ? group.sessions : []) {
        if (typeof session.id === 'string') ids.push(session.id)
      }
    }
    return ids
  }
  archiveTestSession = await ensureSession(server, { title: 'dsh e2e archive regression', directory })
  let supported = true
  try {
    await setSessionArchived(server, archiveTestSession, true)
  } catch (error) {
    const failure = archiveFailureInfo(error, server)
    // A pre-2.4 build / strict proxy has no archive endpoint (404/405/501): this
    // step then reports a skip instead of failing a valid older server.
    if (failure.kind === 'not-found' || failure.kind === 'unsupported') supported = false
    else throw error
  }
  if (supported !== true) return 'skipped: archive endpoint unsupported on this build'
  try {
    const archivedState = await readSessionState(server, archiveTestSession)
    if (archivedState.archived !== true) throw new Error('PATCH accepted but session.get does not report time.archived')
    // The archive PATCH invalidates the cached listing, so this read is fresh.
    const visible = await collectServer(server, { archived: false })
    if (asIds(visible).indexOf(archiveTestSession) >= 0) throw new Error('archived session is still in the default listing')
    const archivedListing = await collectSessionRows([server], server.id, undefined, undefined, 200, { archived: true })
    if (archivedListing.text.indexOf(archiveTestSession) < 0) throw new Error('archived session is missing from the archived listing')
    await setSessionArchived(server, archiveTestSession, false)
    const restoredState = await readSessionState(server, archiveTestSession)
    if (restoredState.archived !== false) throw new Error('unarchive accepted but session.get still reports time.archived')
    const after = await collectServer(server, { archived: false })
    if (asIds(after).indexOf(archiveTestSession) < 0) throw new Error('restored session did not reappear in the default listing')
    return 'session ' + archiveTestSession + ' archived → hidden from default list → restored'
  } finally {
    // Always leave it active: this plugin does not delete sessions.
    try { await setSessionArchived(server, archiveTestSession, false) } catch (error) {}
    try { invalidateArchiveCaches(server) } catch (error) {}
  }
})

await maybeStep('async provider: schema', async function () {
  const events = createEventStream({
    activeRuns,
    handlePermission: interactions.handlePermission,
    handleQuestion: interactions.handleQuestion,
  })
  const disposeEvents = events.subscribeEvents(server)
  const provider = createProvider(server, {
    pathMap: [],
    ledger: createLedger(),
    activeRuns,
    subscribeIdle: events.subscribeIdle,
    sessionLink: false,
  })
  const schema = { type: 'object', required: ['name'], properties: { name: { type: 'string' } } }
  let run
  try {
    run = await provider.start({
      prompt: [{ type: 'text', text: 'Return ONLY this JSON object, nothing else: {"name":"ada"}' }],
      label: 'e2e async schema',
      outputSchema: schema,
      opencodeSelection: { title: 'e2e async schema' },
    })
    const result = await run.result
    if (result.stopReason !== 'completed') throw new Error('successful schema run ended ' + result.stopReason)
    if (result.structured === undefined || result.structured.name !== 'ada') {
      throw new Error('structured result missing or wrong: ' + JSON.stringify(result.structured))
    }

    // A mismatch cannot be forced against a compliant remote: the schema is part
    // of the prompt, so the model simply returns a valid value (asking it to
    // violate it does not reliably work). The mismatch → stopReason error path is
    // covered deterministically by test/provider.test.js and
    // test/structured.test.js instead.
    return 'structured=' + JSON.stringify(result.structured)
  } finally {
    if (run !== undefined) await run.dispose().catch(function () {})
    disposeEvents()
  }
})

await maybeStep('read messages / session info', async function () {
  const messages = await readMessages(server, sessionId, 10)
  if (messages.length === 0) throw new Error('no messages')
  const info = await collectSessionInfo(server, sessionId)
  // v1 reads /session/{id}/todo; v2 derives todos from the last todowrite call.
  if (info.todosSupported !== true) throw new Error('session info should support todos on 0.4.0')
  if (version === '2' && info.todosDerived !== true) throw new Error('v2 todos should be marked derived')
  return messages.length + ' messages, outcome=' + info.session.outcome + ', todos=' + info.todos.length
})

await maybeStep('follow-up prompt (blocking)', async function () {
  const body = await buildPrompt(server, 'Say exactly: FOLLOWUP')
  const sent = await sendSessionMessage(server, sessionId, body, { wait: true })
  if (!/FOLLOWUP/.test(sent.text)) throw new Error('unexpected answer: ' + sent.text.slice(0, 120))
  return 'session ' + sessionId
})

await maybeStep('shell', async function () {
  const shell = await runShell(server, sessionId, 'echo e2e-shell-ok; pwd')
  if (!/e2e-shell-ok/.test(shell.text)) throw new Error('unexpected shell output: ' + shell.text.slice(0, 120))
  return shell.text.split('\n')[0]
})

await maybeStep('workspace read-only', async function () {
  const status = await gitStatus(server, directory)
  const diff = await gitDiff(server, directory, 'git', false)
  await findFiles(server, directory, '*.md', 5)
  // v1 searches through /find; v2 emulates content search with a workspace grep
  // through the async shell, so both generations must report "available".
  let textSearch
  try {
    const found = await findText(server, directory, 'x')
    textSearch = 'available(' + found.count + ')'
  } catch (error) {
    textSearch = 'unavailable: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error)
  }
  if (textSearch.indexOf('available(') !== 0) throw new Error('text search ' + textSearch)
  return status.files.length + ' changed, ' + diff.files.length + ' diff files, text search: ' + textSearch
})

await maybeStep('fork / children / compact', async function () {
  const forked = await forkSession(server, sessionId)
  if (typeof forked.id !== 'string') throw new Error('fork returned no id')
  await sessionChildren(server, sessionId)
  if (version === '1') {
    // v1 summarize needs an explicit provider/model; v2 compact uses the session's own.
    const providers = await opencodeValue(server, '/config/providers')
    const list = providers !== null && typeof providers === 'object' && Array.isArray(providers.providers) ? providers.providers : []
    const provider = list.find(function (candidate) { return candidate !== null && typeof candidate === 'object' && candidate.models !== null && typeof candidate.models === 'object' && Object.keys(candidate.models).length > 0 })
    if (provider === undefined) throw new Error('no provider/model available for v1 summarize')
    await summarize(server, sessionId, provider.id, Object.keys(provider.models)[0])
  } else {
    await summarize(server, sessionId)
  }
  return 'forked ' + forked.id
})

await maybeStep('abort long turn', async function () {
  const body = await buildPrompt(server, 'Run the shell command "sleep 90" and then reply done.')
  const pending = sendSessionMessage(server, sessionId, body, { wait: true }).then(function () { return 'finished' }, function (error) { return 'error:' + error.message })
  await new Promise(function (resolve) { setTimeout(resolve, 4000) })
  const aborted = await abortSession(server, sessionId)
  if (!aborted) throw new Error('interrupt returned false while running')
  const settled = await Promise.race([pending, new Promise(function (resolve) { setTimeout(function () { resolve('still-running') }, 60000) })])
  if (settled === 'still-running') throw new Error('waiter did not settle after abort')
  return settled
})

if (secondServer !== undefined) {
  await maybeStep('routed provider alternates servers', async function () {
    const routed = createRoutedProvider([server, secondServer], {
      pathMap: [],
      watchInteractions: interactions.watchInteractions,
      activeRuns: new Map(),
      routing: normalizeRouting({ policy: ['round-robin'], sticky: false, failover: false }, 2),
      logger: { info: function () {}, warn: function () {} },
    })
    const sessions = []
    for (const index of [0, 1]) {
      const controller = new AbortController()
      const run = await routed.start({
        prompt: [{ type: 'text', text: 'Reply with exactly: ok' }],
        parent: { id: 'e2e-route' },
        signal: controller.signal,
        label: 'e2e route ' + String(index),
      })
      sessions.push(run.id)
      const result = await run.result
      await run.dispose()
      if (result.stopReason !== 'completed') throw new Error('routed run ' + String(index) + ' ended ' + result.stopReason)
    }
    return 'sessions ' + sessions.join(', ')
  })
}

await maybeStep('version-specific unsupported paths', async function () {
  const share = await shareSession(server, sessionId, 'share')
  if (version === '2' && share.ok !== false) throw new Error('share should be unsupported on v2')
  if (version === '1' && share.ok !== true) throw new Error('share should work on v1: ' + String(share.error))
  return version === '2' ? share.error : 'share url ' + String(share.url === null ? '(none)' : share.url)
})

if (wantInteractions) {
  await maybeStep('permission bridge', async function () {
    const before = approvals.length
    await delegate(server, directory, 'Read the file ' + directory + '/dsh-e2e.env with the read tool, then reply exactly: PERMISSION_OK', undefined, { dshAgent: 'e2e' })
    if (approvals.length === before) throw new Error('no approval request bridged')
    return approvals.length + ' approval(s)'
  })
  await maybeStep('form/question bridge', async function () {
    const before = questions.length
    await delegate(server, directory, 'Use the question tool to ask me one question: "Pick one" with options A and B. Then stop.', undefined, { dshAgent: 'e2e' })
    if (questions.length === before) throw new Error('no form bridged')
    return questions.length + ' form(s)'
  })
}

const failed = results.filter(function (result) { return !result.ok })
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' steps passed')
if (failed.length > 0) {
  console.error('failed: ' + failed.map(function (result) { return result.name }).join(', '))
  process.exit(1)
}
process.exit(0)
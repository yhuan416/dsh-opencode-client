/**
 * Tool-layer contract (#97): one shared `server=` policy and required params
 * declared in the model-facing schema.
 *
 * The regression this guards: 16 tools used to resolve `server=` with
 * `servers.find(...) || defaultServer`, so a typo (or an omitted id with two
 * remotes configured) silently ran against the first machine. The delegation
 * tool never did that; now every tool behaves the same way.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { registerTools } from '../lib/tools.js'
import { loadDshTools } from '../lib/dsh-tools.js'

// The real dsh-tools DSL is only resolvable on a host that has dsh installed;
// CI does not, so the compile assertion skips there instead of faking it.
const realTools = await loadDshTools()

function makeHarness(options) {
  const opts = options === undefined || options === null ? {} : options
  const calls = []
  const definitions = []
  const raws = []
  const compiled = []
  const servers = opts.servers === undefined ? [{ id: 'n100', directory: '/srv/n100' }, { id: 'e5', directory: '/srv/e5' }] : opts.servers
  function spy(name, value) {
    return function () {
      calls.push({ name: name, args: Array.prototype.slice.call(arguments) })
      return Promise.resolve(value === undefined ? { count: 0, text: '' } : value)
    }
  }
  const passthrough = {
    servers: servers,
    delegate: spy('delegate', { text: 'ok', sessionId: 'ses_test' }),
    board: {
      refreshAll: spy('refreshAll', undefined),
      // Tests that assert the filtered board pass a real observation projection.
      snapshot: typeof opts.snapshot === 'function'
        ? opts.snapshot
        : function () { return { needsMe: [], unseen: [], running: [], background: [], unknown: [], idle: [], idleCount: 0, unseenCount: 0 } },
      // A real refresher exposes the per-server listing facts; tests that assert
      // the truncation line provide them.
      serverInfo: typeof opts.serverInfo === 'function' ? opts.serverInfo : undefined,
    },
    collectStats: spy('collectStats', { supported: true, sessions: 0, steps: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0 }, cost: 0, tools: { succeeded: 0, calls: 0 }, models: [] }),
    collectSessionRows: typeof opts.collectSessionRows === 'function' ? opts.collectSessionRows : spy('collectSessionRows', { count: 0, shown: 0, text: '' }),
    readMessages: spy('readMessages', []),
    collectAgents: spy('collectAgents'),
    collectSessionInfo: spy('collectSessionInfo', { session: {}, todos: [], diffs: [] }),
    collectSessionContext: spy('collectSessionContext', { count: 0, text: 'messages: 0 (empty context)' }),
    collectModels: spy('collectModels'),
    collectCommands: spy('collectCommands'),
    collectSkills: spy('collectSkills'),
    collectReferences: spy('collectReferences'),
    runCommand: spy('runCommand', { sessionId: 'ses_test', text: '' }),
    runShell: spy('runShell', { sessionId: 'ses_test', text: '' }),
    gitStatus: spy('gitStatus', { files: [], text: '' }),
    gitDiff: spy('gitDiff', { text: '' }),
    readRemoteFile: spy('readRemoteFile', { text: '', binary: false }),
    findFiles: spy('findFiles', { count: 0, text: '' }),
    findText: spy('findText', { count: 0, text: '' }),
    forkSession: spy('forkSession', { id: 'ses_fork', title: 'fork' }),
    summarize: spy('summarize', true),
    initSession: spy('initSession', true),
    sessionChildren: spy('sessionChildren', { count: 0, text: '' }),
    collectSessionSearch: spy('collectSessionSearch'),
    collectMcpStatus: spy('collectMcpStatus'),
    getSubagents: function () { return undefined },
    delegations: opts.delegations !== undefined ? opts.delegations : { list: function () { return { rows: [], summary: { total: 0, ok: 0, failed: 0, aborted: 0, running: 0, steps: 0, cost: 0, byServer: [] } } } },
    // The durable delegation registry gates opencode_session_archive; a fake
    // that answers "not a delegation" keeps the tool registered for the drift gate.
    delegationRegistry: opts.delegationRegistry !== undefined ? opts.delegationRegistry : {
      has: function () { return false },
      list: function () { return { rows: [], total: 0 } },
      describeStorage: function () { return { mode: 'memory', rows: 0, lastPersistError: null } },
    },
    toolsService: {
      register: function (definition) {
        definitions.push(definition)
        return function () {}
      },
    },
    effect: function (fn) {
      const dispose = fn()
      return function () { try { if (typeof dispose === 'function') dispose() } catch (error) {} }
    },
  }
  passthrough.dshTools = opts.dshTools !== undefined ? opts.dshTools : (realTools === undefined
    ? { defineTool: function (definition) { raws.push(definition); return definition } }
    : { defineTool: function (definition) { raws.push(definition); compiled.push(realTools.defineTool(definition)); return definition } })
  registerTools(passthrough)
  return { definitions: definitions, raws: raws, compiled: compiled, calls: calls, servers: servers }
}

function definitionOf(harness, name) {
  const found = harness.definitions.find(function (definition) { return definition.name === name })
  assert.ok(found !== undefined, 'tool ' + name + ' must be registered')
  return found
}

const REQUIRED = {
  opencode_delegate: ['task'],
  opencode_messages: ['session'],
  opencode_session_info: ['session'],
  opencode_session_context: ['session'],
  opencode_command: ['session', 'command'],
  opencode_shell: ['session', 'command'],
  opencode_read_file: ['path'],
  opencode_find: ['query'],
  opencode_fork: ['session'],
  opencode_summarize: ['session'],
  opencode_init: ['session', 'confirm'],
  opencode_children: ['session'],
  opencode_search: ['query'],
  opencode_abort: ['session'],
  opencode_prompt: ['session', 'message'],
  opencode_inbox: ['session'],
}

test('all 30 tool definitions are registered (count drift gate, runs without dsh-tools too)', function () {
  const harness = makeHarness()
  assert.equal(harness.raws.length, 30, 'all 30 tool definitions must compile')
})

test('every tool definition compiles under the real dsh DSL (required params included)', function (t) {
  if (realTools === undefined) return t.skip('dsh-tools is not resolvable on this host')
  const harness = makeHarness()
  // In an environment that *does* have dsh-tools, lock that every one of the
  // definitions survives real-DSL compilation (not just the raw authoring objects).
  assert.equal(harness.compiled.length, 30, 'all 30 definitions must compile under the real dsh DSL')
  // The authoring annotation must survive compilation: dsh turns
  // `required: true` on a property into the wire-level `parameters.required`.
  for (const name of Object.keys(REQUIRED)) {
    const tool = harness.compiled.find(function (candidate) { return candidate.name === name })
    assert.ok(tool !== undefined, name + ' must compile')
    const wire = Array.isArray(tool.parameters.required) ? tool.parameters.required : []
    for (const key of REQUIRED[name]) {
      assert.ok(wire.indexOf(key) !== -1, name + ': compiled schema must require ' + key)
    }
  }
})

test('mandatory params are declared required in the model-facing schema', function () {
  const harness = makeHarness()
  for (const name of Object.keys(REQUIRED)) {
    const definition = definitionOf(harness, name)
    for (const key of REQUIRED[name]) {
      const property = definition.parameters[key]
      assert.ok(property !== undefined, name + '.' + key + ' must exist')
      assert.equal(property.required, true, name + '.' + key + ' must be required')
    }
  }
})

test('an unknown server= on a single-target tool is rejected without touching any remote', async function () {
  const harness = makeHarness()
  const text = await definitionOf(harness, 'opencode_git_status').execute({ server: 'nope', directory: '/srv/x' })
  assert.match(text, /opencode_git_status: unknown server nope \(configured: n100, e5\)/)
  assert.equal(harness.calls.filter(function (call) { return call.name === 'gitStatus' }).length, 0)
})

test('an omitted server= with several remotes is rejected instead of falling back to the first', async function () {
  const harness = makeHarness()
  const text = await definitionOf(harness, 'opencode_git_status').execute({})
  assert.match(text, /opencode_git_status: server is required when several servers are configured \(configured: n100, e5\)/)
  assert.equal(harness.calls.filter(function (call) { return call.name === 'gitStatus' }).length, 0)
})

test('a single configured server is still the default when server= is omitted', async function () {
  const harness = makeHarness({ servers: [{ id: 'only', directory: '/srv/only' }] })
  const text = await definitionOf(harness, 'opencode_git_status').execute({})
  const calls = harness.calls.filter(function (call) { return call.name === 'gitStatus' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args[0].id, 'only')
  assert.match(text, /server only/)
})

test('fan-out tools reject an unknown server= but keep "omitted = every server"', async function () {
  const harness = makeHarness()
  const agents = definitionOf(harness, 'opencode_agents')
  const rejected = await agents.execute({ server: 'nope' })
  assert.match(rejected, /opencode_agents: unknown server nope \(configured: n100, e5\)/)
  assert.equal(harness.calls.filter(function (call) { return call.name === 'collectAgents' }).length, 0)

  const all = await agents.execute({})
  assert.match(all, /0 agent\(s\)/)
  const calls = harness.calls.filter(function (call) { return call.name === 'collectAgents' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args[0].length, 2, 'omitted server= passes every configured server')
  assert.equal(calls[0].args[1], undefined)
})

test('catalog tools reject an unknown server= too', async function () {
  const harness = makeHarness()
  const text = await definitionOf(harness, 'opencode_models').execute({ server: 'nope' })
  assert.match(text, /opencode_models: unknown server nope \(configured: n100, e5\)/)
  assert.equal(harness.calls.filter(function (call) { return call.name === 'collectModels' }).length, 0)
})

test('an explicit server= on a multi-server setup targets exactly that server', async function () {
  const harness = makeHarness()
  const text = await definitionOf(harness, 'opencode_git_status').execute({ server: 'e5' })
  const calls = harness.calls.filter(function (call) { return call.name === 'gitStatus' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args[0].id, 'e5', 'the explicit id is used, not the first configured server')
  assert.match(text, /server e5/)
})

test('opencode_delegations passes an unknown server= to the ledger instead of rejecting it', async function () {
  const calls = []
  const ledger = {
    list: function (query) {
      calls.push(query)
      return { rows: [], summary: { total: 0, ok: 0, failed: 0, aborted: 0, running: 0, steps: 0, cost: 0, byServer: [] } }
    },
  }
  const harness = makeHarness({ delegations: ledger })
  const text = await definitionOf(harness, 'opencode_delegations').execute({ server: 'removed-machine' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].server, 'removed-machine', 'the ledger filter keeps the recorded value (local history)')
  assert.doesNotMatch(text, /unknown server/)
})

test('opencode_board with server= counts only that server in the header and partitions', async function () {
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  // Two remotes, each with one finished-but-unread session, plus one running
  // session on n100. A filtered board must count 1/1 of both partitions and
  // must not claim the other machine's rows; the global board sees 2 unseen.
  for (const serverId of ['n100', 'e5']) {
    observation.observeIdentity(serverId, { id: 'ses_' + serverId, title: serverId + ' session', idleAt: 2000, viewedAt: 500 })
    observation.observeEvent(serverId, { kind: 'run.started', sessionId: 'ses_' + serverId, at: 1000 })
    observation.observeEvent(serverId, { kind: 'run.finished', sessionId: 'ses_' + serverId, at: 3000, data: { outcome: 'succeeded' } })
  }
  observation.observeIdentity('n100', { id: 'ses_run', title: 'running session', idleAt: 1, viewedAt: 1 })
  observation.observeIdentity('n100', { id: 'ses_idle', title: 'idle session', idleAt: 2000, viewedAt: 2000 })
  observation.observeIdentity('e5', { id: 'ses_idle', title: 'idle session', idleAt: 2000, viewedAt: 2000 })
  observation.observeRunning('e5', new Set(), true)
  observation.observeRunning('n100', new Set(['ses_run']), true)
  const harness = makeHarness({
    servers: [{ id: 'n100', sse: { state: 'open' } }, { id: 'e5', sse: { state: 'open' } }],
    snapshot: function (options) { return observation.board(options) },
  })
  const tool = definitionOf(harness, 'opencode_board')

  const filtered = await tool.execute({ server: 'n100' })
  assert.match(filtered, /^opencode board · n100 · 1\/1 live/m)
  assert.match(filtered, /running \(1\)/)
  assert.match(filtered, /finished, not looked at \(1\)/)
  assert.match(filtered, /idle 1 \(showing 1\)/)
  assert.doesNotMatch(filtered, /e5/, 'a filtered board must not mention another machine')

  const global = await tool.execute({})
  assert.match(global, /^opencode board · 2\/2 live/m)
  assert.match(global, /running \(1\)/)
  assert.match(global, /finished, not looked at \(2\)/, 'the unfiltered board still reports both servers')
})

test('opencode_board reports the session count and a truncated listing explicitly', async function () {
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  observation.observeIdentity('n100', { id: 'ses_a', title: 'a', idleAt: 2000, viewedAt: 2000 })
  const harness = makeHarness({
    servers: [{ id: 'n100', sse: { state: 'open' } }, { id: 'e5', sse: { state: 'closed' } }],
    snapshot: function (options) { return observation.board(options) },
    serverInfo: function (serverId) {
      return serverId === 'n100' ? { version: '2.4.2', state: 'online', groups: 1, sessions: 1500, truncated: true } : { version: '2.4.2', state: 'online', groups: 1, sessions: 301, truncated: false }
    },
  })
  const text = await definitionOf(harness, 'opencode_board').execute({})
  assert.match(text, /^sessions: n100 1500 \(truncated, showing first 1500 \(cap 1500\)\) \| e5 301$/m)
  assert.doesNotMatch(text, /e5 301 \(truncated/)
})

test('opencode_board prints the real aggregated row count when the request cap bound first', async function () {
  // A pathological tiny-page server reaches SESSION_MAX_PAGES before the row
  // cap: "showing first 1500" would be a lie, so the line prints the rows that
  // were actually aggregated plus the reason the cap bound.
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  const harness = makeHarness({
    servers: [{ id: 'n100', sse: { state: 'open' } }],
    snapshot: function (options) { return observation.board(options) },
    serverInfo: function () {
      return { version: '2.4.2', state: 'online', groups: 1, sessions: 120, truncated: true, limitReason: 'pages' }
    },
  })
  const text = await definitionOf(harness, 'opencode_board').execute({})
  assert.match(text, /^sessions: n100 120 \(truncated, showing first 120 \(cap 1500, request cap reached\)\)$/m)
})

test('opencode_sessions reports truncation when a multi-server merge is cut without any cursor', async function () {
  // 3 servers × one 20-row page (no cursor) merge to 60 rows: the printed page
  // is cut to 50, and the tool must still say more sessions exist — the
  // pre-tail bug only looked at cursors/overruns and claimed completeness.
  const harness = makeHarness({
    collectSessionRows: function () {
      return Promise.resolve({
        count: 60,
        shown: 1,
        text: '- [n100] /tmp | session x | 2026-12-02 10:00 | ses_x',
        truncated: true,
        truncatedServers: [],
        cursorUnsafe: false,
      })
    },
  })
  const text = await definitionOf(harness, 'opencode_sessions').execute({})
  assert.match(text, /^60 remote session\(s\), showing 1:/m)
  assert.match(text, /note: more sessions exist; a cursor addresses one server — pass server=<id> to page it, or narrow with query=\/directory=/)
  assert.doesNotMatch(text, /next cursor:/)
})

test('opencode_prompt rejects an invalid delivery before touching the remote', async function () {
  const harness = makeHarness()
  const prompt = definitionOf(harness, 'opencode_prompt')
  const text = await prompt.execute({ server: 'n100', session: 'ses_1', message: 'hi', delivery: 'steer! ' })
  assert.match(text, /delivery must be "steer" or "queue"/)
})

test('opencode_prompt rejects wait=true with delivery="queue" instead of returning the wrong turn', async function () {
  const harness = makeHarness()
  const prompt = definitionOf(harness, 'opencode_prompt')
  const text = await prompt.execute({ server: 'n100', session: 'ses_1', message: 'hi', delivery: 'queue', wait: true })
  assert.match(text, /cannot be combined with delivery="queue"/)
})

test('opencode_inbox validates the action before the id and rejects unknown servers', async function () {
  const harness = makeHarness()
  const inbox = definitionOf(harness, 'opencode_inbox')
  // Unknown action + no id must name the action, not the id.
  let text = await inbox.execute({ server: 'n100', session: 'ses_1', action: 'drain' })
  assert.match(text, /action must be list, steer, queue or cancel/)
  text = await inbox.execute({ server: 'n100', session: 'ses_1', action: 'cancel' })
  assert.match(text, /id is required for action=cancel/)
  text = await inbox.execute({ server: 'n100', session: '', action: 'list' })
  assert.match(text, /session is required/)
  text = await inbox.execute({ server: 'nope', session: 'ses_1', action: 'list' })
  assert.match(text, /unknown server nope/)
})

test('opencode_inbox rejects a probed <2.4 server with an actionable hint', async function () {
  const harness = makeHarness({ servers: [{ id: 'old', directory: '/srv/old', versionProbe: { version: '2', reason: 'probe-ok', detail: '2.3.1' } }] })
  const inbox = definitionOf(harness, 'opencode_inbox')
  const text = await inbox.execute({ server: 'old', session: 'ses_1', action: 'list' })
  assert.match(text, /requires OpenCode >= 2\.4/)
  assert.match(text, /2\.3\.1/)
})

function startFakeInfo(handler) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      requests.push(request.url)
      const chunks = []
      request.on('data', function (chunk) { chunks.push(chunk) })
      request.on('end', function () { handler(request, response) })
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        close: function () { return new Promise(function (done) { server.closeAllConnections(); server.close(function () { done() }) }) },
      })
    })
  })
}

test('opencode_inbox hints on an unprobed 2.3 server without sending an inbox request', async function () {
  const fake = await startFakeInfo(function (request, response) {
    if (request.url.indexOf('/api/info') === 0) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ version: '2.3.1' }))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ data: [] }))
  })
  const servers = [{ id: 'old', url: fake.url, password: 'secret' }]
  try {
    const harness = makeHarness({ servers: servers })
    const text = await definitionOf(harness, 'opencode_inbox').execute({ server: 'old', session: 'ses_1', action: 'list' })
    assert.match(text, /requires OpenCode >= 2\.4/)
    assert.match(text, /2\.3\.1/)
    assert.equal(fake.requests.some(function (url) { return /inbox/.test(url) }), false, 'no inbox request may be sent for a proven <2.4 server')
  } finally {
    await fake.close()
  }
})

test('a 404 probe is reported as a failure, never as an old OpenCode version', async function () {
  const fake = await startFakeInfo(function (request, response) {
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end('{}')
  })
  const servers = [{ id: 'bad', url: fake.url, password: 'secret' }]
  try {
    const harness = makeHarness({ servers: servers })
    const text = await definitionOf(harness, 'opencode_inbox').execute({ server: 'bad', session: 'ses_1', action: 'list' })
    assert.doesNotMatch(text, /requires OpenCode >= 2\.4/)
    assert.match(text, /opencode_inbox failed/)
  } finally {
    await fake.close()
  }
})

test('opencode_board omits the sessions line before the first refresh has facts', async function () {
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  const harness = makeHarness({
    servers: [{ id: 'n100', sse: { state: 'closed' } }],
    snapshot: function (options) { return observation.board(options) },
    // Before the first refresh the planner has no listing facts; a `0` would be
    // a lie, so the line is omitted instead.
    serverInfo: function () { return undefined },
  })
  const text = await definitionOf(harness, 'opencode_board').execute({})
  assert.doesNotMatch(text, /^sessions:/m)
})

test('opencode_board flags a server whose archived filter fell back to the 2.2.1 listing', async function () {
  const { createObservation } = await import('../lib/observation.js')
  const observation = createObservation()
  const harness = makeHarness({
    servers: [{ id: 'n100', sse: { state: 'open' } }],
    snapshot: function (options) { return observation.board(options) },
    serverInfo: function () {
      return { version: '2.2.1', state: 'online', groups: 1, sessions: 12, truncated: false, archivedFilter: 'unsupported' }
    },
  })
  const text = await definitionOf(harness, 'opencode_board').execute({})
  assert.match(text, /^sessions: n100 12 \(archived filter unsupported, archived sessions included\)$/m)
})

test('opencode_sessions hands out a natural-paging cursor that continues after the printed rows', async function () {
  // P2-2 blocker: the tool used to print the board aggregation cursor (row
  // ~1500) while showing `limit` rows, so "page on" skipped rows. Now the cursor
  // is the server's own next-page cursor and the note says where it continues.
  const harness = makeHarness({
    collectSessionRows: function () {
      return Promise.resolve({
        count: 50,
        shown: 1,
        text: '- [n100] /tmp | session x | 2026-12-02 10:00 | ses_x',
        truncated: true,
        truncatedServers: ['n100'],
        nextCursor: 'offset-50',
      })
    },
  })
  const text = await definitionOf(harness, 'opencode_sessions').execute({ server: 'n100' })
  assert.match(text, /note: more sessions exist on n100; the next cursor continues after the last row shown/)
  assert.match(text, /\(next cursor: offset-50\)/, 'the cursor is printed for the next call')
  assert.doesNotMatch(text, /truncated at 1500/, 'the model-facing list is not the board aggregation cap')
})

test('opencode_sessions with several servers says to pass server= instead of inventing a cursor', async function () {
  const harness = makeHarness({
    collectSessionRows: function () {
      return Promise.resolve({
        count: 100,
        shown: 1,
        text: '- [n100] /tmp | session x | 2026-12-02 10:00 | ses_x',
        truncated: true,
        truncatedServers: ['n100', 'e5'],
      })
    },
  })
  const text = await definitionOf(harness, 'opencode_sessions').execute({})
  assert.match(text, /note: more sessions exist on n100, e5; a cursor addresses one server — pass server=<id> to page it, or narrow with query=\/directory=/)
  assert.doesNotMatch(text, /next cursor:/)
})

test('opencode_sessions withholds a cursor when the server overran the requested limit', async function () {
  // A server that returns more rows than `limit` would make its cursor skip the
  // unprinted tail; the tool must say so instead of returning a misleading cursor.
  const harness = makeHarness({
    collectSessionRows: function () {
      return Promise.resolve({
        count: 200,
        shown: 1,
        text: '- [n100] /tmp | session x | 2026-12-02 10:00 | ses_x',
        truncated: true,
        truncatedServers: ['n100'],
        cursorUnsafe: true,
      })
    },
  })
  const text = await definitionOf(harness, 'opencode_sessions').execute({ server: 'n100' })
  assert.match(text, /note: more sessions exist on n100; this server returned more rows than the requested limit, so no cursor is handed out \(it would skip rows\) — raise limit or narrow with query=\/directory=/)
  assert.doesNotMatch(text, /next cursor:/)
})

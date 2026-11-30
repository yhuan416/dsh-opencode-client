/**
 * Tests for remote-session titles: `titleFromTask` (prompt -> short title),
 * `sessionTitle` (native provider composition) and the delegate path that
 * actually puts the derived title into `POST /api/session`.
 *
 * Regression: every delegated session used to be created as "dsh delegate",
 * so a batch of children was indistinguishable in OpenCode's list, the board
 * cards, the completion toasts and `opencode_sessions`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { normalizeServers } from '../lib/config.js'
import { titleFromTask, normalizeSessionTitle } from '../lib/session-run.js'
import { sessionTitle } from '../lib/provider.js'
import { createDelegate } from '../lib/run.js'

function startServer(handler) {
  return new Promise(function (resolve) {
    const requests = []
    const server = http.createServer(function (request, response) {
      const chunks = []
      request.on('data', function (chunk) { chunks.push(chunk) })
      request.on('end', function () {
        const entry = { method: request.method, url: request.url, body: Buffer.concat(chunks).toString('utf8') }
        requests.push(entry)
        handler(entry, response)
      })
    })
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests: requests,
        close: function () {
          return new Promise(function (done) {
            server.closeAllConnections()
            server.close(function () { done() })
          })
        },
      })
    })
  })
}

function replyJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

function makeServer(fake) {
  const servers = normalizeServers([{ id: 'titles', url: fake.url, password: 'secret', apiVersion: '2' }])
  assert.equal(servers.length, 1)
  return servers[0]
}

/** Completion is event-driven by design; the stub fires once the prompt is out. */
function idleSubscriber(listener) {
  return function (server, sessionId, notify) {
    const timer = setTimeout(function () { notify(listener) }, 10)
    return function () { clearTimeout(timer) }
  }
}

const IDLE = [{ type: 'idle', id: 'idle_1', outcome: 'succeeded', time: { created: 3, completed: 3 } }]
const ASSISTANT = [{ type: 'assistant', id: 'msg_1', content: [{ type: 'text', text: 'DONE' }], time: { created: 1, completed: 2 } }]

/** Fake /api/session/{id}/message: empty before the prompt, an idle message after. */
function messageHandler(prompted, response, url) {
  if (url.searchParams.get('type') === 'idle') {
    return replyJson(response, 200, { data: prompted.value ? IDLE : [], cursor: { next: null } })
  }
  return replyJson(response, 200, { data: ASSISTANT, cursor: { next: null } })
}

async function delegateWith(task, options) {
  const prompted = { value: false }
  const fake = await startServer(function (request, response) {
    const url = new URL(request.url, 'http://localhost')
    const path = url.pathname
    if (path === '/api/info') return replyJson(response, 200, { version: '2.4.2' })
    if (path === '/api/session' && request.method === 'POST') return replyJson(response, 200, { data: { id: 'ses_new' } })
    if (path === '/api/session/ses_new/prompt') {
      prompted.value = true
      return replyJson(response, 200, { data: { id: 'msg_1' } })
    }
    if (path === '/api/session/ses_new/message') return messageHandler(prompted, response, url)
    replyJson(response, 404, {})
  })
  try {
    const server = makeServer(fake)
    const delegate = createDelegate({
      watchInteractions: function () { return function () {} },
      activeRuns: new Map(),
      subscribeIdle: idleSubscriber('succeeded'),
    })
    const outcome = await delegate(server, undefined, task, undefined, options)
    assert.equal(outcome.sessionId, 'ses_new')
    const created = fake.requests.find(function (request) {
      return request.method === 'POST' && new URL(request.url, 'http://localhost').pathname === '/api/session'
    })
    assert.ok(created !== undefined, 'delegate must create a session')
    return JSON.parse(created.body)
  } finally {
    await fake.close()
  }
}

test('titleFromTask: first meaningful line, Markdown noise stripped', function () {
  assert.equal(titleFromTask('Fix the parser\nand the tests'), 'Fix the parser')
  assert.equal(titleFromTask('## Refactor auth flow\n\nbody'), 'Refactor auth flow')
  assert.equal(titleFromTask('- audit `src/http/*`\n- then report'), 'audit src/http/*')
  assert.equal(titleFromTask('1. Check the diff\n2. Ship'), 'Check the diff')
  assert.equal(titleFromTask('> quote first\nreal work'), 'quote first')
  assert.equal(titleFromTask('- [ ] migrate serial-hub\nnext'), 'migrate serial-hub')
  assert.equal(titleFromTask('```\ncode\n```\nThen explain the cache'), 'Then explain the cache')
  assert.equal(titleFromTask('  lots\t of   space  \nmore'), 'lots of space')
  assert.equal(titleFromTask('**bold task**'), 'bold task')
})

test('titleFromTask: bounded length, fallback for empty input', function () {
  const long = titleFromTask('a'.repeat(200))
  assert.equal(long.length, 49, '48 chars + ellipsis')
  assert.ok(long.endsWith('…'))
  assert.equal(titleFromTask(''), 'task')
  assert.equal(titleFromTask('   \n\t\n'), 'task')
  assert.equal(titleFromTask(undefined), 'task')
  assert.equal(titleFromTask(null, { fallback: 'fallback' }), 'fallback')
  assert.equal(titleFromTask('x', { maxLength: 4 }), 'x', 'maxLength below the floor falls back to 48')
})

test('sessionTitle: label + prompt excerpt, no duplicate when the label carries it', function () {
  assert.equal(
    sessionTitle('general-purpose', 'Fix the parser', ' @n100'),
    'dsh subagent: general-purpose · Fix the parser @n100',
  )
  assert.equal(
    sessionTitle('Fix the parser', 'Fix the parser\nmore detail', ''),
    'dsh subagent: Fix the parser',
    'the label already names the task, so the excerpt is not repeated',
  )
  assert.equal(sessionTitle('general-purpose', '', ''), 'dsh subagent: general-purpose')
  assert.equal(sessionTitle('general-purpose', '   ', ' @e5'), 'dsh subagent: general-purpose @e5')
  const bounded = sessionTitle('label'.repeat(40), 'task '.repeat(40), ' @server-with-a-long-id')
  assert.ok(bounded.length <= 120)
})

test('sessionTitle: clipped label and clipped excerpt do not duplicate the task', function () {
  const label = 'Reply with exactly: OK. Do not create, modify, or delete anything else.'
  const title = sessionTitle(label, label + '\nAlso stay in /tmp.', '')
  assert.ok(!title.includes(' · '), 'the same task must not appear twice after clipping: ' + title)
  assert.equal(title.split('Reply with exactly: OK.').length, 2, 'the label text appears exactly once')
  // The shorter label is a prefix of the longer task: still one occurrence.
  const prefixed = sessionTitle('Fix parser', 'Fix parser ' + 'x'.repeat(80), '')
  assert.ok(!prefixed.includes(' · '), prefixed)
})

test('delegate: a new session is titled from the task, not a constant', async function () {
  const created = await delegateWith('Implement the retry budget\nDetails follow.')
  assert.equal(created.title, 'dsh delegate: Implement the retry budget')
})

test('delegate: explicit title wins over the task-derived one', async function () {
  const created = await delegateWith('Implement the retry budget', { title: '  my custom title  ' })
  assert.equal(created.title, 'my custom title')
})

test('titleFromTask: marker-only lines never become the title', function () {
  assert.equal(titleFromTask('#\n1)\n---\nReal task'), 'Real task')
  assert.equal(titleFromTask('- [ ]\n>\n##\nDo the work'), 'Do the work')
  assert.equal(titleFromTask('#\n1)\n---'), 'task', 'nothing usable falls back')
})

test('normalizeSessionTitle: one line, collapsed and bounded', function () {
  assert.equal(normalizeSessionTitle('  line one\nline two\tthree  '), 'line one line two three')
  assert.equal(normalizeSessionTitle(''), '')
  assert.equal(normalizeSessionTitle(undefined), '')
  const bounded = normalizeSessionTitle('x'.repeat(300), { maxLength: 20 })
  assert.equal(bounded.length, 21, '20 chars + ellipsis')
  assert.ok(bounded.endsWith('…'))
})

test('delegate: an explicit multi-line title is normalized before it reaches OpenCode', async function () {
  const created = await delegateWith('task', { title: '  first line\nsecond   line  ' })
  assert.equal(created.title, 'first line second line')
})

test('provider: the routing suffix survives a title that has to be clipped', function () {
  const title = sessionTitle('label'.repeat(20), 'task '.repeat(40), ' @server-with-a-long-id')
  assert.ok(title.endsWith(' @server-with-a-long-id'), 'failover attribution must not be clipped')
  assert.ok(title.length <= 120)
})

test('opencode_subagent: the explicit title= reaches the delegate options', async function () {
  const { registerTools } = await import('../lib/tools.js')
  const captured = []
  const definitions = []
  const noop = function () { return Promise.resolve('') }
  const base = {
    servers: [{ id: 'only' }],
    dshTools: { defineTool: function (definition) { return definition } },
    toolsService: { register: function (definition) { definitions.push(definition); return function () {} } },
    effect: function (register) { const dispose = register(); return function () { if (typeof dispose === 'function') dispose() } },
    delegate: function (target, directory, task, session, opts) {
      captured.push({ target: target, opts: opts })
      return Promise.resolve({ sessionId: 'ses_title', text: 'ok' })
    },
  }
  registerTools(new Proxy(base, {
    get: function (target, key) { return key in target ? target[key] : noop },
  }))
  const tool = definitions.find(function (definition) { return definition.name === 'opencode_subagent' })
  assert.ok(tool !== undefined, 'opencode_subagent must be registered')
  assert.equal(Object.hasOwn(tool.parameters, 'title'), true, 'title= must stay in the tool schema')

  await tool.execute({ task: 'do it', title: '  Custom Title  ' }, { agent: { id: 'p' } })
  assert.equal(captured.length, 1)
  assert.equal(captured[0].opts.title, 'Custom Title', 'title= must not be dropped by the handler')
})

/**
 * Tests for the async delegation tool (`lib/activation.js`): it must start a
 * managed dsh subagent activation through the provider that matches the
 * per-call `server`, and leave lifecycle/notification to the host runtime.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createActivationDelegate } from '../lib/activation.js'

function makeSubagents(options) {
  const input = options === undefined || options === null ? {} : options
  const started = []
  const registered = new Set(input.providers === undefined ? ['opencode-n100', 'opencode-e5'] : input.providers)
  return {
    started: started,
    getProvider: function (name) {
      if (!registered.has(name)) return undefined
      return { name: name, capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false }, inheritsParentContext: false }
    },
    startActivation: function (spec) {
      started.push(spec)
      if (typeof input.reject === 'string') return Promise.reject(new Error(input.reject))
      return Promise.resolve({
        childId: typeof input.childId === 'string' ? input.childId : 'ses_remote_1',
        name: spec.name === undefined ? 'agent-1' : spec.name,
      })
    },
  }
}

function makeExec(signal) {
  return { agent: { id: 'ses_parent' }, signal: signal }
}

function makeStart(servers, subagents) {
  return createActivationDelegate({
    servers: servers,
    getSubagents: function () { return subagents },
  })
}

test('starts a native activation on the provider picked by server', async function () {
  const servers = [{ id: 'n100' }, { id: 'e5' }]
  const subagents = makeSubagents()
  const controller = new AbortController()
  const exec = makeExec(controller.signal)
  const text = await makeStart(servers, subagents)({ task: 'Fix the parser\nDetails follow.', server: 'e5' }, exec)

  assert.equal(subagents.started.length, 1)
  const spec = subagents.started[0]
  assert.equal(spec.provider, 'opencode-e5')
  assert.equal(spec.label, 'Fix the parser')
  assert.deepEqual(spec.prompt, [{ type: 'text', text: 'Fix the parser\nDetails follow.' }])
  assert.equal(spec.delivery, 'parent')
  assert.equal(spec.parent, exec.agent, 'the exact live dsh Agent is passed through')
  assert.equal(spec.signal, controller.signal)
  assert.equal(spec.name, undefined, 'no explicit name means the runtime allocates agent-N')
  assert.equal(spec.cwd, undefined)
  assert.match(text, /started dsh subagent agent-1 on opencode server e5/)
  assert.match(text, /remote session ses_remote_1/)
  assert.match(text, /opencode_prompt\(session="ses_remote_1"\)/)
})

test('returns a web-UI deep link for the remote session', async function () {
  const subagents = makeSubagents({ childId: 'ses_remote_9' })
  const start = makeStart([{ id: 'n100', url: 'http://192.168.4.50:4096' }], subagents)
  const text = await start({ task: 'inspect the diff' }, makeExec())
  assert.match(text, /\[opencode\] n100 · session ses_remote_9 — \[Open in OpenCode\]\(<http:\/\/192\.168\.4\.50:4096\/server\/aHR0cDovLzE5Mi4xNjguNC41MDo0MDk2\/session\/ses_remote_9>\)/)
})

test('honours an explicit label, name and directory', async function () {
  const servers = [{ id: 'n100' }]
  const subagents = makeSubagents()
  const text = await makeStart(servers, subagents)({
    task: 'audit the http layer',
    label: '  http audit  ',
    name: 'http-audit',
    directory: '/srv/repo',
  }, makeExec())

  const spec = subagents.started[0]
  assert.equal(spec.provider, 'opencode-n100')
  assert.equal(spec.label, 'http audit')
  assert.equal(spec.name, 'http-audit')
  assert.equal(spec.cwd, '/srv/repo')
  assert.match(text, /started dsh subagent http-audit/)
})

test('requires an explicit server when several are configured', async function () {
  const subagents = makeSubagents()
  const start = makeStart([{ id: 'n100' }, { id: 'e5' }], subagents)
  const text = await start({ task: 'x' }, makeExec())
  assert.equal(subagents.started.length, 0)
  assert.match(text, /server is required when several servers are configured \(configured: n100, e5\)/)
})

test('defaults to the first server when only one is configured', async function () {
  const subagents = makeSubagents({ providers: ['opencode-only'] })
  await makeStart([{ id: 'only' }], subagents)({ task: 'do it' }, makeExec())
  assert.equal(subagents.started[0].provider, 'opencode-only')
})

test('rejects unknown servers instead of silently picking one', async function () {
  const subagents = makeSubagents()
  const start = makeStart([{ id: 'n100' }, { id: 'e5' }], subagents)
  const text = await start({ task: 'x', server: 'nope' }, makeExec())
  assert.equal(subagents.started.length, 0)
  assert.match(text, /unknown server nope \(configured: n100, e5\)/)
})

test('reports a missing subagent runtime instead of pretending to start', async function () {
  const start = makeStart([{ id: 'n100' }], undefined)
  const text = await start({ task: 'x' }, makeExec())
  assert.match(text, /native subagent runtime is unavailable/)
  assert.match(text, /async delegation cannot run here|put the files in the remote workspace/)
})

test('reports an unregistered provider and a missing calling agent', async function () {
  const subagents = makeSubagents({ providers: ['opencode-other'] })
  const start = makeStart([{ id: 'n100' }], subagents)
  assert.match(await start({ task: 'x' }, makeExec()), /provider opencode-n100 is not registered/)
  assert.equal(subagents.started.length, 0)

  const registered = makeSubagents()
  const noAgent = await makeStart([{ id: 'n100' }], registered)({ task: 'x' }, {})
  assert.match(noAgent, /requires a calling dsh agent/)
  assert.equal(registered.started.length, 0)
})

test('does not interpolate an unsafe remote session id into the result text', async function () {
  const subagents = makeSubagents({ childId: 'ses_a]b\nc' })
  const start = makeStart([{ id: 'n100', url: 'http://192.168.4.50:4096' }], subagents)
  const text = await start({ task: 'x' }, makeExec())
  assert.equal(text.indexOf('ses_a]b'), -1, 'raw id is never echoed')
  assert.equal(text.includes('opencode_prompt(session='), false, 'the unsafe id is not offered as a session hint')
  assert.match(text, /session ses_a%5Db%0Ac — /, 'the deep link still carries it percent-encoded')
  assert.equal(text.split('\n').length, 3, 'no injected newline: started line + link line + explanation')
})

test('rejects the reserved root name lead', async function () {
  const subagents = makeSubagents()
  const start = makeStart([{ id: 'n100' }], subagents)
  const text = await start({ task: 'x', name: 'lead' }, makeExec())
  assert.equal(subagents.started.length, 0)
  assert.match(text, /name 'lead' is reserved for the root agent/)
})

test('validates the task and the optional child name', async function () {
  const subagents = makeSubagents()
  const start = makeStart([{ id: 'n100' }], subagents)
  assert.match(await start({}, makeExec()), /task is required/)
  assert.match(await start({ task: 'x', name: 'Bad Name' }, makeExec()), /name must be 1-32 lower-case/)
  assert.equal(subagents.started.length, 0)
})

test('surfaces a runtime rejection as a delegating failure', async function () {
  const subagents = makeSubagents({ reject: 'activation limit reached' })
  const text = await makeStart([{ id: 'n100' }], subagents)({ task: 'x' }, makeExec())
  assert.match(text, /opencode_delegate failed: activation limit reached/)
})

test('bounds the derived label so the catalog and notice stay readable', async function () {
  const subagents = makeSubagents()
  await makeStart([{ id: 'n100' }], subagents)({ task: 'a'.repeat(300) }, makeExec())
  const label = subagents.started[0].label
  assert.ok(label.length <= 100, 'derived label stays bounded, got ' + label.length)
  assert.ok(label.endsWith('…'))
})
test('the tool layer registers opencode_delegate as a concurrency-safe tool', async function () {
  const { registerTools } = await import('../lib/tools.js')
  const definitions = []
  const noop = function () { return Promise.resolve('') }
  const base = {
    servers: [{ id: 'n100' }],
    dshTools: { defineTool: function (definition) { return definition } },
    toolsService: { register: function (definition) { definitions.push(definition); return function () {} } },
    effect: function (register) { const dispose = register(); return function () { if (typeof dispose === 'function') dispose() } },
    getSubagents: function () {
      return {
        getProvider: function () { return { name: 'opencode-n100' } },
        startActivation: function (spec) { return Promise.resolve({ childId: 'ses_r1', name: spec.name === undefined ? 'agent-1' : spec.name }) },
      }
    },
  }
  // Only the options this tool needs are real; every other collector stays a
  // harmless stub, matching how tools.js destructures its dependency bag.
  registerTools(new Proxy(base, {
    get: function (target, key) { return key in target ? target[key] : noop },
  }))

  const tool = definitions.find(function (definition) { return definition.name === 'opencode_delegate' })
  assert.ok(tool !== undefined, 'opencode_delegate must be registered')
  assert.equal(tool.isConcurrencySafe({}), true, 'parallel fan-out must be allowed')
  assert.deepEqual(Object.keys(tool.parameters).sort(), ['agent', 'directory', 'files', 'label', 'model', 'name', 'schema', 'server', 'task', 'title'])
  const text = await tool.execute({ task: 'hello', server: 'n100' }, { agent: { id: 'ses_parent' } })
  assert.match(text, /started dsh subagent agent-1 on opencode server n100/)
})

test('forwards schema and the remote agent/model/title selection on the spec', async function () {
  const subagents = makeSubagents()
  const start = makeStart([{ id: 'n100' }], subagents)
  const schema = { type: 'object', required: ['text'], properties: { text: { type: 'string' } } }
  const text = await start({
    task: 'Summarise the diff',
    schema: JSON.stringify(schema),
    agent: 'build',
    model: 'openai/gpt-5#high',
    title: '  Explicit title  ',
  }, makeExec())

  const spec = subagents.started[0]
  assert.deepEqual(spec.outputSchema, schema, 'schema rides as the seam outputSchema')
  assert.deepEqual(spec.opencodeSelection, { agent: 'build', model: 'openai/gpt-5#high', title: 'Explicit title' })
  assert.match(text, /Structured result/)
})

test('rejects attachments with a clear error instead of dropping them', async function () {
  const subagents = makeSubagents()
  const text = await makeStart([{ id: 'n100' }], subagents)({ task: 'read it', files: '[{"filename":"a.txt","content":"x"}]' }, makeExec())
  assert.equal(subagents.started.length, 0, 'nothing is started when the request is rejected')
  assert.match(text, /attachments are not supported/)
  assert.match(text, /async delegation cannot run here|put the files in the remote workspace/)
})

test('rejects a schema that is not a JSON object', async function () {
  const subagents = makeSubagents()
  const text = await makeStart([{ id: 'n100' }], subagents)({ task: 'x', schema: 'not json' }, makeExec())
  assert.equal(subagents.started.length, 0)
  assert.match(text, /schema must be a JSON object string/)
})

test('rejects a schema whose root is not type: "object" before touching the seam', async function () {
  const subagents = makeSubagents()
  const text = await makeStart([{ id: 'n100' }], subagents)({ task: 'x', schema: '{"type":"array","items":{"type":"string"}}' }, makeExec())
  assert.equal(subagents.started.length, 0)
  assert.match(text, /type: "object" at the root/)
})

test('rejects an invalid model reference instead of silently falling back', async function () {
  const subagents = makeSubagents()
  const text = await makeStart([{ id: 'n100' }], subagents)({ task: 'x', model: 'gpt-5' }, makeExec())
  assert.equal(subagents.started.length, 0)
  assert.match(text, /model must be providerID\/modelID/)
})

test('a model outside the allowlist is refused before any activation', async function () {
  const servers = [{
    id: 'n100',
    allowedModels: [{ providerID: 'token-plan', modelID: 'flash', variant: 'high' }],
    allowedModelsSource: 'delegate.allowedModels',
  }]
  const subagents = makeSubagents()
  const text = await makeStart(servers, subagents)({ task: 'do it', server: 'n100', model: 'openai/gpt-5' }, makeExec())

  assert.match(text, /^opencode_delegate: openai\/gpt-5 is not allowed on server n100 \(delegate\.allowedModels: token-plan\/flash#high\)/)
  assert.equal(subagents.started.length, 0, 'no remote session may be created for a refused model')
})

test('an omitted model is refused when the server restricts models and has no allowed default', async function () {
  const servers = [{
    id: 'n100',
    allowedModels: [{ providerID: 'token-plan', modelID: 'flash', variant: 'high' }],
    allowedModelsSource: 'delegate.allowedModels',
  }]
  const subagents = makeSubagents()
  const text = await makeStart(servers, subagents)({ task: 'do it', server: 'n100' }, makeExec())

  assert.match(text, /^opencode_delegate: server n100 restricts delegation models/)
  assert.match(text, /pass model="providerID\/modelID\[#variant\]" explicitly/)
  assert.equal(subagents.started.length, 0)
})

test('the configured server default starts a delegation when it is on the list', async function () {
  const servers = [{
    id: 'n100',
    model: { providerID: 'token-plan', modelID: 'flash', variant: 'high' },
    allowedModels: [{ providerID: 'token-plan', modelID: 'flash', variant: 'high' }],
    allowedModelsSource: 'servers[].allowedModels',
  }]
  const subagents = makeSubagents()
  const text = await makeStart(servers, subagents)({ task: 'do it', server: 'n100' }, makeExec())

  assert.match(text, /^started dsh subagent agent-1 on opencode server n100/)
  assert.equal(subagents.started.length, 1)
  assert.equal(subagents.started[0].opencodeSelection, undefined, 'an omitted model is left to the provider default (no selection field at all)')
})

test('an allowlisted model still reaches the activation spec unchanged', async function () {
  const servers = [{
    id: 'n100',
    allowedModels: [{ providerID: 'token-plan', modelID: 'flash', variant: 'high' }],
    allowedModelsSource: 'delegate.allowedModels',
  }]
  const subagents = makeSubagents()
  const text = await makeStart(servers, subagents)({ task: 'do it', server: 'n100', model: 'token-plan/flash#high' }, makeExec())

  assert.match(text, /^started dsh subagent agent-1/)
  assert.equal(subagents.started.length, 1)
  assert.equal(subagents.started[0].opencodeSelection.model, 'token-plan/flash#high')
})

test('a wildcard written as a value is refused instead of being sent as a variant', async function () {
  const servers = [{ id: 'n100' }]
  const subagents = makeSubagents()
  const text = await makeStart(servers, subagents)({ task: 'do it', server: 'n100', model: 'xai/grok-4.7#*' }, makeExec())

  assert.match(text, /^opencode_delegate: #\* is an allowlist wildcard, not a model variant/)
  assert.equal(subagents.started.length, 0)
})

test('an omitted model refused because of the server default names that source', async function () {
  const servers = [{
    id: 'n100',
    model: { providerID: 'openai', modelID: 'gpt-5' },
    allowedModels: [{ providerID: 'token-plan', modelID: 'flash', variant: 'high' }],
    allowedModelsSource: 'servers[].allowedModels',
  }]
  const subagents = makeSubagents()
  const text = await makeStart(servers, subagents)({ task: 'do it', server: 'n100' }, makeExec())

  assert.match(text, /^opencode_delegate: the server default is not allowed: openai\/gpt-5 is not allowed on server n100/)
  assert.equal(subagents.started.length, 0)
})

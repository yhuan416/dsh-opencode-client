/**
 * `opencode_delegations` records `model` on the ledger row (explicit selection
 * or the server default) — the model-facing line must show it, otherwise the
 * field is write-only.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { registerTools } from '../lib/tools.js'

test('opencode_delegations prints the recorded model when present', async function () {
  const definitions = []
  const noop = function () { return Promise.resolve('') }
  const row = {
    id: 1,
    kind: 'subagent',
    server: 'n100',
    sessionId: 'ses_model_row',
    status: 'ok',
    stopReason: 'completed',
    startedAt: Date.now() - 1000,
    endedAt: Date.now(),
    durationMs: 1000,
    error: null,
    errorName: null,
    errorCode: null,
    task: 'do it',
    parent: null,
    model: 'openai/gpt-5#high',
    tokens: { input: 10, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    cost: 0,
    steps: 1,
  }
  const delegations = {
    list: function () {
      return {
        rows: [row],
        summary: { total: 1, running: 0, ok: 1, failed: 0, aborted: 0, steps: 1, cost: 0, byServer: [{ server: 'n100', total: 1, failed: 0, avgMs: 1000, cost: 0 }] },
      }
    },
  }
  const base = {
    servers: [{ id: 'n100' }],
    dshTools: { defineTool: function (definition) { return definition } },
    toolsService: { register: function (definition) { definitions.push(definition); return function () {} } },
    effect: function (register) { const dispose = register(); return function () { if (typeof dispose === 'function') dispose() } },
    delegations: delegations,
  }
  registerTools(new Proxy(base, { get: function (target, key) { return key in target ? target[key] : noop } }))
  const tool = definitions.find(function (definition) { return definition.name === 'opencode_delegations' })
  assert.ok(tool !== undefined)
  const text = await tool.execute({ limit: 5 })
  assert.match(text, /openai\/gpt-5#high/)
  assert.match(text, /#1 n100 subagent/)
})

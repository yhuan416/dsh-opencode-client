/**
 * Subagent-provider mapping tests: OpenCode's `finish`/`error` must survive
 * extraction and land on dsh's `SubagentResult.stopReason` (completed /
 * aborted / max-tokens / refusal / error).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stopReasonFor, sessionOutputBlocks, applyOutputSchema, turnDiagnostic } from '../lib/provider.js'
import { extractAssistant } from '../lib/delegate.js'

test('extractAssistant keeps finish and error from v1 and v2 messages', function () {
  const v2 = extractAssistant({ type: 'assistant', finish: 'length', content: [{ type: 'text', text: 'partial' }] })
  assert.equal(v2.text, 'partial')
  assert.equal(v2.finish, 'length')

  const v2Error = extractAssistant({ type: 'assistant', finish: 'error', error: { message: 'boom' }, content: [] })
  assert.equal(v2Error.finish, 'error')
  assert.deepEqual(v2Error.error, { message: 'boom' })

  const v1 = extractAssistant({ info: { role: 'assistant', finish: 'content-filter' }, parts: [{ type: 'text', text: 'no' }] })
  assert.equal(v1.finish, 'content-filter')

  const empty = extractAssistant(undefined)
  assert.deepEqual(empty, { text: '', structured: undefined, finish: undefined, error: undefined })
})

test('stopReasonFor maps OpenCode finish reasons onto dsh stop reasons', function () {
  assert.equal(stopReasonFor({ finish: 'stop' }, false), 'completed')
  assert.equal(stopReasonFor({ finish: 'tool-calls' }, false), 'completed')
  assert.equal(stopReasonFor({ finish: 'length' }, false), 'max-tokens')
  assert.equal(stopReasonFor({ finish: 'content-filter' }, false), 'refusal')
  assert.equal(stopReasonFor({ finish: 'error' }, false), 'error')
  assert.equal(stopReasonFor({ finish: 'unknown' }, false), 'completed')
  assert.equal(stopReasonFor({}, false), 'completed')
  assert.equal(stopReasonFor({ error: { message: 'failed' } }, false), 'error')
  // Cancellation wins over any finish reason the remote reported.
  assert.equal(stopReasonFor({ finish: 'length' }, true), 'aborted')
  assert.equal(stopReasonFor(undefined, false), 'completed')
})

test('sessionOutputBlocks appends one provenance line with the web link', function () {
  const server = { id: 'n100', url: 'http://192.168.4.50:4096' }
  const blocks = sessionOutputBlocks(server, 'ses_abc', 'the answer', true)
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks[0], { type: 'text', text: 'the answer' })
  assert.match(blocks[1].text, /^\[opencode\] n100 · session ses_abc — \[Open in OpenCode\]\(<http:\/\/192\.168\.4\.50:4096\/server\//)
  assert.ok(blocks[1].text.indexOf('/session/ses_abc>') > 0)
})

test('sessionOutputBlocks can be disabled and degrades without a url', function () {
  const server = { id: 'n100', url: 'http://192.168.4.50:4096' }
  assert.deepEqual(sessionOutputBlocks(server, 'ses_abc', 'answer', false), [{ type: 'text', text: 'answer' }])
  // An empty answer with the link still yields the provenance line on its own.
  assert.equal(sessionOutputBlocks(server, 'ses_abc', '', true).length, 1)
  // No url (test/placeholder server): never emit an empty link block.
  assert.deepEqual(sessionOutputBlocks({ id: 'x' }, 'ses_abc', 'answer', true), [{ type: 'text', text: 'answer' }])
})
test('a provider start that never creates a session still lands a failed ledger row', async function () {
  const { createProvider } = await import('../lib/provider.js')
  const { createLedger } = await import('../lib/ledger.js')
  const { normalizeServers } = await import('../lib/config.js')
  // Nothing listens on port 1: ensureSession rejects before any session exists.
  const servers = normalizeServers([{ id: 'dead', url: 'http://127.0.0.1:1', password: 'secret', apiVersion: '2' }])
  const ledger = createLedger()
  const provider = createProvider(servers[0], { pathMap: [], ledger, activeRuns: new Map() })
  await assert.rejects(provider.start({ prompt: [{ type: 'text', text: 'never runs' }], label: 'dead-server' }))
  const rows = ledger.list().rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'failed')
  assert.equal(rows[0].sessionId, null, 'no session was created, so none is recorded')
  assert.equal(rows[0].tokens, null, 'no session means no usage to attribute')
  assert.equal(rows[0].steps, 0)
  assert.ok(typeof rows[0].error === 'string' && rows[0].error.length > 0, 'the failure keeps its message')
})

test('applyOutputSchema returns the value, or the failure the parent must see', function () {
  const schema = { type: 'object', required: ['word'], properties: { word: { type: 'string', enum: ['pong'] } } }
  assert.deepEqual(applyOutputSchema('{"word":"pong"}', schema), { structured: { word: 'pong' } })
  assert.deepEqual(applyOutputSchema('```json\n{"word":"pong"}\n```', schema), { structured: { word: 'pong' } })
  assert.match(applyOutputSchema('pong', schema).error, /did not match the requested schema/)
  assert.match(applyOutputSchema('{"word":"ping"}', schema).error, /did not match/)
  assert.match(applyOutputSchema('{"word":7}', schema).error, /did not match/)
})

test('turnDiagnostic keeps the remote error identity for an errored turn', function () {
  const errored = { finish: 'error', error: { name: 'ProviderAuthError', message: 'invalid api key', data: { code: 'provider_auth' } } }
  const diagnostic = turnDiagnostic(errored, 'error')
  assert.match(diagnostic, /ProviderAuthError/)
  assert.match(diagnostic, /invalid api key/)
  assert.match(turnDiagnostic({ finish: 'error' }, 'error'), /finish=error/)
  assert.match(turnDiagnostic({ finish: 'length' }, 'max-tokens'), /finish=length/)
  assert.match(turnDiagnostic({ finish: 'content-filter' }, 'refusal'), /finish=content-filter/)
  assert.equal(turnDiagnostic({ finish: 'stop' }, 'completed'), undefined)
  assert.equal(turnDiagnostic({ finish: 'error', error: { message: 'x'.repeat(9000) } }, 'error').length <= 4096, true, 'the diagnostic is bounded')
})

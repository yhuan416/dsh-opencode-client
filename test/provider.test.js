/**
 * Subagent-provider mapping tests: OpenCode's `finish`/`error` must survive
 * extraction and land on dsh's `SubagentResult.stopReason` (completed /
 * aborted / max-tokens / refusal / error).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stopReasonFor, sessionOutputBlocks } from '../lib/provider.js'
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

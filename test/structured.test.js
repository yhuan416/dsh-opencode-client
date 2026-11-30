import test from 'node:test'
import assert from 'node:assert/strict'

import { matchesSchema, parseStructured } from '../lib/structured.js'
import { loadDshTools } from '../lib/dsh-tools.js'

// The real dsh-tools validator is only resolvable on a host that has dsh
// installed; CI does not, so those assertions skip there instead of faking it.
const realTools = await loadDshTools()

const objectSchema = {
  type: 'object',
  required: ['status'],
  properties: {
    status: { type: 'string', enum: ['ok', 'failed'] },
    count: { type: 'integer' },
    tags: { type: 'array', items: { type: 'string' } },
  },
}

test('parseStructured accepts a value that satisfies type / required / enum / items', () => {
  const text = '{"status":"ok","count":3,"tags":["a","b"]}'
  assert.deepEqual(parseStructured(text, objectSchema), { status: 'ok', count: 3, tags: ['a', 'b'] })
})

test('parseStructured rejects a missing required key', () => {
  assert.equal(parseStructured('{"count":1}', objectSchema), undefined)
})

test('parseStructured rejects an enum mismatch nested in properties', () => {
  assert.equal(parseStructured('{"status":"maybe"}', objectSchema), undefined)
})

test('parseStructured rejects a wrong item type inside an array', () => {
  assert.equal(parseStructured('{"status":"ok","tags":["a",2]}', objectSchema), undefined)
})

test('parseStructured rejects a wrong scalar type', () => {
  assert.equal(parseStructured('{"status":"ok","count":"three"}', objectSchema), undefined)
  assert.equal(parseStructured('{"status":"ok","count":3.5}', objectSchema), undefined)
})

test('parseStructured strips a fenced code block and parses inside it', () => {
  assert.deepEqual(parseStructured('```json\n{"status":"failed"}\n```', objectSchema), { status: 'failed' })
})

test('parseStructured keeps working without a schema and on non-JSON text', () => {
  assert.deepEqual(parseStructured('{"anything":1}', undefined), { anything: 1 })
  assert.equal(parseStructured('not json', objectSchema), undefined)
  assert.equal(parseStructured(undefined, objectSchema), undefined)
})

test('matchesSchema accepts a keyword it does not model instead of rejecting the value', () => {
  assert.equal(matchesSchema({ a: 1 }, { type: 'object', additionalProperties: false }), true)
  assert.equal(matchesSchema(1, { type: 'number', minimum: 0 }), true)
})

test('matchesSchema supports a type list and nested objects', () => {
  const schema = {
    type: 'object',
    required: ['meta'],
    properties: { meta: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  }
  assert.equal(matchesSchema({ meta: { id: 'x' } }, schema), true)
  assert.equal(matchesSchema({ meta: { id: 7 } }, schema), false)
  assert.equal(matchesSchema({ meta: {} }, schema), false)
  assert.equal(matchesSchema('text', { type: ['string', 'null'] }), true)
  assert.equal(matchesSchema(null, { type: ['string', 'null'] }), true)
  assert.equal(matchesSchema(5, { type: ['string', 'null'] }), false)
})

test('an injected validator (dsh validateJsonSchemaValue) is authoritative', function () {
  const schema = { type: 'object', properties: { word: { const: 'pong' } }, additionalProperties: false }
  const value = '{"word":"ping","junk":true}'

  // The local subset would accept this value; the host validator must not.
  assert.notEqual(matchesSchema(JSON.parse(value), schema), false, 'the local fallback does not model const/additionalProperties')
  assert.deepEqual(parseStructured(value, schema), JSON.parse(value), 'without a validator the fallback accepts it')
  assert.equal(parseStructured(value, schema, function () { return ['"value.word" must be "pong"'] }), undefined)
  assert.deepEqual(parseStructured(value, schema, function () { return [] }), JSON.parse(value))

  // A throwing validator (schema the host cannot represent) falls back to the
  // local subset instead of failing the turn.
  assert.deepEqual(parseStructured(value, schema, function () { throw new Error('boom') }), JSON.parse(value))
})

test('an unsupported schema falls back to the local subset (nested type array)', function () {
  const schema = { type: 'object', properties: { nickname: { type: ['string', 'null'] } } }
  const text = '{"nickname":null}'
  // The host validator reports a bogus *value* error for a schema it cannot
  // represent; the assertSupported gate must catch that first.
  const assertSupported = function () { throw new Error('unsupported JSON schema') }
  const validate = function () { return ['"value" must be a lossless JSON value'] }
  assert.deepEqual(parseStructured(text, schema, validate, assertSupported), { nickname: null })
  assert.equal(parseStructured('{"nickname":7}', schema, validate, assertSupported), undefined)
})

test('real dsh validator: a schema it cannot represent still accepts a matching answer', { skip: realTools === undefined ? 'dsh-tools unavailable' : false }, function () {
  const schema = {
    type: 'object',
    required: ['name'],
    properties: { name: { type: 'string' }, nickname: { type: ['string', 'null'] } },
  }
  const text = '{"name":"ada","nickname":null}'
  assert.deepEqual(
    parseStructured(text, schema, realTools.validateJsonSchemaValue, realTools.assertSupportedJsonSchema),
    { name: 'ada', nickname: null },
  )
})

test('real dsh validator: const / additionalProperties are enforced for supported schemas', { skip: realTools === undefined ? 'dsh-tools unavailable' : false }, function () {
  const schema = {
    type: 'object',
    properties: { word: { type: 'string', const: 'pong' } },
    additionalProperties: false,
  }
  assert.equal(parseStructured('{"word":"ping"}', schema, realTools.validateJsonSchemaValue, realTools.assertSupportedJsonSchema), undefined)
  assert.equal(parseStructured('{"word":"pong","junk":true}', schema, realTools.validateJsonSchemaValue, realTools.assertSupportedJsonSchema), undefined)
  assert.deepEqual(parseStructured('{"word":"pong"}', schema, realTools.validateJsonSchemaValue, realTools.assertSupportedJsonSchema), { word: 'pong' })
})

test('real dsh validator: a keyword the host cannot represent falls back to the local subset', { skip: realTools === undefined ? 'dsh-tools unavailable' : false }, function () {
  // `const` without a sibling `type` (or `oneOf`) is outside dsh's tool-schema
  // subset; the host validator would report a bogus value error, so the gate
  // hands the value to the local subset instead of rejecting a matching answer.
  const schema = { type: 'object', properties: { word: { const: 'pong' } } }
  assert.deepEqual(parseStructured('{"word":"pong"}', schema, realTools.validateJsonSchemaValue, realTools.assertSupportedJsonSchema), { word: 'pong' })
})

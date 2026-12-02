/**
 * Delegation model allowlist (`lib/model-policy.js`): matching, fleet/per-server
 * resolution, error text and the tool `enum`.
 *
 * The policy is admission control over the plugin's own model writes, so the
 * cases that matter are "which refs pass", "does an omitted model get refused",
 * and "is the rejection actionable" (the calling agent has to recover from it
 * without a second guess).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { normalizeAllowedModels, normalizeServers } from '../lib/config.js'
import { applyFleetAllowlist, applyPolicyPatch, describeAllowlist, describePolicy, hasModelAllowlist, isModelAllowed, modelChoices, modelViolation } from '../lib/model-policy.js'

const LIST = normalizeAllowedModels(['token-plan/deepseek-v4.1-flash#high', 'xai/grok-4.7#*'])

function serverWith(allowlist, extra) {
  return Object.assign({ id: 'n100', allowedModels: allowlist, allowedModelsSource: 'servers[].allowedModels' }, extra)
}

test('allowlist entries normalize to provider/model/variant with #default equal to no variant', function () {
  assert.deepEqual(normalizeAllowedModels(['token-plan/deepseek-v4.1-flash#high', 'xai/grok-4.7#*']), [
    { providerID: 'token-plan', modelID: 'deepseek-v4.1-flash', variant: 'high' },
    { providerID: 'xai', modelID: 'grok-4.7', variant: '*' },
  ])
  assert.deepEqual(normalizeAllowedModels(['a/b#default']), [{ providerID: 'a', modelID: 'b' }])
  assert.deepEqual(normalizeAllowedModels(['a/b#default']), normalizeAllowedModels(['a/b']))
  assert.deepEqual(normalizeAllowedModels(['a/b', 'a/b', 'a/b#high']), [
    { providerID: 'a', modelID: 'b' },
    { providerID: 'a', modelID: 'b', variant: 'high' },
  ])
})

test('an unparseable or empty allowlist is "unrestricted", never "deny everything"', function () {
  // A typo must not take delegation down: dropping the entry narrows the list,
  // and an empty result means "no policy" rather than a total block.
  for (const raw of [undefined, null, 'token-plan/flash', [], [], [null], [42], ['nonsense'], ['/x'], ['x/']]) {
    assert.equal(normalizeAllowedModels(raw), undefined, JSON.stringify(raw) + ' must not restrict anything')
  }
  assert.equal(normalizeAllowedModels(['ok/model', 'broken']).length, 1, 'valid entries survive a bad sibling')
})

test('the fleet list fills servers without their own list and never overrides one', function () {
  const servers = [{ id: 'a' }, { id: 'b', allowedModels: normalizeAllowedModels(['b/only']), allowedModelsSource: 'servers[].allowedModels' }]
  applyFleetAllowlist(servers, LIST)

  assert.deepEqual(servers[0].allowedModels, LIST)
  assert.equal(servers[0].allowedModelsSource, 'delegate.allowedModels')
  assert.deepEqual(servers[1].allowedModels, normalizeAllowedModels(['b/only']), 'a server-level list replaces the fleet list')
  assert.equal(servers[1].allowedModelsSource, 'servers[].allowedModels')
})

test('a declared empty per-server list opts out of the fleet list', function () {
  const servers = [{ id: 'a' }, { id: 'b', allowedModelsOptOut: true }]
  applyFleetAllowlist(servers, LIST)
  assert.deepEqual(servers[0].allowedModels, LIST)
  assert.equal(servers[1].allowedModels, undefined, 'a declared empty list means "this machine is unrestricted"')
  assert.equal(isModelAllowed(servers[1], { providerID: 'any', modelID: 'thing' }), true)
})

test('applyFleetAllowlist is a no-op without a fleet list', function () {
  const servers = [{ id: 'a' }]
  applyFleetAllowlist(servers, undefined)
  applyFleetAllowlist(servers, [])
  assert.equal(servers[0].allowedModels, undefined)
  assert.equal(hasModelAllowlist(servers[0]), false)
})

test('matching is exact on provider and model, and variant-aware', function () {
  const server = serverWith(LIST)
  const allowed = isModelAllowed.bind(null, server)

  assert.equal(allowed({ providerID: 'token-plan', modelID: 'deepseek-v4.1-flash', variant: 'high' }), true)
  assert.equal(allowed({ providerID: 'token-plan', modelID: 'deepseek-v4.1-flash' }), false, 'a bare entry is not implied by a variant entry')
  assert.equal(allowed({ providerID: 'token-plan', modelID: 'deepseek-v4.1-flash', variant: 'low' }), false)
  assert.equal(allowed({ providerID: 'token-plan', modelID: 'deepseek-v4.1-flash', variant: 'default' }), false, '#default is the bare variant, which is not on the list')
  assert.equal(allowed({ providerID: 'other', modelID: 'deepseek-v4.1-flash', variant: 'high' }), false)

  // `#*` allows every reasoning effort, including "no explicit variant".
  assert.equal(allowed({ providerID: 'xai', modelID: 'grok-4.7' }), true)
  assert.equal(allowed({ providerID: 'xai', modelID: 'grok-4.7', variant: 'max' }), true)

  // The v2 session shape (`id`, not `modelID`) is the same reference.
  assert.equal(allowed({ providerID: 'token-plan', id: 'deepseek-v4.1-flash', variant: 'high' }), true)
  assert.equal(allowed({ providerID: 'token-plan' }), false, 'an incomplete ref never matches')
  assert.equal(allowed(undefined), false)
})

test('an unrestricted server allows every model reference', function () {
  const server = { id: 'plain' }
  assert.equal(hasModelAllowlist(server), false)
  assert.equal(isModelAllowed(server, { providerID: 'any', modelID: 'thing' }), true)
  assert.equal(modelViolation(server, undefined), undefined)
  assert.equal(modelViolation(server, { providerID: 'any', modelID: 'thing' }), undefined)
  assert.equal(describeAllowlist(server), '')
})

test('an omitted model is refused with the list and how to recover', function () {
  const violation = modelViolation(serverWith(LIST), undefined)
  assert.match(violation, /server n100 restricts delegation models \(servers\[\]\.allowedModels: token-plan\/deepseek-v4\.1-flash#high, xai\/grok-4\.7 \(any variant\)\)/)
  assert.match(violation, /pass model="providerID\/modelID\[#variant\]" explicitly/)

  const fleet = serverWith(LIST, { allowedModelsSource: 'delegate.allowedModels' })
  assert.match(modelViolation(fleet, undefined), /delegate\.allowedModels/)
})

test('a disallowed model names the ref, the source and the nearest allowed variant', function () {
  const violation = modelViolation(serverWith(LIST), { providerID: 'token-plan', modelID: 'deepseek-v4.1-flash' })
  assert.match(violation, /^token-plan\/deepseek-v4\.1-flash is not allowed on server n100 \(servers\[\]\.allowedModels: /)
  assert.match(violation, /did you mean token-plan\/deepseek-v4\.1-flash#high\?/)

  const unknown = modelViolation(serverWith(LIST), { providerID: 'openai', modelID: 'gpt-5' })
  assert.match(unknown, /openai\/gpt-5 is not allowed on server n100/)
  assert.equal(/did you mean/.test(unknown), false, 'no suggestion for a provider that has no allowed entry')
})

test('an allowed model produces no violation', function () {
  assert.equal(modelViolation(serverWith(LIST), { providerID: 'token-plan', modelID: 'deepseek-v4.1-flash', variant: 'high' }), undefined)
})

test('the tool enum is the union of concrete refs when every server is restricted', function () {
  const servers = [
    serverWith(normalizeAllowedModels(['b/one', 'a/two#low'])),
    { id: 'e5', allowedModels: normalizeAllowedModels(['c/three']), allowedModelsSource: 'delegate.allowedModels' },
  ]
  assert.deepEqual(modelChoices(servers), ['a/two#low', 'b/one', 'c/three'])
})

test('the tool enum is omitted when any server is unrestricted', function () {
  // An unrestricted machine accepts any model, so an enum built from the other
  // machines would make the schema reject a legal choice.
  assert.equal(modelChoices([serverWith(LIST), { id: 'plain' }]), undefined)
  assert.equal(modelChoices([serverWith(LIST), { id: 'opt-out', allowedModelsOptOut: true }]), undefined)
})

test('the tool enum is omitted when any entry is a wildcard', function () {
  // A wildcard cannot be enumerated: advertising only concrete refs would make
  // the schema reject a legal variant choice.
  assert.equal(modelChoices([
    serverWith(normalizeAllowedModels(['b/one'])),
    { id: 'e5', allowedModels: normalizeAllowedModels(['xai/grok-4.7#*']) },
  ]), undefined)
})

test('no policy anywhere means no enum', function () {
  assert.equal(modelChoices([{ id: 'a' }, { id: 'b' }]), undefined)
  assert.equal(modelChoices([]), undefined)
})
test('#* is refused as a value, not forwarded as a literal variant', function () {
  // Copying a list marker into `model=` used to match and then send variant "*"
  // to the remote; the refusal must not depend on a policy being configured.
  const message = modelViolation({ id: 'plain' }, { providerID: 'xai', modelID: 'grok-4.7', variant: '*' })
  assert.match(message, /#\* is an allowlist wildcard, not a model variant/)
  assert.match(modelViolation(serverWith(LIST), { providerID: 'xai', modelID: 'grok-4.7', variant: '*' }), /allowlist wildcard/)
  assert.match(modelViolation(serverWith(LIST), { providerID: 'token-plan', modelID: 'flash', variant: '*' }), /allowlist wildcard/, 'a wildcard on an unlisted model is still a marker error')
})

test('the allowlist text renders a wildcard as "(any variant)", not as #*', function () {
  assert.equal(describeAllowlist(serverWith(LIST)), 'token-plan/deepseek-v4.1-flash#high, xai/grok-4.7 (any variant)')
})

test('#default is policy-legal but is not advertised in the enum', function () {
  const server = serverWith(normalizeAllowedModels(['p/m']))
  assert.equal(modelViolation(server, { providerID: 'p', modelID: 'm', variant: 'default' }), undefined)
  assert.deepEqual(modelChoices([server]), ['p/m'], 'the enum lists the canonical bare ref only')
})

test('describePolicy explains where each server list comes from', function () {
  const servers = applyFleetAllowlist(
    normalizeServers([
      { id: 'own', url: 'http://own', allowedModels: ['p/m#high'] },
      { id: 'opt-out', url: 'http://opt', allowedModels: [] },
      { id: 'fleet', url: 'http://fleet' },
    ]),
    normalizeAllowedModels(['f/m']),
  )
  const view = describePolicy(servers, normalizeAllowedModels(['f/m']))
  assert.deepEqual(view.fleet, ['f/m'])
  assert.deepEqual(view.servers, [
    { id: 'own', mode: 'server', allowedModels: ['p/m#high'], invalid: [] },
    { id: 'opt-out', mode: 'opt-out', allowedModels: null, invalid: [] },
    { id: 'fleet', mode: 'fleet', allowedModels: ['f/m'], invalid: [] },
  ])
  assert.equal(describePolicy([{ id: 'plain' }], undefined).servers[0].mode, 'none')
})

test('applyPolicyPatch writes canonical refs and keeps the [] / null semantics', function () {
  const current = {
    servers: [{ id: 'a', url: 'http://a' }, { id: 'b', url: 'http://b' }],
    delegate: { waitMs: 900000 },
    permission: 'ask',
  }
  const withFleet = applyPolicyPatch(current, { fleet: ['p/m#high'] }, ['a', 'b'])
  assert.deepEqual(withFleet.config.delegate, { waitMs: 900000, allowedModels: ['p/m#high'] })
  assert.deepEqual(withFleet.config.servers, current.servers)
  assert.equal(withFleet.config.permission, 'ask', 'unrelated config keys survive')

  const cleared = applyPolicyPatch(current, { fleet: [] }, ['a', 'b'])
  assert.deepEqual(cleared.config.delegate, { waitMs: 900000 }, 'an empty fleet list is removed, not stored as []')

  const onlyAllowed = applyPolicyPatch({ delegate: { allowedModels: ['p/m'] } }, { fleet: [] }, [])
  assert.equal('delegate' in onlyAllowed.config, false, 'an empty delegate block is dropped')

  const perServer = applyPolicyPatch(current, { servers: { a: ['p/m'], b: [] } }, ['a', 'b'])
  assert.deepEqual(perServer.config.servers[0].allowedModels, ['p/m'])
  assert.deepEqual(perServer.config.servers[1].allowedModels, [], '[] is kept as the documented opt-out')

  const removed = applyPolicyPatch({ servers: [{ id: 'a', allowedModels: ['p/m'] }] }, { servers: { a: null } }, ['a'])
  assert.equal('allowedModels' in removed.config.servers[0], false)
})

test('applyPolicyPatch never mutates the input and rejects unknown servers', function () {
  const current = { servers: [{ id: 'a' }], delegate: { allowedModels: ['x/y'] } }
  const snapshot = JSON.parse(JSON.stringify(current))
  const applied = applyPolicyPatch(current, { fleet: ['p/m'], servers: { a: [] } }, ['a'])
  assert.equal(applied.error, undefined)
  assert.deepEqual(current, snapshot, 'the live config object is untouched')

  assert.deepEqual(applyPolicyPatch(current, { servers: { z: [] } }, ['a']), { error: 'unknown server z' })
  assert.deepEqual(applyPolicyPatch(current, { servers: { a: 'nope' } }, ['a']), { error: 'servers[a] must be an array or null' })
})

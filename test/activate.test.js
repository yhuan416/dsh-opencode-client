/**
 * Activation smoke test: `apply()` is the only code the dsh host runs at boot,
 * and a throw there disables the whole plugin (every opencode_* tool and route
 * disappears) without failing the host startup. Unit tests import the modules
 * directly, so a TDZ / wiring mistake in `apply()` slips through CI — this test
 * mounts `apply()` against a minimal fake cordis context to catch exactly that.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../lib/index.js'
import { loadDshTools } from '../lib/dsh-tools.js'

function fakeContext(options) {
  const opts = options === undefined || options === null ? {} : options
  const state = { routes: [], warnings: [], effects: [], disposers: [], toolDefinitions: [], domainSpecs: [], domainClosed: 0 }
  const services = { storageDomain: opts.storageDomain, tools: opts.tools }
  const ctx = {
    config: {},
    logger: {
      info: function () {},
      warn: function (message) { state.warnings.push(String(message)) },
      error: function () {},
      debug: function () {},
    },
    get: function (name) { return Object.prototype.hasOwnProperty.call(services, name) ? services[name] : undefined },
    inject: function (names, callback) { callback(ctx) },
    effect: function (fn, label) {
      state.effects.push(String(label))
      const dispose = fn()
      if (typeof dispose === 'function') state.disposers.push(dispose)
      return dispose
    },
    fiber: { entry: { id: 'test-entry' } },
    connection: {
      fetch: {
        register: function (route) {
          state.routes.push(route)
          return function () {}
        },
      },
    },
  }
  return { ctx, state }
}

test('apply() mounts with an empty server list (boot path does not throw)', async function () {
  const { ctx, state } = fakeContext()
  await apply(ctx, { servers: [] })
  assert.ok(state.routes.length > 0, 'HTTP routes are registered at boot')
  assert.ok(state.effects.includes('opencode-client: HTTP routes'))
  assert.deepEqual(
    state.warnings.filter(function (message) { return /before initialization|is not defined|Cannot access/.test(message) }),
    [],
    'a wiring error at activation must not be swallowed into a warning',
  )
  for (const dispose of state.disposers) {
    try { dispose() } catch (error) {}
  }
})

test('apply() opens the durable delegation registry domain and registers opencode_session_archive', async function () {
  const domain = {
    table: function () {
      return {
        entries: function () { return [][Symbol.iterator]() },
        put: function () { return Promise.resolve() },
        delete: function () { return Promise.resolve(true) },
      }
    },
    close: function () { state.domainClosed += 1; return Promise.resolve() },
  }
  let state
  const harness = fakeContext({
    storageDomain: {
      open: function (spec) {
        harness.state.domainSpecs.push(spec)
        return Promise.resolve(domain)
      },
    },
    tools: {
      register: function (definition) {
        harness.state.toolDefinitions.push(definition)
        return function () {}
      },
    },
  })
  state = harness.state
  // A single (dead) server is enough for the tools block to run; no remote call
  // is required at activation.
  await apply(harness.ctx, { servers: [{ id: 'boot', url: 'http://127.0.0.1:1', password: 'x' }] })
  // The domain open is deliberately not awaited by apply(): poll briefly.
  const dshTools = await loadDshTools()
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && (state.domainSpecs.length === 0 || (dshTools !== undefined && state.toolDefinitions.length === 0))) {
    await new Promise(function (resolve) { setTimeout(resolve, 10) })
  }
  assert.equal(state.domainSpecs.length, 1, 'apply() opens exactly one delegation registry domain')
  assert.equal(state.domainSpecs[0].name, 'opencode_client_delegations')
  assert.equal(state.domainSpecs[0].version, 1)
  assert.equal(state.domainSpecs[0].layout, 'per-record')
  assert.deepEqual(Object.keys(state.domainSpecs[0].tables), ['delegations'])
  if (dshTools === undefined) {
    // CI installs no dsh: the model-facing tools cannot compile, so only the
    // registry wiring is asserted there (the tool registration is covered on a
    // host that ships @deepseek-ai/dsh-tools, and by test/tool-contract.test.js).
    assert.equal(state.toolDefinitions.length, 0)
  } else {
    assert.ok(state.toolDefinitions.some(function (definition) { return definition.name === 'opencode_session_archive' }), 'the archive tool is registered at activation')
  }
  assert.ok(state.effects.includes('opencode-client: delegation registry storage'), 'the domain has a lifecycle effect')
  for (const dispose of state.disposers) {
    try {
      const result = dispose()
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') await result
    } catch (error) {}
  }
  assert.equal(state.domainClosed, 1, 'the opened domain is closed when the plugin is disposed')
})

test('apply() with a configured server still activates its per-server routes', async function () {
  const { ctx, state } = fakeContext()
  // No network: the server points at a closed port; every remote call is
  // best-effort at activation and failures are swallowed by the plugin itself.
  await apply(ctx, { servers: [{ id: 'boot', url: 'http://127.0.0.1:1', password: 'x' }] })
  assert.ok(state.routes.some(function (route) { return String(route.path).indexOf('opencode') >= 0 }))
  assert.deepEqual(
    state.warnings.filter(function (message) { return /before initialization|is not defined|Cannot access/.test(message) }),
    [],
  )
  for (const dispose of state.disposers) {
    try { dispose() } catch (error) {}
  }
})
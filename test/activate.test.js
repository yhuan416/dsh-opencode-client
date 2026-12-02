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
import { loadHostStorageModules } from '../lib/delegation-registry.js'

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

test('apply() wires the durable delegation registry domain and the archive tool', async function () {
  // CI installs no dsh: the storage packages and @deepseek-ai/dsh-tools are not
  // resolvable there, and the registry correctly falls back to memory. Assert
  // the full wiring where the host ships it, and the safe fallback otherwise.
  const hostStorage = await loadHostStorageModules()
  const dshTools = await loadDshTools()
  const domain = {
    table: function () {
      return {
        entries: function () { return [][Symbol.iterator]() },
        put: function () { return Promise.resolve() },
        delete: function () { return Promise.resolve(true) },
      }
    },
    close: function () { harness.state.domainClosed += 1; return Promise.resolve() },
  }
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
  const state = harness.state
  // A single (dead) server is enough for the tools block to run; no remote call
  // is required at activation.
  await apply(harness.ctx, { servers: [{ id: 'boot', url: 'http://127.0.0.1:1', password: 'x' }] })
  try {
    // The domain open is deliberately not awaited by apply(): poll briefly.
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const domainReady = hostStorage === null || state.domainSpecs.length > 0
      const toolsReady = hostStorage === null || dshTools === undefined || state.toolDefinitions.length > 0
      if (domainReady && toolsReady) break
      await new Promise(function (resolve) { setTimeout(resolve, 10) })
    }
    if (hostStorage === null) {
      // No storage stack on this host: the registry stays in memory (fail-open)
      // and must not even try to open a domain.
      assert.equal(state.domainSpecs.length, 0)
    } else {
      assert.equal(state.domainSpecs.length, 1, 'apply() opens exactly one delegation registry domain')
      assert.equal(state.domainSpecs[0].name, 'opencode_client_delegations')
      assert.equal(state.domainSpecs[0].version, 1)
      assert.equal(state.domainSpecs[0].layout, 'per-record')
      assert.deepEqual(Object.keys(state.domainSpecs[0].tables), ['delegations'])
    }
    if (hostStorage !== null && dshTools !== undefined) {
      assert.ok(state.toolDefinitions.some(function (definition) { return definition.name === 'opencode_session_archive' }), 'the archive tool is registered at activation')
    } else {
      assert.equal(state.toolDefinitions.length, 0)
    }
    assert.ok(state.effects.includes('opencode-client: delegation registry storage'), 'the domain has a lifecycle effect')
  } finally {
    // Always dispose: apply() starts SSE supervisors and timers, and a leaked
    // handle after a failed assertion would stall this test process for minutes.
    for (const dispose of state.disposers) {
      try {
        const result = dispose()
        if (result !== null && typeof result === 'object' && typeof result.then === 'function') await result
      } catch (error) {}
    }
  }
  assert.equal(state.domainClosed, hostStorage === null ? 0 : 1, 'the opened domain is closed when the plugin is disposed')
})

test('apply() arms the auto-archive timer only when delegate.autoArchiveAfterHours > 0', async function () {
  // Default (absent / 0): no timer effect, so a stock install never sweeps.
  const off = fakeContext()
  await apply(off.ctx, { servers: [] })
  assert.equal(off.state.effects.includes('opencode-client: auto-archive sweep'), false)
  for (const dispose of off.state.disposers) {
    try { dispose() } catch (error) {}
  }
  // Opt-in: the sweep timer is mounted behind its own lifecycle effect, and the
  // dispose path cancels it (the timer is unref'd so it never holds the process).
  const on = fakeContext()
  await apply(on.ctx, { servers: [], delegate: { autoArchiveAfterHours: 72 } })
  assert.ok(on.state.effects.includes('opencode-client: auto-archive sweep'), 'the sweep has a lifecycle effect')
  // The configured hours must reach the service (not just switch its effect on):
  // the board route reports the live snapshot built from that config.
  const boardRoute = on.state.routes.find(function (route) { return route.path === '/api/opencode-client/board' })
  assert.ok(boardRoute !== undefined, 'the board route is registered')
  const payload = await (await boardRoute.fetch({ url: '/api/opencode-client/board?refresh=0' })).json()
  assert.equal(payload.autoArchive.enabled, true)
  assert.equal(payload.autoArchive.afterHours, 72)
  assert.equal(payload.autoArchive.intervalMs, 60 * 60 * 1000)
  assert.equal(payload.autoArchive.initialDelayMs, 2 * 60 * 1000)
  assert.equal(payload.autoArchive.maxPerSweep, 50)
  for (const dispose of on.state.disposers) {
    try {
      const result = dispose()
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') await result
    } catch (error) {}
  }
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
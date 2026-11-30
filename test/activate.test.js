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

function fakeContext() {
  const state = { routes: [], warnings: [], effects: [], disposers: [] }
  const ctx = {
    config: {},
    logger: {
      info: function () {},
      warn: function (message) { state.warnings.push(String(message)) },
      error: function () {},
      debug: function () {},
    },
    get: function () { return undefined },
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
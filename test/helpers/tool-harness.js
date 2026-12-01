/**
 * Minimal `registerTools` harness shared by the tool contract tests.
 *
 * Registers the real tool definitions with a fake dsh-tools DSL (identity
 * `defineTool`) and a no-op tools service, so tests can execute one tool's
 * `execute` against a fake or real server. Collectors the tool needs are passed
 * via `options` (e.g. `{ collectSessionContext }`); tools imported directly by
 * `lib/tools.js` (opencode_prompt's real transport) work without extra wiring.
 */
import { registerTools } from '../../lib/tools.js'

export function makeToolHarness(servers, options) {
  const definitions = []
  const extra = options === undefined || options === null ? {} : options
  registerTools(Object.assign({
    servers: servers,
    toolsService: {
      register: function (definition) {
        definitions.push(definition)
        return function () {}
      },
    },
    dshTools: { defineTool: function (definition) { return definition } },
    // Every registered tool must stay registered: the durable delegation
    // registry gates opencode_session_archive, so provide a "no delegation"
    // stub unless the test injects a real one.
    delegationRegistry: extra.delegationRegistry !== undefined ? extra.delegationRegistry : {
      has: function () { return false },
      list: function () { return { rows: [], total: 0 } },
      describeStorage: function () { return { mode: 'memory', rows: 0, lastPersistError: null } },
    },
    effect: function (fn) {
      const dispose = fn()
      return function () { try { if (typeof dispose === 'function') dispose() } catch (error) {} }
    },
  }, extra))
  return {
    definitions: definitions,
    tool: function (name) {
      const found = definitions.find(function (definition) { return definition.name === name })
      if (found === undefined) throw new Error('tool not registered: ' + name)
      return found
    },
  }
}

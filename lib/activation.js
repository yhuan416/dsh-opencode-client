/**
 * Async delegation into one remote OpenCode server through dsh's native
 * subagent runtime.
 *
 * This is the same seam `@deepseek-ai/dsh-tool-subagent` uses
 * (`ctx.subagents.startActivation`), but the provider is chosen **per call**
 * (`server`) instead of by a static tool-row binding: one tool, any number of
 * remotes, no auto-routing. The tool returns as soon as the run is published;
 * the dsh runtime owns the child's lifecycle, catalog entry, completion notice
 * and idle-parent wake-up, so nothing has to be re-implemented here.
 *
 * It deliberately does not accept `agent`/`model`/`schema`/attachments: the
 * seam's `agentOptions` is a dsh LLM route, not a remote agent/model selector,
 * and the external provider is one-shot (no `send_message`). The blocking
 * `opencode_subagent` tool stays the path for those.
 */
import { titleFromTask } from './session-run.js'
import { sessionLinkLine } from './links.js'

/** dsh subagent names: 1-32 lower-case letters/digits/hyphens, starting with a letter. */
const CHILD_NAME = /^[a-z][a-z0-9-]{0,31}$/
/** The root agent's name; the seam rejects it for children. */
const RESERVED_CHILD_NAMES = new Set(['lead'])
const LABEL_MAX = 120

export function createActivationDelegate(options) {
  const servers = options.servers
  const defaultServer = servers[0]
  const getSubagents = options.getSubagents

  function fail(message) {
    return Promise.resolve('opencode_delegate: ' + message)
  }

  /** Explicit selection in, one server out; `undefined` means "not a valid pick". */
  function pickServer(rawId) {
    if (typeof rawId === 'string' && rawId !== '') {
      return servers.find(function (server) { return server.id === rawId }) || null
    }
    // The whole point of this tool is an explicit machine choice; silently
    // delegating to the first remote would hide a wrong-server mistake.
    if (servers.length > 1) return undefined
    return defaultServer === undefined ? null : defaultServer
  }

  /** `clean(...)`-style: keep the seam input free of empty optional fields. */
  function start(args, exec) {
    const subagents = typeof getSubagents === 'function' ? getSubagents() : undefined
    if (subagents === undefined || subagents === null || typeof subagents.startActivation !== 'function') {
      return fail('the native subagent runtime is unavailable in this host (ctx.subagents.startActivation is missing); use opencode_subagent instead')
    }
    const input = args !== null && typeof args === 'object' ? args : {}
    const task = typeof input.task === 'string' ? input.task.trim() : ''
    if (task === '') return fail('task is required')
    const server = pickServer(input.server)
    if (server === null) {
      return fail(typeof input.server === 'string' && input.server !== ''
        ? 'unknown server ' + String(input.server) + ' (configured: ' + servers.map(function (candidate) { return candidate.id }).join(', ') + ')'
        : 'no opencode server is configured')
    }
    if (server === undefined) {
      return fail('server is required when several servers are configured (configured: ' + servers.map(function (candidate) { return candidate.id }).join(', ') + ')')
    }
    const providerName = 'opencode-' + server.id
    if (typeof subagents.getProvider === 'function' && subagents.getProvider(providerName) === undefined) {
      return fail('provider ' + providerName + ' is not registered on this host')
    }
    const parent = exec !== undefined && exec !== null ? exec.agent : undefined
    if (parent === undefined || parent === null) return fail('requires a calling dsh agent (exec.agent is undefined)')

    const wantedName = typeof input.name === 'string' && input.name !== '' ? input.name : undefined
    if (wantedName !== undefined && RESERVED_CHILD_NAMES.has(wantedName)) {
      return fail("name 'lead' is reserved for the root agent")
    }
    if (wantedName !== undefined && !CHILD_NAME.test(wantedName)) {
      return fail('name must be 1-32 lower-case letters, digits or hyphens and start with a letter (got ' + JSON.stringify(wantedName) + ')')
    }
    const explicitLabel = typeof input.label === 'string' ? input.label.trim() : ''
    const label = explicitLabel !== ''
      ? explicitLabel.slice(0, LABEL_MAX)
      : titleFromTask(task, { fallback: 'delegate', maxLength: 100 - 'dsh subagent: '.length })
    const directory = typeof input.directory === 'string' && input.directory !== '' ? input.directory : undefined
    // The seam needs an AbortSignal; the tool contract provides one, but keep a
    // never-aborted fallback so a host without it degrades instead of throwing.
    const signal = exec !== undefined && exec !== null && exec.signal !== undefined && exec.signal !== null
      ? exec.signal
      : new AbortController().signal
    const spec = {
      provider: providerName,
      label: label,
      prompt: [{ type: 'text', text: task }],
      parent: parent,
      signal: signal,
      delivery: 'parent',
    }
    if (wantedName !== undefined) spec.name = wantedName
    if (directory !== undefined) spec.cwd = directory
    return Promise.resolve().then(function () {
      return subagents.startActivation(spec)
    }).then(function (activation) {
      const value = activation !== null && typeof activation === 'object' ? activation : {}
      const childName = typeof value.name === 'string' && value.name !== '' ? value.name : '(unnamed)'
      const childId = typeof value.childId === 'string' ? value.childId : ''
      // The id is echoed into a plain-text result and a `session="…"` hint; only
      // interpolate it when it cannot break quoting/markdown (real OpenCode ids
      // are `ses_[A-Za-z0-9]`, so this is a defence-in-depth guard).
      const safeId = /^[A-Za-z0-9_.-]+$/.test(childId) ? childId : ''
      const sessionLine = safeId === '' ? '' : ' (remote session ' + safeId + ')'
      // The dsh subagent list renders external children as unclickable (no local
      // session to open), so the immediate result carries a real web-UI link.
      const link = childId === '' ? '' : sessionLinkLine(server, childId)
      return 'started dsh subagent ' + childName + ' on opencode server ' + server.id + sessionLine + '\n'
        + (link === '' ? '' : link + '\n')
        + 'It runs in the background and dsh delivers a completion notice with its final answer; parallel calls in one message run concurrently. '
        + (safeId === '' ? '' : 'Continue the remote session later with opencode_prompt(session="' + safeId + '").')
    }, function (error) {
      const message = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
      return 'opencode_delegate failed: ' + message
    })
  }

  return start
}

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
 * It accepts `schema` (forwarded as the seam's `outputSchema`) and the remote
 * OpenCode `agent`/`model`/`title` selection. The seam has no field for the
 * latter (its `agentOptions` is a dsh LLM route, not a remote selector), so the
 * selection rides as one extra spec field (`opencodeSelection`): dsh's external
 * start path forwards unknown spec fields verbatim to `provider.start()`, which
 * applies them to the remote session. `lib/provider.js` guards for the field's
 * absence, so a future seam that strips it degrades to "server defaults" rather
 * than breaking.
 *
 * Attachments are still unsupported here: dsh `ContentBlock` file/image blocks
 * reference durable attachment refs, not the JSON base64 the tool takes. The
 * the blocking tool was removed in 2.0.
 */
import { parseModel } from './config.js'
import { modelViolation } from './model-policy.js'
import { normalizeSessionTitle, titleFromTask } from './session-run.js'
import { sessionLinkLine } from './links.js'
import { selectServer, serverIds } from './server-select.js'

/** dsh subagent names: 1-32 lower-case letters/digits/hyphens, starting with a letter. */
const CHILD_NAME = /^[a-z][a-z0-9-]{0,31}$/
/** The root agent's name; the seam rejects it for children. */
const RESERVED_CHILD_NAMES = new Set(['lead'])
const LABEL_MAX = 120

export function createActivationDelegate(options) {
  const servers = options.servers
  const getSubagents = options.getSubagents

  function fail(message) {
    return Promise.resolve('opencode_delegate: ' + message)
  }

  /** `clean(...)`-style: keep the seam input free of empty optional fields. */
  function start(args, exec) {
    const subagents = typeof getSubagents === 'function' ? getSubagents() : undefined
    if (subagents === undefined || subagents === null || typeof subagents.startActivation !== 'function') {
      return fail('the native subagent runtime is unavailable in this host (ctx.subagents.startActivation is missing); async delegation cannot run here')
    }
    const input = args !== null && typeof args === 'object' ? args : {}
    const task = typeof input.task === 'string' ? input.task.trim() : ''
    if (task === '') return fail('task is required')
    // One shared selection policy with the other tools (lib/server-select.js):
    // an explicit unknown id is an error and an omitted id with several remotes
    // is an error, never a silent fallback to the first machine.
    const server = selectServer(servers, input.server)
    if (server === null) {
      return fail(typeof input.server === 'string' && input.server !== ''
        ? 'unknown server ' + String(input.server) + ' (configured: ' + serverIds(servers) + ')'
        : 'no opencode server is configured (configured: ' + serverIds(servers) + ')')
    }
    if (server === undefined) {
      return fail('server is required when several servers are configured (configured: ' + serverIds(servers) + ')')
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
    // Attachments need dsh attachment refs; do not silently drop them.
    if (input.files !== undefined && input.files !== null && input.files !== '') {
      return fail('attachments are not supported by async delegation; put the files in the remote workspace and let the remote read them')
    }
    let outputSchema
    if (typeof input.schema === 'string' && input.schema.trim() !== '') {
      try {
        outputSchema = JSON.parse(input.schema)
      } catch (error) {
        return fail('schema must be a JSON object string: ' + String(error !== null && typeof error === 'object' && error.message !== undefined ? error.message : error))
      }
      if (outputSchema === null || typeof outputSchema !== 'object' || Array.isArray(outputSchema) || outputSchema.type !== 'object') {
        return fail('schema must be a JSON schema with type: "object" at the root')
      }
    }
    const remoteAgent = typeof input.agent === 'string' && input.agent.trim() !== '' ? input.agent.trim() : undefined
    const remoteModel = typeof input.model === 'string' && input.model.trim() !== '' ? input.model.trim() : undefined
    const parsedModel = remoteModel === undefined ? undefined : parseModel(remoteModel)
    if (remoteModel !== undefined && parsedModel === undefined) {
      return fail('model must be providerID/modelID (optionally #variant), got ' + JSON.stringify(remoteModel))
    }
    // Allowlist admission control, before `startActivation`: a rejected choice
    // must not create a remote session. The provider re-checks at session
    // creation (defense in depth), but this is the message the caller can act
    // on, and it also covers "model omitted while the remote default is not
    // vetted".
    const modelRefusal = modelViolation(server, parsedModel !== undefined ? parsedModel : server.model)
    if (modelRefusal !== undefined) {
      // An omitted model is refused because of the server default, not because of
      // an argument the caller passed: say so, or the message points at nothing.
      return fail(parsedModel === undefined && server.model !== undefined ? 'the server default is not allowed: ' + modelRefusal : modelRefusal)
    }
    const explicitTitle = normalizeSessionTitle(input.title, { maxLength: 120 })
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
    if (outputSchema !== undefined) spec.outputSchema = outputSchema
    const selection = {}
    if (remoteAgent !== undefined) selection.agent = remoteAgent
    if (remoteModel !== undefined) selection.model = remoteModel
    if (explicitTitle !== '') selection.title = explicitTitle
    if (Object.keys(selection).length > 0) spec.opencodeSelection = selection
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
        + (outputSchema === undefined ? '' : 'The validated JSON result arrives in the completion notice as `Structured result: …`; a mismatch settles the child as an error. ')
        + (safeId === '' ? '' : 'Continue the remote session later with opencode_prompt(session="' + safeId + '").')
    }, function (error) {
      const message = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
      return 'opencode_delegate failed: ' + message
    })
  }

  return start
}

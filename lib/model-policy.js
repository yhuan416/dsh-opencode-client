/**
 * Delegation model allowlist (optional admin policy).
 *
 * OpenCode advertises every provider/model it can reach, and the calling agent
 * picks one per call (`opencode_delegate(model=)`, `opencode_prompt(model=)`).
 * Every delegation is a real remote LLM call, so "which model" is a cost and
 * quality decision the operator may want to keep — everything else on the
 * machine is out of scope for one delegation.
 *
 * This module is the single source of truth for the policy:
 * `lib/config.js` parses the lists, `lib/session-run.js` refuses to write a
 * disallowed ref, `lib/activation.js` fails fast with a friendly message,
 * `lib/tools.js` advertises an `enum`, and `lib/catalog.js` annotates the
 * catalog. Matching is by normalized exact ref:
 *
 * - `provider/model` allows only the server's default variant of that model;
 * - `provider/model#variant` allows that one variant (reasoning effort);
 * - `provider/model#*` allows every variant of it;
 * - `#default` compares equal to an omitted variant.
 *
 * Scope: this is admission control over **this plugin's own writes**, not an
 * ACL. A human can still switch a model in OpenCode's UI, an OpenCode agent may
 * carry its own model config, and `opencode_summarize` / `opencode_command` /
 * `opencode_init` run on the session's current model. Those paths are outside
 * the plugin's control (see COMPATIBILITY.md).
 */
import { normalizeVariant } from './config.js'

/** Error code carried by every allowlist rejection (see the tools layer). */
export const MODEL_NOT_ALLOWED = 'opencode.model_not_allowed'

/**
 * Apply the fleet-wide list to the servers that do not declare their own.
 * A server-level list replaces the fleet list rather than intersecting with it:
 * "this machine may use these" is a per-remote fact, and an intersection would
 * make a typo silently shrink a working list.
 */
export function applyFleetAllowlist(servers, allowlist) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) return servers
  for (const server of servers) {
    if (server === null || typeof server !== 'object') continue
    // A declared per-server list wins; `allowedModels: []` is how one machine
    // opts out of the fleet policy. A list whose every entry was invalid is a
    // typo, not an opt-out, so the fleet list still applies there.
    if (server.allowedModelsOptOut === true || server.allowedModels !== undefined) continue
    server.allowedModels = allowlist
    server.allowedModelsSource = 'delegate.allowedModels'
  }
  return servers
}

/** Whether this server restricts which models may be written to it. */
export function hasModelAllowlist(server) {
  return server !== null && typeof server === 'object' && Array.isArray(server.allowedModels) && server.allowedModels.length > 0
}

function entryLabel(entry) {
  const variant = entry.variant === '*' ? '#*' : (entry.variant === undefined ? '' : '#' + entry.variant)
  return entry.providerID + '/' + entry.modelID + variant
}

/**
 * Caller-facing rendering of one entry. A wildcard is shown as "(any variant)"
 * rather than `#*`, because `#*` is a list marker: a caller that copied it into
 * `model=` would otherwise send a literal `*` variant to the remote.
 */
function describeEntry(entry) {
  const base = entry.providerID + '/' + entry.modelID
  if (entry.variant === '*') return base + ' (any variant)'
  return entry.variant === undefined ? base : base + '#' + entry.variant
}

/** Human-readable allowlist for one server (`""` when unrestricted). */
export function describeAllowlist(server) {
  return hasModelAllowlist(server) ? server.allowedModels.map(describeEntry).join(', ') : ''
}

function sourceOf(server) {
  return typeof server.allowedModelsSource === 'string' && server.allowedModelsSource !== ''
    ? server.allowedModelsSource
    : 'allowedModels'
}

/**
 * Normalize any model reference (`{providerID, modelID}`, `{providerID, id}`
 * from the v2 session shape, or a parsed `#variant`) to the fields the list is
 * matched on. `undefined` means the value is not a model reference at all.
 */
function modelParts(model) {
  if (model === null || typeof model !== 'object') return undefined
  const id = typeof model.id === 'string' ? model.id : (typeof model.modelID === 'string' ? model.modelID : undefined)
  if (typeof model.providerID !== 'string' || model.providerID === '' || id === undefined || id === '') return undefined
  return { providerID: model.providerID, modelID: id, variant: normalizeVariant(model.variant) }
}

/** True when `model` may be written to `server` (unrestricted servers say yes). */
export function isModelAllowed(server, model) {
  if (!hasModelAllowlist(server)) return true
  const wanted = modelParts(model)
  if (wanted === undefined) return false
  for (const entry of server.allowedModels) {
    if (entry.providerID !== wanted.providerID || entry.modelID !== wanted.modelID) continue
    if (entry.variant === '*') return true
    if (normalizeVariant(entry.variant) === wanted.variant) return true
  }
  return false
}

/**
 * Why a model choice is rejected, or `undefined` when it may be written.
 *
 * `model === undefined` means "the caller did not choose". With an allowlist in
 * force that is a rejection too: the remote default is exactly what the policy
 * is meant to keep out of a delegation (the operator cannot see it, and it
 * changes when someone reconfigures the remote).
 */
export function modelViolation(server, model) {
  // `#*` is a list marker, never a value to send: `modelRef` would forward the
  // literal `*` variant and the remote would reject it with a message that says
  // nothing about the allowlist. Checked before the policy so it also covers an
  // unrestricted server and a `servers[].model` default written as `#*`.
  const requested = modelParts(model)
  if (requested !== undefined && requested.variant === '*') {
    return '#* is an allowlist wildcard, not a model variant; pass "providerID/modelID" or "providerID/modelID#variant" instead'
  }
  if (!hasModelAllowlist(server)) return undefined
  const source = sourceOf(server)
  const allowed = describeAllowlist(server)
  if (model === undefined || model === null) {
    return 'server ' + server.id + ' restricts delegation models (' + source + ': ' + allowed + '); '
      + 'pass model="providerID/modelID[#variant]" explicitly (or set servers[].model to one of them as the default)'
  }
  if (isModelAllowed(server, model)) return undefined
  const shown = requested === undefined
    ? 'the requested model'
    : requested.providerID + '/' + requested.modelID + (requested.variant === undefined ? '' : '#' + requested.variant)
  const variants = requested === undefined
    ? []
    : server.allowedModels.filter(function (entry) { return entry.providerID === requested.providerID && entry.modelID === requested.modelID })
  const hint = variants.length === 0 ? '' : ' (did you mean ' + variants.map(entryLabel).join(' or ') + '?)'
  return shown + ' is not allowed on server ' + server.id + ' (' + source + ': ' + allowed + ')' + hint
}

/**
 * Values for a tool parameter `enum`, i.e. the union of the concrete refs the
 * servers allow. `undefined` means "do not advertise an enum":
 *
 * - any server is unrestricted (including a declared-empty list): the legal set
 *   is then unbounded, and an enum would reject choices that machine accepts;
 * - some entry is `#*`: a wildcard cannot be enumerated, and advertising only
 *   the concrete entries would make the schema reject a legal wildcard choice.
 *
 * The per-server check still runs either way, so a union value that is legal on
 * one machine and not another is rejected at call time, not by the schema.
 */
export function modelChoices(servers) {
  const values = []
  const seen = new Set()
  for (const server of servers) {
    if (!hasModelAllowlist(server)) return undefined
    for (const entry of server.allowedModels) {
      if (entry.variant === '*') return undefined
      const label = entryLabel(entry)
      if (seen.has(label)) continue
      seen.add(label)
      values.push(label)
    }
  }
  return values.length === 0 ? undefined : values.sort()
}

/** Canonical config strings for a normalized list (`#*` and `#default` folded). */
export function canonicalAllowlist(entries) {
  return Array.isArray(entries) ? entries.map(entryLabel) : []
}

/**
 * Read model behind `GET /api/opencode-client/policy` and the settings page:
 * what actually applies per server and why (own list / inherited / opt-out /
 * unrestricted), plus the raw entries that were dropped.
 */
export function describePolicy(servers, fleet) {
  const fleetList = Array.isArray(fleet) && fleet.length > 0 ? canonicalAllowlist(fleet) : null
  return {
    fleet: fleetList,
    servers: servers.map(function (server) {
      const mode = server.allowedModelsOptOut === true
        ? 'opt-out'
        : (server.allowedModels === undefined
          ? 'none'
          : (server.allowedModelsSource === 'delegate.allowedModels' ? 'fleet' : 'server'))
      return {
        id: server.id,
        mode: mode,
        allowedModels: server.allowedModels === undefined ? null : canonicalAllowlist(server.allowedModels),
        invalid: Array.isArray(server.allowedModelsInvalid) ? server.allowedModelsInvalid : [],
      }
    }),
  }
}

/**
 * Apply one `POST /policy` patch to the profile config entry (pure: the input is
 * cloned, never mutated). Shape:
 *
 *   { fleet?: string[], servers?: { [id]: string[] | null } }
 *
 * `fleet: []` removes the fleet list; `servers[id] = []` keeps an explicit
 * opt-out entry; `servers[id] = null` deletes the override (inherit again).
 * Refs are expected to be canonical and validated by the route.
 */
export function applyPolicyPatch(current, patch, knownServerIds) {
  const next = JSON.parse(JSON.stringify(current !== null && typeof current === 'object' ? current : {}))
  const body = patch !== null && typeof patch === 'object' ? patch : {}
  if (body.fleet !== undefined) {
    const delegate = next.delegate !== null && typeof next.delegate === 'object' && !Array.isArray(next.delegate)
      ? Object.assign({}, next.delegate)
      : {}
    if (Array.isArray(body.fleet) && body.fleet.length > 0) delegate.allowedModels = body.fleet.slice()
    else delete delegate.allowedModels
    if (Object.keys(delegate).length === 0) delete next.delegate
    else next.delegate = delegate
  }
  const perServer = body.servers !== null && typeof body.servers === 'object' && !Array.isArray(body.servers) ? body.servers : {}
  for (const id of Object.keys(perServer)) {
    if (Array.isArray(knownServerIds) && knownServerIds.indexOf(id) === -1) return { error: 'unknown server ' + id }
    const list = Array.isArray(next.servers) ? next.servers : []
    const target = list.find(function (item) { return item !== null && typeof item === 'object' && String(item.id) === id })
    if (target === undefined) return { error: 'unknown server ' + id }
    if (perServer[id] === null) delete target.allowedModels
    else if (Array.isArray(perServer[id])) target.allowedModels = perServer[id].slice()
    else return { error: 'servers[' + id + '] must be an array or null' }
    next.servers = list
  }
  return { config: next }
}

/** Server list and option normalization for the OpenCode client. */

/** `delegate.autoArchiveAfterHours` default: `0` = the automatic sweep is off. */
export const AUTO_ARCHIVE_DEFAULT_HOURS = 0
/**
 * Upper bound for the same option (10 years). Not a product limit — it keeps a
 * typo such as `1e300` from overflowing the threshold arithmetic into `Infinity`
 * (which would silently never archive) or into a value that formats absurdly.
 */
export const AUTO_ARCHIVE_MAX_HOURS = 24 * 365 * 10

/** The smallest accepted threshold: one minute (below it the sweep is off). */
export const AUTO_ARCHIVE_MIN_HOURS = 1 / 60

/**
 * Normalize `delegate.autoArchiveAfterHours` (scope D).
 *
 * `0` (and any non-positive or non-numeric value) disables the sweep: a typo
 * must mean "off", never "archive everything now". Fractional hours are kept
 * (0.5 = 30 minutes) so an acceptance run can use a short threshold, but values
 * below one minute fall back to `0` — a near-zero positive number would archive
 * completed delegations on the very next pass, which is indistinguishable from
 * "on", not a threshold a human configured.
 */
export function normalizeAutoArchiveHours(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < AUTO_ARCHIVE_MIN_HOURS) return AUTO_ARCHIVE_DEFAULT_HOURS
  return raw > AUTO_ARCHIVE_MAX_HOURS ? AUTO_ARCHIVE_MAX_HOURS : raw
}

/**
 * `delegate.waitMs` default: 15 minutes. This is how long one awaited turn may
 * take before the plugin stops waiting (delegation, `opencode_prompt(wait=true)`,
 * commands, `/init`); it is not a remote limit and never stops the remote turn
 * by itself (see the provider's dispose).
 */
export const WAIT_MS_DEFAULT = 900000

/**
 * Normalize `delegate.waitMs`.
 *
 * `0` is the explicit "no deadline" opt-in: a run that legitimately outlives the
 * default (CI, pipelines) can be awaited to the end. A missing, negative,
 * non-finite or non-numeric value keeps the 15-minute default: a typo must mean
 * "the known default", never "wait forever".
 */
export function normalizeWaitMs(raw) {
  if (raw === 0) return 0
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return WAIT_MS_DEFAULT
  return raw
}

/**
 * Normalize the optional `delegate` config block. Kept separate from the
 * server list because these options are fleet-wide, not per remote.
 *
 * `allowedModels` is normalized here (the fleet-wide default) and applied to
 * every remote in `lib/model-policy.js`; a server that declares its own list
 * keeps it.
 */
export function normalizeDelegateOptions(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    autoArchiveAfterHours: normalizeAutoArchiveHours(value.autoArchiveAfterHours),
    waitMs: normalizeWaitMs(value.waitMs),
    allowedModels: normalizeAllowedModels(value.allowedModels),
  }
}

/** Accept "auto" (probe), 1/2 as string or number; anything else means auto. */
export function normalizeApiVersion(raw) {
  // v1 is no longer supported; `apiVersion: 1` falls back to auto-probe, which
  // then rejects the server with a clear "requires OpenCode 2.x" error.
  if (raw === 2 || raw === '2') return '2'
  return 'auto'
}

export function normalizeServers(raw) {
  if (!Array.isArray(raw)) return []
  const servers = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const base = typeof item.url === 'string' ? item.url.trim().replace(/\/+$/, '') : ''
    if (id === '' || base === '') continue
    const allowed = parseAllowedModels(item.allowedModels)
    const server = {
      id: id,
      label: typeof item.label === 'string' && item.label !== '' ? item.label : id,
      url: base,
      password: typeof item.password === 'string' && item.password !== '' ? item.password : undefined,
      directory: typeof item.directory === 'string' && item.directory !== '' ? item.directory : undefined,
      agent: typeof item.agent === 'string' && item.agent !== '' ? item.agent : undefined,
      model: parseModel(item.model),
      apiVersion: normalizeApiVersion(item.apiVersion),
      // Clearing OpenCode's unread marker is the default once dsh has consumed
      // a completed run (async provider `settle()` and the delegate/wait hook);
      // `false` keeps every run unread. Only an explicit `false` opts out; a
      // missing or non-boolean value keeps the default.
      autoSeenDelegations: item.autoSeenDelegations !== false,
      snapshot: undefined,
      snapshotEpoch: 0,
    }
    // Only present when the server actually restricts its own models; a fleet
    // default is filled in by `applyFleetAllowlist` so the source stays truthful
    // in error messages.
    if (item.allowedModels !== undefined) {
      server.allowedModelsDeclared = true
      // An explicit empty list is the documented opt-out from the fleet list.
      // A list whose entries were all invalid is a typo instead: it must keep
      // inheriting the fleet policy, so it is reported (below) and not treated
      // as an opt-out.
      if (Array.isArray(item.allowedModels) && item.allowedModels.length === 0) server.allowedModelsOptOut = true
      if (allowed.invalid.length > 0) server.allowedModelsInvalid = allowed.invalid
    }
    if (allowed.entries !== undefined) {
      server.allowedModels = allowed.entries
      server.allowedModelsSource = 'servers[].allowedModels'
    }
    servers.push(server)
  }
  return servers
}

/**
 * `#default` is what OpenCode reports for "no explicit reasoning variant", so
 * it must compare equal to an omitted variant. `#*` survives: it is the
 * allowlist's "any variant" marker, never sent to the remote.
 */
export function normalizeVariant(raw) {
  return typeof raw === 'string' && raw !== '' && raw !== 'default' ? raw : undefined
}

/**
 * Parse a model allowlist (`delegate.allowedModels` / `servers[].allowedModels`).
 *
 * Entries are model refs: `"provider/model"`, `"provider/model#variant"` or
 * `"provider/model#*"`. Invalid entries are reported in `invalid` so the caller
 * can log them — silently dropping the only entry would turn a typo into "the
 * policy is off". Duplicates collapse; an empty result is `undefined` =
 * no list at all (the caller decides whether that means "unrestricted" or
 * "inherit the fleet list").
 */
export function parseAllowedModels(raw) {
  if (!Array.isArray(raw)) return { entries: undefined, invalid: raw === undefined ? [] : [raw] }
  const list = []
  const invalid = []
  const seen = new Set()
  for (const item of raw) {
    // YAML values may carry padding; an untrimmed entry parses into a ref that
    // can never match (` p/m `), i.e. a silent total block on that server.
    const model = parseModel(typeof item === 'string' ? item.trim() : item)
    if (model === undefined) {
      invalid.push(item)
      continue
    }
    const variant = normalizeVariant(model.variant)
    const key = model.providerID + '/' + model.modelID + (variant === undefined ? '' : '#' + variant)
    if (seen.has(key)) continue
    seen.add(key)
    const entry = { providerID: model.providerID, modelID: model.modelID }
    if (variant !== undefined) entry.variant = variant
    list.push(entry)
  }
  return { entries: list.length === 0 ? undefined : list, invalid: invalid }
}

/** Entries only (the common case); see `parseAllowedModels` for the dropped ones. */
export function normalizeAllowedModels(raw) {
  return parseAllowedModels(raw).entries
}

/** Accept "provider/model" or {providerID, modelID}. */
/**
 * Parse a model reference. `"provider/model"` is the v1/v2 baseline; OpenCode 2
 * additionally accepts a reasoning variant, written `"provider/model#variant"`
 * (variant ids are listed by `opencode_models`, e.g. `none|low|high`).
 */
export function parseModel(raw) {
  if (typeof raw === 'string' && raw.indexOf('/') > 0) {
    const at = raw.indexOf('/')
    const providerID = raw.slice(0, at)
    let rest = raw.slice(at + 1)
    let variant
    const hash = rest.lastIndexOf('#')
    if (hash > 0) {
      variant = rest.slice(hash + 1)
      rest = rest.slice(0, hash)
    }
    if (rest === '') return undefined
    const model = { providerID: providerID, modelID: rest }
    if (variant !== undefined && variant !== '') model.variant = variant
    return model
  }
  if (raw !== null && typeof raw === 'object' && typeof raw.providerID === 'string' && typeof raw.modelID === 'string') {
    const model = { providerID: raw.providerID, modelID: raw.modelID }
    if (typeof raw.variant === 'string' && raw.variant !== '') model.variant = raw.variant
    return model
  }
  return undefined
}

/**
 * Display form of a model reference: `providerID/modelID` plus `#variant`
 * when OpenCode 2 reports a non-default reasoning variant.
 */
export function modelLabel(model) {
  if (model === null || typeof model !== 'object') return undefined
  const id = typeof model.id === 'string' ? model.id : (typeof model.modelID === 'string' ? model.modelID : undefined)
  if (typeof model.providerID !== 'string' || id === undefined) return undefined
  const variant = typeof model.variant === 'string' && model.variant !== '' && model.variant !== 'default' ? '#' + model.variant : ''
  return model.providerID + '/' + id + variant
}

/** Prefix mapping used when the host and remote filesystem layouts differ. */
export function parsePathMap(raw) {
  if (!Array.isArray(raw)) return []
  const rules = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.from !== 'string' || item.from === '' || typeof item.to !== 'string') continue
    rules.push({ from: item.from.replace(/\/+$/, ''), to: item.to.replace(/\/+$/, '') })
  }
  return rules
}
